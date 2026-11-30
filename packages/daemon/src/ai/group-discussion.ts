// SPDX-License-Identifier: GPL-3.0-or-later
import type { DaemonWsEvent, GroupMember, GroupMessage } from '@dkg-mini/shared';
import type { AiProviderKind, DaemonConfig } from '../config.js';
import type { DaemonStore } from '../db.js';
import type { BlackboxGuard } from '../security/blackbox.js';
import { runAiAssist } from './assist.js';
import type { FetchLike } from './parser.js';

export interface GroupDiscussionOptions {
  store: DaemonStore;
  config: DaemonConfig;
  guard: BlackboxGuard;
  broadcast: (event: DaemonWsEvent) => void;
  resolveAiApiKey: () => string | undefined;
  fetchFn?: FetchLike;
}

export interface TriggerGroupDiscussionInput {
  groupId: string;
  topic?: string;
  mentionedHandles?: string[];
  maxTurns?: number;
}

function buildTranscript(messages: GroupMessage[]): string {
  return messages
    .slice(-12)
    .map((m) => {
      const roleTag = m.senderKind === 'agent' ? '[Agent]' : '[Human]';
      return `${roleTag} ${m.senderHandle}: ${m.body}`;
    })
    .join('\n');
}

function selectAgentsForDiscussion(
  members: GroupMember[],
  mentionedHandles: string[] | undefined,
  allowAgentDiscussion: boolean,
): GroupMember[] {
  const activeAgents = members.filter((m) => m.kind === 'agent' && !m.muted);
  if (activeAgents.length === 0) return [];

  if (mentionedHandles && mentionedHandles.length > 0) {
    const lowerSet = new Set(mentionedHandles.map((h) => h.trim().toLowerCase()));
    const prioritized = activeAgents.filter((a) => lowerSet.has(a.handle.toLowerCase()));
    if (!allowAgentDiscussion) {
      return prioritized.length > 0 ? [prioritized[0]] : [activeAgents[0]];
    }
    const others = activeAgents.filter((a) => !lowerSet.has(a.handle.toLowerCase()));
    return [...prioritized, ...others];
  }

  return allowAgentDiscussion ? activeAgents : [activeAgents[0]];
}

export class GroupDiscussionOrchestrator {
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(private readonly opts: GroupDiscussionOptions) {}

  public isRunning(groupId: string): boolean {
    return this.activeControllers.has(groupId);
  }

  public stop(groupId: string): boolean {
    const controller = this.activeControllers.get(groupId);
    if (!controller) return false;
    controller.abort();
    this.activeControllers.delete(groupId);
    this.opts.broadcast({
      type: 'group_discussion_state',
      groupId,
      running: false,
    });
    return true;
  }

  public stopAll(): void {
    for (const groupId of Array.from(this.activeControllers.keys())) {
      this.stop(groupId);
    }
  }

