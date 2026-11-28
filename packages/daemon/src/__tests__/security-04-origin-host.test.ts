// SPDX-License-Identifier: GPL-3.0-or-later
// #4: reflected CORS, no Origin/Host check, text/plain parsed as JSON.
// Turns the Stage 1 reviewer's curl reproduction into assertions.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { createDaemonApp, type DaemonApp } from '../server.js';
import { rawRequest } from './helpers/raw-http.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function start(env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec04-'));
  dirs.push(dir);
  const config = loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0', ...env });
  const app = createDaemonApp({ config, dataDir: dir, startSchedulers: false });
  apps.push(app);
  const { port } = await app.listen();
  return { app, port };
}

const EVIL = 'https://evil.example';

describe('#4 Host and Origin allowlists', () => {
  it('refuses a foreign Origin with 403 and never reflects it (recovery phrase, settings, preflight)', async () => {
    const { port } = await start();

    for (const p of ['/api/auth/key/recovery-phrase', '/api/settings', '/api/items', '/api/health']) {
      const res = await rawRequest({ port, path: p, headers: { Origin: EVIL } });
      expect(res.status, p).toBe(403);
      expect(res.headers['access-control-allow-origin'], p).toBeUndefined();
      expect(res.body).not.toContain('recoveryPhrase');
    }

    const preflight = await rawRequest({
      port,
      method: 'OPTIONS',
      path: '/api/settings',
      headers: { Origin: EVIL, 'Access-Control-Request-Method': 'PUT' },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();

    const nullOrigin = await rawRequest({ port, path: '/api/settings', headers: { Origin: 'null' } });
    expect(nullOrigin.status).toBe(403);
  });

  it('refuses a DNS-rebinding Host and a cross-site request that hides its Origin', async () => {
    const { port } = await start();
    const rebind = await rawRequest({
      port,
      path: '/api/settings',
      headers: { Host: `rebind.evil.example:${port}` },
    });
    expect(rebind.status).toBe(403);

    const noHost = await rawRequest({ port, path: '/api/settings', headers: { Host: '' } });
    expect(noHost.status).toBe(403);

    const hidden = await rawRequest({
      port,
      path: '/api/settings',
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(hidden.status).toBe(403);
  });

  it('never parses a text/plain or form body as JSON (no preflight-free writes)', async () => {
    const { app, port } = await start();
    // Authenticated where a token exists (#6), so this checks the body rule, not auth.
    const token = (app as { authToken?: string }).authToken;
    const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const res = await rawRequest({
        port,
        method: 'POST',
        path: '/api/clipboard/history',
        headers: { ...auth, 'Content-Type': ct },
        body: '{"text":"x"}',
      });
      expect(res.status, ct).toBe(415);
    }
    const noType = await rawRequest({
      port,
      method: 'POST',
      path: '/api/clipboard/history',
      headers: auth,
      body: '{"text":"x"}',
    });
    expect(noType.status).toBe(415);
    expect(app.store.listClipboardHistory()).toHaveLength(0);
  });

  it('accepts the app front ends and configured extras, echoing only that exact Origin', async () => {
    const { port } = await start({
      DAEMON_ALLOWED_ORIGINS: 'https://pwa.example.ts.net',
      DAEMON_ALLOWED_HOSTS: 'box.example.ts.net',
    });
    for (const origin of [
      'tauri://localhost',
      'http://tauri.localhost',
      'https://tauri.localhost',
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'https://pwa.example.ts.net',
    ]) {
      const res = await rawRequest({ port, path: '/api/settings', headers: { Origin: origin } });
      expect(res.status, origin).not.toBe(403);
      expect(res.headers['access-control-allow-origin'], origin).toBe(origin);
      expect(res.headers.vary).toContain('Origin');
      const pre = await rawRequest({
        port,
        method: 'OPTIONS',
        path: '/api/settings',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT' },
      });
      expect(pre.status, origin).toBe(204);
      expect(pre.headers['access-control-allow-origin']).toBe(origin);
    }
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'box.example.ts.net']) {
      const res = await rawRequest({ port, path: '/api/settings', headers: { Host: host } });
      expect(res.status, host).not.toBe(403);
    }
    const otherLocal = await rawRequest({
      port,
      path: '/api/settings',
      headers: { Origin: 'http://localhost:3000' },
    });
    expect(otherLocal.status).toBe(403);
  });
});
