// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// -----------------------------------------------------------------------------
// Desktop (Tauri) daemon connection behaviour.
//
// * A stale, tokenless loopback URL saved by an older build must not shadow the
//   shell-provided connection: the shell wins and the stale entry is removed.
// * A custom remote URL + token (PWA / remote daemon) must never touch the shell.
// * A 401 from a shell-managed connection must trigger exactly one re-resolve of
//   the shell connection and a retry with the fresh token.
// -----------------------------------------------------------------------------

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/api/event', () => ({ listen: listenMock }));

const DAEMON_URL_KEY = 'dkg-mini-daemon-url';
const BEARER_TOKEN_KEY = 'dkg-mini-bearer-token';
const SHELL_URL = 'http://127.0.0.1:45678';
const SHELL_TOKEN = 'shell-token-123';
const FRESH_TOKEN = 'fresh-token-456';

interface ShellConnectionPayload {
  url: string;
  token: string;
}

interface FakeResponse {
  ok: boolean;
  status: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
}

type ApiModule = typeof import('../lib/api');

let api: ApiModule;

const originalLocationDescriptor = Object.getOwnPropertyDescriptor(window, 'location');
const originalLocation = window.location;

/** Replace `window.location` with the minimum surface the api module reads. */
function setLocation(protocol: string, hostname: string): void {
  Object.defineProperty(window, 'location', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: { protocol, hostname } as unknown as Location,
  });
}

function restoreLocation(): void {
  if (originalLocationDescriptor) {
    try {
      Object.defineProperty(window, 'location', originalLocationDescriptor);
      return;
    } catch {
      // Fall through to the plain value restore below.
    }
  }
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: originalLocation,
  });
}

/** Desktop app webview: Tauri runtime + the `tauri.localhost` origin. */
function enableTauriOrigin(): void {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  setLocation('http:', 'tauri.localhost');
}

/** Plain browser origin: no Tauri runtime at all. */
function disableTauriOrigin(): void {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  setLocation('http:', 'localhost');
}

function clearStoredConfig(): void {
  window.localStorage.removeItem(DAEMON_URL_KEY);
  window.localStorage.removeItem(BEARER_TOKEN_KEY);
}

function createFetchMock(responses: FakeResponse[]) {
  let calls = 0;
  return vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit): Promise<FakeResponse> => {
      const response = responses[Math.min(calls, responses.length - 1)];
      calls += 1;
      return response as FakeResponse;
    },
  );
}

function fetchCall(
  fetchMock: ReturnType<typeof createFetchMock>,
  index: number,
): { url: string; init: RequestInit | undefined } {
  const call = fetchMock.mock.calls[index] as
    | [RequestInfo | URL, RequestInit | undefined]
    | undefined;
  return { url: String(call?.[0] ?? ''), init: call?.[1] };
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  if (!init?.headers) return null;
  return new Headers(init.headers).get(name);
}

beforeEach(async () => {
  vi.resetModules();
  clearStoredConfig();

  invokeMock.mockReset();
  invokeMock.mockResolvedValue({ url: SHELL_URL, token: SHELL_TOKEN } as ShellConnectionPayload);

  listenMock.mockReset();
  listenMock.mockResolvedValue(() => {});

  api = await import('../lib/api');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  restoreLocation();
  clearStoredConfig();
});

