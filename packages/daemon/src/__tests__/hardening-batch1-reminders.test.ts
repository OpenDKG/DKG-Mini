// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CreateItemRequestSchema, normalizeDueAt } from '@dkg-mini/shared';
import { DaemonStore } from '../db.js';

// Issue #113: reminder due times with a UTC offset must fire at the right instant,
// and unreadable dates must be rejected, not stored and never fired.

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-reminder-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('normalizeDueAt (#113)', () => {
  it('converts Z and UTC-offset times to canonical UTC', () => {
    expect(normalizeDueAt('2026-11-28T08:00:00Z')).toBe('2026-11-28T08:00:00.000Z');
    expect(normalizeDueAt('2026-11-28T10:00:00+02:00')).toBe('2026-11-28T08:00:00.000Z');
    expect(normalizeDueAt('2026-11-28T03:00:00-05:00')).toBe('2026-11-28T08:00:00.000Z');
    // Only the extended form with a colon is accepted (e.g. +02:00, not +0200).
    expect(normalizeDueAt('2026-11-28T10:00:00+0200')).toBeNull();
  });

  it('accepts a date-only value as UTC midnight', () => {
    expect(normalizeDueAt('2026-11-28')).toBe('2026-11-28T00:00:00.000Z');
  });

  it('reads a time without a zone in the machine zone, and rejects unreadable text', () => {
    // Zone-less times are read in the local zone (see the review rule in protocol.ts).
    expect(normalizeDueAt('2026-11-28T10:00')).toBe(new Date(2026, 10, 28, 10, 0).toISOString());
    expect(normalizeDueAt('tomorrow at 5pm')).toBeNull();
    expect(normalizeDueAt('2026-13-45T10:00Z')).toBeNull();
    expect(normalizeDueAt('')).toBeNull();
  });
});

describe('CreateItemRequestSchema dueAt validation (#113)', () => {
  const base = { mode: 'reminder', title: 'Call supplier' };

  it('rejects unreadable dueAt with a validation error', () => {
    const result = CreateItemRequestSchema.safeParse({ ...base, dueAt: 'tomorrow at 5pm' });
    expect(result.success).toBe(false);
  });

  it('accepts a dueAt with Z or a UTC offset', () => {
    expect(CreateItemRequestSchema.safeParse({ ...base, dueAt: '2026-11-28T08:00:00Z' }).success).toBe(
      true,
    );
    expect(
      CreateItemRequestSchema.safeParse({ ...base, dueAt: '2026-11-28T10:00:00+02:00' }).success,
    ).toBe(true);
  });
});

describe('DaemonStore reminder times (#113)', () => {
  it('stores an offset time as UTC and fires it at the right instant', () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      // 10:00 at +02:00 is 08:00Z.
      const reminder = store.createItem({
        mode: 'reminder',
        title: 'Offset reminder',
        body: '',
        dueAt: '2026-11-28T10:00:00+02:00',
        visibility: 'private',
      });
      expect(reminder.dueAt).toBe('2026-11-28T08:00:00.000Z');

      // Just before the instant: not due. At the instant: due.
      expect(store.getDueReminders('2026-11-28T07:59:59.999Z').map((i) => i.id)).toEqual([]);
      expect(store.getDueReminders('2026-11-28T08:00:00.000Z').map((i) => i.id)).toEqual([
        reminder.id,
      ]);
    } finally {
      store.close();
    }
  });

  it('normalises an offset dueAt on update', () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const reminder = store.createItem({
        mode: 'reminder',
        title: 'Move me',
        body: '',
        dueAt: '2026-11-28T08:00:00Z',
        visibility: 'private',
      });
      const updated = store.updateItem(reminder.id, { dueAt: '2026-11-28T12:00:00+02:00' });
      expect(updated?.dueAt).toBe('2026-11-28T10:00:00.000Z');
    } finally {
      store.close();
    }
  });

  it('rewrites existing offset rows to UTC when the store is opened again', () => {
    const dir = createTempDir();
    const first = new DaemonStore(dir);
    const reminder = first.createItem({
      mode: 'reminder',
      title: 'Legacy row',
      body: '',
      dueAt: '2026-11-28T08:00:00Z',
      visibility: 'private',
    });
    // Simulate a row written before this fix.
    first.db
      .prepare(`UPDATE items SET due_at = ? WHERE id = ?`)
      .run('2026-11-28T10:00:00+02:00', reminder.id);
    first.close();

    const reopened = new DaemonStore(dir);
    try {
      const row = reopened.db.prepare(`SELECT due_at FROM items WHERE id = ?`).get(reminder.id) as {
        due_at: string;
      };
      expect(row.due_at).toBe('2026-11-28T08:00:00.000Z');
      expect(reopened.getDueReminders('2026-11-28T08:00:00.000Z').map((i) => i.id)).toEqual([
        reminder.id,
      ]);
    } finally {
      reopened.close();
    }
  });
});
