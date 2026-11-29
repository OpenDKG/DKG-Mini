// SPDX-License-Identifier: GPL-3.0-or-later
import type { HandoffRun } from '@dkg-mini/shared';

/**
 * Handoff run updates arrive over two channels (HTTP replies and WebSocket
 * events) in any order. An older state must never replace a newer one (#139).
 */
const PROGRESS: Record<string, number> = {
  queued: 0,
  awaiting_approval: 1,
  accepted: 2,
  running: 3,
};
const FINISHED = 4;

const progressOf = (run: HandoffRun): number => PROGRESS[run.status] ?? FINISHED;

export function isStaleRunUpdate(incoming: HandoffRun, current: HandoffRun): boolean {
  const incomingAt = Date.parse(incoming.updatedAt);
  const currentAt = Date.parse(current.updatedAt);
  if (Number.isFinite(incomingAt) && Number.isFinite(currentAt) && incomingAt !== currentAt) {
    return incomingAt < currentAt;
  }
  return progressOf(incoming) < progressOf(current);
}

/** New runs go first; a known run is updated where it is. */
export function mergeRun(runs: HandoffRun[], incoming: HandoffRun): HandoffRun[] {
  const index = runs.findIndex((r) => r.runId === incoming.runId);
  if (index === -1) return [incoming, ...runs];
  if (isStaleRunUpdate(incoming, runs[index]!)) return runs;
  const next = runs.slice();
  next[index] = incoming;
  return next;
}

/**
 * Applies a full list fetched at `requestedAtMs`. Updates that arrived while the
 * request was on its way are kept.
 */
export function mergeRunList(
  current: HandoffRun[],
  fetched: HandoffRun[],
  requestedAtMs: number,
): HandoffRun[] {
  const known = new Map(current.map((r) => [r.runId, r]));
  const merged = fetched.map((run) => {
    const mine = known.get(run.runId);
    return mine && isStaleRunUpdate(run, mine) ? mine : run;
  });
  const fetchedIds = new Set(fetched.map((r) => r.runId));
  const arrivedMeanwhile = current.filter(
    (r) => !fetchedIds.has(r.runId) && Date.parse(r.updatedAt) >= requestedAtMs,
  );
  return [...arrivedMeanwhile, ...merged];
}
