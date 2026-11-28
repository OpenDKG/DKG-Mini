// SPDX-License-Identifier: GPL-3.0-or-later
// #20 on Linux: the real Secret Service (GNOME Keyring) on a private session bus with a private
// HOME, so the developer's own keyring is never touched. Skipped where the tools are missing.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KEY_STORE_MARKER, SecretServiceBackend, platformKeyBackends } from '../keystore/index.js';
import { LEGACY_VAULT_KEY_FILE, LocalSecretVault } from '../vault.js';

function onPath(bin: string): boolean {
  return (process.env.PATH ?? '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, bin)));
}
const haveKeyring = process.platform === 'linux' && onPath('dbus-daemon') && onPath('gnome-keyring-daemon');

describe.skipIf(!haveKeyring)('Secret Service (live GNOME Keyring, private bus)', () => {
  let home = '';
  let env: NodeJS.ProcessEnv = {};
  let busPid = 0;

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-ss-live-'));
    const runtime = path.join(home, 'run');
    fs.mkdirSync(runtime, { mode: 0o700 });
    const base = { HOME: home, XDG_DATA_HOME: path.join(home, 'share'), XDG_RUNTIME_DIR: runtime, PATH: process.env.PATH };
    const bus = spawnSync('dbus-daemon', ['--session', '--fork', '--print-address=1', '--print-pid=1'], { env: base, timeout: 10_000 });
    const [address, pid] = bus.stdout.toString('utf8').trim().split('\n');
    busPid = Number(pid);
    env = { ...base, DBUS_SESSION_BUS_ADDRESS: address };
    // Like a desktop login: the login keyring exists and is unlocked.
    spawnSync('gnome-keyring-daemon', ['--unlock', '--components=secrets'], { env, input: 'test-login-password', timeout: 15_000 });
  });

  afterAll(() => {
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
      try {
        if (fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`HOME=${home}`)) process.kill(Number(pid), 'SIGTERM');
      } catch {
        // gone or not ours
      }
    }
    if (busPid) {
      try {
        process.kill(busPid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('stores, reads and deletes a secret over a DH-encrypted and a plain session', () => {
    for (const algorithm of ['dh', 'plain'] as const) {
      const backend = new SecretServiceBackend({ env, algorithm, timeoutMs: 15_000 });
      const name = `live-${algorithm}/vault-key`;
      const value = crypto.randomBytes(32);
      expect(backend.get(name)).toBeNull();
      backend.set(name, value, 'DKG Mini live test');
      expect(backend.get(name)?.equals(value)).toBe(true);
      backend.delete(name);
      expect(backend.get(name)).toBeNull();
    }
  }, 60_000);

  it('keeps the vault key in the keyring: no key file in the data dir or the key dir', () => {
    const dataDir = fs.mkdtempSync(path.join(home, 'data-'));
    const keyDir = path.join(home, 'keys');
    const set = platformKeyBackends({ env, platform: 'linux', keyDir });
    const vault = new LocalSecretVault(dataDir, { backends: set, log: () => {} });
    const cipher = vault.encrypt('sk-live');
    expect(vault.status).toMatchObject({ state: 'ready', backend: 'secret-service', protectedByOs: true });
    expect(fs.readdirSync(dataDir)).toEqual([KEY_STORE_MARKER]);
    expect(fs.existsSync(keyDir) ? fs.readdirSync(keyDir) : []).toEqual([]);
    expect(new LocalSecretVault(dataDir, { backends: platformKeyBackends({ env, platform: 'linux', keyDir }), log: () => {} }).decrypt(cipher)).toBe('sk-live');
  }, 60_000);

  it('migrates a legacy local-vault.key into the keyring', () => {
    const dataDir = fs.mkdtempSync(path.join(home, 'legacy-'));
    const legacyKey = crypto.randomBytes(32);
    fs.writeFileSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE), legacyKey);
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
    const ct = Buffer.concat([c.update('old secret', 'utf8'), c.final()]);
    const cipher = `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;

    const vault = new LocalSecretVault(dataDir, { backends: platformKeyBackends({ env, platform: 'linux', keyDir: path.join(home, 'keys') }), log: () => {} });
    expect(vault.decrypt(cipher)).toBe('old secret');
    expect(vault.status).toMatchObject({ backend: 'secret-service', migratedFromLegacyFile: true });
    expect(fs.existsSync(path.join(dataDir, LEGACY_VAULT_KEY_FILE))).toBe(false);
  }, 60_000);
});
