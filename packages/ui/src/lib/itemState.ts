// SPDX-License-Identifier: GPL-3.0-or-later
import type { ActorIdentity, RecipientRef, WorkspaceItem } from '@dkg-mini/shared';

/**
 * What can honestly be said about where an item is, from the fields the daemon
 * returns today. Nothing here claims delivery or encryption: the daemon reports
 * neither per item. `swmSynced` only means the sender's own DKG node accepted it.
 */
export type DeliveryKind =
  | 'device'
  | 'private_unsent'
  | 'waiting'
  | 'sent_to_node'
  | 'received'
  | 'verifiable';

export interface DeliveryState {
  kind: DeliveryKind;
  label: string;
  detail: string;
  /** True when asking the daemon to sync again makes sense. */
  canRetry: boolean;
}

export type DeliveryItem = Pick<
  WorkspaceItem,
  'visibility' | 'swmSynced' | 'dkgUal' | 'senderId' | 'senderHandle' | 'recipient' | 'recipients'
>;

/** Ids and lower-case handles that belong to this device: you and your local agents. */
export function ownActorKeys(self: ActorIdentity, localAgents: ActorIdentity[] = []): Set<string> {
  const keys = new Set<string>();
  for (const actor of [self, ...localAgents]) {
    keys.add(actor.actorId);
    keys.add(actor.handle.toLowerCase());
  }
  return keys;
}

function isOwn(keys: Set<string>, actorId: string | undefined, handle: string): boolean {
  return (actorId !== undefined && keys.has(actorId)) || keys.has(handle.toLowerCase());
}

function recipientsOf(item: DeliveryItem): RecipientRef[] {
  if (item.recipients && item.recipients.length > 0) return item.recipients;
  return item.recipient ? [item.recipient] : [];
}

export function deliveryState(item: DeliveryItem, ownKeys: Set<string>): DeliveryState {
  if (item.visibility === 'private') {
    const meantForOthers = recipientsOf(item).some(
      (r) => r.kind !== 'self' && !isOwn(ownKeys, r.actorId, r.handle),
    );
    return meantForOthers
      ? {
          kind: 'private_unsent',
          label: 'Only on this device',
          detail: 'Saved as private. It has not been sent to anyone.',
          canRetry: false,
        }
      : {
          kind: 'device',
          label: 'Saved on this device',
          detail: 'Private. It stays on this device.',
          canRetry: false,
        };
  }
  if (item.dkgUal) {
    return {
      kind: 'verifiable',
      label: 'Verifiable Memory',
      detail: `The background service reports a Verifiable Memory ID: ${item.dkgUal}`,
      canRetry: false,
    };
  }
  if (!isOwn(ownKeys, item.senderId, item.senderHandle)) {
    return {
      kind: 'received',
      label: 'Received',
      detail: 'This arrived on this device from the sender.',
      canRetry: false,
    };
  }
  return item.swmSynced
    ? {
        kind: 'sent_to_node',
        label: 'Sent to DKG node',
        detail: 'Your DKG node accepted it. Delivery to the recipient is not confirmed.',
        canRetry: false,
      }
    : {
        kind: 'waiting',
        label: 'Waiting to sync',
        detail: 'Saved on this device. It has not been sent yet.',
        canRetry: true,
      };
}

/**
 * A full list fetched at `requestedAtMs` must not clobber live items that
 * arrived while the request was in flight (#220).
 */
export function mergeItemList(
  current: WorkspaceItem[],
  fetched: WorkspaceItem[],
  requestedAtMs: number,
): WorkspaceItem[] {
  const known = new Map(current.map((item) => [item.id, item]));
  const merged = fetched.map((item) => {
    const mine = known.get(item.id);
    return mine && Date.parse(mine.updatedAt) > Date.parse(item.updatedAt) ? mine : item;
  });
  const fetchedIds = new Set(fetched.map((item) => item.id));
  const arrivedMeanwhile = current.filter((item) => {
    if (fetchedIds.has(item.id)) return false;
    const updatedAt = Date.parse(item.updatedAt) || 0;
    const createdAt = Date.parse(item.createdAt) || 0;
    return Math.max(updatedAt, createdAt) >= requestedAtMs;
  });
  return [...arrivedMeanwhile, ...merged];
}
