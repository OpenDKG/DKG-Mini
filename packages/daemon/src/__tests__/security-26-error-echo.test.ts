// SPDX-License-Identifier: GPL-3.0-or-later
// #26: the error handler and the wiki bridge echoed internal error text and upstream bodies.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

const apps: DaemonApp[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function start(fetchFn?: typeof fetch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec26-'));
  dirs.push(dir);
  const app = createDaemonApp({
    config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
    dataDir: dir,
    startSchedulers: false,
    uiDir: null,
    fetchFn,
  });
  apps.push(app);
  const { port } = await app.listen();
  return { app, base: `http://127.0.0.1:${port}` };
}

const json = { 'Content-Type': 'application/json' };
const SECRET = 'SECRET-UPSTREAM-BODY /home/victim/.ssh/id_ed25519';

describe('#26 no internal error text or upstream bodies in responses', () => {
  it('an unexpected error becomes a generic 500 with an error id; the detail is only logged', async () => {
    const { app, base } = await start();
    vi.spyOn(app.store, 'listItems').mockImplementation(() => {
      throw new Error('SQLITE_IOERR: disk I/O error at /home/victim/.dkg-mini/dkg-mini.sqlite');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await fetch(`${base}/api/items`);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; errorId: string };
    expect(body.error).toBe('Internal server error');
    expect(body.errorId).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(body)).not.toContain('/home/victim');
    expect(logged.mock.calls.some((c) => String(c[0]).includes(body.errorId))).toBe(true);
  });

  it('wiki promote and status return status codes, never the target body or network error text', async () => {
    let mode: 'error-body' | 'html' | 'throw' = 'error-body';
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (mode === 'throw') throw new Error(`connect ECONNREFUSED 10.0.0.7:22 ${SECRET}`);
      const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
      if (url.endsWith('/healthz')) return ok({ ok: true });
      if (url.endsWith('/api/v1/workspaces')) {
        return mode === 'html' ? new Response(`<html>${SECRET}</html>`, { status: 200 }) : ok({ workspaces: [{ id: 'w' }] });
      }
      if (url.endsWith('/projects')) return ok({ projects: [{ id: 'p' }] });
      if (url.endsWith('/api/v1/nodes')) return new Response(SECRET, { status: 500 });
      return new Response(SECRET, { status: 404 });
    }) as typeof fetch;
    const { base } = await start(fetchFn);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const promote = async () =>
      (await (
        await fetch(`${base}/api/wiki/promote`, { method: 'POST', headers: json, body: JSON.stringify({ title: 't' }) })
      ).text());

    const a = await promote();
    expect(a).toContain('(500)');
    expect(a).not.toContain('SECRET');

    mode = 'html';
    expect(await promote()).not.toContain('SECRET');

    mode = 'throw';
    expect(await promote()).not.toContain('SECRET');
    const status = await (await fetch(`${base}/api/wiki/status`)).text();
    expect(status).not.toContain('SECRET');
    expect(status).not.toContain('10.0.0.7');
  });
});

describe('typed client errors keep their status and code (review of #186)', () => {
  it('maps an Error with status 4xx/503 and a stable code; anything else stays a masked 500', async () => {
    const { isTypedClientError } = await import('../server.js');
    const typed = (status: number, code: string) => Object.assign(new Error('No AI provider is configured'), { status, code });
    expect(isTypedClientError(typed(503, 'AI_PROVIDER_NOT_CONFIGURED'))).toBe(true);
    expect(isTypedClientError(typed(409, 'CONFLICT_STATE'))).toBe(true);
    expect(isTypedClientError(typed(500, 'AI_PROVIDER_NOT_CONFIGURED'))).toBe(false);
    expect(isTypedClientError(typed(502, 'UPSTREAM'))).toBe(false);
    expect(isTypedClientError(typed(503, 'lower case or /path'))).toBe(false);
    expect(isTypedClientError({ status: 503, code: 'NOT_AN_ERROR' })).toBe(false);
  });
});

