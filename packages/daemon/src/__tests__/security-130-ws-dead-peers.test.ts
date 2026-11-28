// SPDX-License-Identifier: GPL-3.0-or-later
// #130: a WebSocket client that went away without a close frame kept its socket (and file
// descriptor) open on the daemon forever. Peers that half-close are destroyed at once; peers
// that vanish silently are found by the heartbeat; the hub's timer stops when idle.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { createDaemonApp, type DaemonApp } from '../server.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function start(pingIntervalMs: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec130-'));
  dirs.push(dir);
  const app = createDaemonApp({
    config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
    dataDir: dir,
    startSchedulers: false,
    uiDir: null,
    wsHub: { pingIntervalMs },
  });
  apps.push(app);
  const { port } = await app.listen();
  return { app, port };
}

const openFds = () => (process.platform === 'linux' ? fs.readdirSync('/proc/self/fd').length : 0);

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

function upgradeRequest(port: number, token: string): string {
  return [
    'GET /ws HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    `Authorization: Bearer ${token}`,
    '',
    '',
  ].join('\r\n');
}

describe('#130 dead WebSocket peers do not leak sockets', () => {
  it('40 clients in a process that is killed (no close frame): sockets and descriptors return to baseline', async () => {
    const { app, port } = await start(30_000);
    const baseFds = openFds();
    const script = `
      const net = require('node:net');
      const req = ${JSON.stringify(upgradeRequest(port, app.authToken))};
      for (let i = 0; i < 40; i++) { const s = net.connect(${port}, '127.0.0.1', () => s.write(req)); s.on('error', () => {}); }
      setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore', windowsHide: true });
    try {
      expect(await waitFor(() => app.wsHub.clientCount === 40, 10_000)).toBe(true);
      child.kill('SIGKILL');
      expect(await waitFor(() => app.wsHub.clientCount === 0, 5_000)).toBe(true);
      if (process.platform === 'linux') {
        expect(await waitFor(() => openFds() <= baseFds + 2, 5_000), `fds ${openFds()} vs ${baseFds}`).toBe(true);
      }
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  it('a peer that stays connected but never answers is dropped by the heartbeat; the timer stops when idle', async () => {
    const { app, port } = await start(150);
    const sockets: net.Socket[] = [];
    let closed = 0;
    for (let i = 0; i < 5; i++) {
      const s = net.connect(port, '127.0.0.1', () => s.write(upgradeRequest(port, app.authToken)));
      s.on('close', () => closed++);
      s.on('error', () => {});
      s.on('data', () => {}); // reads, but never sends a pong: like a peer whose network vanished
      sockets.push(s);
    }
    expect(await waitFor(() => app.wsHub.clientCount === 5, 5_000)).toBe(true);
    expect(await waitFor(() => app.wsHub.clientCount === 0, 3_000)).toBe(true);
    expect(await waitFor(() => closed === 5, 3_000)).toBe(true);
    expect((app.wsHub as unknown as { heartbeat: unknown }).heartbeat).toBeNull();
  });

  it('a peer that answers pings stays connected', async () => {
    const { app, port } = await start(100);
    const s = net.connect(port, '127.0.0.1', () => s.write(upgradeRequest(port, app.authToken)));
    s.on('error', () => {});
    s.on('data', (d: Buffer) => {
      // Answer every ping (0x89) with a masked pong (0x8A), as browsers do.
      for (let i = 0; i < d.length - 1; i++) {
        if (d[i] === 0x89 && d[i + 1] === 0x00) s.write(Buffer.from([0x8a, 0x80, 1, 2, 3, 4]));
      }
    });
    expect(await waitFor(() => app.wsHub.clientCount === 1, 5_000)).toBe(true);
    await new Promise((r) => setTimeout(r, 700));
    expect(app.wsHub.clientCount).toBe(1);
    s.destroy();
    expect(await waitFor(() => app.wsHub.clientCount === 0, 3_000)).toBe(true);
  });

  it('a client that stops reading is dropped once its unsent data passes the cap (stalled reader, #24)', async () => {
    const { app, port } = await start(30_000);
    const s = net.connect(port, '127.0.0.1', () => s.write(upgradeRequest(port, app.authToken)));
    let closed = false;
    s.on('close', () => (closed = true));
    s.on('error', () => {});
    expect(await waitFor(() => app.wsHub.clientCount === 1, 5_000)).toBe(true);
    s.pause(); // never read again
    const big = 'x'.repeat(256 * 1024);
    for (let i = 0; i < 80 && app.wsHub.clientCount > 0; i++) {
      app.wsHub.broadcast({ type: 'peek_notification', id: `p${i}`, mode: 'note', title: 't', body: big, timestamp: new Date().toISOString() } as never);
      await new Promise((r) => setImmediate(r));
    }
    expect(app.wsHub.clientCount).toBe(0);
    // The daemon destroyed its end; once the client reads again it sees the connection closed.
    s.resume();
    expect(await waitFor(() => closed, 3_000)).toBe(true);
  });
});

