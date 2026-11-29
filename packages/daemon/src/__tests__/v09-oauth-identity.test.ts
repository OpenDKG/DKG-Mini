// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActorIdentity } from '@dkg-mini/shared';
import { parseRawDkgActorId } from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v09-identity-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const json = { 'Content-Type': 'application/json' };

describe('v0.9 raw DKG ID contact import', () => {
  it('parseRawDkgActorId infers kind', () => {
    expect(parseRawDkgActorId(' dkgm_u_abcdef12 ')).toEqual({
      valid: true,
      actorId: 'dkgm_u_abcdef12',
      kind: 'human',
    });
    expect(parseRawDkgActorId('dkgm_a_abcdef12')).toMatchObject({ valid: true, kind: 'agent' });
    expect(parseRawDkgActorId('dkgm_x_abcdef12')).toEqual({ valid: false });
  });

  it('imports raw dkgm_u_/dkgm_a_ IDs, preserves actorId/kind, rejects own self ID', async () => {
    const dir = createTempDir();
    const app = createDaemonApp({
      dataDir: dir,
      config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
      startSchedulers: false,
    });
    try {
      const addr = await app.listen();
      const base = `http://${addr.host}:${addr.port}`;

      const put = await fetch(`${base}/api/identity/self`, {
        method: 'PUT',
        headers: json,
        body: JSON.stringify({ displayName: 'Direct Marko' }),
      });
      expect(put.status).toBe(200);

      const human = await fetch(`${base}/api/contacts/import-card`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ uri: 'dkgm_u_0123456789abcdef' }),
      });
      expect(human.status).toBe(201);
      const h1 = ((await human.json()) as { contact: ActorIdentity }).contact;
      expect(h1.actorId).toBe('dkgm_u_0123456789abcdef');
      expect(h1.kind).toBe('human');
      expect(h1.handle).toMatch(/^@dkg-/);

      const agent = await fetch(`${base}/api/contacts/import-card`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ uri: 'dkgm_a_fedcba9876543210', displayName: 'Reviewer Bot' }),
      });
      expect(agent.status).toBe(201);
      const a1 = ((await agent.json()) as { contact: ActorIdentity }).contact;
      expect(a1.actorId).toBe('dkgm_a_fedcba9876543210');
      expect(a1.kind).toBe('agent');
      expect(a1.handle).toMatch(/^@agent:/);
      expect(a1.displayName).toBe('Reviewer Bot');

      const self = app.store.getSelfIdentity();
      const own = await fetch(`${base}/api/contacts/import-card`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ uri: self.actorId }),
      });
      expect(own.status).toBe(400);

      const junk = await fetch(`${base}/api/contacts/import-card`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ uri: 'not-an-id' }),
      });
      expect(junk.status).toBe(400);
    } finally {
      await app.close();
    }
  });
});
