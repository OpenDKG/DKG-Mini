// SPDX-License-Identifier: GPL-3.0-or-later
// #6 review note: /api/pairing/complete is open to any Origin by design, so any web page could
// send five wrong guesses and burn the owner's pairing code. Untrusted sources now have their
// own limit and cannot burn the code; trusted contexts keep the five-guess burn.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { DeviceAuth } from '../device-auth.js';
import { createDaemonApp, type DaemonApp } from '../server.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec06p-'));
  dirs.push(d);
  return d;
}

describe('#6 pairing guesses from web pages cannot burn the owner\'s code', () => {
  it('a drive-by page gets five guesses, then 429; the owner still pairs with the code', async () => {
    const dir = tmp();
    const app = createDaemonApp({ config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }), dataDir: dir, startSchedulers: false, uiDir: null });
    apps.push(app);
    const { port } = await app.listen();
    const base = `http://127.0.0.1:${port}`;
    const { code } = app.deviceAuth.startPairing();
    const guess = (c: string, origin?: string) =>
      fetch(`${base}/api/pairing/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
        body: JSON.stringify({ code: c, deviceName: 'x' }),
      });
    for (let i = 0; i < 5; i++) expect((await guess('AAAAA-AAAAA', 'https://evil.example')).status).toBe(401);
    const limited = await guess('AAAAA-AAAAA', 'https://evil.example');
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { code: string }).code).toBe('PAIRING_RATE_LIMITED');
    // Even the right code is refused from the rate-limited source...
    expect((await guess(code, 'https://evil.example')).status).toBe(429);
    // ...while the owner's code still works from a trusted context.
    expect((await guess(code)).status).toBe(201);
  });

  it('trusted wrong guesses still burn after five; untrusted ones only after fifty from all sources', () => {
    const dir = tmp();
    const store = new DaemonStore(dir);
    try {
      const auth = new DeviceAuth({ store, installToken: 'x'.repeat(43) });
      let { code } = auth.startPairing();
      for (let i = 0; i < 5; i++) expect(() => auth.completePairing({ code: 'WRONG-WRONG' })).toThrow();
      expect(() => auth.completePairing({ code })).toThrow(); // burned

      ({ code } = auth.startPairing());
      for (let s = 0; s < 9; s++) {
        for (let i = 0; i < 5; i++) {
          expect(() => auth.completePairing({ code: 'WRONG-WRONG', trusted: false, sourceKey: `o${s}` })).toThrow();
        }
      }
      expect(auth.completePairing({ code }).token).toBeTruthy(); // 45 untrusted misses: still valid

      ({ code } = auth.startPairing());
      for (let s = 0; s < 10; s++) {
        for (let i = 0; i < 5; i++) {
          expect(() => auth.completePairing({ code: 'WRONG-WRONG', trusted: false, sourceKey: `p${s}` })).toThrow();
        }
      }
      expect(() => auth.completePairing({ code })).toThrow(); // 50 untrusted misses: burned
    } finally {
      store.close();
    }
  });
});
