// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { PendingSave, SavedLate } from '../drafts';
import { composerNotice } from '../saveMessages';

describe('what the composer says (#137, #99)', () => {
  const waiting = (problem?: PendingSave['problem']): PendingSave => ({
    id: 's1',
    source: 'composer',
    mode: 'note',
    queuedAt: '2026-11-28T10:00:00.000Z',
    text: 'x',
    ...(problem ? { problem } : {}),
  });
  const savedLate: SavedLate = { itemId: 'i', mode: 'note', title: 'x', savedAt: 'now' };
  const base = {
    waiting: undefined,
    saving: false,
    daemonOnline: true,
    durable: true,
    savedLate: null,
    hint: null,
    onRetry: () => {},
    onCancel: () => {},
    onDismissSaved: () => {},
  };

  it.each<[PendingSave['problem'], RegExp]>([
    [{ kind: 'unreachable', message: 'Failed to fetch' }, /^Not saved yet: .*can't be reached.*will be saved when/],
    [{ kind: 'failed', message: 'disk is full' }, /^Not saved: .*disk is full\. Your text stays here/],
    [{ kind: 'rejected', message: 'Too many messages' }, /^Not saved: Too many messages\. Your text stays here/],
    [undefined, /^Not saved yet/],
  ])('while a save waits (%o) it warns and never says saved', (problem, pattern) => {
    const notice = composerNotice({ ...base, waiting: waiting(problem), savedLate });
    expect(notice?.tone).toBe('warning');
    expect(notice?.text).toMatch(pattern);
  });

  it('says saved only once nothing waits and a late save was confirmed', () => {
    expect(composerNotice({ ...base, savedLate })).toMatchObject({ tone: 'success' });
    expect(composerNotice({ ...base, savedLate })?.text).toMatch(/^Saved now: “x” is in Notes/);
    expect(composerNotice({ ...base, waiting: waiting(), saving: true })?.tone).toBe('saving');
    expect(composerNotice(base)).toBeNull();
  });

  it('warns when the draft could not be stored for a reload', () => {
    const notice = composerNotice({
      ...base,
      durable: false,
      waiting: waiting({ kind: 'unreachable', message: '' }),
    });
    expect(notice?.text).toMatch(/Keep this window open/);
  });
});