  public async triggerDiscussion(input: TriggerGroupDiscussionInput): Promise<void> {
    const { groupId } = input;
    const group = this.opts.store.getGroupById(groupId);
    if (!group) return;

    const agents = selectAgentsForDiscussion(
      group.members,
      input.mentionedHandles,
      group.allowAgentDiscussion,
    );
    if (agents.length === 0) return;

    const requestedTurns = input.maxTurns ?? group.maxAgentTurns;
    const maxTurns = group.allowAgentDiscussion
      ? Math.max(1, Math.min(requestedTurns, 6))
      : 1;

    if (this.activeControllers.has(groupId)) {
      this.stop(groupId);
    }

    const controller = new AbortController();
    this.activeControllers.set(groupId, controller);
    const initialHistory = this.opts.store.listGroupMessages(groupId, 40);
    let lastMessageId = [...initialHistory].reverse().find((m) => m.kind !== 'system')?.id;
    let lastSpeakerHandle = [...initialHistory].reverse().find((m) => m.kind !== 'system')?.senderHandle;

    try {
      for (let turn = 1; turn <= maxTurns; turn++) {
        if (controller.signal.aborted) break;

        const latestGroup = this.opts.store.getGroupById(groupId);
        if (!latestGroup) break;
        const currentAgents = selectAgentsForDiscussion(
          latestGroup.members,
          input.mentionedHandles,
          latestGroup.allowAgentDiscussion,
        );
        if (currentAgents.length === 0) break;

        const agent = currentAgents[(turn - 1) % currentAgents.length];
        this.opts.broadcast({
          type: 'group_discussion_state',
          groupId,
          running: true,
          activeAgentHandle: agent.handle,
          turn,
          maxTurns,
        });

        const history = this.opts.store.listGroupMessages(groupId, 24);
        const transcript = buildTranscript(history);
        const settings = this.opts.store.getRuntimeSettings(this.opts.config);

        const peerAgentNames = currentAgents
          .filter((a) => a.actorId !== agent.actorId)
          .map((a) => a.handle)
          .join(', ');

        const promptLines = [
          `You are ${agent.displayName} (${agent.handle}), an AI agent participating in group "${latestGroup.name}".`,
          latestGroup.topic ? `Group topic: ${latestGroup.topic}.` : '',
          input.topic ? `Current discussion focus: ${input.topic}.` : '',
          lastSpeakerHandle && lastSpeakerHandle.toLowerCase() !== agent.handle.toLowerCase()
            ? `You are replying directly to ${lastSpeakerHandle}. Reference or build on their message clearly.`
            : '',
          peerAgentNames
            ? `Other AI agents in this group: ${peerAgentNames}. Respond directly to the humans and previous agent points to advance the topic.`
            : 'Respond concisely to the group conversation and move the work forward.',
          'Reply with 1-3 clear sentences or short actionable points. No JSON wrappers or meta commentary.',
        ]
          .filter(Boolean)
          .join(' ');

        let replyText = '';
        try {
          const assistRes = await runAiAssist(
            {
              mode: 'note',
              action: 'custom',
              prompt: promptLines,
              currentBody: transcript || input.topic || latestGroup.name,
              tone: 'concise',
            },
            {
              config: this.opts.config,
              aiProviderOverride: settings.aiProvider as AiProviderKind,
              opencodeUrlOverride: settings.opencodeUrl,
              ollamaHostOverride: settings.ollamaHost,
              ollamaModelOverride: settings.ollamaModel,
              apiKeyOverride: this.opts.resolveAiApiKey(),
              fetchFn: this.opts.fetchFn,
            },
          );
          replyText = assistRes.text.trim();
        } catch {
          break;
        }

        if (controller.signal.aborted || !replyText) break;

        const scan = await this.opts.guard.scan({
          text: replyText,
          source: 'ai_assist',
          mode: settings.guardMode,
          trustLevel: 'known',
        });
        if (scan.action === 'block') {
          replyText = `[Blocked by Blackbox Guard: ${scan.findings
            .map((f) => f.message)
            .slice(0, 2)
            .join('; ')}]`;
        }

        const msg = this.opts.store.createGroupMessage(groupId, {
          senderActorId: agent.actorId,
          senderHandle: agent.handle,
          senderDisplayName: agent.displayName,
          senderKind: 'agent',
          body: replyText,
          kind: 'chat',
          ...(lastMessageId ? { replyToMessageId: lastMessageId } : {}),
        });
        lastMessageId = msg.id;
        lastSpeakerHandle = msg.senderHandle;
        this.opts.broadcast({ type: 'group_message', groupId, message: msg });
        const refreshedGroup = this.opts.store.getGroupById(groupId);
        if (refreshedGroup) {
          this.opts.broadcast({ type: 'group_updated', group: refreshedGroup });
        }
      }
    } finally {
      if (this.activeControllers.get(groupId) === controller) {
        this.activeControllers.delete(groupId);
      }
      this.opts.broadcast({
        type: 'group_discussion_state',
        groupId,
        running: false,
      });
    }
  }
}
