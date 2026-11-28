// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { WorkspaceItem } from '@dkg-mini/shared';
import { isOwnSendEcho, rememberCapped, routePeek } from '../lib/notifications';
import { MAX_REMINDER_WAIT_MS, dueReminders, nextReminderDelayMs } from '../lib/reminders';

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const reminder = (id: string, offsetMs: number, status: WorkspaceItem['status'] = 'active') =>
  ({ id, mode: 'reminder', status, dueAt: new Date(NOW + offsetMs).toISOString() }) as WorkspaceItem;

describe('next reminder wait', () => {
  it('waits for the earliest future reminder only', () => {
    const items = [reminder('late', 90_000), reminder('soon', 30_000), reminder('past', -5)];
    expect(nextReminderDelayMs(items, new Set(), NOW)).toBe(30_000);
    expect(dueReminders(items, new Set(), NOW).map((i) => i.id)).toEqual(['past']);
  });

  it('needs no timer when nothing is pending', () => {
    const items = [reminder('done', 30_000, 'done'), reminder('fired', 30_000)];
    expect(nextReminderDelayMs(items, new Set(['fired']), NOW)).toBeNull();
    expect(nextReminderDelayMs([], new Set(), NOW)).toBeNull();
  });

  it('caps a long wait so a sleeping machine is re-checked', () => {
    expect(nextReminderDelayMs([reminder('far', 86_400_000)], new Set(), NOW)).toBe(
      MAX_REMINDER_WAIT_MS,
    );
  });
});

describe('notification routing', () => {
  const sent = new Map([['item_1', 'Hello team']]);
  const base = { ownEcho: false, collapsedNativeWindow: false, focusDnd: false, alreadyNotified: false };

  it('recognises the echo of a message this user sent', () => {
    expect(isOwnSendEcho({ itemId: 'item_1', title: 'Hello team' }, sent)).toBe(true);
    expect(routePeek({ ...base, ownEcho: true })).toBe('none');
  });

  it('keeps a later notice about the user’s own item, such as an approval request', () => {
    expect(isOwnSendEcho({ itemId: 'item_1', title: 'Approval needed: Hello team' }, sent)).toBe(false);
    expect(isOwnSendEcho({ itemId: 'item_2', title: 'Hello team' }, sent)).toBe(false);
  });

  it('uses a toast in the open panel and a system notification when collapsed', () => {
    expect(routePeek(base)).toBe('toast');
    expect(routePeek({ ...base, collapsedNativeWindow: true })).toBe('native');
  });

  it('does not notify twice, or during Focus mode, when collapsed', () => {
    expect(routePeek({ ...base, collapsedNativeWindow: true, alreadyNotified: true })).toBe('none');
    expect(routePeek({ ...base, collapsedNativeWindow: true, focusDnd: true })).toBe('none');
  });
});

describe('bounded notification memory', () => {
  it('keeps only the newest entries in a long-running app', () => {
    const memory = new Map<string, number>();
    for (let i = 0; i < 1000; i++) rememberCapped(memory, `item_${i}`, i, 50);
    expect(memory.size).toBe(50);
    expect(memory.has('item_949')).toBe(false);
    expect(memory.get('item_999')).toBe(999);
    rememberCapped(memory, 'item_950', 1, 50);
    rememberCapped(memory, 'item_new', 2, 50);
    expect(memory.has('item_950')).toBe(true);
  });
});
