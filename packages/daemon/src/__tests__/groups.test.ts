// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentHandoffPayloadSchema,
  WORKSPACE_MODES,
  type ChatGroup,
  type GroupJoinRequest,
  type GroupMessage,
} from '@dkg-mini/shared';
import { OpenCodeExecution } from '../ai/opencode-driver.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

const tempDirs: string[] = [];
const appsToClose: DaemonApp[] = [];

function createTempDir(prefix = 'dkg-mini-groups-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (appsToClose.length > 0) {
    await appsToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startGroupsApp(opts: {
  aiProvider?: 'heuristic' | 'openrouter';
  aiProviderApiKey?: string;
  fetchFn?: typeof fetch;
} = {}) {
  const dir = createTempDir();
  const config = loadConfig({
    DKG_MINI_DATA_DIR: dir,
    DAEMON_HOST: '127.0.0.1',
    DAEMON_PORT: '0',
    AI_PROVIDER: opts.aiProvider ?? 'heuristic',
    ...(opts.aiProviderApiKey ? { AI_PROVIDER_API_KEY: opts.aiProviderApiKey } : {}),
  });
  const app = createDaemonApp({
    config,
    dataDir: dir,
    fetchFn: opts.fetchFn,
    startSchedulers: false,
  });
  appsToClose.push(app);
  const addr = await app.listen();
  return {
    app,
    dir,
    baseUrl: `http://${addr.host}:${addr.port}`,
  };
}

describe('Handoff step timeout & OpenCode streaming CLI fallback', () => {
  it('defaults AgentHandoffPayload stepTimeoutMs to 180000 ms and allows up to 600000 ms', () => {
    const parsedDefault = AgentHandoffPayloadSchema.parse({
      taskId: 'task_timeout_default',
      sourceActorId: 'dkgm_u_self',
      sourceHandle: '@owner',
      targetHandle: '@owner/opencode',
      instructions: 'Inspect repo and summarize',
    });
    expect(parsedDefault.stepTimeoutMs).toBe(180_000);

    const parsedLong = AgentHandoffPayloadSchema.parse({
      taskId: 'task_timeout_long',
      sourceActorId: 'dkgm_u_self',
      sourceHandle: '@owner',
      targetHandle: '@owner/opencode',
      instructions: 'Run multi-file refactor',
      stepTimeoutMs: 600_000,
    });
    expect(parsedLong.stepTimeoutMs).toBe(600_000);

    const groupIdx = WORKSPACE_MODES.indexOf('group');
    expect(groupIdx).toBeGreaterThan(WORKSPACE_MODES.indexOf('message'));
    expect(groupIdx).toBeLessThan(WORKSPACE_MODES.indexOf('handoff'));
  });

  it('streams OpenCode CLI NDJSON events without blocking on single-step timeout', { timeout: 15_000 }, async () => {
    const dir = createTempDir('dkg-mini-oc-cli-');
    const jsPath = path.join(dir, 'emit-events.cjs');
    fs.writeFileSync(
      jsPath,
      [
        'console.log(JSON.stringify({ type: "tool_use", part: { tool: "read_file", state: { status: "completed", title: "README.md" } } }));',
        'console.log(JSON.stringify({ type: "text", part: { text: "Analyzed workspace and finished cleanly." } }));',
        'console.log(JSON.stringify({ type: "step_finish", part: { reason: "end_turn" } }));',
      ].join('\n'),
      'utf8',
    );
    const scriptPath = path.join(dir, process.platform === 'win32' ? 'fake-opencode.cmd' : 'fake-opencode.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(scriptPath, `@"${process.execPath}" "${jsPath}"\r\n`, 'utf8');
    } else {
      fs.writeFileSync(scriptPath, `#!/usr/bin/env sh\n"${process.execPath}" "${jsPath}"\n`, { mode: 0o755 });
    }
    vi.stubEnv('OPENCODE_BIN', scriptPath);

    const unreachableFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };

    const exec = new OpenCodeExecution({
      baseUrl: 'http://127.0.0.1:9',
      directory: dir,
      prompt: 'Inspect workspace files',
      title: 'Streaming CLI Test',
      rules: [],
      fetchFn: unreachableFetch,
      allowProcessScan: true,
    });

    const handoffPayload = AgentHandoffPayloadSchema.parse({
      taskId: 'task_cli_stream',
      sourceActorId: 'dkgm_u_self',
      sourceHandle: '@owner',
      targetHandle: '@owner/opencode',
      instructions: 'Inspect workspace files',
    });
    const fakeItem = {
      id: 'item_cli_stream',
      mode: 'handoff' as const,
      title: 'Streaming CLI Test',
      body: 'Inspect workspace files',
      senderId: 'dkgm_u_self',
      senderHandle: '@owner',
      senderKind: 'human' as const,
      checklist: [],
      visibility: 'private' as const,
      recipientRefs: [],
      handoff: handoffPayload,
      status: 'active' as const,
      syncState: 'local' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      sortOrder: 0,
    };
    const fakeRun = {
      runId: 'run_cli_stream',
      itemId: fakeItem.id,
      taskId: handoffPayload.taskId,
      targetHandle: handoffPayload.targetHandle,
      status: 'running' as const,
      stepsUsed: 0,
      maxSteps: 10,
      startedAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const controller = new AbortController();
    const seenOutputs: string[] = [];
    let finalOutput = '';
    for (let i = 0; i < 6; i += 1) {
      const res = await exec.step({
        run: fakeRun,
        item: fakeItem,
        handoff: handoffPayload,
        step: i + 1,
        previousErrors: [],
        workspaceDir: dir,
        signal: controller.signal,
      });
      if (res.output) seenOutputs.push(res.output);
      if (res.done) {
        finalOutput = res.output ?? '';
        break;
      }
    }

    expect(seenOutputs.some((s) => s.includes('read_file'))).toBe(true);
    expect(finalOutput).toContain('Analyzed workspace and finished cleanly.');
  });
});

describe('Telegram-style Groups API, RBAC, Join Requests & Agent Discussion', () => {
  it('supports Group CRUD, invite code lookup, join requests with intro/reason, and open-join approval', async () => {
    const { app, baseUrl } = await startGroupsApp();
    const self = app.store.getSelfIdentity();
    const alice = app.store.addContact({
      kind: 'human',
      handle: '@alice',
      displayName: 'Alice',
      capabilities: [],
      trustLevel: 'trusted',
      autoAcceptHandoffs: true,
    });
    const bob = app.store.addContact({
      kind: 'human',
      handle: '@bob',
      displayName: 'Bob',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: false,
    });

    // Create group
    const createRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Core Engineering',
        topic: 'Architecture & Release',
        description: 'Human + AI coordination room',
        requireJoinApproval: true,
        allowAgentDiscussion: true,
        maxAgentTurns: 3,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { group: ChatGroup };
    expect(created.group.name).toBe('Core Engineering');
    expect(created.group.ownerActorId).toBe(self.actorId);
    expect(created.group.inviteCode).toBeTruthy();

    // Update group settings
    const patchRes = await fetch(`${baseUrl}/api/groups/${created.group.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'Updated Release Topic' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { group: ChatGroup };
    expect(patched.group.topic).toBe('Updated Release Topic');

    // Join request via invite code with intro ("who") and reason ("why")
    const joinRes = await fetch(`${baseUrl}/api/groups/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCode: created.group.inviteCode,
        requesterActorId: alice.actorId,
        requesterHandle: alice.handle,
        requesterDisplayName: alice.displayName,
        intro: 'Senior Rust & TypeScript systems engineer',
        reason: 'Need to coordinate v1.2 daemon hardening PRs',
      }),
    });
    expect(joinRes.status).toBe(201);
    const joinBody = (await joinRes.json()) as { request: GroupJoinRequest; group: ChatGroup };
    expect(joinBody.request.status).toBe('pending');
    expect(joinBody.request.intro).toContain('Senior Rust');
    expect(joinBody.request.reason).toContain('daemon hardening');

    // List join requests
    const reqListRes = await fetch(`${baseUrl}/api/groups/${created.group.id}/join-requests`);
    expect(reqListRes.status).toBe(200);
    const reqList = (await reqListRes.json()) as { requests: GroupJoinRequest[] };
    expect(reqList.requests).toHaveLength(1);

    // Owner approves Alice
    const approveRes = await fetch(
      `${baseUrl}/api/groups/${created.group.id}/join-requests/${joinBody.request.id}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', note: 'Welcome aboard' }),
      },
    );
    expect(approveRes.status).toBe(200);
    const afterApprove = (await approveRes.json()) as { group: ChatGroup; request: GroupJoinRequest };
    expect(afterApprove.request.status).toBe('approved');
    expect(afterApprove.group.members.some((m) => m.actorId === alice.actorId && m.role === 'member')).toBe(true);

    // Reject Bob's request
    const bobReqRes = await fetch(`${baseUrl}/api/groups/${created.group.id}/join-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requesterActorId: bob.actorId,
        requesterHandle: bob.handle,
        requesterDisplayName: bob.displayName,
        intro: 'External contractor',
        reason: 'Want read access',
      }),
    });
    expect(bobReqRes.status).toBe(201);
    const bobReqBody = (await bobReqRes.json()) as { request: GroupJoinRequest };

    const rejectRes = await fetch(
      `${baseUrl}/api/groups/${created.group.id}/join-requests/${bobReqBody.request.id}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'reject', note: 'Private engineering group' }),
      },
    );
    expect(rejectRes.status).toBe(200);
    const afterReject = (await rejectRes.json()) as { group: ChatGroup; request: GroupJoinRequest };
    expect(afterReject.request.status).toBe('rejected');
    expect(afterReject.group.members.some((m) => m.actorId === bob.actorId)).toBe(false);

    // Open-join group auto-approves immediately without pending review
    const openGroupRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Open Lobby',
        requireJoinApproval: false,
      }),
    });
    expect(openGroupRes.status).toBe(201);
    const openGroup = ((await openGroupRes.json()) as { group: ChatGroup }).group;

    const autoJoinRes = await fetch(`${baseUrl}/api/groups/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCode: openGroup.inviteCode,
        requesterActorId: bob.actorId,
        requesterHandle: bob.handle,
        requesterDisplayName: bob.displayName,
        intro: 'Bob',
        reason: 'Say hello',
      }),
    });
    expect(autoJoinRes.status).toBe(201);
    const autoJoined = (await autoJoinRes.json()) as { request: GroupJoinRequest; group: ChatGroup };
    expect(autoJoined.request.status).toBe('approved');
    expect(autoJoined.group.members.some((m) => m.actorId === bob.actorId)).toBe(true);

    // Delete open group
    const delRes = await fetch(`${baseUrl}/api/groups/${openGroup.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
  });

  it('enforces Owner/Admin moderation rules (promote, demote, mute, kick, ban, unban, transferOwner)', () => {
    const dir = createTempDir('dkg-mini-rbac-');
    const store = new DaemonStore(dir);
    try {
      const owner = store.getSelfIdentity();
      const alice = store.addContact({
        kind: 'human',
        handle: '@alice',
        displayName: 'Alice',
        capabilities: [],
        trustLevel: 'trusted',
        autoAcceptHandoffs: true,
      });
      const bob = store.addContact({
        kind: 'human',
        handle: '@bob',
        displayName: 'Bob',
        capabilities: [],
        trustLevel: 'known',
        autoAcceptHandoffs: false,
      });

      const group = store.createGroup({ name: 'RBAC Group', requireJoinApproval: true }, owner);
      store.addGroupMember(group.id, alice, owner.actorId, 'member');
      store.addGroupMember(group.id, bob, owner.actorId, 'member');

      // Non-admin member cannot promote anyone
      expect(() => store.updateGroupMember(group.id, bob.actorId, { role: 'admin' }, alice.actorId)).toThrow();

      // Owner promotes Alice to admin
      const promoted = store.updateGroupMember(group.id, alice.actorId, { role: 'admin' }, owner.actorId);
      expect(promoted.members.find((m) => m.actorId === alice.actorId)?.role).toBe('admin');

      // Admin Alice can mute Bob, but CANNOT kick/demote Owner
      const muted = store.updateGroupMember(group.id, bob.actorId, { muted: true }, alice.actorId);
      expect(muted.members.find((m) => m.actorId === bob.actorId)?.muted).toBe(true);
      expect(() => store.kickGroupMember(group.id, owner.actorId, alice.actorId, false)).toThrow();
      expect(() => store.updateGroupMember(group.id, owner.actorId, { role: 'member' }, alice.actorId)).toThrow();

      // Admin Alice bans Bob -> Bob cannot re-join via join request while banned
      const banned = store.kickGroupMember(group.id, bob.actorId, alice.actorId, true);
      expect(banned.members.some((m) => m.actorId === bob.actorId)).toBe(false);
      expect(banned.bannedActorIds).toContain(bob.actorId);
      expect(() =>
        store.createGroupJoinRequest(group.id, {
          requesterActorId: bob.actorId,
          requesterHandle: bob.handle,
          requesterDisplayName: bob.displayName,
          intro: 'Bob again',
          reason: 'Retry',
        }),
      ).toThrow();

      // Owner unbans Bob and transfers ownership to Alice
      const unbanned = store.unbanGroupMember(group.id, bob.actorId, owner.actorId);
      expect(unbanned.bannedActorIds).not.toContain(bob.actorId);

      const transferred = store.transferGroupOwner(group.id, alice.actorId, owner.actorId);
      expect(transferred.ownerActorId).toBe(alice.actorId);
      expect(transferred.members.find((m) => m.actorId === alice.actorId)?.role).toBe('owner');
      expect(transferred.members.find((m) => m.actorId === owner.actorId)?.role).toBe('admin');

      // Former owner (now admin) cannot delete group; new owner Alice can
      expect(() => store.deleteGroup(group.id, owner.actorId)).toThrow();
      expect(store.deleteGroup(group.id, alice.actorId)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('supports messages, pinning, group handoff dispatch, and bounded multi-agent discussion', async () => {
    let aiCallCount = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('openrouter.ai')) {
        aiCallCount += 1;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: `Agent turn #${aiCallCount}: Let us keep the queue bounded and add retry tests.`,
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return fetch(input, init);
    };

    const { app, baseUrl } = await startGroupsApp({
      aiProvider: 'openrouter',
      aiProviderApiKey: 'mock-openrouter-test-token',
      fetchFn: mockFetch,
    });

    const researcher = app.store.addContact({
      kind: 'agent',
      handle: '@researcher',
      displayName: 'Research Agent',
      agentRuntime: 'opencode',
      capabilities: ['analysis'],
      trustLevel: 'trusted',
      autoAcceptHandoffs: true,
    });
    const reviewer = app.store.addContact({
      kind: 'agent',
      handle: '@reviewer',
      displayName: 'Review Agent',
      agentRuntime: 'opencode',
      capabilities: ['review'],
      trustLevel: 'trusted',
      autoAcceptHandoffs: true,
    });

    const createRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'AI Roundtable',
        topic: 'Retry policy design',
        allowAgentDiscussion: true,
        maxAgentTurns: 4,
        memberActorIds: [researcher.actorId, reviewer.actorId],
      }),
    });
    expect(createRes.status).toBe(201);
    const group = ((await createRes.json()) as { group: ChatGroup }).group;
    expect(group.members.filter((m) => m.kind === 'agent')).toHaveLength(2);

    // Post chat message & pin it
    const msgRes = await fetch(`${baseUrl}/api/groups/${group.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: 'Let us debate retry backoff tradeoffs.',
      }),
    });
    expect(msgRes.status).toBe(201);
    const postedMsg = ((await msgRes.json()) as { message: GroupMessage }).message;

    const pinRes = await fetch(`${baseUrl}/api/groups/${group.id}/messages/${postedMsg.id}/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(pinRes.status).toBe(200);
    const pinnedGroup = ((await pinRes.json()) as { group: ChatGroup }).group;
    expect(pinnedGroup.pinnedMessageId).toBe(postedMsg.id);

    // Dispatch group handoff to group agent
    const handoffRes = await fetch(`${baseUrl}/api/groups/${group.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetActorId: researcher.actorId,
        instructions: 'Draft retry state machine spec',
        maxSteps: 5,
      }),
    });
    expect(handoffRes.status).toBe(201);
    const handoffData = (await handoffRes.json()) as {
      item: { id: string; mode: string };
      message: GroupMessage;
    };
    expect(handoffData.item.mode).toBe('handoff');
    expect(handoffData.message.kind).toBe('handoff');
    expect(handoffData.message.handoffItemId).toBe(handoffData.item.id);

    // Trigger bounded 2-turn multi-agent discussion
    const discussRes = await fetch(`${baseUrl}/api/groups/${group.id}/discuss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'Retry backoff', maxTurns: 2 }),
    });
    expect(discussRes.status).toBe(202);

    // Wait briefly for the 2 async turns against mockFetch to complete
    let agentMsgs: GroupMessage[] = [];
    for (let i = 0; i < 40; i += 1) {
      const detailRes = await fetch(`${baseUrl}/api/groups/${group.id}`);
      const detail = (await detailRes.json()) as { messages: GroupMessage[]; discussionRunning: boolean };
      agentMsgs = detail.messages.filter((m) => m.senderKind === 'agent' && m.kind === 'chat');
      if (agentMsgs.length >= 2 && !detail.discussionRunning) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    expect(aiCallCount).toBe(2);
    expect(agentMsgs).toHaveLength(2);
    expect(new Set(agentMsgs.map((m) => m.senderHandle))).toEqual(
      new Set([researcher.handle, reviewer.handle]),
    );
    expect(agentMsgs[0]!.replyToMessageId).toBe(handoffData.message.id);
    expect(agentMsgs[1]!.replyToMessageId).toBe(agentMsgs[0]!.id);
  });
});
