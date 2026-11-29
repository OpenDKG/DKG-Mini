// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeDueAt } from '@dkg-mini/shared';
import { DaemonStore } from '../db.js';
import { loadConfig } from '../config.js';
import { createDaemonApp, type DaemonApp } from '../server.js';

// Fixes for the independent review of PR #186: B1 (parser saves), S1 (migration transaction),
// S2 (impossible dates), S3 (unreadable legacy rows), S4 (503 status), plus the shared reading rule.

const tempDirs: string[] = [];
const activeApps: DaemonApp[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-pr186-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeApps.length > 0) await activeApps.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('one reading rule for reminder times (B1, S2)', () => {
  it('converts a zone-less time with the supplied offset', () => {
    // 15:00 at UTC+01:00 is 14:00Z.
    expect(normalizeDueAt('2026-11-29T15:00:00', { utcOffsetMinutes: 60 })).toBe(
      '2026-11-29T14:00:00.000Z',
    );
  });

  it('reads a zone-less time in the machine zone when no offset is supplied', () => {
    expect(normalizeDueAt('2026-11-29T15:00:00')).toBe(new Date(2026, 10, 29, 15, 0, 0).toISOString());
  });

  it('converts an offset time to UTC, ignoring the supplied offset', () => {
    expect(normalizeDueAt('2026-11-29T15:00:00+02:00', { utcOffsetMinutes: -300 })).toBe(
      '2026-11-29T13:00:00.000Z',
    );
  });

  it('accepts the space form used by old rows', () => {
    expect(normalizeDueAt('2026-11-28 10:00', { utcOffsetMinutes: 0 })).toBe('2026-11-28T10:00:00.000Z');
  });

  it('rejects impossible calendar dates instead of rolling them over (S2)', () => {
    expect(normalizeDueAt('2026-02-30T10:00Z')).toBeNull();
    expect(normalizeDueAt('2026-02-29')).toBeNull();
    expect(normalizeDueAt('2024-02-29')).toBe('2024-02-29T00:00:00.000Z');
    expect(normalizeDueAt('2026-11-29T25:00:00Z')).toBeNull();
  });

  it('rejects unreadable text', () => {
    expect(normalizeDueAt('tomorrow 5pm')).toBeNull();
    expect(normalizeDueAt('')).toBeNull();
  });
});

