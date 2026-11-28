// SPDX-License-Identifier: GPL-3.0-or-later
//
// Windows key store: DPAPI (CryptProtectData, CurrentUser scope) through the built-in Windows
// PowerShell 5.1. The secret is encrypted with a key derived from the user's Windows logon
// credentials; the encrypted blob is written to the key directory (outside the data directory).
// A copy of the blob is useless to another user or on another machine. The PowerShell script is
// fixed (passed as -EncodedCommand); the secret goes in on stdin and comes back on stdout only.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, blobFileName } from './file.js';
import { defaultRunner, shortError } from './run.js';
import type { CommandRunner, KeyBackend, SecretName } from './types.js';
import { KeyStoreError } from './types.js';

/** Optional entropy: a blob only unprotects with the same bytes (keeps other DPAPI users out). */
const ENTROPY = 'DKG Mini key store v1';

function script(mode: 'Protect' | 'Unprotect'): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$raw = (@($input) -join "")',
    'if (-not $raw) { $raw = [Console]::In.ReadToEnd() }',
    '$data = [Convert]::FromBase64String($raw.Trim())',
    `$entropy = [Text.Encoding]::UTF8.GetBytes('${ENTROPY}')`,
    `$out = [Security.Cryptography.ProtectedData]::${mode}($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('\n');
}

/** PowerShell's -EncodedCommand takes base64 of UTF-16LE. */
export function encodePowerShell(source: string): string {
  return Buffer.from(source, 'utf16le').toString('base64');
}

export function powershellPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export interface DpapiCall {
  command: string;
  args: string[];
  input: string;
}

/** The exact process call for Protect / Unprotect (unit-tested on every platform). */
export function dpapiCall(mode: 'Protect' | 'Unprotect', inputB64: string, env: NodeJS.ProcessEnv = process.env): DpapiCall {
  return {
    command: powershellPath(env),
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script(mode))],
    input: inputB64,
  };
}

export interface DpapiBackendOptions {
  keyDir: string;
  runner?: CommandRunner;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export class DpapiBackend implements KeyBackend {
  public readonly kind = 'dpapi' as const;
  public readonly protectedByOs = true;
  public readonly location: string;
  public readonly directory: string;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(private readonly options: DpapiBackendOptions) {
    this.runner = options.runner ?? defaultRunner;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.directory = options.keyDir;
    this.location = `Windows DPAPI (protected for your Windows account, stored in ${options.keyDir})`;
  }

  private blobPath(name: SecretName): string {
    return path.join(this.options.keyDir, blobFileName(name, '.dpapi'));
  }

  private transform(mode: 'Protect' | 'Unprotect', inputB64: string): Buffer {
    const call = dpapiCall(mode, inputB64, this.options.env);
    const result = this.runner(call.command, call.args, { input: call.input, timeoutMs: this.timeoutMs });
    if (result.error) throw new KeyStoreError(this.kind, 'unavailable', `PowerShell could not start: ${result.error.message}`);
    const out = result.stdout.toString('utf8').trim();
    if (result.status !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(out)) {
      throw new KeyStoreError(this.kind, 'unavailable', `DPAPI ${mode} failed: ${shortError(result.stderr) || `exit ${result.status}`}`);
    }
    return Buffer.from(out, 'base64');
  }

  public get(name: SecretName): Buffer | null {
    let blob: string;
    try {
      blob = fs.readFileSync(this.blobPath(name), 'utf8').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new KeyStoreError(this.kind, 'error', (err as Error).message);
    }
    return this.transform('Unprotect', blob);
  }

  public set(name: SecretName, value: Buffer, _label?: string): void {
    const blob = this.transform('Protect', value.toString('base64'));
    atomicWriteFile(this.blobPath(name), Buffer.from(blob.toString('base64'), 'utf8'));
  }

  public delete(name: SecretName): void {
    fs.rmSync(this.blobPath(name), { force: true });
  }
}
