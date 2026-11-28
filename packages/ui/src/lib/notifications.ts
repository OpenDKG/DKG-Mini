// SPDX-License-Identifier: GPL-3.0-or-later

/** The parts of a `peek_notification` event that decide how it is shown. */
export interface PeekRef {
  title: string;
  itemId?: string;
}

/**
 * The daemon announces every outbound item, including the ones this user just sent.
 * Such an echo repeats the item's own title. A later notice about the same item
 * ("Approval needed: ...") has a different title and must still be shown.
 */
export function isOwnSendEcho(peek: PeekRef, ownSentTitles: ReadonlyMap<string, string>): boolean {
  if (!peek.itemId) return false;
  return ownSentTitles.get(peek.itemId) === peek.title;
}

/** Enough to cover any burst; these lookups only matter for a few seconds after an event. */
export const MAX_REMEMBERED_NOTICES = 200;

/** Insert into a bounded memory, dropping the oldest entry, so a long-running app cannot grow. */
export function rememberCapped<K, V>(
  memory: Map<K, V>,
  key: K,
  value: V,
  max = MAX_REMEMBERED_NOTICES,
): void {
  memory.delete(key);
  memory.set(key, value);
  while (memory.size > max) {
    memory.delete(memory.keys().next().value as K);
  }
}

export type PeekRoute = 'toast' | 'native' | 'none';

export function routePeek(input: {
  ownEcho: boolean;
  /** Desktop app with the window collapsed or hidden: a 44-76 px window cannot hold a toast. */
  collapsedNativeWindow: boolean;
  focusDnd: boolean;
  /** A system notification for this item was already sent by the inbox delivery event. */
  alreadyNotified: boolean;
}): PeekRoute {
  if (input.ownEcho) return 'none';
  if (!input.collapsedNativeWindow) return 'toast';
  if (input.focusDnd || input.alreadyNotified) return 'none';
  return 'native';
}