describe('daemon connection in the Tauri app', () => {
  it('self-heals a stale loopback URL by using the shell connection', async () => {
    enableTauriOrigin();
    window.localStorage.setItem(DAEMON_URL_KEY, 'http://127.0.0.1:43110');

    const fetchMock = createFetchMock([
      { ok: true, status: 200, json: async () => ({ items: [] }) },
    ]);
    vi.stubGlobal('fetch', fetchMock);

    await api.apiFetch('/api/items');

    expect(invokeMock).toHaveBeenCalledWith('daemon_connection');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const { url, init } = fetchCall(fetchMock, 0);
    expect(url).toBe(`${SHELL_URL}/api/items`);
    expect(headerOf(init, 'Authorization')).toBe(`Bearer ${SHELL_TOKEN}`);

    // The stale, tokenless loopback entry must not survive the successful resolve.
    expect(window.localStorage.getItem(DAEMON_URL_KEY)).toBeNull();
  });

  it('clears a tokenless loopback URL when configuring the daemon in the desktop app', async () => {
    enableTauriOrigin();
    window.localStorage.setItem(DAEMON_URL_KEY, 'http://127.0.0.1:43110');
    window.localStorage.setItem(BEARER_TOKEN_KEY, 'stale-token');

    api.setConfiguredDaemonConfig('http://127.0.0.1:43110', '');

    expect(window.localStorage.getItem(DAEMON_URL_KEY)).toBeNull();
    expect(window.localStorage.getItem(BEARER_TOKEN_KEY)).toBeNull();
  });

  it('uses a custom remote URL and token without asking the shell', async () => {
    enableTauriOrigin();
    window.localStorage.setItem(DAEMON_URL_KEY, 'https://remote.example.com');
    window.localStorage.setItem(BEARER_TOKEN_KEY, 'custom-token-xyz');

    const fetchMock = createFetchMock([
      { ok: true, status: 200, json: async () => ({ items: [] }) },
    ]);
    vi.stubGlobal('fetch', fetchMock);

    await api.apiFetch('/api/items');

    expect(invokeMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const { url, init } = fetchCall(fetchMock, 0);
    expect(url).toBe('https://remote.example.com/api/items');
    expect(headerOf(init, 'Authorization')).toBe('Bearer custom-token-xyz');
  });

  it('retries once with a fresh shell token after a 401', async () => {
    enableTauriOrigin();

    invokeMock.mockReset();
    invokeMock
      .mockResolvedValueOnce({ url: SHELL_URL, token: SHELL_TOKEN } as ShellConnectionPayload)
      .mockResolvedValueOnce({ url: SHELL_URL, token: FRESH_TOKEN } as ShellConnectionPayload);

    const fetchMock = createFetchMock([
      { ok: false, status: 401 },
      { ok: true, status: 200, json: async () => ({ ok: true }) },
    ]);
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.apiFetch('/api/health')).resolves.toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const first = fetchCall(fetchMock, 0);
    expect(headerOf(first.init, 'Authorization')).toBe(`Bearer ${SHELL_TOKEN}`);

    const retry = fetchCall(fetchMock, 1);
    expect(retry.url).toBe(`${SHELL_URL}/api/health`);
    expect(headerOf(retry.init, 'Authorization')).toBe(`Bearer ${FRESH_TOKEN}`);

    // One resolve for the first attempt, one after the 401 cleared the cache.
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });
});

describe('isLoopbackDaemonUrl', () => {
  it.each([
    'http://127.0.0.1:43110',
    'http://127.0.0.1',
    'http://localhOST:43110',
    'http://localhost',
    'http://[::1]:43110',
  ])('treats %s as a loopback daemon URL', (raw) => {
    expect(api.isLoopbackDaemonUrl(raw)).toBe(true);
  });

  it.each(['https://127.0.0.1', 'http://remote.example.com', 'not a url', '']) (
    'treats %s as a non-loopback daemon URL',
    (raw) => {
      expect(api.isLoopbackDaemonUrl(raw)).toBe(false);
    },
  );
});

describe('shouldUseShellConnection', () => {
  it('is true when no daemon URL was ever saved in the desktop app', () => {
    enableTauriOrigin();
    expect(api.shouldUseShellConnection(null, '')).toBe(true);
  });

  it('is true for a blank saved daemon URL in the desktop app', () => {
    enableTauriOrigin();
    expect(api.shouldUseShellConnection('   ', '')).toBe(true);
  });

  it('is true for a loopback URL without a token in the desktop app', () => {
    enableTauriOrigin();
    expect(api.shouldUseShellConnection('http://127.0.0.1:43110', '')).toBe(true);
  });

  it('is false for a loopback URL that carries an explicit token', () => {
    enableTauriOrigin();
    expect(api.shouldUseShellConnection('http://127.0.0.1:43110', 'device-token')).toBe(false);
  });

  it('is false for a remote URL without a token', () => {
    enableTauriOrigin();
    expect(api.shouldUseShellConnection('https://remote.example.com', '')).toBe(false);
  });

  it.each(['localhost', '127.0.0.1'])(
    'uses the shell connection on Tauri dev loopback origin http://%s',
    async (host) => {
      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
      setLocation('http:', host);

      expect(api.shouldUseShellConnection(null, '')).toBe(true);
      expect(api.getDefaultDaemonUrl()).toBe('http://127.0.0.1:43110');

      const fetchMock = createFetchMock([
        { ok: true, status: 200, json: async () => ({ items: [] }) },
      ]);
      vi.stubGlobal('fetch', fetchMock);

      await api.apiFetch('/api/items');

      expect(invokeMock).toHaveBeenCalledWith('daemon_connection');
      const { url, init } = fetchCall(fetchMock, 0);
      expect(url).toBe(`${SHELL_URL}/api/items`);
      expect(headerOf(init, 'Authorization')).toBe(`Bearer ${SHELL_TOKEN}`);
    },
  );

  it('is false outside the Tauri desktop app', () => {
    disableTauriOrigin();
    expect(api.shouldUseShellConnection(null, '')).toBe(false);
    expect(api.getDefaultDaemonUrl()).toBe('');
  });
});
