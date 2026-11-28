// SPDX-License-Identifier: GPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import type { CommandRunner } from './types.js';

/** Runs a command without a shell. Secrets go only through `input` (stdin). */
export const defaultRunner: CommandRunner = (command, args, options) => {
  const result = spawnSync(command, args, {
    input: options.input,
    timeout: options.timeoutMs,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    shell: false,
    env: options.env ?? process.env,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr ?? Buffer.alloc(0),
    error: result.error,
  };
};

/** First line of stderr, without anything that looks like a long secret. */
export function shortError(stderr: Buffer | string): string {
  const text = String(stderr).split(/\r?\n/).find((line) => line.trim()) ?? '';
  return text.replace(/[A-Za-z0-9+/=_-]{32,}/g, '…').slice(0, 200);
}
