// SPDX-License-Identifier: GPL-3.0-or-later
//
// Encrypts the daemon's stored secrets (AI API key, Wiki token, team passphrase, actor keys, old
// recovery phrases) with AES-256-GCM. The 256-bit key is NOT kept in the data directory (#20): it
// lives in the OS key store (Windows DPAPI, macOS Keychain, Linux Secret Service), or, only where
// no store can be used, in a 0600 file in a key directory outside the data directory. See
// keystore/slot.ts for the placement and migration rules and docs/VAULT.md for the threat model.

import crypto from 'node:crypto';
import path from 'node:path';
import { keyStoreMode, openSecretSlot, platformKeyBackends, type KeyBackendSet, type SecretSlotStatus } from './keystore/index.js';

/** The pre-#20 key file in the data directory; moved into the key store on first start. */
export const LEGACY_VAULT_KEY_FILE = 'local-vault.key';
const ENVELOPE_PREFIX = 'v1';

export type VaultKeyStatus = Omit<SecretSlotStatus, 'state'> & { state: SecretSlotStatus['state'] | 'memory' };

/** What /api/health shows: where the key is, in one sentence, without paths. */
export function vaultKeyHealth(status: VaultKeyStatus) {
  const summary =
    status.state === 'memory'
      ? 'In-memory vault (secrets are not kept).'
      : status.state === 'locked'
        ? 'Vault locked: its key cannot be read now, so saved secrets cannot be decrypted. Nothing was replaced.'
        : status.backend === 'legacy-file'
          ? 'Vault key is still in local-vault.key next to the data; moving it failed and is retried on the next start.'
          : status.protectedByOs
            ? 'Vault key is in the OS key store; a copy of the data folder alone cannot decrypt the secrets.'
            : 'Vault key is in a file outside the data folder, not in an OS key store (none could be used).';
  return {
    state: status.state,
    backend: status.backend,
    protectedByOs: status.protectedByOs,
    outsideDataDir: status.outsideDataDir,
    summary,
  };
}

export class VaultLockedError extends Error {
  constructor(public readonly status: VaultKeyStatus) {
    super(`Secret vault is locked: ${status.note}`);
    this.name = 'VaultLockedError';
  }
}

export interface LocalSecretVaultOptions {
  /** Key stores to use instead of the platform's (tests); turns off the per-process cache. */
  backends?: KeyBackendSet;
  log?: (message: string) => void;
}

interface ResolvedKey {
  key: Buffer | null;
  status: VaultKeyStatus;
}

// One resolution per data directory and process: the store, the server and the wiki bridge all
// construct a vault, and each OS store call starts a child process.
const resolvedKeys = new Map<string, ResolvedKey>();

/** Test helper: forget cached keys so the next construction reads the store again. */
export function resetVaultKeyCache(): void {
  resolvedKeys.clear();
}

export function parseLegacyVaultKey(raw: Buffer): Buffer {
  if (raw.length === 32) return Buffer.from(raw);
  const asHex = raw.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(asHex)) return Buffer.from(asHex, 'hex');
  throw new Error(`Invalid ${LEGACY_VAULT_KEY_FILE} length`);
}

function encryptWith(key: Buffer, plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENVELOPE_PREFIX}:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

function decryptWith(key: Buffer, encoded: string): string {
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) {
    throw new Error('Invalid encrypted secret envelope');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function resolveKey(dataDir: string, options: LocalSecretVaultOptions): ResolvedKey {
  const log = options.log ?? ((message: string) => console.warn(`[dkg-mini/vault] ${message}`));
  const result = openSecretSlot({
    dataDir,
    purpose: 'vault-key',
    label: 'DKG Mini vault key',
    backends: options.backends ?? platformKeyBackends(),
    legacyFile: LEGACY_VAULT_KEY_FILE,
    parseLegacy: parseLegacyVaultKey,
    generate: () => crypto.randomBytes(32),
    // "Verified by decrypting": a secret sealed with the old key must open with the stored one.
    verify: (stored, expected) => {
      const probe = crypto.randomBytes(16).toString('hex');
      if (decryptWith(stored, encryptWith(expected, probe)) !== probe) throw new Error('stored key does not decrypt');
    },
    log,
    fileByChoice: !options.backends && keyStoreMode() === 'file',
  });
  const chosenFile = !options.backends && keyStoreMode() === 'file' && result.status.backend === 'file';
  if (result.status.state !== 'ready' || (!result.status.protectedByOs && !chosenFile)) log(result.status.note);
  return { key: result.value, status: result.status };
}

export class LocalSecretVault {
  private readonly key: Buffer | null;
  /** Where the key is and whether the vault can be used; no secret material. */
  public readonly status: VaultKeyStatus;

  constructor(dataDir: string, options: LocalSecretVaultOptions = {}) {
    if (dataDir === ':memory:') {
      this.key = crypto.randomBytes(32);
      this.status = {
        state: 'memory',
        backend: null,
        protectedByOs: false,
        outsideDataDir: true,
        location: 'process memory',
        migratedFromLegacyFile: false,
        note: 'In-memory vault: secrets are lost when the process exits.',
      };
      return;
    }

    let resolved: ResolvedKey;
    if (options.backends) {
      resolved = resolveKey(dataDir, options);
    } else {
      const cacheKey = path.resolve(dataDir);
      const cached = resolvedKeys.get(cacheKey);
      resolved = cached ?? resolveKey(dataDir, options);
      // Locked results are cached too: one daemon run asks the store (and the user) once.
      if (!cached) resolvedKeys.set(cacheKey, resolved);
    }
    this.key = resolved.key;
    this.status = resolved.status;
  }

  public get isLocked(): boolean {
    return this.key === null;
  }

  private requireKey(): Buffer {
    if (!this.key) throw new VaultLockedError(this.status);
    return this.key;
  }

  public encrypt(plaintext: string): string {
    return encryptWith(this.requireKey(), plaintext);
  }

  public decrypt(encoded: string): string {
    return decryptWith(this.requireKey(), encoded);
  }
}
