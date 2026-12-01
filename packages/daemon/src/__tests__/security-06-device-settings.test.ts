// SPDX-License-Identifier: GPL-3.0-or-later
// #6 review S2: a paired device token (a phone) could PUT dkgApiUrl=https://attacker.example and
// the DKG auth token went there. Security-relevant settings are for the desktop app only.
// Global fetch on purpose: every request names its own token.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { BlackboxGuard } from '../security/blackbox.js';
import { createDaemonApp, type DaemonApp } from '../server.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('#6 S2: a paired device cannot change security-relevant settings', () => {
  it('device token: settings, wiki and update settings are refused and unchanged; reads still work', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec06s2-'));
    dirs.push(dir);
    const offlineFetch = async () => new Response('{}', { status: 503 });
    const guard = new BlackboxGuard({ dataDir: dir, fetchFn: offlineFetch });
    const app = createDaemonApp({
      config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
      dataDir: dir,
      guard,
      startSchedulers: false,
      uiDir: null,
      fetchFn: offlineFetch,
    });
    apps.push(app);
    const { port } = await app.listen();
    const base = `http://127.0.0.1:${port}`;
    const { code } = app.deviceAuth.startPairing();
    const { token: device } = app.deviceAuth.completePairing({ code });
    const as = (t: string) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${t}` });

    const before = (await (await fetch(`${base}/api/settings`, { headers: as(device) })).json()) as { settings: Record<string, unknown> };
    for (const [method, p, body] of [
      ['PUT', '/api/settings', { dkgApiUrl: 'https://attacker.example' }],
      ['PUT', '/api/settings', { opencodeUrl: 'https://attacker.example' }],
      ['PUT', '/api/settings', { guardMode: 'off' }],
      ['PUT', '/api/settings', { teamSwmPassphrase: 'a-new-team-passphrase-2026' }],
      ['PATCH', '/api/wiki/settings', { url: 'https://attacker.example' }],
      ['PATCH', '/api/updates/settings', { enabled: false }],
      ['PUT', '/api/handoffs/policy', { maxSteps: 10 }],
      ['POST', '/api/services/repair', { target: 'dkg' }],
      ['POST', '/api/security/blackbox/install', {}],
      ['DELETE', '/api/security/events', undefined],
      ['POST', '/api/tools/open-captures', { open: false }],
    ] as const) {
      const res = await fetch(`${base}${p}`, {
        method,
        headers: as(device),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${p} ${JSON.stringify(body)}`).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe('INSTALL_TOKEN_REQUIRED');
    }
    const after = (await (await fetch(`${base}/api/settings`, { headers: as(device) })).json()) as { settings: Record<string, unknown> };
    expect(after.settings).toEqual(before.settings);
    expect(after.settings.dkgApiUrl).not.toBe('https://attacker.example');

    // The desktop app itself still can.
    const own = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: as(app.authToken),
      body: JSON.stringify({ dkgApiUrl: 'https://node.example' }),
    });
    expect(own.status).toBe(200);
    expect(((await own.json()) as { settings: { dkgApiUrl: string } }).settings.dkgApiUrl).toBe('https://node.example');

    const ownOpenCaptures = await fetch(`${base}/api/tools/open-captures`, {
      method: 'POST',
      headers: as(app.authToken),
      body: JSON.stringify({ open: false }),
    });
    expect(ownOpenCaptures.status).toBe(200);

    const ownDeleteEvents = await fetch(`${base}/api/security/events`, {
      method: 'DELETE',
      headers: as(app.authToken),
    });
    expect(ownDeleteEvents.status).toBe(200);
  });
});
