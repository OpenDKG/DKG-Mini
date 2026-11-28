// SPDX-License-Identifier: GPL-3.0-or-later
// #20: the vault key must not sit beside the data it protects.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FileBackend,
  KEY_STORE_MARKER,
  KeyStoreError,
  type KeyBackend,
  type KeyBackendKind,
  type KeyBackendSet,
} from '../keystore/index.js';
import { LEGACY_VAULT_KEY_FILE, LocalSecretVault, VaultLockedError, resetVaultKeyCache } from '../vault.js';

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  resetVaultKeyCache();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** An OS store stand-in. Two instances sharing `items` = the same user account. */
class MemoryOsStore implements KeyBackend {
  public readonly protectedByOs = true;
  public readonly location = 'the test keyring';
  public available = true;
  public failNextSet = false;
  public lastAllowPrompt: boolean | undefined;
  constructor(
    public readonly items = new Map<string, Buffer>(),
    public readonly kind: KeyBackendKind = 'secret-service',
  ) {}
  get(name: string, options?: { allowPrompt?: boolean }): Buffer | null {
    this.lastAllowPrompt = options?.allowPrompt;
    if (!this.available) throw new KeyStoreError(this.kind, 'unavailable', 'no session bus');
    const v = this.items.get(name);
    return v ? Buffer.from(v) : null;
  }
  set(name: string, value: Buffer, _label: string, options?: { allowPrompt?: boolean }): void {
    this.lastAllowPrompt = options?.allowPrompt;
    if (!this.available) throw new KeyStoreError(this.kind, 'unavailable', 'no session bus');
    if (this.failNextSet) {
      this.failNextSet = false;
      throw new KeyStoreError(this.kind, 'error', 'simulated crash before the store write');
    }
    this.items.set(name, Buffer.from(value));
  }
  delete(name: string): void {
    this.items.delete(name);
  }
}

function backends(osStore: KeyBackend, keyDir?: string): KeyBackendSet {
  const list = keyDir ? [osStore, new FileBackend(keyDir)] : [osStore];
  return { write: list, read: list };
}

/** Baseline (pre-#20) envelope format, written with the key that sat in local-vault.key. */
function legacyEncrypt(key: Buffer, plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath ?? (e as unknown as { path: string }).path, e.name));
}

/** Every file in a directory as an AES-256 key candidate (raw, hex, base64): none may open `cipher`. */
function anyFileDecrypts(dir: string, cipher: string): boolean {
  const [, ivB64, tagB64, ctB64] = cipher.split(':');
  for (const file of filesUnder(dir)) {
    const raw = fs.readFileSync(file);
    const text = raw.toString('utf8').trim();
    const candidates = [raw, Buffer.from(text, 'hex'), Buffer.from(text, 'base64')];
    for (let off = 0; off + 32 <= raw.length; off += 1) candidates.push(raw.subarray(off, off + 32));
    for (const key of candidates) {
      if (key.length !== 32) continue;
      try {
        const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
        d.setAuthTag(Buffer.from(tagB64, 'base64'));
        Buffer.concat([d.update(Buffer.from(ctB64, 'base64')), d.final()]);
        return true;
      } catch {
        // not this one
      }
    }
  }
  return false;
}

