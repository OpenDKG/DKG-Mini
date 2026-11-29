// SPDX-License-Identifier: GPL-3.0-or-later
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FetchLike } from './parser.js';

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 30_000;

let cachedDiscovery: { url: string; discoveredAt: number } | undefined;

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
        { timeout: 1500, windowsHide: true },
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
