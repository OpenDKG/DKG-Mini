// SPDX-License-Identifier: GPL-3.0-or-later
// #24: token in the WebSocket URL, unmasked frames accepted, 10 MB frames, no client or
// buffer caps.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { DeviceAuth } from '../device-auth.js';
import { DaemonStore } from '../db.js';
import { createDaemonApp, type DaemonApp } from '../server.js';
import { WS_MAX_BUFFERED_BYTES, WS_MAX_CLIENTS, WsHub } from '../ws.js';
import { rawWsConnect } from './helpers/raw-ws.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec24-'));
  dirs.push(dir);
  const app = createDaemonApp({
    config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
    dataDir: dir,
    startSchedulers: false,
    uiDir: null,
  });
  apps.push(app);
  const { port } = await app.listen();
  return { app, port, base: `http://127.0.0.1:${port}` };
}

async function ticket(base: string, token: string): Promise<string> {
  const res = await fetch(`${base}/api/ws/ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { ticket: string }).ticket;
}

/** Open an authenticated raw socket and return it after the 101. */
async function openRaw(port: number, token: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () =>
      s.write(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n` +
          `Authorization: Bearer ${token}\r\n\r\n`,
      ),
    );
    sockets.push(s);
    s.once('data', (d) => (d.toString().startsWith('HTTP/1.1 101') ? resolve(s) : reject(new Error(d.toString()))));
    s.once('error', reject);
  });
}

const closed = (s: net.Socket) =>
  new Promise<boolean>((resolve) => {
    if (s.destroyed) return resolve(true);
    const t = setTimeout(() => resolve(false), 1000);
    s.once('close', () => {
      clearTimeout(t);
      resolve(true);
    });
  });

describe('#24 WebSocket hardening', () => {
  it('refuses the long-lived token in ?token= and accepts a one-time ticket instead', async () => {
    const { app, port, base } = await start();

    const viaQuery = await rawWsConnect({ port, path: `/ws?token=${encodeURIComponent(app.authToken)}` });
    expect(viaQuery.statusLine).toMatch(/^HTTP\/1\.1 401/);
    viaQuery.close();

    expect((await fetch(`${base}/api/ws/ticket`, { method: 'POST' })).status).toBe(401);
    const t = await ticket(base, app.authToken);
    expect(t).not.toContain(app.authToken);
    const ok = await rawWsConnect({ port, path: `/ws?ticket=${encodeURIComponent(t)}` });
    expect(ok.statusLine).toMatch(/^HTTP\/1\.1 101/);
    ok.close();

    const replay = await rawWsConnect({ port, path: `/ws?ticket=${encodeURIComponent(t)}` });
    expect(replay.statusLine).toMatch(/^HTTP\/1\.1 401/);
    replay.close();
  });

  it('tickets expire after 30 seconds and die with a revoked device', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec24-unit-'));
    dirs.push(dir);
    const store = new DaemonStore(dir);
    try {
      let now = 1_000_000;
      const auth = new DeviceAuth({ store, installToken: 'x'.repeat(43), now: () => now });
      const stale = auth.issueWsTicket({ kind: 'install' }).ticket;
      now += 30_001;
      expect(auth.redeemWsTicket(stale)).toBeNull();

      const { code } = auth.startPairing();
      const { device } = auth.completePairing({ code });
      const devTicket = auth.issueWsTicket({ kind: 'device', deviceId: device.id }).ticket;
      auth.revokeDevice(device.id);
      expect(auth.redeemWsTicket(devTicket)).toBeNull();
    } finally {
      store.close();
    }
  });

  it('closes the socket on an unmasked client frame (RFC 6455 5.1)', async () => {
    const { app, port } = await start();
    const s = await openRaw(port, app.authToken);
    s.write(Buffer.from([0x89, 0x00])); // unmasked ping
    expect(await closed(s)).toBe(true);
  });

  it('closes the socket on a client frame above 64 KiB, before buffering it', async () => {
    const { app, port } = await start();
    const s = await openRaw(port, app.authToken);
    const header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(10 * 1024 * 1024), 2);
    s.write(header);
    expect(await closed(s)).toBe(true);

    expect(app.wsHub.clientCount).toBe(0);
  });

  it('still answers a masked ping with a pong', async () => {
    const { app, port } = await start();
    const s = await openRaw(port, app.authToken);
    const pong = new Promise<Buffer>((resolve) => s.once('data', resolve));
    s.write(Buffer.from([0x89, 0x80 | 2, 1, 2, 3, 4, 'h'.charCodeAt(0) ^ 1, 'i'.charCodeAt(0) ^ 2]));
    const frame = await pong;
    expect(frame[0]).toBe(0x8a);
    expect(frame.subarray(2).toString()).toBe('hi');
  });

  it(`caps concurrent clients at ${WS_MAX_CLIENTS}`, async () => {
    const { app, port } = await start();
    for (let i = 0; i < WS_MAX_CLIENTS; i++) await openRaw(port, app.authToken);
    expect(app.wsHub.clientCount).toBe(WS_MAX_CLIENTS);
    await expect(openRaw(port, app.authToken)).rejects.toThrow(/503/);
  });

  it('drops a slow client whose unsent data exceeds the cap instead of buffering without limit', () => {
    const hub = new WsHub();
    class FakeSocket extends EventEmitter {
      public writableLength = 0;
      public destroyed = false;
      public writes = 0;
      write(): boolean {
        this.writes++;
        return true;
      }
      destroy() {
        this.destroyed = true;
        return this;
      }
      end() {
        return this;
      }
    }
    const slow = new FakeSocket();
    const fast = new FakeSocket();
    const req = { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } } as unknown as IncomingMessage;
    hub.handleUpgrade(req, slow as unknown as Duplex);
    hub.handleUpgrade(req, fast as unknown as Duplex);
    slow.writableLength = WS_MAX_BUFFERED_BYTES + 1;
    hub.broadcast({ type: 'history_cleared' } as never);
    expect(slow.destroyed).toBe(true);
    expect(fast.destroyed).toBe(false);
    expect(hub.clientCount).toBe(1);
  });

  it('closes a revoked device’s open WebSocket', async () => {
    const { app, port, base } = await start();
    const { code } = app.deviceAuth.startPairing();
    const { token, device } = app.deviceAuth.completePairing({ code });
    const s = await openRaw(port, token);
    const res = await fetch(`${base}/api/pairing/devices/${device.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${app.authToken}` },
    });
    expect(res.status).toBe(200);
    expect(await closed(s)).toBe(true);
  });
});
