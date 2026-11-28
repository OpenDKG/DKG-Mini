// SPDX-License-Identifier: GPL-3.0-or-later
//
// A "secret slot": one named secret of the daemon (the vault key; later the device token) that
// lives in a key store, never in the data directory.
//
// The data directory holds only `key-store.json`, a marker with no secret in it:
//   { version: 1, storeId: <random uuid>, secrets: { <purpose>: { backend, check } } }
// `storeId` names the secret in the store (`<storeId>/<purpose>`), so a moved or copied data
// directory still finds its key on the same account. `check` is an HMAC of the secret under a
// fixed label; it tells a right key from a wrong one without revealing it.
//
// Order of steps, so that a crash at any point loses nothing:
//   new secret:  store.set -> read back -> marker            (crash before marker: unused orphan)
//   migration:   marker -> store.set -> read back + verify -> delete the legacy file
//                (crash before the delete: next start finds the legacy file whose check matches
//                 the marker, and either cleans it up or redoes the store write)
//   promotion from the file fallback to an OS store when one appears:
//                os.set -> read back -> marker -> delete the file copy
// A secret that the marker places in a store that cannot be read now is never replaced: the slot
// reports `locked` and the caller must refuse to encrypt (re-keying would orphan existing data).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './file.js';
import type { KeyAccessOptions, KeyBackend, KeyBackendKind } from './types.js';
import type { KeyBackendSet } from './index.js';

export const KEY_STORE_MARKER = 'key-store.json';

interface MarkerEntry {
  backend: KeyBackendKind;
  check: string;
  updatedAt: string;
  migratedFromLegacyFile?: boolean;
}

interface Marker {
  version: 1;
  storeId: string;
  secrets: Record<string, MarkerEntry>;
}

export interface SecretSlotStatus {
  state: 'ready' | 'locked';
  /** Where the secret is now; `legacy-file` = still in the data directory (all stores failed). */
  backend: KeyBackendKind | 'legacy-file' | null;
  protectedByOs: boolean;
  outsideDataDir: boolean;
  location: string;
  migratedFromLegacyFile: boolean;
  /** One plain sentence for the health state and the log. */
  note: string;
}

export interface SecretSlotOptions {
  dataDir: string;
  /** Lower-case letters, digits and dashes, e.g. `vault-key`. */
  purpose: string;
  /** Label shown in the OS keyring UI. */
  label: string;
  backends: KeyBackendSet;
  /** A file in the data directory that held this secret before (migrated, then removed). */
  legacyFile?: string;
  /** Parses the legacy file; throws when it is not a valid secret. */
  parseLegacy?: (raw: Buffer) => Buffer;
  generate: () => Buffer;
  /** Extra proof that a value read back from a store works (e.g. decrypts with the old key). */
  verify?: (stored: Buffer, expected: Buffer) => void;
  log?: (message: string) => void;
  /** The file store was chosen on purpose (DKG_MINI_KEY_STORE=file), not as a fallback. */
  fileByChoice?: boolean;
}

export interface SecretSlotResult {
  value: Buffer | null;
  status: SecretSlotStatus;
}

export function secretCheck(value: Buffer, purpose: string): string {
  return crypto.createHmac('sha256', value).update(`dkg-mini key check v1|${purpose}`).digest('base64url').slice(0, 22);
}

