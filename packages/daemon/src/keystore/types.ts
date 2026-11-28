// SPDX-License-Identifier: GPL-3.0-or-later

export type KeyBackendKind = 'secret-service' | 'keychain' | 'dpapi' | 'file';

/** `<storeId>/<purpose>`, for example `3f2c…/vault-key` or, later, `3f2c…/device-token`. */
export type SecretName = string;

/**
 * One place where the daemon can keep a small secret outside its data directory.
 * All calls are synchronous: the vault is built inside the synchronous createDaemonApp.
 */
export interface KeyBackend {
  readonly kind: KeyBackendKind;
  /** True when the OS ties the secret to the signed-in user (keyring, Keychain, DPAPI). */
  readonly protectedByOs: boolean;
  /** Where the secret lives, in words; never contains secret material. */
  readonly location: string;
  /** The stored value, null when there is none. Throws KeyStoreError when the store cannot be used. */
  get(name: SecretName, options?: KeyAccessOptions): Buffer | null;
  /** Stores (or replaces) a value. Throws KeyStoreError. */
  set(name: SecretName, value: Buffer, label: string, options?: KeyAccessOptions): void;
  /** Removes a value; no error when it does not exist. */
  delete(name: SecretName): void;
}

export interface KeyAccessOptions {
  /**
   * false: fail at once instead of showing an OS unlock prompt (used for background moves that
   * the user did not ask for). Default true: a locked keyring asks the user, like any app.
   */
  allowPrompt?: boolean;
}

export class KeyStoreError extends Error {
  constructor(
    public readonly backend: KeyBackendKind,
    /** unavailable: the store is not there or not usable in this session; error: it failed. */
    public readonly reason: 'unavailable' | 'error',
    message: string,
  ) {
    super(`${backend}: ${message}`);
    this.name = 'KeyStoreError';
  }
}

/** Result of a synchronous child process, as returned by spawnSync. */
export interface RunResult {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  error?: Error;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options: { input?: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
) => RunResult;
