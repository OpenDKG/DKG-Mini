// SPDX-License-Identifier: GPL-3.0-or-later
//
// Picks where the daemon keeps small secrets (the vault key now, the device token later).
//   Windows -> DPAPI, macOS -> login Keychain, Linux/other -> Secret Service; then a file in the
//   key directory as the fallback when the OS store cannot be used in this session.
// DKG_MINI_KEY_STORE=auto (default) | os (never fall back to a file) | file (headless servers, tests)
// DKG_MINI_KEY_DIR overrides the key directory (default: outside the data directory, see below).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DpapiBackend } from './dpapi.js';
import { FileBackend } from './file.js';
import { KeychainBackend } from './keychain.js';
import { SecretServiceBackend } from './secret-service.js';
import type { KeyBackend } from './types.js';

export * from './types.js';
export { FileBackend } from './file.js';
export { DpapiBackend, dpapiCall } from './dpapi.js';
export { KeychainBackend, keychainAddCall, keychainFindCall, keychainDeleteCall } from './keychain.js';
export { SecretServiceBackend, runSecretServiceHelper } from './secret-service.js';
export * from './slot.js';

export type KeyStoreMode = 'auto' | 'os' | 'file';

export function keyStoreMode(env: NodeJS.ProcessEnv = process.env): KeyStoreMode {
  const raw = env.DKG_MINI_KEY_STORE?.trim().toLowerCase();
  return raw === 'os' || raw === 'file' ? raw : 'auto';
}

/** The key directory: never the data directory unless the user points both at the same place. */
export function defaultKeyDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const override = env.DKG_MINI_KEY_DIR?.trim();
  if (override) return path.resolve(override);
  const home = os.homedir();
  if (platform === 'win32') {
    return path.win32.join(env.LOCALAPPDATA?.trim() || path.win32.join(home, 'AppData', 'Local'), 'org.opendkg.sidekick-keys');
  }
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'DKG Mini', 'keys');
  return path.posix.join(env.XDG_STATE_HOME?.trim() || path.posix.join(home, '.local', 'state'), 'dkg-mini', 'keys');
}

/**
 * One-time migration from the pre-#234 Windows key folder (`org.origintrail.dkgmini-keys`)
 * into `org.opendkg.sidekick-keys` without re-encrypting DPAPI blobs or fallback key files.
 */
export function migrateLegacyKeyDir(
  targetKeyDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32' || env.DKG_MINI_KEY_DIR?.trim()) return;
  const legacyDir = path.join(path.dirname(targetKeyDir), 'org.origintrail.dkgmini-keys');
  if (legacyDir === targetKeyDir || !fs.existsSync(legacyDir)) return;
  try {
    const entries = fs.readdirSync(legacyDir);
    if (entries.length === 0) return;
    fs.mkdirSync(targetKeyDir, { recursive: true });
    for (const name of entries) {
      const src = path.join(legacyDir, name);
      const dst = path.join(targetKeyDir, name);
      if (fs.existsSync(dst)) continue;
      const stat = fs.statSync(src);
      if (!stat.isFile()) continue;
      fs.copyFileSync(src, dst);
    }
  } catch {
    // Non-fatal: never block startup if the legacy folder cannot be read.
  }
}

export interface KeyBackendSet {
  /** Where new secrets go, in order of preference. */
  write: KeyBackend[];
  /** Every backend a marker may point at (reading an existing secret never depends on the mode). */
  read: KeyBackend[];
}

export function platformKeyBackends(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; keyDir?: string } = {},
): KeyBackendSet {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const keyDir = options.keyDir ?? defaultKeyDir(env, platform);
  if (!options.keyDir) {
    migrateLegacyKeyDir(keyDir, env, platform);
  }
  const osBackend: KeyBackend =
    platform === 'win32'
      ? new DpapiBackend({ keyDir, env })
      : platform === 'darwin'
        ? new KeychainBackend()
        : new SecretServiceBackend({ env });
  const file = new FileBackend(keyDir);
  const mode = keyStoreMode(env);
  const write = mode === 'file' ? [file] : mode === 'os' ? [osBackend] : [osBackend, file];
  return { write, read: [osBackend, file] };
}
