// SPDX-License-Identifier: GPL-3.0-or-later
import type { HandoffRun } from '@dkg-mini/shared';
import { describe, expect, it } from 'vitest';
import { mergeRun, mergeRunList } from '../runState';

const run = (status: HandoffRun['status'], updatedAt: string, runId = 'run_1'): HandoffRun => ({
  runId,
  itemId: 'item_1',
  taskId: 'task_1',
  targetHandle: '@me/opencode',
  status,
  stepsUsed: status === 'completed' ? 1 : 0,
  maxSteps: 15,
  startedAt: '2026-11-28T10:00:00.000Z',
  updatedAt,
});

describe('handoff run updates (#139)', () => {
  const early = '2026-11-28T10:00:01.000Z';
  const late = '2026-11-28T10:00:02.000Z';

  it('keeps "completed" when the older "running" approval reply arrives after it', () => {
    const afterEvent = mergeRun([run('awaiting_approval', '2026-11-28T10:00:00.000Z')], run('completed', late));
    const afterReply = mergeRun(afterEvent, run('running', early));
    expect(afterReply.map((r) => r.status)).toEqual(['completed']);
  });

  it('keeps the finished state when both carry the same time', () => {
    expect(mergeRun([run('completed', late)], run('running', late))[0]!.status).toBe('completed');
  });

  it('takes a newer state, including a pause for approval after running', () => {
    expect(mergeRun([run('running', early)], run('awaiting_approval', late))[0]!.status).toBe('awaiting_approval');
    expect(mergeRun([run('awaiting_approval', early)], run('running', late))[0]!.status).toBe('running');
  });

  it('puts a new run first and updates a known one in place', () => {
    const runs = mergeRun([run('failed', early, 'old')], run('running', late, 'new'));
    expect(runs.map((r) => r.runId)).toEqual(['new', 'old']);
    expect(mergeRun(runs, run('failed', late, 'old')).map((r) => r.runId)).toEqual(['new', 'old']);
  });

  it('does not let a slow list reply undo or drop what arrived while it was loading', () => {
    const requestedAt = Date.parse('2026-11-28T10:00:01.500Z');
    const current = [run('queued', late, 'brand_new'), run('completed', late)];
    const merged = mergeRunList(current, [run('running', early)], requestedAt);
    expect(merged.map((r) => [r.runId, r.status])).toEqual([
      ['brand_new', 'queued'],
      ['run_1', 'completed'],
    ]);
  });

  it('drops a run the daemon no longer lists', () => {
    expect(mergeRunList([run('completed', early)], [], Date.parse(late))).toEqual([]);
  });
});
