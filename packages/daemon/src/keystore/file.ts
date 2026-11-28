// SPDX-License-Identifier: GPL-3.0-or-later
//
// Fallback key store for sessions without an OS store (for example a headless Linux server with no
// D-Bus session). The secret is a file in the key directory, which is outside the data directory:
// directory 0700, file 0600 on POSIX. On Windows these modes mean nothing; there DPAPI comes first.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { KeyBackend, SecretName } from './types.js';
import { KeyStoreError } from './types.js';

/** `3f2c…/vault-key` -> `3f2c….vault-key<ext>`; refuses anything that could leave the directory. */
export function blobFileName(name: SecretName, ext: string): string {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9-]+$/.test(name)) throw new Error(`invalid secret name: ${name}`);
  return `${name.replace('/', '.')}${ext}`;
}

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // A directory we do not own: the file mode below still applies.
    }
  }
}

/** Write to a fresh temp file (O_EXCL, 0600), fsync, rename over the target, fsync the directory. */
export function atomicWriteFile(target: string, data: Buffer): void {
  const dir = path.dirname(target);
  ensurePrivateDir(dir);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  if (process.platform !== 'win32') {
    try {
      const dfd = fs.openSync(dir, 'r');
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    } catch {
      // Not every filesystem allows fsync on a directory.
    }
  }
}

export class FileBackend implements KeyBackend {
  public readonly kind = 'file' as const;
  public readonly protectedByOs = false;
  public readonly location: string;
  public readonly directory: string;

  constructor(private readonly keyDir: string) {
    this.directory = keyDir;
    this.location = `a file in ${keyDir}`;
  }

  public pathFor(name: SecretName): string {
    return path.join(this.keyDir, blobFileName(name, '.key'));
  }

  public get(name: SecretName): Buffer | null {
    try {
      return Buffer.from(fs.readFileSync(this.pathFor(name), 'utf8').trim(), 'base64');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new KeyStoreError(this.kind, 'error', (err as Error).message);
    }
  }

  public set(name: SecretName, value: Buffer, _label?: string): void {
    try {
      atomicWriteFile(this.pathFor(name), Buffer.from(value.toString('base64'), 'utf8'));
    } catch (err) {
      throw new KeyStoreError(this.kind, 'error', (err as Error).message);
    }
  }

  public delete(name: SecretName): void {
    fs.rmSync(this.pathFor(name), { force: true });
  }
}
