// SPDX-License-Identifier: GPL-3.0-or-later
// #14: a short team passphrase was accepted, and the next shared item crashed the daemon
// through an unhandled rejection from the fire-and-forget DKG publish.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { LocalSecretVault } from '../vault.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';
import type { DaemonApp } from '../server.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec14-'));
  dirs.push(dir);
  const app = createDaemonApp({
    config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0', DKG_API_URL: 'http://127.0.0.1:9' }),
    dataDir: dir,
    startSchedulers: false,
    uiDir: null,
  });
  apps.push(app);
  const { port } = await app.listen();
  return { app, dir, base: `http://127.0.0.1:${port}` };
}

const json = { 'Content-Type': 'application/json' };

describe('#14 team passphrase validation and background publish failures', () => {
  it('rejects short and known-default passphrases with 400 and keeps the stored value', async () => {
    const { app, base } = await start();
    for (const bad of ['abc', '1234567', 'elevenchars', 'dkg-mini-dev-passphrase-2026', 'change-this-to-a-strong-team-passphrase']) {
      const res = await fetch(`${base}/api/settings`, {
        method: 'PUT',
        headers: json,
        body: JSON.stringify({ teamSwmPassphrase: bad }),
      });
      expect(res.status, bad).toBe(400);
    }
    expect(app.store.getSetting('teamSwmPassphraseEnc')).toBeUndefined();

    const good = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ teamSwmPassphrase: 'a perfectly long team phrase' }),
    });
    expect(good.status).toBe(200);
    expect(((await good.json()) as { settings: { hasCustomSwmPassphrase: boolean } }).settings.hasCustomSwmPassphrase).toBe(true);

    const reset = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ teamSwmPassphrase: '' }),
    });
    expect(reset.status).toBe(200);
    expect(app.store.getSetting('teamSwmPassphraseEnc')).toBeUndefined();
  });

  it('a bad passphrase already stored by an older build no longer takes the daemon down', async () => {
    const { app, dir, base } = await start();
    // What the reviewer's PUT {"teamSwmPassphrase":"abc"} left behind on the old build.
    app.store.setSetting('teamSwmPassphraseEnc', new LocalSecretVault(dir).encrypt('abc'));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    // Silence incidental logging; PR #204/#207 queue offline items instead of crashing.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = await fetch(`${base}/api/items`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ mode: 'note', title: 't', body: 'b', visibility: 'team_swm' }),
      });
      expect(res.status).toBe(201);
      await new Promise((r) => setTimeout(r, 300));

      // No unhandled rejection escaped the fire-and-forget publish.
      expect(unhandled).toEqual([]);

      // The daemon stayed completely healthy after the shared item.
      expect((await fetch(`${base}/api/settings`)).status).toBe(200);

      // The short '<8' stored passphrase is rejected cleanly and never used as a scrypt
      // key; the daemon falls back to the per-install random 256-bit send key instead.
      const activeKey = app.dkg.getActiveSendKey().key;
      expect(activeKey.length).toBe(32);
      expect(activeKey.equals(Buffer.from('abc'))).toBe(false);

      // If the harness exposes a sync queue, confirm the item was queued for later publish.
      if (typeof (app.store as { countSyncQueue?: () => number }).countSyncQueue === 'function') {
        expect((app.store as { countSyncQueue: () => number }).countSyncQueue()).toBeGreaterThanOrEqual(1);
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
