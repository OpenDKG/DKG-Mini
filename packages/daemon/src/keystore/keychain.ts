// SPDX-License-Identifier: GPL-3.0-or-later
//
// macOS key store: the login Keychain through the built-in /usr/bin/security tool. Reads use
// `find-generic-password -w` (value on stdout). Writes use `security -i`, which reads the command
// from stdin, so the value never appears in any process's argv. The item is created by
// /usr/bin/security and read back by it, so the Keychain does not prompt.

import { defaultRunner, shortError } from './run.js';
import type { CommandRunner, KeyBackend, SecretName } from './types.js';
import { KeyStoreError } from './types.js';

export const SECURITY_BIN = '/usr/bin/security';
const SERVICE = 'dkg-mini';
/** `security` exits with 44 (errSecItemNotFound) when no item matches. */
const NOT_FOUND = 44;

function assertToken(value: string, what: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) throw new Error(`unsafe Keychain ${what}: ${value}`);
  return value;
}

export interface SecurityCall {
  command: string;
  args: string[];
  input?: string;
}

export function keychainFindCall(name: SecretName): SecurityCall {
  return { command: SECURITY_BIN, args: ['find-generic-password', '-s', SERVICE, '-a', assertToken(name, 'account'), '-w'] };
}

export function keychainAddCall(name: SecretName, value: Buffer, label: string): SecurityCall {
  const line = [
    'add-generic-password', '-U',
    '-s', SERVICE,
    '-a', assertToken(name, 'account'),
    '-l', assertToken(label.replace(/\s+/g, '-'), 'label'),
    '-w', value.toString('base64'),
  ].join(' ');
  return { command: SECURITY_BIN, args: ['-i'], input: `${line}\n` };
}

export function keychainDeleteCall(name: SecretName): SecurityCall {
  return { command: SECURITY_BIN, args: ['delete-generic-password', '-s', SERVICE, '-a', assertToken(name, 'account')] };
}

export interface KeychainBackendOptions {
  runner?: CommandRunner;
  timeoutMs?: number;
}

export class KeychainBackend implements KeyBackend {
  public readonly kind = 'keychain' as const;
  public readonly protectedByOs = true;
  public readonly location = 'the macOS login Keychain (service "dkg-mini")';
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(options: KeychainBackendOptions = {}) {
    this.runner = options.runner ?? defaultRunner;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private run(call: SecurityCall) {
    const result = this.runner(call.command, call.args, { input: call.input, timeoutMs: this.timeoutMs });
    if (result.error) throw new KeyStoreError(this.kind, 'unavailable', `security could not start: ${result.error.message}`);
    return result;
  }

  public get(name: SecretName): Buffer | null {
    const result = this.run(keychainFindCall(name));
    if (result.status === NOT_FOUND) return null;
    const out = result.stdout.toString('utf8').trim();
    if (result.status !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(out)) {
      throw new KeyStoreError(this.kind, 'unavailable', `Keychain read failed: ${shortError(result.stderr) || `exit ${result.status}`}`);
    }
    return Buffer.from(out, 'base64');
  }

  public set(name: SecretName, value: Buffer, label: string): void {
    const result = this.run(keychainAddCall(name, value, label));
    // `security -i` can exit 0 after a failed command; the caller always reads the value back.
    if (result.status !== 0 || /^security: /m.test(result.stderr.toString('utf8'))) {
      throw new KeyStoreError(this.kind, 'unavailable', `Keychain write failed: ${shortError(result.stderr) || `exit ${result.status}`}`);
    }
  }

  public delete(name: SecretName): void {
    const result = this.run(keychainDeleteCall(name));
    if (result.status !== 0 && result.status !== NOT_FOUND) {
      throw new KeyStoreError(this.kind, 'error', `Keychain delete failed: ${shortError(result.stderr) || `exit ${result.status}`}`);
    }
  }
}
