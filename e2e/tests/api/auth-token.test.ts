// SPDX-License-Identifier: GPL-3.0-or-later
// Every /api route, /mcp and /ws refuse a missing or wrong device token.
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { startSingle, type SingleDaemon } from '../../src/harness/api-fixtures.js';
import { ROUTES } from '../../src/harness/routes.js';
import { Daemon, openSocket } from '../../src/harness/daemon.js';

let s: SingleDaemon;
beforeAll(async () => { s = await startSingle('token'); });
afterAll(async () => { await s?.close(); });

const opens = (url: string, headers: Record<string, string> = {}) => new Promise<boolean>((resolve) => {
  const socket = openSocket(url, headers);
  socket.onopen = () => { socket.close(); resolve(true); };
  socket.onerror = () => resolve(false);
});

describe('api: device token', () => {
  row('api.auth.every-route-needs-token', `all ${ROUTES.length} protected routes answer 401 without a token and with a wrong one`, {}, async (r) => {
    const open: string[] = [];
    for (const [method, path] of ROUTES) {
      for (const authorization of ['', 'Bearer wrong-token', `Basic ${s.daemon.token}`]) {
        const reply = await s.daemon.api(method, path, method === 'GET' || method === 'DELETE' ? undefined : {}, { authorization, connection: 'close' });
        if (reply.status !== 401) open.push(`${method} ${path} [${authorization.split(' ')[0] || 'none'}] -> ${reply.status}`);
      }
    }
    await r.expect('every one is 401', () => expect(open).toEqual([]));
  });

  row('api.auth.health-is-open', 'GET /api/health answers without a token; with the token it also gives the version', {}, async (r) => {
    const anonymous = await s.daemon.api('GET', '/api/health', undefined, { authorization: '' });
    const owner = await s.daemon.api('GET', '/api/health');
    await r.expect('liveness for anyone, version for the owner', () => {
      expect(anonymous.status).toBe(200);
      expect(anonymous.data).toMatchObject({ ok: true, service: '@dkg-mini/daemon' });
      expect(owner.data.version).toMatch(/^\d+\.\d+\.\d+/);
    });
  });

  row('api.auth.websocket-needs-token', 'the WebSocket opens only with the right token', {}, async (r) => {
    const url = `ws://127.0.0.1:${s.daemon.port}/ws`;
    const got = [
      await opens(url),
      await opens(url, { authorization: 'Bearer wrong-token' }),
      await opens(url, { authorization: `Bearer ${s.daemon.token}` }),
    ];
    await r.expect('only the right token', () => expect(got).toEqual([false, false, true]));
  });
});

describe('api: a new install with nothing configured', () => {
  /** No DEVICE_BEARER_TOKEN and no token sent, whatever the daemon created for itself. */
  const withFreshInstall = async (run: (daemon: Daemon) => Promise<void>) => {
    const daemon = await Daemon.start({ name: 'fresh-install', token: 'none' });
    try {
      await run(daemon);
    } finally {
      await daemon.dispose();
    }
  };
  const anonymous = { authorization: '' };

  row('api.auth.new-install-closed', 'without a token, a new install serves no data, no MCP and no WebSocket', {}, async (r) => {
    await withFreshInstall(async (daemon) => {
      const read = await daemon.api('GET', '/api/items', undefined, anonymous);
      const mcp = await daemon.api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, anonymous);
      const socket = await opens(`ws://127.0.0.1:${daemon.port}/ws`);
      await r.expect('all refused', () => expect([read.status, mcp.status, socket]).toEqual([401, 401, false]));
    });
  });

  row('api.auth.foreign-origin-refused', 'a request from another web page is refused, even with the token, and gets no CORS grant', {}, async (r) => {
    const res = await fetch(`${s.daemon.base}/api/items`, { headers: { origin: 'https://evil.example', authorization: `Bearer ${s.daemon.token}` } });
    await r.expect('403 and no CORS header', () =>
      expect([res.status, res.headers.get('access-control-allow-origin')]).toEqual([403, null]));
  });

  row('api.auth.websocket-foreign-origin-refused', 'a WebSocket opened by another web page is refused, even with the token', {}, async (r) => {
    const open = await opens(`ws://127.0.0.1:${s.daemon.port}/ws`, { authorization: `Bearer ${s.daemon.token}`, origin: 'https://evil.example' });
    await r.expect('refused', () => expect(open).toBe(false));
  });
});
