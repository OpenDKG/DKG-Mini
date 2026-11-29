// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, daemonApi } from '../lib/api';

/** #219: managed local DKG V10 node routes used by the Settings modal. */

const DAEMON_URL = 'http://127.0.0.1:43110';
const DAEMON_URL_KEY = 'dkg-mini-daemon-url';
const BEARER_TOKEN_KEY = 'dkg-mini-bearer-token';

interface ManagedNodeStatusFixture {
  state: string;
  phase?: string;
  percent?: number;
  pid?: number | null;
  lastError?: string | null;
}

type ManagedNodeApi = {
  getManagedDkgNodeStatus: () => Promise<ManagedNodeStatusFixture>;
  installManagedDkgNode: () => Promise<ManagedNodeStatusFixture>;
  startManagedDkgNode: () => Promise<ManagedNodeStatusFixture>;
  stopManagedDkgNode: () => Promise<ManagedNodeStatusFixture>;
};

const nodeApi = daemonApi as unknown as ManagedNodeApi;
const fetchMock = vi.fn();

function mockJsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/**
 * Pin `resolveDaemonConnection()` to a known absolute base so URLs are stable
 * and no Tauri shell handshake is attempted.
 */
function primeDaemonConnection(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  window.localStorage.clear();
  window.localStorage.setItem(DAEMON_URL_KEY, DAEMON_URL);
  window.localStorage.removeItem(BEARER_TOKEN_KEY);
}

function singleFetchCall(): { url: string; init: RequestInit | undefined } {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
  return { url, init };
}

beforeEach(() => {
  primeDaemonConnection();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.clear();
  }
});

describe('managed DKG node daemonApi routes (#219)', () => {
  it('exposes the four managed node methods', () => {
    expect(typeof nodeApi.getManagedDkgNodeStatus).toBe('function');
    expect(typeof nodeApi.installManagedDkgNode).toBe('function');
    expect(typeof nodeApi.startManagedDkgNode).toBe('function');
    expect(typeof nodeApi.stopManagedDkgNode).toBe('function');
  });

  it('getManagedDkgNodeStatus issues GET /api/dkg/node/status with no body', async () => {
    fetchMock.mockResolvedValueOnce(mockJsonResponse({ state: 'not_installed' }));

    const result = await nodeApi.getManagedDkgNodeStatus();

    const { url, init } = singleFetchCall();
    expect(url).toBe(`${DAEMON_URL}/api/dkg/node/status`);
    expect(init?.method).toBeUndefined();
    expect(init?.body).toBeUndefined();
    const headers = init?.headers as Headers;
    expect(headers.get('Content-Type')).toBeNull();
    expect(headers.get('Authorization')).toBeNull();
    expect(result).toEqual({ state: 'not_installed' });
  });

  const postCases = [
    {
      name: 'installManagedDkgNode',
      path: '/api/dkg/node/install',
      response: { state: 'installing', phase: 'download', percent: 12 },
    },
    {
      name: 'startManagedDkgNode',
      path: '/api/dkg/node/start',
      response: { state: 'starting', phase: 'spawn', percent: 60 },
    },
    {
      name: 'stopManagedDkgNode',
      path: '/api/dkg/node/stop',
      response: { state: 'stopped' },
    },
  ] as const;

  for (const { name, path, response } of postCases) {
    it(`${name} issues POST ${path} with an empty JSON body`, async () => {
      fetchMock.mockResolvedValueOnce(mockJsonResponse(response));

      const result = await nodeApi[name]();

      const { url, init } = singleFetchCall();
      expect(url).toBe(`${DAEMON_URL}${path}`);
      expect(init?.method).toBe('POST');
      expect(init?.body).toBe('{}');
      const headers = init?.headers as Headers;
      expect(headers.get('Content-Type')).toBe('application/json');
      expect(headers.get('Authorization')).toBeNull();
      expect(result).toEqual(response);
    });
  }

  it('surfaces daemon failures as ApiError on install', async () => {
    const errorBody = { error: 'install failed', code: 'DKG_NODE_INSTALL_FAILED' };
    fetchMock.mockResolvedValueOnce(mockJsonResponse(errorBody, 500));

    const err = await nodeApi.installManagedDkgNode().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 500,
      message: 'install failed',
      code: 'DKG_NODE_INSTALL_FAILED',
    });
  });
});
