// SPDX-License-Identifier: GPL-3.0-or-later
// #20 / #49: the Windows (DPAPI) and macOS (Keychain) calls, checked on every platform with a fake
// process runner. They prove the call construction only; the real stores run on hosted runners.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DpapiBackend,
  KeyStoreError,
  KeychainBackend,
  defaultKeyDir,
  dpapiCall,
  keychainAddCall,
  keychainDeleteCall,
  keychainFindCall,
  platformKeyBackends,
  type CommandRunner,
} from '../keystore/index.js';
import { secretServiceHelperSource } from '../keystore/secret-service.js';

const SECRET = Buffer.from('a'.repeat(32));
const SECRET_B64 = SECRET.toString('base64');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Call {
  command: string;
  args: string[];
  input?: string;
}
function fakeRunner(reply: (call: Call) => { status: number; stdout?: string; stderr?: string; error?: Error }) {
  const calls: Call[] = [];
  const runner: CommandRunner = (command, args, options) => {
    const call = { command, args, input: options.input };
    calls.push(call);
    const r = reply(call);
    return { status: r.status, stdout: Buffer.from(r.stdout ?? ''), stderr: Buffer.from(r.stderr ?? ''), error: r.error };
  };
  return { runner, calls };
}

function decodeScript(args: string[]): string {
  return Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
}

