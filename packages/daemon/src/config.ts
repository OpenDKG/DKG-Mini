// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export type AiProviderKind =
  | 'auto'
  | 'opencode'
  | 'openrouter'
  | 'anthropic'
  | 'gemini'
  | 'ollama'
  | 'heuristic';

export interface DaemonConfig {
  host: string;
  port: number;
  dataDir: string;
  deviceBearerToken: string;
  aiProvider: AiProviderKind;
  opencodeUrl: string;
  aiProviderApiKey: string;
  ollamaHost: string;
  ollamaModel: string;
  dkgApiUrl: string;
  dkgAuthToken: string;
  dkgContextGraphId: string;
  teamSwmPassphrase: string;
  reminderPollMs: number;
  dkgPollMs: number;
  authServiceUrl: string;
  /** DAEMON_ALLOWED_HOSTS: extra Host names accepted besides loopback and the bound address. */
  allowedHosts: string[];
  /** DAEMON_ALLOWED_ORIGINS: extra browser origins accepted besides the app's own front ends. */
  allowedOrigins: string[];
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const VALID_PROVIDERS = new Set<AiProviderKind>([
  'auto',
  'opencode',
  'openrouter',
  'anthropic',
  'gemini',
  'ollama',
  'heuristic',
]);

function findWorkspaceRoot(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export interface DotEnvLoadResult {
  loaded: string[];
  missingExplicit?: string;
}

/**
 * Load `.env` files into `env` without overriding variables that are already set.
 *
 * Search order (first file wins for a given key, real environment always wins):
 *   1. `DKG_MINI_ENV_FILE`, if set
 *   2. `<cwd>/.env`
 *   3. `<workspace root>/.env` (the folder with `pnpm-workspace.yaml`, found from this module),
 *      so `pnpm dev:daemon` (cwd `packages/daemon`) reads the repo-root `.env` the README describes.
 */
export function loadDotEnvFiles(
  options: { env?: NodeJS.ProcessEnv; cwd?: string; moduleDir?: string } = {},
): DotEnvLoadResult {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const moduleDir = options.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));

  const candidates: string[] = [];
  const explicit = env.DKG_MINI_ENV_FILE?.trim();
  let missingExplicit: string | undefined;
  if (explicit) {
    const resolved = path.resolve(cwd, explicit);
    if (fs.existsSync(resolved)) candidates.push(resolved);
    else missingExplicit = resolved;
  }
  candidates.push(path.join(cwd, '.env'));
  const root = findWorkspaceRoot(moduleDir);
  if (root) candidates.push(path.join(root, '.env'));

  const loaded: string[] = [];
  const seen = new Set<string>();
  for (const file of candidates) {
    const key = path.resolve(file);
    if (seen.has(key)) continue;
    seen.add(key);
    let content: string;
    try {
      if (!fs.statSync(key).isFile()) continue;
      content = fs.readFileSync(key, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseEnv(content);
    for (const [k, v] of Object.entries(parsed)) {
      if (env[k] === undefined) env[k] = v;
    }
    loaded.push(key);
  }
  return { loaded, ...(missingExplicit ? { missingExplicit } : {}) };
}

export const DEFAULT_TEAM_SWM_PASSPHRASE = 'dkg-mini-dev-passphrase-2026';
export const EXAMPLE_TEAM_SWM_PASSPHRASE = 'change-this-to-a-strong-team-passphrase';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const rawProvider = (env.AI_PROVIDER ?? 'auto').trim().toLowerCase() as AiProviderKind;
  const aiProvider: AiProviderKind = VALID_PROVIDERS.has(rawProvider) ? rawProvider : 'auto';
  const rawPort = Number.parseInt(env.DAEMON_PORT ?? '43110', 10);
  const port = Number.isFinite(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 43110;
  const configuredDataDir = env.DKG_MINI_DATA_DIR?.trim();
  const dataDir = configuredDataDir
    ? path.resolve(configuredDataDir)
    : path.join(os.homedir(), '.dkg-mini');

  return {
    host: env.DAEMON_HOST?.trim() || '127.0.0.1',
    port,
    dataDir,
    deviceBearerToken: env.DEVICE_BEARER_TOKEN?.trim() || '',
    aiProvider,
    opencodeUrl: (env.OPENCODE_URL?.trim() || 'http://127.0.0.1:4096').replace(/\/+$/, ''),
    aiProviderApiKey: env.AI_PROVIDER_API_KEY?.trim() || '',
    ollamaHost: (env.OLLAMA_HOST?.trim() || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
    ollamaModel: env.OLLAMA_MODEL?.trim() || 'llama3.2',
    dkgApiUrl: (env.DKG_API_URL?.trim() || 'http://127.0.0.1:9200').replace(/\/+$/, ''),
    dkgAuthToken: env.DKG_AUTH_TOKEN?.trim() || '',
    dkgContextGraphId: env.DKG_CONTEXT_GRAPH_ID?.trim() || 'dkg-mini-team',
    teamSwmPassphrase: env.TEAM_SWM_PASSPHRASE?.trim() || DEFAULT_TEAM_SWM_PASSPHRASE,
    reminderPollMs: 3_000,
    dkgPollMs: 10_000,
    authServiceUrl: (env.DKG_AUTH_SERVICE_URL?.trim() || 'https://auth.opendkg.org').replace(/\/+$/, ''),
    allowedHosts: splitList(env.DAEMON_ALLOWED_HOSTS),
    allowedOrigins: splitList(env.DAEMON_ALLOWED_ORIGINS),
  };
}
