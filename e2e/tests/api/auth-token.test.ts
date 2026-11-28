// SPDX-License-Identifier: GPL-3.0-or-later
// Every /api route, /mcp and /ws refuse a missing or wrong device token.
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { startSingle, type SingleDaemon } from '../../src/harness/api-fixtures.js';
import { ROUTES } from '../../src/harness/routes.js';

let s: SingleDaemon;
beforeAll(async () => { s = await startSingle('token'); });
afterAll(async () => { await s?.close(); });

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

  row('api.auth.health-is-open', 'GET /api/health answers without a token', {}, async (r) => {
    const reply = await s.daemon.api('GET', '/api/health', undefined, { authorization: '' });
    await r.expect('200 with service and version', () => {
      expect(reply.status).toBe(200);
      expect(reply.data).toMatchObject({ ok: true, service: '@dkg-mini/daemon' });
      expect(reply.data.version).toMatch(/^\d+\.\d+\.\d+/);
    });
  });

  row('api.auth.websocket-needs-token', 'the WebSocket opens only with the right token', {}, async (r) => {
    const open = (query: string) => new Promise<boolean>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${s.daemon.port}/ws${query}`);
      socket.onopen = () => { socket.close(); resolve(true); };
      socket.onerror = () => resolve(false);
    });
    const got = [await open(''), await open('?token=wrong'), await open(`?token=${s.daemon.token}`)];
    await r.expect('only the right token', () => expect(got).toEqual([false, false, true]));
  });
});