describe('Windows DPAPI call construction', () => {
  it('runs the system Windows PowerShell with a fixed script and the secret only on stdin', () => {
    const call = dpapiCall('Protect', SECRET_B64, { SystemRoot: 'C:\\Windows' });
    expect(call.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(call.args.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
    expect(call.input).toBe(SECRET_B64);
    expect(call.args.join(' ')).not.toContain(SECRET_B64);
    const script = decodeScript(call.args);
    expect(script).toContain('[Security.Cryptography.ProtectedData]::Protect($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)');
    expect(script).toContain('Add-Type -AssemblyName System.Security');
    expect(decodeScript(dpapiCall('Unprotect', 'x', {}).args)).toContain('ProtectedData]::Unprotect(');
  });

  it('stores the protected blob in the key dir and unprotects it on read', () => {
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpapi-keys-'));
    dirs.push(keyDir);
    const blob = Buffer.from('protected-blob-bytes').toString('base64');
    const { runner, calls } = fakeRunner((call) => {
      const script = decodeScript(call.args);
      if (script.includes('::Protect(')) return { status: 0, stdout: blob };
      expect(call.input).toBe(blob);
      return { status: 0, stdout: SECRET_B64 };
    });
    const backend = new DpapiBackend({ keyDir, runner, env: { SystemRoot: 'C:\\Windows' } });
    expect(backend.get('0000-1111/vault-key')).toBeNull();
    backend.set('0000-1111/vault-key', SECRET, 'label');
    const file = path.join(keyDir, '0000-1111.vault-key.dpapi');
    expect(fs.readFileSync(file, 'utf8')).toBe(blob);
    expect(fs.readFileSync(file, 'utf8')).not.toContain(SECRET_B64);
    expect(backend.get('0000-1111/vault-key')?.equals(SECRET)).toBe(true);
    expect(calls).toHaveLength(2);
    backend.delete('0000-1111/vault-key');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('reports PowerShell failures as an unavailable store (so the vault falls back, never re-keys)', () => {
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpapi-keys-'));
    dirs.push(keyDir);
    const missing = new DpapiBackend({ keyDir, runner: fakeRunner(() => ({ status: -1, error: new Error('ENOENT') })).runner });
    expect(() => missing.set('a-b/vault-key', SECRET, 'l')).toThrow(KeyStoreError);
    const constrained = new DpapiBackend({
      keyDir,
      runner: fakeRunner(() => ({ status: 1, stderr: 'Cannot invoke method. Method invocation is supported only on core types in this language mode.' })).runner,
    });
    expect(() => constrained.set('a-b/vault-key', SECRET, 'l')).toThrow(/language mode/);
  });
});

describe('macOS Keychain call construction', () => {
  it('reads with find-generic-password -w and writes through `security -i` on stdin', () => {
    expect(keychainFindCall('0000-1111/vault-key')).toEqual({
      command: '/usr/bin/security',
      args: ['find-generic-password', '-s', 'dkg-mini', '-a', '0000-1111/vault-key', '-w'],
    });
    const add = keychainAddCall('0000-1111/vault-key', SECRET, 'DKG Mini vault key');
    expect(add.command).toBe('/usr/bin/security');
    expect(add.args).toEqual(['-i']);
    expect(add.input).toBe(`add-generic-password -U -s dkg-mini -a 0000-1111/vault-key -l DKG-Mini-vault-key -w ${SECRET_B64}\n`);
    expect(keychainDeleteCall('0000-1111/vault-key').args).toEqual(['delete-generic-password', '-s', 'dkg-mini', '-a', '0000-1111/vault-key']);
    expect(() => keychainFindCall('x; rm -rf /')).toThrow(/unsafe/);
  });

  it('maps exit 44 to "not found" and other failures to an unavailable store', () => {
    let stored: string | null = null;
    const { runner } = fakeRunner((call) => {
      if (call.args[0] === '-i') {
        stored = /-w (\S+)/.exec(call.input ?? '')![1];
        return { status: 0, stdout: 'security> ' };
      }
      if (call.args[0] === 'find-generic-password') return stored ? { status: 0, stdout: `${stored}\n` } : { status: 44, stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' };
      return { status: 0 };
    });
    const kc = new KeychainBackend({ runner });
    expect(kc.get('a-b/vault-key')).toBeNull();
    kc.set('a-b/vault-key', SECRET, 'DKG Mini vault key');
    expect(kc.get('a-b/vault-key')?.equals(SECRET)).toBe(true);

    const locked = new KeychainBackend({ runner: fakeRunner(() => ({ status: 36, stderr: 'security: User interaction is not allowed.' })).runner });
    expect(() => locked.get('a-b/vault-key')).toThrow(/User interaction is not allowed/);
    const silentFail = new KeychainBackend({ runner: fakeRunner(() => ({ status: 0, stderr: 'security: SecKeychainItemCreateFromContent: write permissions error.' })).runner });
    expect(() => silentFail.set('a-b/vault-key', SECRET, 'l')).toThrow(KeyStoreError);
  });
});

describe('store selection and key directory', () => {
  it('prefers the OS store per platform, then the file fallback; DKG_MINI_KEY_STORE narrows it', () => {
    const kinds = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) =>
      platformKeyBackends({ platform, env, keyDir: '/k' }).write.map((b) => b.kind);
    expect(kinds('win32')).toEqual(['dpapi', 'file']);
    expect(kinds('darwin')).toEqual(['keychain', 'file']);
    expect(kinds('linux')).toEqual(['secret-service', 'file']);
    expect(kinds('linux', { DKG_MINI_KEY_STORE: 'file' })).toEqual(['file']);
    expect(kinds('linux', { DKG_MINI_KEY_STORE: 'os' })).toEqual(['secret-service']);
    // Reading never depends on the mode: a marker that points at the keyring still finds it.
    expect(platformKeyBackends({ platform: 'linux', env: { DKG_MINI_KEY_STORE: 'file' }, keyDir: '/k' }).read.map((b) => b.kind)).toEqual(['secret-service', 'file']);
  });

  it('puts the key dir outside the default data dirs', () => {
    expect(defaultKeyDir({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32')).toBe('C:\\Users\\a\\AppData\\Local\\org.origintrail.dkgmini-keys');
    expect(defaultKeyDir({ XDG_STATE_HOME: '/home/a/.local/state' }, 'linux')).toBe('/home/a/.local/state/dkg-mini/keys');
    expect(defaultKeyDir({}, 'darwin')).toBe(path.join(os.homedir(), 'Library', 'Application Support', 'DKG Mini', 'keys'));
    expect(defaultKeyDir({ DKG_MINI_KEY_DIR: '/srv/keys' }, 'linux')).toBe(path.resolve('/srv/keys'));
  });
});

describe('Secret Service helper', () => {
  it('is self-contained and answers "unavailable" without a session bus', () => {
    const r = spawnSync(process.execPath, ['-e', secretServiceHelperSource()], {
      input: JSON.stringify({ op: 'get', attributes: { service: 'dkg-mini' }, timeoutMs: 3000 }),
      env: { PATH: process.env.PATH },
      timeout: 15_000,
    });
    expect(JSON.parse(r.stdout.toString('utf8'))).toMatchObject({ ok: false, code: 'unavailable' });
  });
});
