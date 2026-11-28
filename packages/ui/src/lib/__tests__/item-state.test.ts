// SPDX-License-Identifier: GPL-3.0-or-later
// What each card may claim (#140, #141).
import type { ActorIdentity, WorkspaceItem } from '@dkg-mini/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageWorkspace } from '../../components/workspace/MessageWorkspace';
import { deliveryState, ownActorKeys, type DeliveryItem } from '../itemState';

const self = { actorId: 'me', kind: 'human', handle: '@me', displayName: 'Me' } as ActorIdentity;
const agent = { actorId: 'agent1', kind: 'agent', handle: '@me/opencode' } as ActorIdentity;
const own = ownActorKeys(self, [agent]);
const bob = { kind: 'human' as const, actorId: 'bob', handle: '@bob' };

const item = (extra: Partial<DeliveryItem> = {}): DeliveryItem => ({
  senderId: 'me',
  senderHandle: '@me',
  visibility: 'private',
  swmSynced: false,
  ...extra,
});

describe('delivery state labels', () => {
  it.each<[string, DeliveryItem, string, string, boolean]>([
    ['a private note', item(), 'device', 'Saved on this device', false],
    ['a private message to your own agent', item({ recipient: { kind: 'agent', actorId: 'agent1', handle: '@me/opencode' } }), 'device', 'Saved on this device', false],
    ['a private message to someone else', item({ recipient: bob }), 'private_unsent', 'Only on this device', false],
    ['a private item even if flagged synced', item({ swmSynced: true }), 'device', 'Saved on this device', false],
    ['a shared message the node has not accepted', item({ visibility: 'team_swm', recipient: bob }), 'waiting', 'Waiting to sync', true],
    ['a shared message the node accepted', item({ visibility: 'team_swm', recipient: bob, swmSynced: true }), 'sent_to_node', 'Sent to DKG node', false],
    ['a message from someone else', item({ visibility: 'team_swm', senderId: 'bob', senderHandle: '@bob', swmSynced: true }), 'received', 'Received', false],
    ['an anchored item with an id', item({ visibility: 'verifiable_vm', dkgUal: 'did:dkg:x/1' }), 'verifiable', 'Verifiable Memory', false],
    ['an anchor request without an id', item({ visibility: 'verifiable_vm' }), 'waiting', 'Waiting to sync', true],
  ])('describes %s', (_name, value, kind, label, canRetry) => {
    expect(deliveryState(value, own)).toMatchObject({ kind, label, canRetry });
  });

  it('never claims delivery or encryption, for any combination of fields', () => {
    for (const visibility of ['private', 'team_swm', 'verifiable_vm'] as const) {
      for (const swmSynced of [true, false, undefined]) {
        for (const senderId of ['me', 'bob']) {
          const state = deliveryState(
            item({ visibility, swmSynced, senderId, senderHandle: `@${senderId}`, recipient: bob }),
            own,
          );
          expect(`${state.label} ${state.detail}`).not.toMatch(/encrypt|\bdelivered\b|end-to-end/i);
        }
      }
    }
  });
});

describe('the chat view', () => {
  const message = (id: string, extra: Partial<WorkspaceItem>): WorkspaceItem =>
    ({
      id,
      mode: 'message',
      title: `message ${id}`,
      body: `message ${id}`,
      senderId: 'me',
      senderHandle: '@me',
      senderKind: 'human',
      recipient: bob,
      status: 'active',
      visibility: 'private',
      swmSynced: false,
      createdAt: '2026-11-28T10:00:00.000Z',
      updatedAt: '2026-11-28T10:00:00.000Z',
      ...extra,
    }) as WorkspaceItem;

  const render = (items: WorkspaceItem[]) =>
    renderToStaticMarkup(
      createElement(MessageWorkspace, {
        items,
        selfIdentity: self,
        localAgents: [agent],
        onAckItem: async () => {},
        onReplyTo: () => {},
        onDelete: async () => {},
      }),
    );

  it('shows no encryption claim on an empty chat or on any card', () => {
    for (const html of [render([]), render([message('1', {}), message('2', { visibility: 'team_swm' })])]) {
      expect(html).not.toMatch(/end-to-end|E2E|encrypted/i);
    }
  });

  it('tells a private, a waiting and a handed-over message apart', () => {
    const html = render([
      message('private', {}),
      message('waiting', { visibility: 'team_swm' }),
      message('handed', { visibility: 'team_swm', swmSynced: true }),
    ]);
    const kinds = [...html.matchAll(/data-delivery="([a-z_]+)"/g)].map((m) => m[1]);
    expect(kinds).toEqual(['private_unsent', 'waiting', 'sent_to_node']);
    expect(html).toContain('Only on this device');
    expect(html).toContain('Waiting to sync');
    expect(html).toContain('Sent to DKG node');
  });

  it('does not call a message you marked done acknowledged', () => {
    expect(render([message('1', { status: 'done' })])).not.toMatch(/>\s*Ack\s*</);
  });
});
