// SPDX-License-Identifier: GPL-3.0-or-later
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorIdentity, ChatGroup, GroupJoinRequest, GroupMessage } from '@dkg-mini/shared';
import { ModeBar } from '../components/workspace/ModeBar';
import { GroupWorkspace } from '../components/workspace/GroupWorkspace';
import { daemonApi } from '../lib/api';
import { DEFAULT_UI_CUSTOMIZATION } from '../lib/theme';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface View {
  container: HTMLElement;
  rerender: (next: ReactElement) => void;
  unmount: () => void;
}

let view: View | null = null;

function render(ui: ReactElement): View {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(ui);
  });
  return {
    container,
    rerender: (next: ReactElement) => {
      act(() => {
        root.render(next);
      });
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

afterEach(() => {
  view?.unmount();
  view = null;
  vi.restoreAllMocks();
});

const self: ActorIdentity = {
  actorId: 'dkgm_u_owner',
  handle: '@owner',
  displayName: 'Owner',
  kind: 'human',
  capabilities: [],
  trustLevel: 'self',
  autoAcceptHandoffs: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const bobContact: ActorIdentity = {
  actorId: 'dkgm_u_bob',
  handle: '@bob',
  displayName: 'Bob',
  kind: 'human',
  capabilities: [],
  trustLevel: 'trusted',
  autoAcceptHandoffs: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const agentBot: ActorIdentity = {
  actorId: 'dkgm_a_bot',
  handle: '@helper',
  displayName: 'Helper Agent',
  kind: 'agent',
  agentRuntime: 'opencode',
  capabilities: ['code'],
  trustLevel: 'trusted',
  autoAcceptHandoffs: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const sampleGroup: ChatGroup = {
  id: 'grp_1',
  name: 'Release Crew',
  topic: 'Ship v1.2',
  description: 'Telegram-style engineering room',
  inviteCode: 'GRP-TEST01',
  ownerActorId: self.actorId,
  requireJoinApproval: true,
  allowAgentDiscussion: true,
  maxAgentTurns: 4,
  members: [
    {
      actorId: self.actorId,
      handle: self.handle,
      displayName: self.displayName,
      kind: 'human',
      role: 'owner',
      muted: false,
      joinedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      actorId: bobContact.actorId,
      handle: bobContact.handle,
      displayName: bobContact.displayName,
      kind: 'human',
      role: 'member',
      muted: false,
      joinedAt: '2026-01-01T00:05:00.000Z',
    },
    {
      actorId: agentBot.actorId,
      handle: agentBot.handle,
      displayName: agentBot.displayName,
      kind: 'agent',
      agentRuntime: 'opencode',
      role: 'agent',
      muted: false,
      joinedAt: '2026-01-01T00:10:00.000Z',
    },
  ],
  bannedActorIds: [],
  pendingRequestCount: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:10:00.000Z',
};

const sampleMessages: GroupMessage[] = [
  {
    id: 'gmsg_1',
    groupId: 'grp_1',
    senderActorId: self.actorId,
    senderHandle: self.handle,
    senderDisplayName: self.displayName,
    senderKind: 'human',
    kind: 'chat',
    body: 'Welcome @helper to Release Crew!',
    pinned: true,
    createdAt: '2026-01-01T00:11:00.000Z',
  },
];

const sampleRequests: GroupJoinRequest[] = [
  {
    id: 'greq_1',
    groupId: 'grp_1',
    applicantActorId: 'dkgm_u_claire',
    applicantHandle: '@claire',
    applicantDisplayName: 'Claire',
    intro: 'QA Lead covering Windows installer verification',
    reason: 'Need to join release channel to report installer checks',
    status: 'pending',
    createdAt: '2026-01-01T00:12:00.000Z',
  },
];

describe('ModeBar placement & GroupWorkspace interactions', () => {
  it('places the Groups icon strictly between Chat and Handoff in ModeBar', () => {
    const counts = {
      note: 0,
      sticky: 0,
      reminder: 0,
      plan: 0,
      message: 1,
      group: 2,
      handoff: 3,
    };
    view = render(
      <ModeBar
        activeMode="group"
        counts={counts}
        customization={DEFAULT_UI_CUSTOMIZATION}
        onSelectMode={() => {}}
      />,
    );

    const tabs = Array.from(view.container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const ids = tabs.map((el) => el.id);
    expect(ids).toEqual([
      'mode-tab-note',
      'mode-tab-sticky',
      'mode-tab-reminder',
      'mode-tab-plan',
      'mode-tab-message',
      'mode-tab-group',
      'mode-tab-handoff',
    ]);
  });

  it('renders Chat, Owner/Admin moderation controls, Join Requests with intro/reason, and Agent Discussion triggers', async () => {
    vi.spyOn(daemonApi, 'getGroup').mockResolvedValue({
      group: sampleGroup,
      messages: sampleMessages,
      joinRequests: sampleRequests,
      discussionRunning: false,
    });
    const sendSpy = vi.spyOn(daemonApi, 'sendGroupMessage').mockResolvedValue({
      message: {
        ...sampleMessages[0]!,
        id: 'gmsg_2',
        body: '@helper Check test coverage',
        pinned: false,
      },
    });
    const discussSpy = vi.spyOn(daemonApi, 'startGroupDiscussion').mockResolvedValue({
      started: true,
      maxTurns: 4,
    });
    const reviewSpy = vi.spyOn(daemonApi, 'reviewGroupJoinRequest').mockResolvedValue({
      request: { ...sampleRequests[0]!, status: 'approved' },
      group: sampleGroup,
    });
    const updateMemberSpy = vi.spyOn(daemonApi, 'updateGroupMember').mockResolvedValue({
      group: sampleGroup,
    });

    const onGroupsChanged = vi.fn();

    await act(async () => {
      view = render(
        <GroupWorkspace
          groups={[sampleGroup]}
          selfIdentity={self}
          contacts={[bobContact, agentBot]}
          localAgents={[agentBot]}
          runs={[]}
          discussionByGroup={{}}
          onGroupsChanged={onGroupsChanged}
        />,
      );
    });

    // Group chat renders initial pinned message + invite code
    expect(view!.container.textContent).toContain('Release Crew');
    expect(view!.container.textContent).toContain('Welcome @helper to Release Crew!');
    expect(view!.container.textContent).toContain('GRP-TEST01');

    // Trigger Agents Discuss
    const discussBtn = Array.from(view!.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Agents Discuss'),
    );
    expect(discussBtn).toBeTruthy();
    await act(async () => {
      discussBtn!.click();
    });
    expect(discussSpy).toHaveBeenCalledWith('grp_1', { topic: 'Ship v1.2' });

    // Send a group message
    const chatInput = view!.container.querySelector<HTMLInputElement>('input[placeholder*="Message group"]');
    expect(chatInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(chatInput, '@helper Check test coverage');
      chatInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = Array.from(view!.container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Send',
    );
    expect(sendBtn).toBeTruthy();
    await act(async () => {
      sendBtn!.click();
    });
    expect(sendSpy).toHaveBeenCalledWith(
      'grp_1',
      expect.objectContaining({ body: '@helper Check test coverage' }),
    );

    // Switch to Requests sub-tab and verify Who / Why + Approve
    const requestsTab = Array.from(view!.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Requests'),
    );
    expect(requestsTab).toBeTruthy();
    await act(async () => {
      requestsTab!.click();
    });
    expect(view!.container.textContent).toContain('QA Lead covering Windows installer verification');
    expect(view!.container.textContent).toContain('Need to join release channel to report installer checks');

    const approveBtn = Array.from(view!.container.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === 'Approve',
    );
    expect(approveBtn).toBeTruthy();
    await act(async () => {
      approveBtn!.click();
    });
    expect(reviewSpy).toHaveBeenCalledWith('grp_1', 'greq_1', { decision: 'approve' });

    // Switch to Members sub-tab and promote Bob to Admin
    const membersTab = Array.from(view!.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Members'),
    );
    expect(membersTab).toBeTruthy();
    await act(async () => {
      membersTab!.click();
    });
    const makeAdminBtn = Array.from(view!.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Make Admin'),
    );
    expect(makeAdminBtn).toBeTruthy();
    await act(async () => {
      makeAdminBtn!.click();
    });
    expect(updateMemberSpy).toHaveBeenCalledWith('grp_1', bobContact.actorId, { role: 'admin' });
  });
});
