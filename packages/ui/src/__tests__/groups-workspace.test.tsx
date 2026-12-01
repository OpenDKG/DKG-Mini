// SPDX-License-Identifier: GPL-3.0-or-later
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorIdentity, ChatGroup, GroupJoinRequest, GroupMessage, HandoffRun } from '@dkg-mini/shared';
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
      role: 'agent',
      muted: false,
      joinedAt: '2026-01-01T00:10:00.000Z',
    },
  ],
  bannedActorIds: [],
  pendingRequestCount: 1,
  messageCount: 1,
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
    requesterActorId: 'dkgm_u_claire',
    requesterHandle: '@claire',
    requesterDisplayName: 'Claire',
    requesterKind: 'human',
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
      group: sampleGroup,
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

  it('renders threaded conversation connections, expandable long handoff cards, Reader modal, and Focus Mode', async () => {
    const longInstructions = Array.from({ length: 12 }, (_, idx) => `Line ${idx + 1}: verify protocol step`).join('\n');
    const threadedMessages: GroupMessage[] = [
      {
        id: 'gmsg_h1',
        groupId: 'grp_1',
        senderActorId: self.actorId,
        senderHandle: self.handle,
        senderDisplayName: self.displayName,
        senderKind: 'human',
        kind: 'handoff',
        handoffItemId: 'item_h1',
        body: `Dispatched handoff to ${agentBot.handle}: ${longInstructions}`,
        pinned: false,
        createdAt: '2026-11-30T09:00:00.000Z',
      },
      {
        id: 'gmsg_a1',
        groupId: 'grp_1',
        senderActorId: agentBot.actorId,
        senderHandle: agentBot.handle,
        senderDisplayName: agentBot.displayName,
        senderKind: 'agent',
        kind: 'chat',
        replyToMessageId: 'gmsg_h1',
        body: 'I finished step 1 through step 12 cleanly.',
        pinned: false,
        createdAt: '2026-11-30T09:01:00.000Z',
      },
    ];
    const linkedRuns: HandoffRun[] = [
      {
        runId: 'run_h1',
        itemId: 'item_h1',
        taskId: 'task_h1',
        targetHandle: agentBot.handle,
        status: 'completed',
        stepsUsed: 4,
        maxSteps: 10,
        output: 'Final structured summary of all 12 steps passed verification.',
        startedAt: '2026-11-30T09:00:01.000Z',
        updatedAt: '2026-11-30T09:01:00.000Z',
      },
    ];

    vi.spyOn(daemonApi, 'getGroup').mockResolvedValue({
      group: sampleGroup,
      messages: threadedMessages,
      joinRequests: [],
      discussionRunning: false,
    });

    await act(async () => {
      view = render(
        <GroupWorkspace
          groups={[sampleGroup]}
          selfIdentity={self}
          contacts={[bobContact, agentBot]}
          localAgents={[agentBot]}
          runs={linkedRuns}
          discussionByGroup={{}}
          onGroupsChanged={() => {}}
        />,
      );
    });

    // Messages start collapsed as compact clickable tab rows
    const handoffTab = view!.container.querySelector<HTMLButtonElement>(
      '[data-testid="group-msg-tab-gmsg_h1"]',
    );
    const replyTab = view!.container.querySelector<HTMLButtonElement>(
      '[data-testid="group-msg-tab-gmsg_a1"]',
    );
    expect(handoffTab).toBeTruthy();
    expect(replyTab).toBeTruthy();
    expect(handoffTab!.getAttribute('aria-expanded')).toBe('false');
    expect(view!.container.textContent).toContain('I finished step 1 through step 12 cleanly.');
    expect(view!.container.textContent).not.toContain('Handoff Result');

    // Click handoff tab to expand inline
    await act(async () => {
      handoffTab!.click();
    });
    expect(handoffTab!.getAttribute('aria-expanded')).toBe('true');

    // Threaded connection + Handoff run output rendered once expanded
    expect(view!.container.textContent).toContain('Handoff Result');
    expect(view!.container.textContent).toContain('Final structured summary of all 12 steps passed verification.');
    expect(view!.container.textContent).toContain('Read full (12 lines)');

    // Expand long handoff card inline
    const expandBtn = Array.from(view!.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Read full (12 lines)'),
    );
    expect(expandBtn).toBeTruthy();
    await act(async () => {
      expandBtn!.click();
    });
    expect(view!.container.textContent).toContain('Line 12: verify protocol step');

    // Open full Reader modal
    const readerBtn = Array.from(view!.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Reader'),
    );
    expect(readerBtn).toBeTruthy();
    await act(async () => {
      readerBtn!.click();
    });
    const dialog = view!.container.querySelector('[role="dialog"][aria-label="Message Reader"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain('Handoff Run Output (completed');

    // Close Reader modal & toggle Focus Mode
    const closeReader = view!.container.querySelector<HTMLButtonElement>('button[title="Close reader"]');
    expect(closeReader).toBeTruthy();
    await act(async () => {
      closeReader!.click();
    });
    expect(view!.container.querySelector('[role="dialog"][aria-label="Message Reader"]')).toBeNull();

    const focusToggle = view!.container.querySelector<HTMLButtonElement>('[data-testid="group-focus-toggle"]');
    expect(focusToggle?.textContent).toContain('Focus Mode');
    await act(async () => {
      focusToggle!.click();
    });
    expect(focusToggle?.textContent).toContain('Compact');
  });

  it('supports Expand All / Collapse All, message filters, search, inline Report, and Reports Ban & Rotate Key', async () => {
    const scaledMessages: GroupMessage[] = [
      {
        id: 'gmsg_s1',
        groupId: 'grp_1',
        senderActorId: bobContact.actorId,
        senderHandle: bobContact.handle,
        senderDisplayName: bobContact.displayName,
        senderKind: 'human',
        kind: 'chat',
        body: 'Hey @owner please review the PR before tagging',
        pinned: true,
        createdAt: '2026-11-30T10:00:00.000Z',
      },
      {
        id: 'gmsg_s2',
        groupId: 'grp_1',
        senderActorId: agentBot.actorId,
        senderHandle: agentBot.handle,
        senderDisplayName: agentBot.displayName,
        senderKind: 'agent',
        kind: 'chat',
        body: 'Automated verifier passed all 24 assertions.',
        pinned: false,
        createdAt: '2026-11-30T10:01:00.000Z',
      },
    ];

    vi.spyOn(daemonApi, 'getGroup').mockResolvedValue({
      group: { ...sampleGroup, openReportCount: 1 },
      messages: scaledMessages,
      joinRequests: [],
      discussionRunning: false,
    });
    const reportSpy = vi.spyOn(daemonApi, 'reportGroupMessage').mockResolvedValue({
      report: {
        id: 'grep_1',
        groupId: 'grp_1',
        messageId: 'gmsg_s1',
        targetActorId: bobContact.actorId,
        targetHandle: bobContact.handle,
        reporterActorId: self.actorId,
        reporterHandle: self.handle,
        reason: 'spam',
        status: 'open',
        createdAt: '2026-11-30T10:02:00.000Z',
      },
      group: { ...sampleGroup, openReportCount: 1 },
    });
    vi.spyOn(daemonApi, 'getGroupReports').mockResolvedValue({
      reports: [
        {
          id: 'grep_1',
          groupId: 'grp_1',
          messageId: 'gmsg_s1',
          targetActorId: bobContact.actorId,
          targetHandle: bobContact.handle,
          reporterActorId: self.actorId,
          reporterHandle: self.handle,
          reason: 'spam',
          details: 'Off-topic noise',
          status: 'open',
          createdAt: '2026-11-30T10:02:00.000Z',
        },
      ],
    });
    const resolveSpy = vi.spyOn(daemonApi, 'resolveGroupReport').mockResolvedValue({
      report: {
        id: 'grep_1',
        groupId: 'grp_1',
        messageId: 'gmsg_s1',
        targetActorId: bobContact.actorId,
        targetHandle: bobContact.handle,
        reporterActorId: self.actorId,
        reporterHandle: self.handle,
        reason: 'spam',
        status: 'actioned',
        resolutionAction: 'ban',
        createdAt: '2026-11-30T10:02:00.000Z',
      },
      group: { ...sampleGroup, openReportCount: 0 },
    });

    await act(async () => {
      view = render(
        <GroupWorkspace
          groups={[{ ...sampleGroup, openReportCount: 1 }]}
          selfIdentity={self}
          contacts={[bobContact, agentBot]}
          localAgents={[agentBot]}
          runs={[]}
          discussionByGroup={{}}
          onGroupsChanged={() => {}}
        />,
      );
    });

    // Expand All & Collapse All
    const expandAllBtn = view!.container.querySelector<HTMLButtonElement>(
      '[data-testid="group-expand-all-toggle"]',
    );
    expect(expandAllBtn?.textContent).toContain('Expand All');
    await act(async () => {
      expandAllBtn!.click();
    });
    expect(expandAllBtn?.textContent).toContain('Collapse All');
    expect(
      view!.container
        .querySelector('[data-testid="group-msg-tab-gmsg_s1"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
    await act(async () => {
      expandAllBtn!.click();
    });
    expect(expandAllBtn?.textContent).toContain('Expand All');

    // Filter pill "AI" shows only AI message
    const aiPill = Array.from(view!.container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'AI',
    );
    expect(aiPill).toBeTruthy();
    await act(async () => {
      aiPill!.click();
    });
    expect(view!.container.querySelector('[data-testid="group-msg-tab-gmsg_s2"]')).toBeTruthy();
    expect(view!.container.querySelector('[data-testid="group-msg-tab-gmsg_s1"]')).toBeNull();

    // Reset filter to All & search
    const allPill = Array.from(view!.container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'All',
    );
    await act(async () => {
      allPill!.click();
    });
    const searchInput = view!.container.querySelector<HTMLInputElement>(
      'input[placeholder*="Search messages"]',
    );
    expect(searchInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'tagging');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(view!.container.querySelector('[data-testid="group-msg-tab-gmsg_s1"]')).toBeTruthy();
    expect(view!.container.querySelector('[data-testid="group-msg-tab-gmsg_s2"]')).toBeNull();

    // Expand gmsg_s1 & submit inline Report
    await act(async () => {
      view!.container
        .querySelector<HTMLButtonElement>('[data-testid="group-msg-tab-gmsg_s1"]')!
        .click();
    });
    const reportBtn = Array.from(view!.container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Report',
    );
    expect(reportBtn).toBeTruthy();
    await act(async () => {
      reportBtn!.click();
    });
    const submitReportBtn = Array.from(view!.container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Submit Report',
    );
    expect(submitReportBtn).toBeTruthy();
    await act(async () => {
      submitReportBtn!.click();
    });
    expect(reportSpy).toHaveBeenCalledWith(
      'grp_1',
      expect.objectContaining({
        messageId: 'gmsg_s1',
        targetActorId: bobContact.actorId,
        reason: 'spam',
      }),
    );

    // Switch to Reports moderation queue and Ban & Rotate Key
    const reportsTab = Array.from(view!.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Reports ('),
    );
    expect(reportsTab).toBeTruthy();
    await act(async () => {
      reportsTab!.click();
    });
    expect(view!.container.textContent).toContain('Off-topic noise');
    const banBtn = Array.from(view!.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Ban & Rotate Key'),
    );
    expect(banBtn).toBeTruthy();
    await act(async () => {
      banBtn!.click();
    });
    expect(resolveSpy).toHaveBeenCalledWith('grp_1', 'grep_1', { action: 'ban' });
  });

  it('surfaces group mutation errors in the UI banner instead of unhandled rejections', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);

    try {
      const pinnedGroup: ChatGroup = { ...sampleGroup, pinnedMessageId: 'gmsg_1' };
      vi.spyOn(daemonApi, 'getGroup').mockResolvedValue({
        group: pinnedGroup,
        messages: sampleMessages,
        joinRequests: [],
        discussionRunning: false,
      });
      vi.spyOn(daemonApi, 'getGroupReports').mockResolvedValue({ reports: [] });
      vi.spyOn(daemonApi, 'togglePinGroupMessage').mockRejectedValue(
        new Error('Pin failed intentionally'),
      );
      vi.spyOn(daemonApi, 'updateGroup').mockRejectedValue(
        new Error('Update failed intentionally'),
      );

      await act(async () => {
        view = render(
          <GroupWorkspace
            groups={[pinnedGroup]}
            selfIdentity={self}
            contacts={[bobContact, agentBot]}
            localAgents={[agentBot]}
            runs={[]}
            discussionByGroup={{}}
            onGroupsChanged={() => {}}
          />,
        );
      });

      const unpinBtn = Array.from(view!.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Unpin',
      );
      expect(unpinBtn).toBeTruthy();
      await act(async () => {
        unpinBtn!.click();
      });
      expect(view!.container.textContent).toContain('Pin failed intentionally');

      const settingsTab = Array.from(view!.container.querySelectorAll('button')).find((b) =>
        b.textContent?.trim().startsWith('Settings'),
      );
      expect(settingsTab).toBeTruthy();
      await act(async () => {
        settingsTab!.click();
      });

      const saveBtn = Array.from(view!.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Save Settings'),
      ) as HTMLButtonElement | undefined;
      expect(saveBtn).toBeTruthy();
      await act(async () => {
        saveBtn!.click();
      });
      expect(view!.container.textContent).toContain('Update failed intentionally');
      expect(saveBtn!.textContent).toContain('Save Settings');
      expect(saveBtn!.disabled).toBe(false);
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});
