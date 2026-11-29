// SPDX-License-Identifier: GPL-3.0-or-later
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FetchLike } from './parser.js';

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 30_000;
const BINARY_CACHE_TTL_MS = 60_000;
const MAX_CLI_PROMPT_CHARS = 24_000;

let cachedDiscovery: { url: string; discoveredAt: number } | undefined;
let cachedBinary: { path: string; discoveredAt: number } | undefined;

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return clean === 'localhost' || clean === '::1' || /^127\.\d+\.\d+\.\d+$/.test(clean);
}

/** Extracts valid loopback `--port` numbers from local `opencode serve` process command lines. */
export function parseOpenCodeServePorts(commandLines: string[]): number[] {
  const ports = new Set<number>();
  for (const line of commandLines) {
    if (!/\bopencode(?:\.exe)?\b/i.test(line) || !/\bserve\b/i.test(line)) continue;
    const matches = line.matchAll(/--port(?:=|\s+)(\d{1,5})\b/gi);
    for (const match of matches) {
      const port = Number.parseInt(match[1], 10);
      if (Number.isInteger(port) && port > 0 && port < 65536) {
        ports.add(port);
      }
    }
  }
  return Array.from(ports);
}

async function probeOpenCodeSession(
  baseUrl: string,
  fetchFn: FetchLike,
  timeoutMs: number,
  acceptReachableClientStatus = false,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(`${baseUrl}/session`, {
      method: 'GET',
      signal: controller.signal,
    });
    const ct = (res.headers?.get('content-type') ?? '').toLowerCase();
    if (ct.includes('text/html')) return false;
    if (res.ok) return true;
    return acceptReachableClientStatus && res.status >= 400 && res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function listOpenCodeCommandLines(): Promise<string[]> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name = 'opencode.exe'\" | Select-Object -ExpandProperty CommandLine",
        ],
        { timeout: 2500, windowsHide: true },
      );
      return stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }
    const { stdout } = await execFileAsync('ps', ['-eo', 'args'], {
      timeout: 1500,
    });
    return stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Parses `opencode run --format json` NDJSON output and extracts text or throws reported errors. */
export function parseOpenCodeCliJsonOutput(stdout: string): string {
  const textChunks: string[] = [];
  const plainLines: string[] = [];
  let reportedError: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line) as {
          type?: string;
          text?: string;
          message?: string;
          part?: { text?: string };
          error?: { message?: string };
        };
        if (obj.type === 'text') {
          const chunk = typeof obj.part?.text === 'string' ? obj.part.text : obj.text;
          if (typeof chunk === 'string' && chunk.trim()) {
            textChunks.push(chunk);
          }
        } else if (obj.type === 'error') {
          reportedError = obj.error?.message || obj.message || 'OpenCode CLI error';
        }
        continue;
      } catch {
        // Fall through to plainLines only if not a malformed event? Wait: keep raw non-JSON text
      }
    }
    plainLines.push(line);
  }

  if (textChunks.length > 0) {
    return textChunks.join('\n').trim();
  }
  if (reportedError) {
    throw new Error(reportedError);
  }
  if (plainLines.length > 0) {
    return plainLines.join('\n').trim();
  }
  throw new Error('OpenCode CLI returned empty response');
}

function isExistingFile(filePath: string): boolean {
  try {
    return Boolean(filePath) && fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function knownOpenCodeBinaryCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local');
    const appData = env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
    return [
      path.join(localAppData, 'Programs', '@openchamberelectron', 'resources', 'opencode-cli', 'opencode.exe'),
      path.join(localAppData, 'Programs', 'OpenCode', 'resources', 'opencode-cli', 'opencode.exe'),
      path.join(localAppData, 'OpenCode', 'opencode.exe'),
      path.join(home, '.opencode', 'bin', 'opencode.exe'),
      path.join(appData, 'npm', 'opencode.cmd'),
    ];
  }
  return [
    path.join(home, '.opencode', 'bin', 'opencode'),
    '/opt/homebrew/bin/opencode',
    '/usr/local/bin/opencode',
  ];
}

/** Finds an installed local `opencode` CLI binary via env override, PATH, known dirs, or live process. */
export async function discoverLocalOpenCodeBinary(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  allowProcessScan?: boolean;
  commandExistsFn?: (cmd: string) => boolean;
}): Promise<string | undefined> {
  const customMode = Boolean(options?.env || options?.homeDir || options?.commandExistsFn);
  if (!customMode && cachedBinary && Date.now() - cachedBinary.discoveredAt < BINARY_CACHE_TTL_MS) {
    if (isExistingFile(cachedBinary.path)) {
      return cachedBinary.path;
    }
    cachedBinary = undefined;
  }

  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? os.homedir();
  const remember = (found: string): string => {
    if (!customMode) {
      cachedBinary = { path: found, discoveredAt: Date.now() };
    }
    return found;
  };

  const explicit = env.OPENCODE_BIN?.trim();
  if (explicit && isExistingFile(explicit)) {
    return remember(explicit);
  }

  if (options?.commandExistsFn) {
    if (options.commandExistsFn('opencode')) {
      return remember('opencode');
    }
  } else {
    try {
      const locator = process.platform === 'win32' ? 'where' : 'which';
      const { stdout } = await execFileAsync(locator, ['opencode'], {
        timeout: 1000,
        windowsHide: true,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const candidate = line.trim();
        if (isExistingFile(candidate)) {
          return remember(candidate);
        }
      }
    } catch {
      // opencode is not on PATH
    }
  }

  for (const candidate of knownOpenCodeBinaryCandidates(env, home)) {
    if (isExistingFile(candidate)) {
      return remember(candidate);
    }
  }

  if (options?.allowProcessScan !== false && process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name = 'opencode.exe'\" | Select-Object -ExpandProperty ExecutablePath",
        ],
        { timeout: 2500, windowsHide: true },
      );
      for (const line of stdout.split(/\r?\n/)) {
        const exePath = line.trim();
        if (isExistingFile(exePath)) {
          return remember(exePath);
        }
      }
    } catch {
      // ignore process lookup errors
    }
  }

  return undefined;
}

