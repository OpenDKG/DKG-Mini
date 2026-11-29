// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-or-later
// Draft persistence and replay (#137, #99).
import type {
  CreateItemRequest,
  ParseIntentRequest,
  ParseIntentResult,
  WorkspaceItem,
} from '@dkg-mini/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_TEXT_DRAFT,
  PARSE_TIMEOUT_MS,
  SaveFailedError,
  buildComposerRequest,
  classifySaveError,
  clearTextDraftIfEquals,
  commitPendingSave,
  composerPendingSave,
  findPendingSave,
  pendingSavesAreDurable,
  queueComposerSave,
  queueFormSave,
  readPendingSaves,
  readTextDraft,
  removePendingSave,
  resetDraftMemoryForTests,
  writeTextDraft,
  type ComposerInput,
  type SaveApi,
} from '../drafts';

class HttpFailure extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

type Behaviour = 'ok' | 'down' | 'dies-after-saving' | 'error-500' | 'refused';

/** A daemon that keeps items, and can be down or lose the reply after saving. */
class FakeDaemon implements SaveApi {
  items: WorkspaceItem[] = [];
  creates = 0;
  behaviour: Behaviour = 'ok';
  private next = 1;

  private reach(): void {
    if (this.behaviour === 'down') throw new TypeError('Failed to fetch');
  }

  async parseIntent(request: ParseIntentRequest): Promise<{ parsed: ParseIntentResult }> {
    this.reach();
    return {
      parsed: {
        mode: request.preferredMode ?? 'note',
        title: request.text.split('\n')[0]!,
        body: request.text,
        providerUsed: 'heuristic',
      },
    };
  }

  async getItems(): Promise<WorkspaceItem[]> {
    this.reach();
    return this.items.slice();
  }

  async createItem(request: CreateItemRequest): Promise<WorkspaceItem> {
    this.reach();
    this.creates += 1;
    if (this.behaviour === 'error-500') throw new HttpFailure(500, 'SQLITE_FULL: database or disk is full');
    if (this.behaviour === 'refused') throw new HttpFailure(429, 'Too many messages');
    const item = this.seed(request);
    if (this.behaviour === 'dies-after-saving') {
      this.behaviour = 'down';
      throw new TypeError('Failed to fetch');
    }
    return item;
  }

