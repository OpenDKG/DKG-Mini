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

  it('account creation is a mandatory backup: pending until three words are re-entered', async () => {
    const { app, base } = await start();
    const reg = await fetch(`${base}/api/auth/key/register`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ handle: '@alice', displayName: 'Alice' }),
    });
    const { recoveryPhrase, backupChallenge } = (await reg.json()) as { recoveryPhrase: string; backupChallenge: { indices: number[] } };
    expect(backupChallenge.indices).toHaveLength(3);
    const status = (await (await fetch(`${base}/api/auth/key/recovery-status`)).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ backupPending: true, legacyCopyOnDevice: false, challenge: { indices: backupChallenge.indices } });
    expect(JSON.stringify(status)).not.toContain(recoveryPhrase.split(' ')[0]! + ' ');

    const words = recoveryPhrase.split(' ');
    const wrong = Object.fromEntries(backupChallenge.indices.map((i) => [String(i), 'wrong']));
    const bad = await fetch(`${base}/api/auth/key/backup/confirm`, { method: 'POST', headers: json, body: JSON.stringify({ words: wrong }) });
    expect(bad.status).toBe(400);
    const right = Object.fromEntries(backupChallenge.indices.map((i) => [String(i), words[i - 1]!.toUpperCase()]));
    const ok = await fetch(`${base}/api/auth/key/backup/confirm`, { method: 'POST', headers: json, body: JSON.stringify({ words: right }) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ confirmed: true, legacyCopyErased: false });
    const after = (await (await fetch(`${base}/api/auth/key/recovery-status`)).json()) as Record<string, unknown>;
    expect(after).toMatchObject({ backupPending: false, challenge: null });
    void app;
  });

  it('after a restart the backup can still be confirmed with the full phrase (checked against the public key)', async () => {
    const { app, base } = await start();
    const reg = await fetch(`${base}/api/auth/key/register`, { method: 'POST', headers: json, body: JSON.stringify({ handle: '@alice' }) });
    const { recoveryPhrase } = (await reg.json()) as { recoveryPhrase: string };
    // Simulate a restart: the in-memory challenge is gone, the pending flag is not.
    (app.keyAuthService as unknown as { backupChallenges: Map<string, unknown> }).backupChallenges.clear();
    const status = (await (await fetch(`${base}/api/auth/key/recovery-status`)).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ backupPending: true, challenge: null });
    const other = 'able acid aged also alto amid arch area army atom aunt auto';
    expect((await fetch(`${base}/api/auth/key/backup/confirm`, { method: 'POST', headers: json, body: JSON.stringify({ recoveryPhrase: other }) })).status).toBe(400);
    const ok = await fetch(`${base}/api/auth/key/backup/confirm`, { method: 'POST', headers: json, body: JSON.stringify({ recoveryPhrase }) });
    expect(ok.status).toBe(200);
  });

  it('scrub migration: an upgraded account backs up its stored phrase once, then the copy is erased', async () => {
    const { app, dir, base } = await start();
    const phrase = 'able acid aged also alto amid arch area army atom aunt auto';
    const login = await fetch(`${base}/api/auth/key/login`, { method: 'POST', headers: json, body: JSON.stringify({ recoveryPhrase: phrase }) });
    expect(login.status).toBe(200);
    expect(((await (await fetch(`${base}/api/auth/key/recovery-status`)).json()) as Record<string, unknown>).backupPending).toBe(false);

    // What a pre-#19 build wrote: the phrase itself, encrypted with the vault key beside it.
    const vault = new LocalSecretVault(app.config.dataDir);
    const { publicKey } = (await login.clone().json().catch(() => ({}))) as { publicKey?: string };
    app.store.setSetting(
      'keypair_enc:dkgm_u_0123456789abcdef',
      vault.encrypt(JSON.stringify({ recoveryPhrase: phrase, publicKeyHex: publicKey ?? 'ab'.repeat(32) })),
    );
    const statusText = await (await fetch(`${base}/api/auth/key/recovery-status`)).text();
    expect(JSON.parse(statusText)).toMatchObject({ legacyCopyOnDevice: true, backupPending: true });
    expect(statusText).toMatch(/older DKG Mini version saved/);
    expect(statusText).not.toContain('able acid');
    const gone = await fetch(`${base}/api/auth/key/recovery-phrase`);
    expect(gone.status).toBe(410);
    expect(await gone.text()).not.toContain('able acid');

    const reveal = await fetch(`${base}/api/auth/key/legacy-backup/reveal`, { method: 'POST', headers: json, body: '{}' });
    expect(reveal.status).toBe(200);
    const { recoveryPhrase, challenge } = (await reveal.json()) as { recoveryPhrase: string; challenge: { indices: number[] } };
    expect(recoveryPhrase).toBe(phrase);
    const words = phrase.split(' ');
    const confirm = await fetch(`${base}/api/auth/key/backup/confirm`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ words: Object.fromEntries(challenge.indices.map((i) => [String(i), words[i - 1]])) }),
    });
    expect(await confirm.json()).toEqual({ confirmed: true, legacyCopyErased: true });
    expect(everythingStored(app, dir)).not.toContain(phrase);
    expect((await fetch(`${base}/api/auth/key/legacy-backup/reveal`, { method: 'POST', headers: json, body: '{}' })).status).toBe(410);
    expect(((await (await fetch(`${base}/api/auth/key/recovery-status`)).json()) as Record<string, unknown>)).toMatchObject({ legacyCopyOnDevice: false, backupPending: false });
  });

  it('a paired device cannot read the legacy phrase or confirm the backup', async () => {
    const { app, base } = await start();
    const { code } = app.deviceAuth.startPairing();
    const { token } = app.deviceAuth.completePairing({ code });
    for (const p of ['/api/auth/key/legacy-backup/reveal', '/api/auth/key/backup/confirm']) {
      const res = await fetch(`${base}${p}`, { method: 'POST', headers: { ...json, Authorization: `Bearer ${token}` }, body: '{}' });
      expect(res.status, p).toBe(403);
    }
  });
});