/** Returns true if a local `opencode serve` process is actively running. */
export async function hasRunningOpenCodeProcess(): Promise<boolean> {
  return parseOpenCodeServePorts(await listOpenCodeCommandLines()).length > 0;
}

async function execOpenCodeCliOnce(
  binary: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; aborted: boolean }> {
  if (signal?.aborted) {
    throw new Error('aborted');
  }
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: /\.(?:cmd|bat)$/i.test(binary),
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let abortedBySignal = false;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal && onSignalAbort) {
        signal.removeEventListener('abort', onSignalAbort);
      }
    };

    const onSignalAbort = () => {
      abortedBySignal = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    };
    if (signal) {
      signal.addEventListener('abort', onSignalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortedBySignal ? new Error('aborted') : err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (abortedBySignal || signal?.aborted) {
        reject(new Error('aborted'));
        return;
      }
      resolve({ code, stdout, stderr, timedOut, aborted: abortedBySignal });
    });
  });
}

/** Executes a single prompt via the official `opencode run --format json` CLI (v2 fallback). */
export async function runOpenCodeCliPrompt(
  prompt: string,
  options?: { timeoutMs?: number; binaryPath?: string; cwd?: string; signal?: AbortSignal },
): Promise<string> {
  if (options?.signal?.aborted) {
    throw new Error('aborted');
  }
  const binary = options?.binaryPath ?? (await discoverLocalOpenCodeBinary());
  if (!binary) {
    throw new Error('OpenCode CLI binary not found');
  }
  const safePrompt =
    prompt.length > MAX_CLI_PROMPT_CHARS ? prompt.slice(0, MAX_CLI_PROMPT_CHARS) : prompt;
  const cwd = options?.cwd ?? os.tmpdir();
  const totalTimeoutMs = options?.timeoutMs ?? 50_000;
  const startedAt = Date.now();

  const tryResult = (res: { code: number | null; stdout: string; stderr: string; timedOut: boolean }): {
    text?: string;
    error: Error;
  } => {
    if (res.stdout.trim()) {
      try {
        const text = parseOpenCodeCliJsonOutput(res.stdout);
        return { text, error: new Error('') };
      } catch (err) {
        if (res.timedOut) {
          return { error: new Error(`OpenCode CLI timed out after ${totalTimeoutMs}ms`) };
        }
        return { error: err instanceof Error ? err : new Error(String(err)) };
      }
    }
    if (res.timedOut) {
      return { error: new Error(`OpenCode CLI timed out after ${totalTimeoutMs}ms`) };
    }
    const detail = res.stderr.trim() || `exit code ${res.code ?? 'unknown'}`;
    return { error: new Error(`OpenCode CLI failed (${detail})`) };
  };

  const first = await execOpenCodeCliOnce(
    binary,
    ['run', '--format', 'json', safePrompt],
    cwd,
    totalTimeoutMs,
    options?.signal,
  );
  const firstParsed = tryResult(first);
  if (firstParsed.text !== undefined) {
    return firstParsed.text;
  }

  const elapsed = Date.now() - startedAt;
  const remaining = totalTimeoutMs - elapsed;
  if (
    !options?.signal?.aborted &&
    !first.timedOut &&
    remaining > 15_000 &&
    !/Failed to execute statement|SQLITE_BUSY/i.test(firstParsed.error.message)
  ) {
    const second = await execOpenCodeCliOnce(
      binary,
      ['run', '--standalone', '--format', 'json', safePrompt],
      cwd,
      remaining,
      options?.signal,
    );
    const secondParsed = tryResult(second);
    if (secondParsed.text !== undefined) {
      return secondParsed.text;
    }
    throw secondParsed.error;
  }

  throw firstParsed.error;
}

/**
 * Resolves the reachable local OpenCode HTTP base URL: checks the configured URL first,
 * then inspects running local `opencode serve` processes if needed.
 */
export async function discoverLocalOpenCodeUrl(
  configuredUrl: string,
  options: { fetchFn?: FetchLike; allowProcessScan?: boolean } = {},
): Promise<string> {
  const normalized = (configuredUrl || 'http://127.0.0.1:4096').trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return normalized;
  }
  if (!isLoopbackHost(parsed.hostname)) {
    return normalized;
  }

  const fetchFn = options.fetchFn ?? fetch;
  if (await probeOpenCodeSession(normalized, fetchFn, 700, true)) {
    return normalized;
  }
  if (options.allowProcessScan === false) {
    return normalized;
  }

  if (cachedDiscovery && Date.now() - cachedDiscovery.discoveredAt < CACHE_TTL_MS) {
    if (await probeOpenCodeSession(cachedDiscovery.url, fetchFn, 700)) {
      return cachedDiscovery.url;
    }
    cachedDiscovery = undefined;
  }

  const ports = parseOpenCodeServePorts(await listOpenCodeCommandLines());
  for (const port of ports) {
    const candidate = `http://127.0.0.1:${port}`;
    if (candidate === normalized) continue;
    if (await probeOpenCodeSession(candidate, fetchFn, 800)) {
      cachedDiscovery = { url: candidate, discoveredAt: Date.now() };
      return candidate;
    }
  }

  return normalized;
}
