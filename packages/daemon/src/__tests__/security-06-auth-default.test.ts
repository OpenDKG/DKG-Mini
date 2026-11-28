// SPDX-License-Identifier: GPL-3.0-or-later
// #6: no authentication by default, non-loopback bind without a token.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { DEVICE_TOKEN_FILE, readConnectionFile } from '../device-auth.js';
import { startStdioBridge } from '../mcp/stdio.js';
import { createDaemonApp, type DaemonApp } from '../server.js';
import { rawRequest } from './helpers/raw-http.js';
import { rawWsConnect } from './helpers/raw-ws.js';
import { spawnDaemon, type SpawnedDaemon } from './helpers/spawn-daemon.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];
const daemons: SpawnedDaemon[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  for (const a of apps.splice(0)) await a.close().catch(() => undefined);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(prefix = 'dkgm-sec06-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

async function start(env: Record<string, string> = {}, dir = tmp(), uiDir: string | null = null) {
  const config = loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0', ...env });
  const app = createDaemonApp({ config, dataDir: dir, startSchedulers: false, uiDir });
  apps.push(app);
  const { port } = await app.listen();
  return { app, port, dir, base: `http://127.0.0.1:${port}` };
}

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

describe('#6 authentication by default', () => {
  it('with zero config every API route, /mcp and /ws require the per-install token', async () => {
    const { app, port, base } = await start();

    for (const p of ['/api/settings', '/api/auth/key/recovery-phrase', '/api/items', '/api/contacts']) {
      expect((await fetch(`${base}${p}`)).status, p).toBe(401);
      expect((await fetch(`${base}${p}`, { headers: bearer('wrong-token') })).status, p).toBe(401);
    }
    const mcp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(mcp.status).toBe(401);
    // The reviewer's drive-by write, now also without a foreign Origin: still refused.
    const write = await fetch(`${base}/api/clipboard/history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'x' }),
    });
    expect(write.status).toBe(401);
    expect(app.store.listClipboardHistory()).toHaveLength(0);

    const ws = await rawWsConnect({ port });
    expect(ws.statusLine).toMatch(/^HTTP\/1\.1 401/);
    ws.close();

    expect((await fetch(`${base}/api/settings`, { headers: bearer(app.authToken) })).status).toBe(200);
    const wsOk = await rawWsConnect({ port, headers: bearer(app.authToken) });
    expect(wsOk.statusLine).toMatch(/^HTTP\/1\.1 101/);
    wsOk.close();
  });

  it('unauthenticated /api/health is a liveness probe without version, host or port', async () => {
    const { app, base } = await start();
    const anon = await (await fetch(`${base}/api/health`)).json();
    expect(anon).toEqual({ ok: true, service: '@dkg-mini/daemon', authRequired: true });
    const full = (await (await fetch(`${base}/api/health`, { headers: bearer(app.authToken) })).json()) as Record<
      string,
      unknown
    >;
    expect(full.version).toBeTypeOf('string');
    expect(full.principal).toBe('install');
  });

  it('creates the install token once, 0600, and reuses it after a restart', async () => {
    const dir = tmp();
    const first = await start({}, dir);
    const file = path.join(dir, DEVICE_TOKEN_FILE);
    expect(fs.readFileSync(file, 'utf8').trim()).toBe(first.app.authToken);
    expect(first.app.authToken.length).toBeGreaterThanOrEqual(32);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    await first.app.close();
    apps.splice(apps.indexOf(first.app), 1);

    const second = await start({}, dir);
    expect(second.app.authToken).toBe(first.app.authToken);

    const explicit = await start({ DEVICE_BEARER_TOKEN: 'explicit-token-for-this-test-0123456789' });
    expect(explicit.app.authToken).toBe('explicit-token-for-this-test-0123456789');
  });

  it('refuses a non-loopback bind unless an explicit strong DEVICE_BEARER_TOKEN is set', async () => {
    const dir = tmp();
    const config = loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0', DAEMON_HOST: '0.0.0.0' });
    const app = createDaemonApp({ config, dataDir: dir, startSchedulers: false, uiDir: null });
    apps.push(app);
    await expect(app.listen()).rejects.toThrow(/Refusing to listen on non-loopback/);
    expect(app.server.listening).toBe(false);

    const weak = loadConfig({
      DKG_MINI_DATA_DIR: tmp(),
      DAEMON_PORT: '0',
      DAEMON_HOST: '0.0.0.0',
      DEVICE_BEARER_TOKEN: 'short',
    });
    const weakApp = createDaemonApp({ config: weak, startSchedulers: false, uiDir: null });
    apps.push(weakApp);
    await expect(weakApp.listen()).rejects.toThrow(/at least 32 characters/);

    // Length alone is not enough (review note on #198): 32 x "a" and short repeats are refused.
    for (const lowEntropy of ['a'.repeat(32), 'abcd'.repeat(10), '01'.repeat(40)]) {
      const lowApp = createDaemonApp({
        config: loadConfig({ DKG_MINI_DATA_DIR: tmp(), DAEMON_PORT: '0', DAEMON_HOST: '0.0.0.0', DEVICE_BEARER_TOKEN: lowEntropy }),
        startSchedulers: false,
        uiDir: null,
      });
      apps.push(lowApp);
      await expect(lowApp.listen(), lowEntropy).rejects.toThrow(/random-looking/);
    }

    const strong = loadConfig({
      DKG_MINI_DATA_DIR: tmp(),
      DAEMON_PORT: '0',
      DAEMON_HOST: '0.0.0.0',
      DEVICE_BEARER_TOKEN: 'a-strong-explicit-operator-token-0123456789',
    });
    const strongApp = createDaemonApp({ config: strong, startSchedulers: false, uiDir: null });
    apps.push(strongApp);
    const addr = await strongApp.listen();
    expect(addr.port).toBeGreaterThan(0);
    const anon = await fetch(`http://127.0.0.1:${addr.port}/api/settings`);
    expect(anon.status).toBe(401);
  });

  it('pairs a PWA with a one-time code, trusts its Origin and Host, and revokes it', async () => {
    const { app, port, base } = await start();
    const owner = bearer(app.authToken);
    const pwaOrigin = 'https://box.example.ts.net';
    const pwaHost = 'box.example.ts.net';

    // Before pairing the tunnel Host and Origin are foreign.
    expect((await rawRequest({ port, path: '/api/settings', headers: { Host: pwaHost } })).status).toBe(403);

    // Only the owner (install token) can create a code.
    expect((await fetch(`${base}/api/pairing/start`, { method: 'POST' })).status).toBe(401);
    const startRes = await fetch(`${base}/api/pairing/start`, { method: 'POST', headers: owner });
    expect(startRes.status).toBe(201);
    const { code } = (await startRes.json()) as { code: string };
    expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);

    const complete = (c: string) =>
      rawRequest({
        port,
        method: 'POST',
        path: '/api/pairing/complete',
        headers: { Host: pwaHost, Origin: pwaOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: c, deviceName: 'Test phone' }),
      });

    // Preflight for the completion step works from the not-yet-trusted origin.
    const pre = await rawRequest({
      port,
      method: 'OPTIONS',
      path: '/api/pairing/complete',
      headers: { Host: pwaHost, Origin: pwaOrigin, 'Access-Control-Request-Method': 'POST' },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe(pwaOrigin);

    const wrong = await complete('AAAAA-AAAAA');
    expect(wrong.status).toBe(401);

    const ok = await complete(code.toLowerCase().replace('-', ''));
    expect(ok.status).toBe(201);
    const paired = JSON.parse(ok.body) as { token: string; device: { id: string; origin: string; host: string } };
    expect(paired.device).toMatchObject({ origin: pwaOrigin, host: pwaHost });
    expect(JSON.stringify(app.deviceAuth.listDevices())).not.toContain(paired.token);

    // Single use.
    expect((await complete(code)).status).toBe(401);

    // The device token works from the tunnel Host and Origin; CORS echoes that origin.
    const asDevice = await rawRequest({
      port,
      path: '/api/settings',
      headers: { Host: pwaHost, Origin: pwaOrigin, ...bearer(paired.token) },
    });
    expect(asDevice.status).toBe(200);
    expect(asDevice.headers['access-control-allow-origin']).toBe(pwaOrigin);

    // A device cannot mint more devices.
    expect(
      (await fetch(`${base}/api/pairing/start`, { method: 'POST', headers: bearer(paired.token) })).status,
    ).toBe(403);

    // Revoke: the token and the trusted Host/Origin go away.
    const revoke = await fetch(`${base}/api/pairing/devices/${paired.device.id}`, {
      method: 'DELETE',
      headers: owner,
    });
    expect(revoke.status).toBe(200);
    expect((await fetch(`${base}/api/settings`, { headers: bearer(paired.token) })).status).toBe(401);
    expect(
      (await rawRequest({ port, path: '/api/settings', headers: { Host: pwaHost, ...owner } })).status,
    ).toBe(403);
  });

  it('burns a pairing code after five wrong guesses', async () => {
    const { app, base } = await start();
    const { code } = (await (
      await fetch(`${base}/api/pairing/start`, { method: 'POST', headers: bearer(app.authToken) })
    ).json()) as { code: string };
    const attempt = (c: string) =>
      fetch(`${base}/api/pairing/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: c }),
      });
    for (let i = 0; i < 5; i++) expect((await attempt('ZZZZZ-ZZZZZ')).status).toBe(401);
    expect((await attempt(code)).status).toBe(401);
  });

  it('serves the built UI without a token, but never files outside it', async () => {
    const uiDir = tmp('dkgm-ui-');
    fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><title>ui</title>');
    fs.mkdirSync(path.join(uiDir, 'assets'));
    fs.writeFileSync(path.join(uiDir, 'assets', 'app.js'), 'console.log(1)');
    const dataDir = tmp();
    fs.writeFileSync(path.join(path.dirname(uiDir), 'secret.txt'), 'nope');
    const { base, port } = await start({}, dataDir, uiDir);

    const index = await fetch(`${base}/`);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain('<title>ui</title>');
    expect(index.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await fetch(`${base}/assets/app.js`)).headers.get('content-type')).toContain('javascript');
    // SPA route falls back to index.html; a missing asset does not.
    expect((await fetch(`${base}/settings/devices`)).status).toBe(200);
    expect((await fetch(`${base}/assets/missing.js`)).status).not.toBe(200);

    for (const p of ['/..%2fsecret.txt', '/%2e%2e/secret.txt', '/../secret.txt', '/.hidden']) {
      const res = await rawRequest({ port, path: p });
      expect(res.body, p).not.toContain('nope');
    }
    // API paths are never treated as static files.
    expect((await fetch(`${base}/api/settings`)).status).toBe(401);
    fs.rmSync(path.join(path.dirname(uiDir), 'secret.txt'), { force: true });
  });

  it('writes a 0600 connection file after listen and removes it on clean shutdown', async () => {
    const cwd = tmp('dkgm-sec06-run-');
    const home = tmp('dkgm-sec06-home-');
    const dataDir = path.join(cwd, 'data');
    const connectionFile = path.join(cwd, 'connection.json');
    const isWin = process.platform === 'win32';
    const exitPreload = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      '..',
      'src-tauri',
      'sidecar',
      'exit-with-parent.cjs',
    );
    const d = spawnDaemon({
      cwd,
      home,
      ...(isWin ? { nodeArgs: ['--require', exitPreload], pipeStdin: true } : {}),
      env: {
        DAEMON_PORT: '0',
        DKG_MINI_DATA_DIR: dataDir,
        DKG_MINI_CONNECTION_FILE: connectionFile,
        DKG_MINI_UI_DIR: 'off',
        ...(isWin ? { DKG_MINI_EXIT_WITH_PARENT: '1' } : {}),
      },
    });
    daemons.push(d);
    const base = await d.ready;
    // The file appears right after the listening line.
    for (let i = 0; i < 50 && !fs.existsSync(connectionFile); i++) await new Promise((r) => setTimeout(r, 50));
    const c = readConnectionFile(connectionFile)!;
    expect(c.url).toBe(base);
    expect(c.pid).toBe(d.child.pid);
    expect(c.token).toBe(fs.readFileSync(path.join(dataDir, DEVICE_TOKEN_FILE), 'utf8').trim());
    if (process.platform !== 'win32') expect(fs.statSync(connectionFile).mode & 0o777).toBe(0o600);
    expect(d.output()).not.toContain(c.token);
    expect((await fetch(`${base}/api/settings`, { headers: bearer(c.token) })).status).toBe(200);

    if (isWin) {
      d.child.stdin?.end();
    } else {
      d.child.kill('SIGTERM');
    }
    expect(await d.exited).toBe(0);
    expect(fs.existsSync(connectionFile)).toBe(false);
  }, 30_000);

  it('HTTP MCP harness snippets carry the install token for the owner and a placeholder for devices', async () => {
    const dir = tmp();
    const app = createDaemonApp({
      config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
      dataDir: dir,
      startSchedulers: false,
      uiDir: null,
      fetchFn: (async () => new Response('', { status: 503 })) as never,
    });
    apps.push(app);
    const { port } = await app.listen();
    const base = `http://127.0.0.1:${port}`;
    type Report = { harnesses: Array<{ id: string; mcpSnippet: string }> };
    const ownerReport = (await (await fetch(`${base}/api/harnesses`, { headers: bearer(app.authToken) })).json()) as Report;
    const opencode = ownerReport.harnesses.find((h) => h.id === 'opencode')!;
    expect(opencode.mcpSnippet).toContain(`Bearer ${app.authToken}`);

    const { code } = app.deviceAuth.startPairing();
    const { token } = app.deviceAuth.completePairing({ code });
    const deviceReport = (await (await fetch(`${base}/api/harnesses`, { headers: bearer(token) })).json()) as Report;
    const text = JSON.stringify(deviceReport);
    expect(text).not.toContain(app.authToken);
    expect(text).toContain('<DKG Mini token');
  });

  it('the MCP stdio bridge uses the connection token only for the daemon that wrote it', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const run = async (opts: Parameters<typeof startStdioBridge>[0]) => {
      const stdin = new PassThrough();
      const bridge = startStdioBridge({ ...opts, stdin, stdout: new PassThrough(), stderr: new PassThrough(), fetchFn });
      stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      await new Promise((r) => setTimeout(r, 30));
      bridge.stop();
    };
    const connection = { url: 'http://127.0.0.1:44811', token: 'conn-token', pid: 1, updatedAt: '' };
    await run({ connection });
    await run({ connection, daemonUrl: 'http://elsewhere.example:43110' });
    await run({ connection, daemonUrl: 'http://localhost:44811' });
    expect(seen[0]).toEqual({ url: 'http://127.0.0.1:44811/mcp', auth: 'Bearer conn-token' });
    expect(seen[1]).toEqual({ url: 'http://elsewhere.example:43110/mcp', auth: null });
    expect(seen[2]).toEqual({ url: 'http://localhost:44811/mcp', auth: 'Bearer conn-token' });
  });
});
