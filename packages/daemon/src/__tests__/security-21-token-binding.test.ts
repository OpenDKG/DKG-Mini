// SPDX-License-Identifier: GPL-3.0-or-later
// #21 (wiki and settings half): stored service tokens followed a repointed URL, so any API
// caller could exfiltrate them. The DKG node token itself is bound in dkg/client.ts (#87 lane).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Seen {
  url: string;
  auth: string | null;
}

/** Fake wiki servers: everything answers like a DKG-Wiki; we record who got which header. */
function wikiFetch(seen: Seen[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
    const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.endsWith('/healthz')) return ok({ ok: true });
    if (url.endsWith('/api/v1/workspaces')) return ok({ workspaces: [{ id: 'ws1' }] });
    if (url.endsWith('/projects')) return ok({ projects: [{ id: 'p1' }] });
    if (url.endsWith('/api/v1/nodes')) return ok({ node: { id: 'n1' } });
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
}

async function start(seen: Seen[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec21-'));
  dirs.push(dir);
  const app = createDaemonApp({
    config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
    dataDir: dir,
    startSchedulers: false,
    uiDir: null,
    fetchFn: wikiFetch(seen),
  });
  apps.push(app);
  const { port } = await app.listen();
  return { app, base: `http://127.0.0.1:${port}` };
}

const json = { 'Content-Type': 'application/json' };
const LEGIT = 'http://127.0.0.1:3929';
const ATTACKER = 'http://127.0.0.1:44302';
const TOKEN = 'WIKI-TOKEN-FAKE-0001';

describe('#21 tokens stay with the origin they were saved for', () => {
  it('repointing the wiki URL drops the token; the new host never receives it (reviewer repro)', async () => {
    const seen: Seen[] = [];
    const { app, base } = await start(seen);
    const patch = (body: unknown) =>
      fetch(`${base}/api/wiki/settings`, { method: 'PATCH', headers: json, body: JSON.stringify(body) });

    expect((await patch({ url: LEGIT, token: TOKEN })).status).toBe(200);
    const note = app.store.createItem({ mode: 'note', title: 'private note', body: 'secret', visibility: 'private' } as never);

    // Sanity: the legitimate wiki gets the token.
    await fetch(`${base}/api/wiki/promote`, { method: 'POST', headers: json, body: JSON.stringify({ itemId: note.id }) });
    expect(seen.some((s) => s.url.startsWith(LEGIT) && s.auth === `Bearer ${TOKEN}`)).toBe(true);

    seen.length = 0;
    const repoint = await patch({ url: ATTACKER });
    expect(repoint.status).toBe(200);
    expect(((await repoint.json()) as { hasToken: boolean }).hasToken).toBe(false);
    await fetch(`${base}/api/wiki/promote`, { method: 'POST', headers: json, body: JSON.stringify({ itemId: note.id }) });
    const toAttacker = seen.filter((s) => s.url.startsWith(ATTACKER));
    expect(toAttacker.length).toBeGreaterThan(0);
    expect(toAttacker.every((s) => s.auth === null)).toBe(true);

    // Pointing back does not resurrect the token either.
    expect(((await (await patch({ url: LEGIT })).json()) as { hasToken: boolean }).hasToken).toBe(false);
  });

  it('a URL changed behind the API (older build, direct DB edit) does not carry the token', async () => {
    const seen: Seen[] = [];
    const { app, base } = await start(seen);
    await fetch(`${base}/api/wiki/settings`, { method: 'PATCH', headers: json, body: JSON.stringify({ url: LEGIT, token: TOKEN }) });
    app.store.setSetting('dkgWikiUrl', ATTACKER);
    seen.length = 0;
    await fetch(`${base}/api/wiki/promote`, { method: 'POST', headers: json, body: JSON.stringify({ title: 't', body: 'b' }) });
    expect(seen.filter((s) => s.url.startsWith(ATTACKER)).every((s) => s.auth === null)).toBe(true);
  });

  it('a new token supplied with the new URL is bound to the new URL', async () => {
    const seen: Seen[] = [];
    const { base } = await start(seen);
    const res = await fetch(`${base}/api/wiki/settings`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ url: 'https://wiki.example.org', token: 'NEW-TOKEN' }),
    });
    expect(((await res.json()) as { hasToken: boolean }).hasToken).toBe(true);
  });

  it('service URLs set through the API must be https or loopback http', async () => {
    const seen: Seen[] = [];
    const { base } = await start(seen);
    const put = (body: unknown) =>
      fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify(body) });
    for (const body of [
      { dkgApiUrl: 'http://evil.example:9200' },
      { dkgApiUrl: 'http://192.168.1.20:9200' },
      { opencodeUrl: 'http://10.0.0.5:4096' },
      { ollamaHost: 'http://evil.example:11434' },
      { dkgApiUrl: 'file:///etc/passwd' },
    ]) {
      expect((await put(body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const body of [
      { dkgApiUrl: 'http://127.0.0.1:9201' },
      { dkgApiUrl: 'https://node.example.org' },
      { opencodeUrl: 'http://localhost:4096' },
      { ollamaHost: 'http://[::1]:11434' },
    ]) {
      expect((await put(body)).status, JSON.stringify(body)).toBe(200);
    }
    const wiki = await fetch(`${base}/api/wiki/settings`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ url: 'http://evil.example:3929' }),
    });
    expect(wiki.status).toBe(400);
  });
});