  seed(request: Pick<CreateItemRequest, 'mode' | 'title' | 'body' | 'dueAt'>): WorkspaceItem {
    const item = {
      id: `item_${this.next++}`,
      mode: request.mode,
      title: request.title,
      body: request.body ?? '',
      dueAt: request.dueAt,
      senderId: 'me',
      senderHandle: '@me',
      senderKind: 'human',
      status: 'active',
      visibility: 'private',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as WorkspaceItem;
    this.items.push(item);
    return item;
  }
}

const me = { kind: 'self' as const, actorId: 'me', handle: '@me' };
const input = (text: string, extra: Partial<ComposerInput> = {}): ComposerInput => ({
  text,
  mode: 'note',
  target: { recipient: me, recipients: [me], visibility: 'private' },
  ...extra,
});

/** Typing and pressing Enter, as the app does it. */
function pressEnter(text: string) {
  writeTextDraft(COMPOSER_TEXT_DRAFT, text);
  return queueComposerSave(input(text));
}

/** A page reload: everything in memory is gone, storage stays. */
const reload = () => resetDraftMemoryForTests();

beforeEach(() => {
  window.localStorage.clear();
  resetDraftMemoryForTests();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a save that cannot reach the daemon (#99)', () => {
  it('keeps the text and the pending save across a reload, then saves it exactly once', async () => {
    const daemon = new FakeDaemon();
    daemon.behaviour = 'down';
    const record = pressEnter('milk, eggs\nand the printer ink');

    await expect(commitPendingSave(record.id, daemon)).rejects.toBeInstanceOf(SaveFailedError);
    reload();

    expect(readTextDraft(COMPOSER_TEXT_DRAFT)).toBe('milk, eggs\nand the printer ink');
    expect(composerPendingSave()).toMatchObject({ id: record.id, problem: { kind: 'unreachable' } });
    expect(daemon.items).toHaveLength(0);

    daemon.behaviour = 'ok';
    const result = await commitPendingSave(record.id, daemon);

    expect(result).toMatchObject({ status: 'saved', foundExisting: false });
    expect(daemon.items.map((i) => i.body)).toEqual(['milk, eggs\nand the printer ink']);
    expect(composerPendingSave()).toBeUndefined();
    // Asking again does nothing.
    expect(await commitPendingSave(record.id, daemon)).toEqual({ status: 'gone' });
    expect(daemon.items).toHaveLength(1);
  });

  it('does not save a second copy when the daemon stored the item but the reply was lost', async () => {
    const daemon = new FakeDaemon();
    daemon.behaviour = 'dies-after-saving';
    const record = pressEnter('call the bank');

    const failure = await commitPendingSave(record.id, daemon).catch((err: unknown) => err);
    expect(failure).toMatchObject({ outcomeUnknown: true, problem: { kind: 'unreachable' } });
    reload();
    daemon.behaviour = 'ok';

    const result = await commitPendingSave(record.id, daemon);

    expect(result).toMatchObject({ status: 'saved', foundExisting: true });
    expect(daemon.creates).toBe(1);
    expect(daemon.items).toHaveLength(1);
  });

  it('still saves when an identical item already existed before the first attempt', async () => {
    const daemon = new FakeDaemon();
    daemon.seed({ mode: 'note', title: 'buy milk', body: 'buy milk' });
    const record = pressEnter('buy milk');
    // The look before creating succeeds; the create request itself never arrives.
    vi.spyOn(daemon, 'createItem').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(commitPendingSave(record.id, daemon)).rejects.toBeInstanceOf(SaveFailedError);

    const result = await commitPendingSave(record.id, daemon);

    expect(result).toMatchObject({ status: 'saved', foundExisting: false });
    expect(daemon.items).toHaveLength(2);
  });

  it('recovers the new copy, not the old identical one, after a lost reply', async () => {
    const daemon = new FakeDaemon();
    const old = daemon.seed({ mode: 'note', title: 'buy milk', body: 'buy milk' });
    daemon.behaviour = 'dies-after-saving';
    const record = pressEnter('buy milk');
    await expect(commitPendingSave(record.id, daemon)).rejects.toBeInstanceOf(SaveFailedError);
    daemon.behaviour = 'ok';

    const result = await commitPendingSave(record.id, daemon);

    expect(result.status === 'saved' && result.item.id).not.toBe(old.id);
    expect(daemon.items).toHaveLength(2);
  });

  it('runs one create when two retries start together', async () => {
    const daemon = new FakeDaemon();
    const record = pressEnter('once');

    const [first, second] = await Promise.all([
      commitPendingSave(record.id, daemon),
      commitPendingSave(record.id, daemon),
    ]);

    expect(first).toBe(second);
    expect(daemon.creates).toBe(1);
  });

  it('gives up waiting on a daemon that never answers, and keeps the save', async () => {
    vi.useFakeTimers();
    const daemon = new FakeDaemon();
    vi.spyOn(daemon, 'parseIntent').mockReturnValue(new Promise(() => {}));
    const record = pressEnter('hello');
    const outcome = commitPendingSave(record.id, daemon).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(PARSE_TIMEOUT_MS + 1);

    expect(await outcome).toMatchObject({ problem: { kind: 'unreachable' } });
    expect(findPendingSave(record.id)).toBeDefined();
  });

  it('does not bring back a save the user discarded while it was being sent', async () => {
    const daemon = new FakeDaemon();
    const record = pressEnter('never mind');
    vi.spyOn(daemon, 'parseIntent').mockImplementationOnce(async () => {
      removePendingSave(record.id);
      throw new TypeError('Failed to fetch');
    });

    await expect(commitPendingSave(record.id, daemon)).rejects.toBeInstanceOf(SaveFailedError);

    expect(readPendingSaves()).toEqual([]);
  });

  it('keeps the save in memory, and says so, when the browser refuses to store it', async () => {
    const setItemSpy = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    try {
      const daemon = new FakeDaemon();
      daemon.behaviour = 'down';
      const record = pressEnter('big one');
      await expect(commitPendingSave(record.id, daemon)).rejects.toBeInstanceOf(SaveFailedError);

      expect(pendingSavesAreDurable()).toBe(false);
      expect(findPendingSave(record.id)).toMatchObject({ text: 'big one' });
      expect(readTextDraft(COMPOSER_TEXT_DRAFT)).toBe('big one');
    } finally {
      setItemSpy.mockRestore();
    }
  });
});

describe('a save the daemon answers with an error (#137)', () => {
  it('keeps the text and the reason after a server error and a reload', async () => {
    const daemon = new FakeDaemon();
    daemon.behaviour = 'error-500';
    const record = pressEnter('the long note I do not want to retype');

    await expect(commitPendingSave(record.id, daemon)).rejects.toMatchObject({
      problem: { kind: 'failed', message: 'SQLITE_FULL: database or disk is full' },
    });
    reload();

    expect(readTextDraft(COMPOSER_TEXT_DRAFT)).toBe('the long note I do not want to retype');
    expect(composerPendingSave()?.problem?.message).toContain('SQLITE_FULL');
  });

  it('records a refusal as final, with no unknown outcome', async () => {
    const daemon = new FakeDaemon();
    daemon.behaviour = 'refused';
    const record = pressEnter('spam spam');

    await expect(commitPendingSave(record.id, daemon)).rejects.toMatchObject({
      outcomeUnknown: false,
      problem: { kind: 'rejected' },
    });

    expect(composerPendingSave()?.matchIdsBefore).toBeUndefined();
    expect(composerPendingSave()?.request).toBeUndefined();
  });

  it.each<[unknown, string]>([
    [new TypeError('Failed to fetch'), 'unreachable'],
    [new HttpFailure(502, 'Bad gateway'), 'unreachable'],
    [new HttpFailure(500, 'boom'), 'failed'],
    [new HttpFailure(400, 'bad'), 'rejected'],
    [new HttpFailure(403, 'blocked'), 'rejected'],
    [new Error('surprise'), 'failed'],
  ])('classifies %s as %s', (err, kind) => {
    expect(classifySaveError(err).kind).toBe(kind);
  });
});

describe('the composer draft', () => {
  it('is cleared by a confirmation only if it still holds the saved text', () => {
    writeTextDraft(COMPOSER_TEXT_DRAFT, 'first thought, and more typed since');
    expect(clearTextDraftIfEquals(COMPOSER_TEXT_DRAFT, 'first thought')).toBe(false);
    expect(readTextDraft(COMPOSER_TEXT_DRAFT)).toBe('first thought, and more typed since');

    expect(clearTextDraftIfEquals(COMPOSER_TEXT_DRAFT, 'first thought, and more typed since')).toBe(true);
    reload();
    expect(readTextDraft(COMPOSER_TEXT_DRAFT)).toBe('');
  });

  it('has one waiting save, reused only for the same text, mode, target and files', () => {
    const first = queueComposerSave(input('a'));
    expect(queueComposerSave(input('a ')).id).toBe(first.id);

    const bob = { kind: 'human' as const, handle: '@bob' };
    const toBob = queueComposerSave(
      input('a', { target: { recipient: bob, recipients: [bob], visibility: 'team_swm' } }),
    );
    expect(toBob.id).not.toBe(first.id);
    const withFile = queueComposerSave(input('a', { attachmentIds: ['att_1'] }));
    expect(withFile.id).not.toBe(toBob.id);
    expect(readPendingSaves().filter((r) => r.source === 'composer')).toHaveLength(1);
  });

  it('counts "in 10 minutes" from when it was typed, not from when it could be parsed', () => {
    const typedAt = new Date('2026-11-28T10:00:00.000Z');
    const record = queueComposerSave(input('remind me in 10 minutes to stretch', { mode: 'reminder' }), typedAt);
    const parsedAt = new Date('2026-11-28T10:07:00.000Z');
    const request = buildComposerRequest(
      {
        mode: 'reminder',
        title: 'stretch',
        body: 'stretch',
        dueAt: '2026-11-28T10:17:00.000Z',
        providerUsed: 'heuristic',
      },
      record,
      parsedAt,
    );
    expect(request.dueAt).toBe('2026-11-28T10:10:00.000Z');
  });
});

describe('form saves', () => {
  const request = (taskId: string): CreateItemRequest => ({
    mode: 'handoff',
    title: 'Run the audit',
    body: 'Run the audit',
    visibility: 'private',
    handoff: { taskId } as CreateItemRequest['handoff'],
  });

  it('gives an unchanged resubmission its earlier record, so a lost reply cannot duplicate it', async () => {
    const daemon = new FakeDaemon();
    daemon.behaviour = 'dies-after-saving';
    const first = queueFormSave(request('task_1'));
    await expect(commitPendingSave(first.id, daemon)).rejects.toBeInstanceOf(SaveFailedError);
    daemon.behaviour = 'ok';

    const again = queueFormSave(request('task_2'));
    expect(again.id).toBe(first.id);
    await commitPendingSave(again.id, daemon);

    expect(daemon.items).toHaveLength(1);
  });

  it('does not disturb the composer record', () => {
    const composer = queueComposerSave(input('typed'));
    queueFormSave(request('task_1'));
    expect(composerPendingSave()?.id).toBe(composer.id);
  });
});
