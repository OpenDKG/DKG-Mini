// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const E2E_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const REPO_DIR = path.resolve(E2E_DIR, '..');
export const ARTIFACTS_DIR = path.resolve(process.env.E2E_ARTIFACTS_DIR || path.join(E2E_DIR, 'artifacts'));
export const DAEMON_ENTRY = path.join(REPO_DIR, 'packages/daemon/dist/index.js');
export const MCP_STDIO_ENTRY = path.join(REPO_DIR, 'packages/daemon/dist/mcp/stdio.js');
export const UI_DIST = path.join(REPO_DIR, 'packages/ui/dist');
export const AUTH_WORKER_DIR = path.join(REPO_DIR, 'packages/auth-worker');

export type TransportMode = 'relay' | 'dkg';

export function dkgNodeUrls(): string[] {
  const raw = process.env.DKG_NODE_URLS || process.env.DKG_NODE_URL || '';
  return raw.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
}

export const MODE: TransportMode = dkgNodeUrls().length > 0 ? 'dkg' : 'relay';

export function artifactPath(...parts: string[]): string {
  const p = path.join(ARTIFACTS_DIR, ...parts);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return p;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function requireBuilt(file: string): void {
  if (!fs.existsSync(file)) {
    throw new Error(`Missing build output ${path.relative(REPO_DIR, file)}. Run "pnpm e2e" from the repo root (it builds first).`);
  }
}

export async function until<T>(
  read: () => Promise<T> | T,
  done: (value: T) => boolean,
  timeoutMs = 15_000,
  stepMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await sleep(stepMs);
    value = await read();
  }
  return value;
}