function realish(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(realish(parent), realish(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Directory a file-based backend writes to (file fallback, DPAPI blobs); undefined for OS stores. */
function backendDir(backend: KeyBackend): string | undefined {
  const dir = (backend as { directory?: string }).directory;
  return typeof dir === 'string' ? dir : undefined;
}

function readMarker(file: string): Marker | null | 'damaged' {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as Marker;
    if (parsed?.version !== 1 || typeof parsed.storeId !== 'string' || !/^[A-Za-z0-9-]+$/.test(parsed.storeId)) return 'damaged';
    parsed.secrets = parsed.secrets && typeof parsed.secrets === 'object' ? parsed.secrets : {};
    return parsed;
  } catch {
    return 'damaged';
  }
}

function writeMarker(file: string, marker: Marker): void {
  atomicWriteFile(file, Buffer.from(`${JSON.stringify(marker, null, 2)}\n`, 'utf8'));
}

/** Overwrite, then unlink. On SSDs and copy-on-write filesystems the overwrite is best effort. */
function destroyFile(file: string): void {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r+');
    try {
      fs.writeSync(fd, Buffer.alloc(size));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Still try to remove it.
  }
  fs.rmSync(file, { force: true });
}

export function openSecretSlot(options: SecretSlotOptions): SecretSlotResult {
  const { dataDir, purpose, backends } = options;
  if (!/^[a-z0-9-]+$/.test(purpose)) throw new Error(`invalid secret purpose: ${purpose}`);
  const log = options.log ?? (() => undefined);
  fs.mkdirSync(dataDir, { recursive: true });
  const markerPath = path.join(dataDir, KEY_STORE_MARKER);
  const legacyPath = options.legacyFile ? path.join(dataDir, options.legacyFile) : undefined;

  const status = (backend: KeyBackend | null, extra: Partial<SecretSlotStatus>): SecretSlotStatus => {
    const dir = backend ? backendDir(backend) : undefined;
    const outside = backend ? !dir || !isInside(dir, dataDir) : false;
    const base: SecretSlotStatus = {
      state: 'ready',
      backend: backend?.kind ?? null,
      protectedByOs: backend?.protectedByOs ?? false,
      outsideDataDir: outside,
      location: backend?.location ?? 'nowhere',
      migratedFromLegacyFile: false,
      note: '',
      ...extra,
    };
    if (!base.note && base.state === 'ready' && backend) {
      base.note = backend.protectedByOs
        ? `The ${options.label} is kept in ${backend.location}; a copy of the data folder alone cannot reveal it.`
        : `${options.fileByChoice ? 'DKG_MINI_KEY_STORE=file is set' : 'No OS key store could be used in this session'}, so the ${options.label} is in ${backend.location}, ` +
          `outside the data folder${process.platform === 'win32' ? '' : ' and readable only by your user account'}. ` +
          'Anyone who can read both folders as you can decrypt your secrets.' +
          (outside ? '' : ' Warning: that folder is inside the data folder.');
    }
    return base;
  };

  const readLegacy = (): Buffer | null => {
    if (!legacyPath || !fs.existsSync(legacyPath)) return null;
    const raw = fs.readFileSync(legacyPath);
    return options.parseLegacy ? options.parseLegacy(raw) : raw;
  };

  const backendOf = (kind: KeyBackendKind): KeyBackend | undefined =>
    backends.read.find((b) => b.kind === kind) ?? backends.write.find((b) => b.kind === kind);

  // Stores `value` in `backend` and proves it reads back. Throws on any failure.
  const storeVerified = (backend: KeyBackend, name: string, value: Buffer, access?: KeyAccessOptions): void => {
    backend.set(name, value, options.label, access);
    const back = backend.get(name, access);
    if (!back || !back.equals(value)) throw new Error(`${backend.kind} did not return the stored ${purpose}`);
    options.verify?.(back, value);
  };

  let marker = readMarker(markerPath);
  if (marker === 'damaged') {
    return {
      value: null,
      status: status(null, {
        state: 'locked',
        note: `${KEY_STORE_MARKER} in the data folder is damaged, so the ${options.label} cannot be found. Nothing was changed.`,
      }),
    };
  }

  const legacy = readLegacy();
  const entry = marker?.secrets[purpose];

  // ---- A secret the marker knows about -------------------------------------------------
  if (marker && entry) {
    const name = `${marker.storeId}/${purpose}`;
    const backend = backendOf(entry.backend);
    let value: Buffer | null = null;
    let problem = backend ? 'not found' : `no ${entry.backend} support on this system`;
    if (backend) {
      try {
        value = backend.get(name);
        if (value && secretCheck(value, purpose) !== entry.check) {
          problem = 'the store returned a different value';
          value = null;
        }
      } catch (err) {
        problem = (err as Error).message;
      }
    }

    if (value && backend) {
      let migrated = false;
      if (legacy && secretCheck(legacy, purpose) === entry.check) {
        // A migration that stopped after the store write: finish it.
        destroyFile(legacyPath!);
        migrated = true;
        log(`${purpose}: removed ${options.legacyFile} after an interrupted migration`);
      }
      const promoted = promote(backend, name, value, marker, entry);
      if (promoted) return { value, status: status(promoted, { migratedFromLegacyFile: migrated }) };
      if (backend.protectedByOs) cleanupFileCopy(name);
      return { value, status: status(backend, { migratedFromLegacyFile: migrated || Boolean(entry.migratedFromLegacyFile) }) };
    }

    if (legacy && secretCheck(legacy, purpose) === entry.check) {
      log(`${purpose}: ${entry.backend} has no copy yet (${problem}); resuming the migration of ${options.legacyFile}`);
      return migrate(legacy, marker);
    }

    return {
      value: null,
      status: status(backend ?? null, {
        state: 'locked',
        backend: entry.backend,
        note:
          `The ${options.label} is kept in ${backend?.location ?? entry.backend} and could not be read (${problem}). ` +
          'Encrypted secrets stay unreadable until it can be read again; nothing was replaced.',
      }),
    };
  }

  // ---- No marker entry yet ---------------------------------------------------------------
  if (legacy) {
    marker = marker ?? { version: 1, storeId: crypto.randomUUID(), secrets: {} };
    return migrate(legacy, marker);
  }

  const value = options.generate();
  const storeId = marker?.storeId ?? crypto.randomUUID();
  const name = `${storeId}/${purpose}`;
  const failures: string[] = [];
  for (const backend of backends.write) {
    try {
      storeVerified(backend, name, value);
    } catch (err) {
      failures.push((err as Error).message);
      continue;
    }
    const next: Marker = marker ?? { version: 1, storeId, secrets: {} };
    next.secrets[purpose] = { backend: backend.kind, check: secretCheck(value, purpose), updatedAt: new Date().toISOString() };
    writeMarker(markerPath, next);
    if (failures.length) log(`${purpose}: ${failures.join('; ')}`);
    return { value, status: status(backend, {}) };
  }
  return {
    value: null,
    status: status(null, {
      state: 'locked',
      note: `No key store could hold a new ${options.label} (${failures.join('; ') || 'none configured'}).`,
    }),
  };

  // ---- helpers that need the closure ---------------------------------------------------
  function migrate(legacyValue: Buffer, base: Marker): SecretSlotResult {
    const name = `${base.storeId}/${purpose}`;
    const check = secretCheck(legacyValue, purpose);
    const failures: string[] = [];
    for (const backend of backends.write) {
      // Marker first: if we stop after the store write, the next start can match the legacy file.
      base.secrets[purpose] = { backend: backend.kind, check, updatedAt: new Date().toISOString(), migratedFromLegacyFile: true };
      writeMarker(markerPath, base);
      try {
        storeVerified(backend, name, legacyValue);
      } catch (err) {
        failures.push((err as Error).message);
        continue;
      }
      destroyFile(legacyPath!);
      log(`${purpose}: moved ${options.legacyFile} into ${backend.location}`);
      return { value: legacyValue, status: status(backend, { migratedFromLegacyFile: true }) };
    }
    // No store worked: keep using the legacy file this run; the next start tries again.
    return {
      value: legacyValue,
      status: {
        state: 'ready',
        backend: 'legacy-file',
        protectedByOs: false,
        outsideDataDir: false,
        location: `${options.legacyFile} in the data folder`,
        migratedFromLegacyFile: false,
        note:
          `The ${options.label} is still in ${options.legacyFile} next to the data, because no key store worked ` +
          `(${failures.join('; ')}). It will be moved on a later start.`,
      },
    };
  }

  // Moves a file-fallback secret into the preferred OS store once that store works.
  function promote(current: KeyBackend, name: string, value: Buffer, m: Marker, e: MarkerEntry): KeyBackend | null {
    const preferred = backends.write[0];
    if (current.protectedByOs || !preferred || !preferred.protectedByOs || preferred.kind === current.kind) return null;
    try {
      // Never prompt for a move the user did not ask for: a locked keyring just waits for later.
      storeVerified(preferred, name, value, { allowPrompt: false });
    } catch {
      return null; // Still no usable OS store in this session: stay on the file.
    }
    m.secrets[purpose] = { ...e, backend: preferred.kind, updatedAt: new Date().toISOString() };
    writeMarker(markerPath, m);
    try {
      current.delete(name);
    } catch {
      // Removed on a later start by cleanupFileCopy.
    }
    log(`${purpose}: moved from ${current.location} into ${preferred.location}`);
    return preferred;
  }

  function cleanupFileCopy(name: string): void {
    for (const b of [...backends.read, ...backends.write]) {
      if (b.kind !== 'file') continue;
      try {
        if (b.get(name)) b.delete(name);
      } catch {
        // best effort
      }
    }
  }
}