describe('parse route never fails the save on a provider time (B1)', () => {
  async function startWithFakeOllama(dueAt: string) {
    const dir = createTempDir();
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
      AI_PROVIDER: 'ollama',
    });
    const fetchFn = (async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/chat')) {
        const content = JSON.stringify({
          mode: 'reminder',
          title: 'Pay rent',
          body: 'Pay rent',
          dueAt,
        });
        return new Response(JSON.stringify({ message: { content } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    const app = createDaemonApp({ config, dataDir: dir, startSchedulers: false, fetchFn });
    activeApps.push(app);
    const addr = await app.listen();
    return { base: `http://${addr.host}:${addr.port}`, authToken: app.authToken };
  }

  async function parseAndList(base: string, authToken: string) {
    const authHeaders = { Authorization: `Bearer ${authToken}` };
    const res = await fetch(`${base}/api/parse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ text: 'remind me to pay rent', autoSave: true, utcOffsetMinutes: 60 }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    const items = (await (
      await fetch(`${base}/api/items`, { headers: authHeaders })
    ).json()) as {
      items: Array<{ title: string; dueAt?: string }>;
    };
    return { status: res.status, body, items: items.items };
  }

  it('saves a zone-less provider time, read in the request zone', async () => {
    const { base, authToken } = await startWithFakeOllama('2026-11-29T15:00:00');
    const { status, items } = await parseAndList(base, authToken);
    expect(status).toBe(200);
    expect(items.find((i) => i.title === 'Pay rent')?.dueAt).toBe('2026-11-29T14:00:00.000Z');
  });

  it('saves an offset provider time as UTC', async () => {
    const { base, authToken } = await startWithFakeOllama('2026-11-29T15:00:00+02:00');
    const { status, items } = await parseAndList(base, authToken);
    expect(status).toBe(200);
    expect(items.find((i) => i.title === 'Pay rent')?.dueAt).toBe('2026-11-29T13:00:00.000Z');
  });

  it('saves an unreadable provider time without a due time and says so', async () => {
    const { base, authToken } = await startWithFakeOllama('tomorrow at 5pm');
    const { status, body, items } = await parseAndList(base, authToken);
    expect(status).toBe(200);
    const saved = items.find((i) => i.title === 'Pay rent');
    expect(saved).toBeDefined();
    expect(saved?.dueAt).toBeUndefined();
    expect(JSON.stringify(body)).toContain('The reminder time was not understood');
  });
});

describe('reminder migration and stored times (S1, S3)', () => {
  it('rewrites 20,000 legacy rows in one transaction, and a second open changes nothing', () => {
    const dir = createTempDir();
    const first = new DaemonStore(dir);
    const now = new Date().toISOString();
    const insert = first.db.prepare(
      `INSERT INTO items (id, mode, title, body, due_at, sender_id, sender_handle, sender_kind,
         status, visibility, swm_synced, created_at, updated_at)
       VALUES (?, 'reminder', 'Legacy', '', '2026-11-28 10:00', 'sender', '@owner', 'human',
         'active', 'private', 0, ?, ?)`,
    );
    first.db.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < 20_000; i += 1) insert.run(`legacy_${i}`, now, now);
    first.db.exec('COMMIT');
    first.close();

    const expected = new Date(2026, 10, 28, 10, 0, 0).toISOString();
    const started = Date.now();
    const migrated = new DaemonStore(dir);
    const firstOpenMs = Date.now() - started;
    const count = (store: DaemonStore) =>
      (store.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE due_at = ?`).get(expected) as {
        n: number;
      }).n;
    expect(count(migrated)).toBe(20_000);
    migrated.close();

    const again = Date.now();
    const reopened = new DaemonStore(dir);
    const secondOpenMs = Date.now() - again;
    expect(count(reopened)).toBe(20_000);
    reopened.close();

    // Generous bounds for a loaded host: the old row-by-row loop took minutes.
    expect(firstOpenMs).toBeLessThan(30_000);
    expect(secondOpenMs).toBeLessThan(10_000);
  }, 120_000);

  it('stores a synced offset time as UTC so it fires without a restart', () => {
    const store = new DaemonStore(createTempDir());
    try {
      const seed = store.createItem({ mode: 'reminder', title: 'Seed', body: '', visibility: 'private' });
      store.upsertExternalItem({ ...seed, id: 'item_synced', dueAt: '2026-11-28T10:00:00+02:00' });
      expect(store.getItemById('item_synced')?.dueAt).toBe('2026-11-28T08:00:00.000Z');
      store.upsertExternalItem({ ...seed, id: 'item_synced', dueAt: '2026-11-28T12:00:00+02:00' });
      expect(store.getItemById('item_synced')?.dueAt).toBe('2026-11-28T10:00:00.000Z');
      expect(store.getDueReminders('2026-11-28T10:00:00.000Z').map((i) => i.id)).toEqual([
        'item_synced',
      ]);
    } finally {
      store.close();
    }
  });

  it('keeps an unreadable legacy time as text, never fires it, and keeps it on title-only edits', () => {
    const dir = createTempDir();
    const first = new DaemonStore(dir);
    const reminder = first.createItem({
      mode: 'reminder',
      title: 'Odd time',
      body: '',
      dueAt: '2026-11-28T08:00:00Z',
      visibility: 'private',
    });
    first.db.prepare(`UPDATE items SET due_at = ? WHERE id = ?`).run('tomorrow 5pm', reminder.id);
    first.close();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reopened = new DaemonStore(dir);
    try {
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('1 reminder(s)');
      const raw = reopened.db.prepare(`SELECT due_at FROM items WHERE id = ?`).get(reminder.id) as {
        due_at: string;
      };
      expect(raw.due_at).toBe('tomorrow 5pm');
      expect(reopened.getDueReminders('2100-01-01T00:00:00.000Z').map((i) => i.id)).toEqual([]);

      reopened.updateItem(reminder.id, { title: 'Renamed only' });
      const afterEdit = reopened.db.prepare(`SELECT due_at FROM items WHERE id = ?`).get(reminder.id) as {
        due_at: string;
      };
      expect(afterEdit.due_at).toBe('tomorrow 5pm');
    } finally {
      reopened.close();
    }
  });
});
