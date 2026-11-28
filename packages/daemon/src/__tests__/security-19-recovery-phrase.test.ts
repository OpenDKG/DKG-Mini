// SPDX-License-Identifier: GPL-3.0-or-later
// #19: the 12-word recovery phrase (the account's Ed25519 key) was stored next to the DB key
// and served by GET /api/auth/key/recovery-phrase to any API caller.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { LocalSecretVault } from '../vault.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Minimal stand-in for the OpenDKG auth worker: accepts any signed challenge. */
const authMock = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const body = JSON.parse(String(init?.body ?? '{}')) as { publicKey?: string; handle?: string };
  const ok = (data: unknown) =>
    new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (url.pathname === '/v1/key/challenge') return ok({ challengeId: 'kch_1', nonce: 'n'.repeat(64) });
  const account = {
    actorId: 'dkgm_u_0123456789abcdef',
    handle: body.handle ?? '@alice',
    displayName: 'Alice',
    publicKey: body.publicKey,
    verified: true,
  };
  if (url.pathname === '/v1/key/register') return ok({ registered: true, account });
  if (url.pathname === '/v1/key/login') return ok({ verified: true, account });
  return new Response('not found', { status: 404 });
}) as typeof fetch;

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec19-'));
  dirs.push(dir);
  const app = createDaemonApp({
    config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0', DKG_AUTH_SERVICE_URL: 'https://auth.example' }),
    dataDir: dir,
    startSchedulers: false,
    uiDir: null,
    fetchFn: authMock,
  });
  apps.push(app);
  const { port } = await app.listen();
  return { app, dir, base: `http://127.0.0.1:${port}` };
}

const json = { 'Content-Type': 'application/json' };

function everythingStored(app: DaemonApp, dir: string): string {
  // Decrypt every vault-encrypted setting and dump the whole DB directory as text.
  const vault = new LocalSecretVault(dir);
  const out: string[] = [];
  const row = app.store.getSetting('keypair_enc:dkgm_u_0123456789abcdef');
  if (row) out.push(vault.decrypt(row));
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) out.push(fs.readFileSync(p).toString('latin1'));
  }
  return out.join('\n');
}

describe('#19 recovery phrase is shown once, never stored or served', () => {
  it('registration returns the phrase once; the daemon keeps only the public key and the route is gone', async () => {
    const { app, dir, base } = await start();
    const reg = await fetch(`${base}/api/auth/key/register`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ handle: '@alice', displayName: 'Alice' }),
    });
    expect(reg.status).toBe(201);
    const { recoveryPhrase, publicKey } = (await reg.json()) as { recoveryPhrase: string; publicKey: string };
    expect(recoveryPhrase.split(' ')).toHaveLength(12);

    const stored = everythingStored(app, dir);
    expect(stored).toContain(publicKey);
    expect(stored).not.toContain(recoveryPhrase);

    const get = await fetch(`${base}/api/auth/key/recovery-phrase`);
    expect(get.status).toBe(410);
    expect(await get.text()).not.toContain(recoveryPhrase);
  });

  it('logging in with the phrase does not store it either', async () => {
    const { app, dir, base } = await start();
    const phrase = 'able acid aged also alto amid arch area army atom aunt auto';
    const login = await fetch(`${base}/api/auth/key/login`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ recoveryPhrase: phrase.toUpperCase() }),
    });
    expect(login.status).toBe(200);
    expect(everythingStored(app, dir)).not.toContain(phrase);
    expect((await fetch(`${base}/api/auth/key/recovery-phrase`)).status).toBe(410);
  });

  it('an upgraded install is told the truth: no reveal, but an older copy is still on the device', async () => {
    const { app, base } = await start();
    const phrase = 'able acid aged also alto amid arch area army atom aunt auto';
    const login = await fetch(`${base}/api/auth/key/login`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ recoveryPhrase: phrase }),
    });
    expect(login.status).toBe(200);
    const fresh = (await (await fetch(`${base}/api/auth/key/recovery-status`)).json()) as Record<string, unknown>;
    expect(fresh).toMatchObject({ shownOnlyAtCreation: true, legacyCopyOnDevice: false });
    expect(String(fresh.message)).not.toMatch(/not stored/);

    // What a pre-#19 build wrote: the phrase itself, encrypted with the vault key beside it.
    const vault = new LocalSecretVault(app.config.dataDir);
    app.store.setSetting(
      'keypair_enc:dkgm_u_0123456789abcdef',
      vault.encrypt(JSON.stringify({ recoveryPhrase: phrase, publicKeyHex: 'ab'.repeat(32) })),
    );
    const status = await fetch(`${base}/api/auth/key/recovery-status`);
    const statusText = await status.text();
    expect(JSON.parse(statusText)).toMatchObject({ legacyCopyOnDevice: true });
    expect(statusText).toMatch(/older DKG Mini version saved a copy/);
    expect(statusText).not.toContain('able acid');

    const gone = await fetch(`${base}/api/auth/key/recovery-phrase`);
    expect(gone.status).toBe(410);
    const goneText = await gone.text();
    expect(JSON.parse(goneText)).toMatchObject({ code: 'RECOVERY_PHRASE_NOT_SHOWN', legacyCopyOnDevice: true });
    expect(goneText).not.toMatch(/not stored on this device/);
    expect(goneText).not.toContain('able acid');
  });
});