describe('#20 vault key placement', () => {
  it('keeps a new key in the OS store and nothing secret in the data dir', () => {
    const dataDir = tempDir('vk-data-');
    const store = new MemoryOsStore();
    const vault = new LocalSecretVault(dataDir, { backends: backends(store), log: () => {} });
    const cipher = vault.encrypt('sk-ai-api-key');

    expect(vault.status).toMatchObject({ state: 'ready', backend: 'secret-service', protectedByOs: true, outsideDataDir: true });
    expect(fs.existsSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE))).toBe(false);
    expect(fs.readdirSync(dataDir)).toEqual([KEY_STORE_MARKER]);
    expect(store.items.size).toBe(1);
    const key = [...store.items.values()][0];
    const marker = fs.readFileSync(path.join(dataDir, KEY_STORE_MARKER), 'utf8');
    expect(marker).not.toContain(key.toString('hex'));
    expect(marker).not.toContain(key.toString('base64'));
    expect(anyFileDecrypts(dataDir, cipher)).toBe(false);

    const again = new LocalSecretVault(dataDir, { backends: backends(store), log: () => {} });
    expect(again.decrypt(cipher)).toBe('sk-ai-api-key');
    expect(store.items.size).toBe(1);
  });

  it('migrates an existing local-vault.key: secrets still decrypt, the old file is gone', () => {
    for (const format of ['raw', 'hex'] as const) {
      const dataDir = tempDir('vk-legacy-');
      const legacyKey = crypto.randomBytes(32);
      fs.writeFileSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE), format === 'raw' ? legacyKey : legacyKey.toString('hex'));
      const secrets = ['sk-ai', 'wiki-token', 'team passphrase', 'abandon ability able about above absent'].map((s) => [s, legacyEncrypt(legacyKey, s)]);

      const store = new MemoryOsStore();
      const vault = new LocalSecretVault(dataDir, { backends: backends(store), log: () => {} });
      for (const [plain, cipher] of secrets) expect(vault.decrypt(cipher)).toBe(plain);
      expect(vault.status).toMatchObject({ state: 'ready', backend: 'secret-service', migratedFromLegacyFile: true });
      expect(fs.existsSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE))).toBe(false);
      expect([...store.items.values()][0].equals(legacyKey)).toBe(true);
      for (const [, cipher] of secrets) expect(anyFileDecrypts(dataDir, cipher)).toBe(false);
    }
  });

  it('recovers a migration interrupted before the store write (marker written, key file kept)', () => {
    const dataDir = tempDir('vk-crash1-');
    const legacyKey = crypto.randomBytes(32);
    fs.writeFileSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE), legacyKey);
    const cipher = legacyEncrypt(legacyKey, 'survives');

    const store = new MemoryOsStore();
    store.failNextSet = true;
    const first = new LocalSecretVault(dataDir, { backends: backends(store), log: () => {} });
    // The store write failed: the key file must still be there and the vault still usable.
    expect(first.status.backend).toBe('legacy-file');
    expect(first.decrypt(cipher)).toBe('survives');
    expect(fs.existsSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, KEY_STORE_MARKER))).toBe(true);
    expect(store.items.size).toBe(0);

    const second = new LocalSecretVault(dataDir, { backends: backends(store), log: () => {} });
    expect(second.decrypt(cipher)).toBe('survives');
    expect(second.status).toMatchObject({ backend: 'secret-service', migratedFromLegacyFile: true });
    expect(fs.existsSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE))).toBe(false);
  });

  it('recovers a migration interrupted after the store write (key file not yet removed)', () => {
    const dataDir = tempDir('vk-crash2-');
    const legacyKey = crypto.randomBytes(32);
    const legacyPath = path.join(dataDir, LEGACY_VAULT_KEY_FILE);
    fs.writeFileSync(legacyPath, legacyKey);
    const cipher = legacyEncrypt(legacyKey, 'survives too');
    const store = new MemoryOsStore();
    new LocalSecretVault(dataDir, { backends: backends(store), log: () => {} });
    // Put the disk back into the state of a crash between the store write and the delete.
    fs.writeFileSync(legacyPath, legacyKey);

    const after = new LocalSecretVault(dataDir, { backends: backends(store), log: () => {} });
    expect(after.decrypt(cipher)).toBe('survives too');
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(store.items.size).toBe(1);
  });

  it('a copy of the data dir alone does not decrypt the secrets, and nothing is replaced', () => {
    const dataDir = tempDir('vk-orig-');
    const keyDir = tempDir('vk-keys-');
    const store = new MemoryOsStore();
    const vault = new LocalSecretVault(dataDir, { backends: backends(store, keyDir), log: () => {} });
    const cipher = vault.encrypt('sk-ai-api-key');

    const copy = tempDir('vk-copy-');
    fs.cpSync(dataDir, copy, { recursive: true });
    const markerBefore = fs.readFileSync(path.join(copy, KEY_STORE_MARKER));

    // Another account or machine: its own (empty) keyring and its own key dir.
    const thief = new LocalSecretVault(copy, { backends: backends(new MemoryOsStore(), tempDir('vk-keys2-')), log: () => {} });
    expect(thief.isLocked).toBe(true);
    expect(thief.status.state).toBe('locked');
    expect(() => thief.decrypt(cipher)).toThrow(VaultLockedError);
    expect(() => thief.encrypt('new secret')).toThrow(VaultLockedError);
    expect(anyFileDecrypts(copy, cipher)).toBe(false);
    expect(fs.readFileSync(path.join(copy, KEY_STORE_MARKER)).equals(markerBefore)).toBe(true);

    // The same account still opens a moved/copied data dir: the key is named by store id, not path.
    const owner = new LocalSecretVault(copy, { backends: backends(new MemoryOsStore(store.items), keyDir), log: () => {} });
    expect(owner.decrypt(cipher)).toBe('sk-ai-api-key');
  });

  it('stays locked (never re-keys) while the store that holds the key is unreachable', () => {
    const dataDir = tempDir('vk-unreach-');
    const keyDir = tempDir('vk-keys-');
    const store = new MemoryOsStore();
    const cipher = new LocalSecretVault(dataDir, { backends: backends(store, keyDir), log: () => {} }).encrypt('kept');
    store.available = false;
    const locked = new LocalSecretVault(dataDir, { backends: backends(store, keyDir), log: () => {} });
    expect(locked.isLocked).toBe(true);
    expect(locked.status.note).toMatch(/could not be read.*nothing was replaced/i);
    expect(fs.readdirSync(keyDir)).toEqual([]);
    store.available = true;
    expect(new LocalSecretVault(dataDir, { backends: backends(store, keyDir), log: () => {} }).decrypt(cipher)).toBe('kept');
  });

  it('refuses a key whose check value does not match the marker', () => {
    const dataDir = tempDir('vk-wrong-');
    const store = new MemoryOsStore();
    new LocalSecretVault(dataDir, { backends: backends(store), log: () => {} });
    const [name] = [...store.items.keys()];
    store.items.set(name, crypto.randomBytes(32));
    const vault = new LocalSecretVault(dataDir, { backends: backends(store), log: () => {} });
    expect(vault.isLocked).toBe(true);
    expect(vault.status.note).toMatch(/different value/);
  });

  it('falls back to a 0600 file outside the data dir when no OS store works, with a truthful note', () => {
    const dataDir = tempDir('vk-fb-data-');
    const keyDir = path.join(tempDir('vk-fb-home-'), 'state', 'dkg-mini', 'keys');
    const store = new MemoryOsStore();
    store.available = false;
    const logs: string[] = [];
    const vault = new LocalSecretVault(dataDir, { backends: backends(store, keyDir), log: (m) => logs.push(m) });
    const cipher = vault.encrypt('x');
    expect(vault.status).toMatchObject({ state: 'ready', backend: 'file', protectedByOs: false, outsideDataDir: true });
    expect(vault.status.note).toMatch(/No OS key store could be used/);
    expect(logs.join('\n')).toMatch(/No OS key store could be used/);
    expect(fs.readdirSync(dataDir)).toEqual([KEY_STORE_MARKER]);
    expect(anyFileDecrypts(dataDir, cipher)).toBe(false);
    const files = fs.readdirSync(keyDir);
    expect(files).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(keyDir, files[0])).mode & 0o777).toBe(0o600);
      expect(fs.statSync(keyDir).mode & 0o777).toBe(0o700);
    }
  });

  it('moves a fallback-file key into the OS store once one works, without prompting', () => {
    const dataDir = tempDir('vk-promo-');
    const keyDir = tempDir('vk-keys-');
    const store = new MemoryOsStore();
    store.available = false;
    const cipher = new LocalSecretVault(dataDir, { backends: backends(store, keyDir), log: () => {} }).encrypt('promote me');
    expect(fs.readdirSync(keyDir)).toHaveLength(1);

    store.available = true;
    const vault = new LocalSecretVault(dataDir, { backends: backends(store, keyDir), log: () => {} });
    expect(vault.decrypt(cipher)).toBe('promote me');
    expect(vault.status.backend).toBe('secret-service');
    expect(store.lastAllowPrompt).toBe(false);
    expect(fs.readdirSync(keyDir)).toEqual([]);
  });

  it('leaves a damaged marker alone and reports locked', () => {
    const dataDir = tempDir('vk-damaged-');
    fs.writeFileSync(path.join(dataDir, KEY_STORE_MARKER), '{not json');
    const vault = new LocalSecretVault(dataDir, { backends: backends(new MemoryOsStore()), log: () => {} });
    expect(vault.isLocked).toBe(true);
    expect(fs.readFileSync(path.join(dataDir, KEY_STORE_MARKER), 'utf8')).toBe('{not json');
  });

  it('still rejects an invalid legacy key file', () => {
    const dataDir = tempDir('vk-badlegacy-');
    fs.writeFileSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE), 'short');
    expect(() => new LocalSecretVault(dataDir, { backends: backends(new MemoryOsStore()), log: () => {} })).toThrow(/Invalid local-vault\.key/);
  });

  it('default construction (test config: file store in DKG_MINI_KEY_DIR) never writes a key into the data dir', () => {
    const dataDir = tempDir('vk-default-');
    const vault = new LocalSecretVault(dataDir);
    const cipher = vault.encrypt('default path');
    expect(fs.existsSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE))).toBe(false);
    expect(anyFileDecrypts(dataDir, cipher)).toBe(false);
    expect(new LocalSecretVault(dataDir).decrypt(cipher)).toBe('default path');
  });
});
