// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkspaceItem } from '@dkg-mini/shared';

/** Upper bound for one wait, so a clock jump or a sleeping machine cannot delay an alarm for long. */
export const MAX_REMINDER_WAIT_MS = 15 * 60_000;

interface PendingReminder {
  item: WorkspaceItem;
  dueMs: number;
}

function pendingDueTimes(
  items: WorkspaceItem[],
  triggered: ReadonlySet<string>,
): PendingReminder[] {
  const pending: PendingReminder[] = [];
  for (const item of items) {
    if (item.mode !== 'reminder' || item.status !== 'active' || !item.dueAt) continue;
    if (triggered.has(item.id)) continue;
    const dueMs = Date.parse(item.dueAt);
    if (!Number.isNaN(dueMs)) pending.push({ item, dueMs });
  }
  return pending;
}

export function dueReminders(
  items: WorkspaceItem[],
  triggered: ReadonlySet<string>,
  nowMs: number,
): WorkspaceItem[] {
  return pendingDueTimes(items, triggered)
    .filter((p) => p.dueMs <= nowMs)
    .map((p) => p.item);
}

/** Milliseconds until the next reminder is due, or null when there is nothing to wait for. */
export function nextReminderDelayMs(
  items: WorkspaceItem[],
  triggered: ReadonlySet<string>,
  nowMs: number,
): number | null {
  const future = pendingDueTimes(items, triggered)
    .map((p) => p.dueMs - nowMs)
    .filter((ms) => ms > 0);
  if (future.length === 0) return null;
  return Math.min(MAX_REMINDER_WAIT_MS, Math.min(...future));
}
