// SPDX-License-Identifier: GPL-3.0-or-later
// Persistence across restarts, upgrading an older database, and damaged files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { b64, createItem, localHandoff, startSingle } from '../../src/harness/api-fixtures.js';
import { Daemon } from '../../src/harness/daemon.js';
import { E2E_DIR } from '../../src/harness/env.js';

const READS = ['/api/items?limit=500', '/api/contacts', '/api/teams', '/api/clipboard/history', '/api/staging', '/api/handoffs', '/api/settings', '/api/identity/self'];

describe('storage', () => {
  row('storage.persists-across-restart', 'items, contacts, teams, clipboard, uploads, runs, settings, identity and the sync queue survive a restart', {}, async (r) => {
    const s = await startSingle('persist');
    try {
      const d = s.daemon;
      await d.ok('PUT', '/api/identity/self', { handle: '@persist', displayName: 'Persist' });
      await d.ok('PUT', '/api/settings', { guardMode: 'audit', dkgContextGraphId: 'cg-persist', aiProviderApiKey: 'sk-test-FAKE-e2e-000000' });
      await createItem(d, { mode: 'plan', title: 'keep plan', checklist: [{ id: 'a', text: 'A', done: true }] });
      await createItem(d, { mode: 'message', title: 'keep queued', visibility: 'team_swm', recipient: { kind: 'team', handle: '@team' } });
      const handoff = await localHandoff(d, 'keep handoff');
      await d.ok('POST', `/api/handoffs/${handoff.id}/run`, {});
      await d.ok('POST', '/api/contacts', { kind: 'human', handle: '@friend', displayName: 'Friend' });
      await d.ok('POST', '/api/teams', { name: 'Keepers' });
      await d.ok('POST', '/api/clipboard/history', { text: 'keep clip' });
      await d.ok('POST', '/api/staging/upload', { name: 'keep.txt', mimeType: 'text/plain', base64Data: b64('keep') });
      await new Promise((resolve) => setTimeout(resolve, 800));
      const snapshot = async () => {
        const out: Record<string, string> = {};
        for (const route of READS) out[route] = JSON.stringify(await d.ok('GET', route), (key, value) => (key === 'updatedAt' ? undefined : value));
        out.queued = String((await d.ok('GET', '/api/dkg/status')).queuedSyncCount);
        return out;
      };
      const before = await snapshot();
      expect(Number(before.queued), 'set-up: something is queued').toBeGreaterThan(0);
      await d.restart();
      await r.expect('identical afterwards', async () => expect(await snapshot()).toEqual(before));
    } finally {
      await s.close();
    }
  });

  row('storage.upgrade-from-older-build', 'a database written by an older build opens with everything intact and stays writable', {}, async (r) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-e2e-upgrade-'));
    const file = path.join(dir, 'dkg-mini.sqlite');
    const seed = new DatabaseSync(file);
    seed.exec(fs.readFileSync(path.join(E2E_DIR, 'fixtures/db-353e415.sql'), 'utf8'));
    seed.close();
    const daemon = await Daemon.start({ name: 'upgrade', dataDir: dir });
    try {
      const titles = (await daemon.ok('GET', '/api/items?limit=500')).items.map((i: any) => i.title).sort();
      const self = (await daemon.ok('GET', '/api/identity/self')).self.handle;
      const contacts = (await daemon.ok('GET', '/api/contacts')).contacts.map((c: any) => c.handle);
      const teams = (await daemon.ok('GET', '/api/teams')).teams.map((t: any) => [t.name, t.memberActorIds.length]);
      const clip = (await daemon.ok('GET', '/api/clipboard/history')).entries.map((e: any) => e.text);
      const written = await daemon.api('POST', '/api/items', { mode: 'note', title: 'written after upgrade' });
      await daemon.stop();
      const check = new DatabaseSync(file);
      const integrity = (check.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
      check.close();
      await r.expect('everything is there', () => {
        expect(titles).toEqual(['old chat', 'old handoff', 'old note', 'old plan', 'old reminder', 'old sticky']);
        expect([self, contacts, teams, clip]).toEqual(['@olduser', ['@oldfriend'], [['Old Team', 1]], ['old clipboard entry']]);
        expect([written.status, integrity]).toEqual([201, 'ok']);
      });
    } finally {
      await daemon.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  row('storage.damaged-database-recoverable', 'with a damaged database the daemon still starts and keeps the damaged file', {}, async (r) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-e2e-damaged-'));
    const garbage = 'this is not sqlite '.repeat(200);
    fs.writeFileSync(path.join(dir, 'dkg-mini.sqlite'), garbage);
    let daemon: Daemon | undefined;
    try {
      let failure = '';
      try {
        daemon = await Daemon.start({ name: 'damaged', dataDir: dir });
      } catch (err) {
        failure = (err as Error).message;
      }
      if (failure) expect(failure, 'set-up: it fails because of the database').toMatch(/not a database|malformed/);
      const preserved = fs.readdirSync(dir).some((f) => {
        const p = path.join(dir, f);
        return fs.statSync(p).isFile() && fs.readFileSync(p, 'utf8') === garbage;
      });
      await r.expect('running, with the old bytes kept', () => expect({ running: Boolean(daemon), preserved }).toEqual({ running: true, preserved: true }));
    } finally {
      await daemon?.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
