// SPDX-License-Identifier: GPL-3.0-or-later
// #15: the daemon must load `.env`, so the README setup actually takes effect.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDotEnvFiles } from '../config.js';
import { spawnDaemon, type SpawnedDaemon } from './helpers/spawn-daemon.js';

const dirs: string[] = [];
const daemons: SpawnedDaemon[] = [];

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('#15 .env loading', () => {
  it('loads cwd .env, then the workspace-root .env, and never overrides the real environment', () => {
    const cwd = tmp('dkgm-env-cwd-');
    const root = tmp('dkgm-env-root-');
    fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
    const moduleDir = path.join(root, 'packages', 'daemon', 'src');
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.writeFileSync(path.join(cwd, '.env'), 'A=from-cwd\nB=from-cwd\n');
    fs.writeFileSync(path.join(root, '.env'), 'B=from-root\nC=from-root\nD=from-root\n');

    const env: NodeJS.ProcessEnv = { D: 'from-real-env' };
    const result = loadDotEnvFiles({ env, cwd, moduleDir });

    expect(result.loaded).toEqual([path.join(cwd, '.env'), path.join(root, '.env')]);
    expect(env).toMatchObject({ A: 'from-cwd', B: 'from-cwd', C: 'from-root', D: 'from-real-env' });
  });

  it('DKG_MINI_ENV_FILE wins over the default locations and a missing one is reported', () => {
    const cwd = tmp('dkgm-env-explicit-');
    fs.writeFileSync(path.join(cwd, 'custom.env'), 'A=explicit\n');
    fs.writeFileSync(path.join(cwd, '.env'), 'A=cwd\n');
    const env: NodeJS.ProcessEnv = { DKG_MINI_ENV_FILE: 'custom.env' };
    loadDotEnvFiles({ env, cwd, moduleDir: cwd });
    expect(env.A).toBe('explicit');

    const env2: NodeJS.ProcessEnv = { DKG_MINI_ENV_FILE: 'nope.env' };
    expect(loadDotEnvFiles({ env: env2, cwd, moduleDir: cwd }).missingExplicit).toBe(
      path.join(cwd, 'nope.env'),
    );
  });

  it('a daemon started from a folder with .env enforces the DEVICE_BEARER_TOKEN set there', async () => {
    const cwd = tmp('dkgm-env-run-');
    const home = tmp('dkgm-env-home-');
    const token = 'should-be-required-0123456789abcdef';
    fs.writeFileSync(
      path.join(cwd, '.env'),
      [
        'DAEMON_HOST=127.0.0.1',
        'DAEMON_PORT=0',
        `DKG_MINI_DATA_DIR=${path.join(cwd, 'data')}`,
        `DEVICE_BEARER_TOKEN=${token}`,
        `DKG_MINI_CONNECTION_FILE=${path.join(cwd, 'connection.json')}`,
        '',
      ].join('\n'),
    );
    // DAEMON_PORT=0 is also set in the real environment (which wins over .env), so even if
    // .env loading regressed the child could never fall back to the reserved default port.
    const d = spawnDaemon({ cwd, home, env: { DAEMON_PORT: '0' } });
    daemons.push(d);
    const base = await d.ready;

    expect(d.output()).toContain(`loaded environment file ${path.join(cwd, '.env')}`);
    const health = (await (await fetch(`${base}/api/health`)).json()) as { authRequired: boolean };
    expect(health.authRequired).toBe(true);
    expect((await fetch(`${base}/api/settings`)).status).toBe(401);
    const ok = await fetch(`${base}/api/settings`, { headers: { Authorization: `Bearer ${token}` } });
    expect(ok.status).toBe(200);
  }, 30_000);
});
