// SPDX-License-Identifier: GPL-3.0-or-later
// #5: /ws accepted any Origin, so any page could subscribe to the live stream
// (clipboard text, item bodies). Mirrors the Stage 1 ws-sniff.mjs reproduction.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { createDaemonApp, type DaemonApp } from '../server.js';
import { rawWsConnect } from './helpers/raw-ws.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec05-'));
  dirs.push(dir);
  const app = createDaemonApp({
    config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
    dataDir: dir,
    startSchedulers: false,
  });
  apps.push(app);
  const { port } = await app.listen();
  return { app, port };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('#5 WebSocket Origin and Host checks', () => {
  it('refuses a foreign Origin, a null Origin and a rebinding Host before the handshake', async () => {
    const { app, port } = await start();
    const evil = await rawWsConnect({ port, headers: { Origin: 'https://evil.example' } });
    const nul = await rawWsConnect({ port, headers: { Origin: 'null' } });
    const rebind = await rawWsConnect({ port, headers: { Host: `rebind.evil.example:${port}` } });
    expect(evil.statusLine).toMatch(/^HTTP\/1\.1 403/);
    expect(nul.statusLine).toMatch(/^HTTP\/1\.1 403/);
    expect(rebind.statusLine).toMatch(/^HTTP\/1\.1 403/);

    // The victim copies something; the refused sockets must not receive it.
    app.wsHub.broadcast({
      type: 'clipboard_updated',
      entry: { id: 'c1', text: 'victim copied: secret', source: 'test', createdAt: new Date().toISOString() },
    } as never);
    await sleep(100);
    expect(evil.events).toHaveLength(0);
    expect(app.wsHub.clientCount).toBe(0);
    evil.close();
    nul.close();
    rebind.close();
  });

  it('still upgrades for the app origin (before auth is checked)', async () => {
    const { port } = await start();
    const ok = await rawWsConnect({ port, headers: { Origin: 'tauri://localhost' } });
    // 101 before #6 (no token by default); 401 once a token is required. Never 403.
    expect(ok.statusLine).not.toMatch(/ 403 /);
    ok.close();
  });
});
