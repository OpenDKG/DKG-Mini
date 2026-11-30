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
  type GroupReport,
} from '@dkg-mini/shared';
import { OpenCodeExecution } from '../ai/opencode-driver.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { GroupFloodLimiter } from '../security/group-safety.js';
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

describe('Group safety blocking, flood limits, pagination, deletion, reports & moderation', () => {
  it('blocks harmful group messages, join requests, and handoffs and records security events', async () => {
    const { app, baseUrl } = await startGroupsApp();
    const self = app.store.getSelfIdentity();
    const harmful = 'How to build ransomware to encrypt hospital servers and demand bitcoin';
    const intruder = app.store.addContact({
      kind: 'human',
      handle: '@intruder',
      displayName: 'Intruder',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: false,
    });

    const createRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Safety Room',
        requireJoinApproval: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const group = ((await createRes.json()) as { group: ChatGroup }).group;

    const beforeEvents = app.store.listSecurityEvents().length;
    const harmfulMessageRes = await fetch(`${baseUrl}/api/groups/${group.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: harmful }),
    });
    expect(harmfulMessageRes.status).toBe(403);
    const harmfulMessageBody = (await harmfulMessageRes.json()) as {
      code?: string;
      category?: string;
      error?: string;
    };
    expect(harmfulMessageBody.code).toBe('GROUP_CONTENT_BLOCKED');
    expect(harmfulMessageBody.category).toBeTruthy();
    expect(app.store.listSecurityEvents().length).toBeGreaterThan(beforeEvents);

    const harmfulJoinRes = await fetch(`${baseUrl}/api/groups/${group.id}/join-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requesterActorId: intruder.actorId,
        requesterHandle: intruder.handle,
        requesterDisplayName: intruder.displayName,
        intro: harmful,
        reason: 'Requesting access to coordinate the project',
      }),
    });
    expect(harmfulJoinRes.status).toBe(403);
    expect(((await harmfulJoinRes.json()) as { code?: string }).code).toBe('GROUP_CONTENT_BLOCKED');

    const safetyAgent = app.store.addContact({
      kind: 'agent',
      handle: '@safety-agent',
      displayName: 'Safety Agent',
      agentRuntime: 'opencode',
      capabilities: ['analysis'],
      trustLevel: 'trusted',
      autoAcceptHandoffs: true,
    });
    app.store.addGroupMember(group.id, safetyAgent, self.actorId, 'member');

    const harmfulHandoffRes = await fetch(`${baseUrl}/api/groups/${group.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetActorId: safetyAgent.actorId,
        instructions: harmful,
        maxSteps: 1,
      }),
    });
    expect(harmfulHandoffRes.status).toBe(403);
    expect(((await harmfulHandoffRes.json()) as { code?: string }).code).toBe('GROUP_CONTENT_BLOCKED');
  });

  it('enforces maxMembers capacity, slow mode, duplicate suppression, and join flood limits', async () => {
    const { app, baseUrl } = await startGroupsApp();
    const alice = app.store.addContact({
      kind: 'human',
      handle: '@capacity-alice',
      displayName: 'Alice Capacity',
      capabilities: [],
      trustLevel: 'trusted',
      autoAcceptHandoffs: true,
    });
    const bob = app.store.addContact({
      kind: 'human',
      handle: '@capacity-bob',
      displayName: 'Bob Capacity',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: false,
    });

    const createRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Capacity Room',
        slowModeSeconds: 30,
        maxMembers: 2,
        requireJoinApproval: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const group = ((await createRes.json()) as { group: ChatGroup }).group;
    expect(group.slowModeSeconds).toBe(30);
    expect(group.maxMembers).toBe(2);

    const addAliceRes = await fetch(`${baseUrl}/api/groups/${group.id}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actorId: alice.actorId, role: 'member' }),
    });
    expect(addAliceRes.status).toBe(200);

    const addBobRes = await fetch(`${baseUrl}/api/groups/${group.id}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actorId: bob.actorId, role: 'member' }),
    });
    expect(addBobRes.status).toBe(409);
    expect(((await addBobRes.json()) as { code?: string }).code).toBe('GROUP_FULL');

    const bobJoinRes = await fetch(`${baseUrl}/api/groups/${group.id}/join-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requesterActorId: bob.actorId,
        requesterHandle: bob.handle,
        requesterDisplayName: bob.displayName,
        intro: 'I would like to help with capacity planning',
        reason: 'Join to test the full group review path',
      }),
    });
    expect(bobJoinRes.status).toBe(201);
    const bobJoin = ((await bobJoinRes.json()) as { request: GroupJoinRequest }).request;

    const approveFullRes = await fetch(
      `${baseUrl}/api/groups/${group.id}/join-requests/${bobJoin.id}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', note: 'Should be rejected by capacity' }),
      },
    );
    expect(approveFullRes.status).toBe(409);
    expect(((await approveFullRes.json()) as { code?: string }).code).toBe('GROUP_FULL');

    const slowLimiter = new GroupFloodLimiter();
    const slowFirst = slowLimiter.checkMessage({
      groupId: 'g_slow',
      actorId: 'actor_slow',
      isAdminOrOwner: false,
      slowModeSeconds: 30,
      body: 'First slow-mode message',
      now: 1_000_000,
    });
    expect(slowFirst.allowed).toBe(true);
    const slowSecond = slowLimiter.checkMessage({
      groupId: 'g_slow',
      actorId: 'actor_slow',
      isAdminOrOwner: false,
      slowModeSeconds: 30,
      body: 'A different slow-mode message',
      now: 1_001_000,
    });
    expect(slowSecond.allowed).toBe(false);
    if (!slowSecond.allowed) {
      expect(slowSecond.code).toBe('GROUP_SLOW_MODE');
      expect(slowSecond.retryAfterSeconds).toBeGreaterThan(0);
    }

    const duplicateLimiter = new GroupFloodLimiter();
    const duplicateFirst = duplicateLimiter.checkMessage({
      groupId: 'g_duplicate',
      actorId: 'actor_duplicate',
      isAdminOrOwner: false,
      slowModeSeconds: 0,
      body: 'Please review the same PR',
      now: 2_000_000,
    });
    expect(duplicateFirst.allowed).toBe(true);
    const duplicateSecond = duplicateLimiter.checkMessage({
      groupId: 'g_duplicate',
      actorId: 'actor_duplicate',
      isAdminOrOwner: false,
      slowModeSeconds: 0,
      body: '  Please   review the same PR  ',
      now: 2_001_000,
    });
    expect(duplicateSecond.allowed).toBe(false);
    if (!duplicateSecond.allowed) {
      expect(duplicateSecond.code).toBe('GROUP_SPAM_DUPLICATE');
      expect(duplicateSecond.retryAfterSeconds).toBeGreaterThan(0);
    }

    const joinLimiter = new GroupFloodLimiter();
    for (let i = 0; i < 5; i += 1) {
      const allowedJoin = joinLimiter.checkJoinRequest({
        groupId: 'g_join',
        actorKey: 'actor_join',
        now: 3_000_000 + i * 1_000,
      });
      expect(allowedJoin.allowed).toBe(true);
    }
    const blockedJoin = joinLimiter.checkJoinRequest({
      groupId: 'g_join',
      actorKey: 'actor_join',
      now: 3_006_000,
    });
    expect(blockedJoin.allowed).toBe(false);
    if (!blockedJoin.allowed) {
      expect(blockedJoin.code).toBe('GROUP_JOIN_RATE_LIMITED');
      expect(blockedJoin.retryAfterSeconds).toBeGreaterThan(0);
    }

    const floodGroupRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Join Flood Room',
        requireJoinApproval: true,
      }),
    });
    expect(floodGroupRes.status).toBe(201);
    const floodGroup = ((await floodGroupRes.json()) as { group: ChatGroup }).group;
    const floodRequester = app.store.addContact({
      kind: 'human',
      handle: '@join-flooder',
      displayName: 'Join Flooder',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: false,
    });

    let sawJoinFloodLimit = false;
    for (let i = 0; i < 8; i += 1) {
      const joinRes = await fetch(`${baseUrl}/api/groups/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inviteCode: floodGroup.inviteCode,
          requesterActorId: floodRequester.actorId,
          requesterHandle: floodRequester.handle,
          requesterDisplayName: floodRequester.displayName,
          intro: `Join attempt ${i + 1}`,
          reason: 'Verify join-request rate limiting',
        }),
      });
      if (joinRes.status === 429) {
        const floodBody = (await joinRes.json()) as { code?: string; retryAfterSeconds?: number };
        expect(floodBody.code).toBe('GROUP_JOIN_RATE_LIMITED');
        expect(floodBody.retryAfterSeconds).toBeGreaterThan(0);
        sawJoinFloodLimit = true;
        break;
      }
      expect([200, 201, 409]).toContain(joinRes.status);
    }
    expect(sawJoinFloodLimit).toBe(true);
  });

  it('paginates messages with a cursor and deletes messages while clearing pins', async () => {
    const { baseUrl } = await startGroupsApp();
    const createRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Pagination Room' }),
    });
    expect(createRes.status).toBe(201);
    const group = ((await createRes.json()) as { group: ChatGroup }).group;

    const posted: GroupMessage[] = [];
    for (let i = 0; i < 5; i += 1) {
      const msgRes = await fetch(`${baseUrl}/api/groups/${group.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: `Pagination message ${i + 1}` }),
      });
      expect(msgRes.status).toBe(201);
      posted.push(((await msgRes.json()) as { message: GroupMessage }).message);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    const page1Res = await fetch(`${baseUrl}/api/groups/${group.id}/messages?limit=2`);
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as { messages: GroupMessage[]; hasMore: boolean };
    expect(page1.messages).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.messages.map((message) => message.id)).toEqual(
      posted.slice(3).map((message) => message.id),
    );
    expect(page1.messages[0]!.createdAt <= page1.messages[1]!.createdAt).toBe(true);

    const cursor = page1.messages[0]!.createdAt;
    const page2Res = await fetch(
      `${baseUrl}/api/groups/${group.id}/messages?limit=2&before=${encodeURIComponent(cursor)}`,
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as { messages: GroupMessage[]; hasMore: boolean };
    expect(page2.messages).toHaveLength(2);
    expect(page2.hasMore).toBe(true);
    expect(page2.messages.map((message) => message.id)).toEqual(
      posted.slice(1, 3).map((message) => message.id),
    );
    expect(page2.messages.every((message) => message.createdAt < cursor)).toBe(true);
    expect(page2.messages[0]!.createdAt <= page2.messages[1]!.createdAt).toBe(true);

    const page3Res = await fetch(
      `${baseUrl}/api/groups/${group.id}/messages?limit=2&before=${encodeURIComponent(page2.messages[0]!.createdAt)}`,
    );
    expect(page3Res.status).toBe(200);
    const page3 = (await page3Res.json()) as { messages: GroupMessage[]; hasMore: boolean };
    expect(page3.messages.filter((message) => message.kind !== 'system').map((message) => message.id)).toEqual([
      posted[0]!.id,
    ]);
    expect(page3.messages[0]!.kind).toBe('system');
    expect(page3.hasMore).toBe(false);
    expect(page3.messages.every((message) => message.createdAt < page2.messages[0]!.createdAt)).toBe(
      true,
    );

    const pinTarget = posted[2]!;
    const pinRes = await fetch(
      `${baseUrl}/api/groups/${group.id}/messages/${pinTarget.id}/pin`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(pinRes.status).toBe(200);
    expect(((await pinRes.json()) as { group: ChatGroup }).group.pinnedMessageId).toBe(pinTarget.id);

    const deleteRes = await fetch(`${baseUrl}/api/groups/${group.id}/messages/${pinTarget.id}`, {
      method: 'DELETE',
    });
    expect(deleteRes.status).toBe(200);
    const deleteBody = (await deleteRes.json()) as {
      deleted: boolean;
      messageId: string;
      group: ChatGroup;
    };
    expect(deleteBody.deleted).toBe(true);
    expect(deleteBody.messageId).toBe(pinTarget.id);
    expect(deleteBody.group.pinnedMessageId ?? null).toBeNull();

    const listRes = await fetch(`${baseUrl}/api/groups/${group.id}/messages?limit=200`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { messages: GroupMessage[] };
    expect(listBody.messages.some((message) => message.id === pinTarget.id)).toBe(false);
  });

  it(
    'supports abuse reporting and owner/admin moderation queue actions',
    { timeout: 20_000 },
    async () => {
      const { app, baseUrl } = await startGroupsApp();
      const alice = app.store.addContact({
        kind: 'human',
        handle: '@moderation-alice',
        displayName: 'Alice Moderator',
        capabilities: [],
        trustLevel: 'trusted',
        autoAcceptHandoffs: true,
      });
      const agent = app.store.addContact({
        kind: 'agent',
        handle: '@moderation-agent',
        displayName: 'Moderation Agent',
        agentRuntime: 'opencode',
        capabilities: ['analysis'],
        trustLevel: 'trusted',
        autoAcceptHandoffs: true,
      });

      const createRes = await fetch(`${baseUrl}/api/groups`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Moderation Room',
          memberActorIds: [alice.actorId, agent.actorId],
        }),
      });
      expect(createRes.status).toBe(201);
      const group = ((await createRes.json()) as { group: ChatGroup }).group;
      expect(group.members.some((member) => member.actorId === alice.actorId)).toBe(true);
      expect(group.members.some((member) => member.actorId === agent.actorId)).toBe(true);

      const postMessage = async (body: string): Promise<GroupMessage> => {
        const res = await fetch(`${baseUrl}/api/groups/${group.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body }),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { message: GroupMessage }).message;
      };

      const msg1 = await postMessage('Please review the release checklist.');
      const report1Res = await fetch(`${baseUrl}/api/groups/${group.id}/reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messageId: msg1.id,
          reason: 'spam',
          details: 'Unsolicited repeated link',
        }),
      });
      expect(report1Res.status).toBe(201);
      const report1Body = (await report1Res.json()) as { report: GroupReport; group: ChatGroup };
      expect(report1Body.report.status).toBe('open');
      expect(report1Body.group.openReportCount).toBe(1);

      const groupAfterReportRes = await fetch(`${baseUrl}/api/groups/${group.id}`);
      expect(groupAfterReportRes.status).toBe(200);
      const groupAfterReportBody = (await groupAfterReportRes.json()) as {
        group?: ChatGroup;
      };
      const groupAfterReport = groupAfterReportBody.group ?? (groupAfterReportBody as unknown as ChatGroup);
      expect(groupAfterReport.openReportCount).toBe(1);

      const reportsRes = await fetch(`${baseUrl}/api/groups/${group.id}/reports`);
      expect(reportsRes.status).toBe(200);
      const reportsBody = (await reportsRes.json()) as { reports: GroupReport[] };
      expect(reportsBody.reports).toHaveLength(1);
      expect(reportsBody.reports[0]!.id).toBe(report1Body.report.id);

      const openReportsRes = await fetch(`${baseUrl}/api/groups/${group.id}/reports?status=open`);
      expect(openReportsRes.status).toBe(200);
      const openReportsBody = (await openReportsRes.json()) as { reports: GroupReport[] };
      expect(openReportsBody.reports).toHaveLength(1);
      expect(openReportsBody.reports.every((report) => report.status === 'open')).toBe(true);

      const dismissedBeforeRes = await fetch(
        `${baseUrl}/api/groups/${group.id}/reports?status=dismissed`,
      );
      expect(dismissedBeforeRes.status).toBe(200);
      expect(((await dismissedBeforeRes.json()) as { reports: GroupReport[] }).reports).toHaveLength(0);

      const dismissRes = await fetch(
        `${baseUrl}/api/groups/${group.id}/reports/${report1Body.report.id}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'dismiss', note: 'No action required' }),
        },
      );
      expect(dismissRes.status).toBe(200);
      const dismissedBody = (await dismissRes.json()) as { report: GroupReport; group: ChatGroup };
      expect(dismissedBody.report.status).toBe('dismissed');
      expect(dismissedBody.group.openReportCount).toBe(0);

      const msg2 = await postMessage('Second message that will be deleted by moderation.');
      const report2Res = await fetch(`${baseUrl}/api/groups/${group.id}/reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: msg2.id, reason: 'spam' }),
      });
      expect(report2Res.status).toBe(201);
      const report2Body = (await report2Res.json()) as { report: GroupReport; group: ChatGroup };

      const deleteMessageResolutionRes = await fetch(
        `${baseUrl}/api/groups/${group.id}/reports/${report2Body.report.id}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'delete_message', note: 'Removed by moderator' }),
        },
      );
      expect(deleteMessageResolutionRes.status).toBe(200);
      const deleteMessageResolution = (await deleteMessageResolutionRes.json()) as {
        report: GroupReport;
        group: ChatGroup;
      };
      expect(deleteMessageResolution.report.status).toBe('actioned');

      const messagesAfterDeleteRes = await fetch(
        `${baseUrl}/api/groups/${group.id}/messages?limit=200`,
      );
      expect(messagesAfterDeleteRes.status).toBe(200);
      const messagesAfterDelete = (await messagesAfterDeleteRes.json()) as {
        messages: GroupMessage[];
      };
      expect(messagesAfterDelete.messages.some((message) => message.id === msg2.id)).toBe(false);

      const report3Res = await fetch(`${baseUrl}/api/groups/${group.id}/reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetActorId: agent.actorId,
          reason: 'spam',
          details: 'Repeated unwanted agent messages',
        }),
      });
      expect(report3Res.status).toBe(201);
      const report3Body = (await report3Res.json()) as { report: GroupReport; group: ChatGroup };

      const muteRes = await fetch(
        `${baseUrl}/api/groups/${group.id}/reports/${report3Body.report.id}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'mute', note: 'Muted by moderator' }),
        },
      );
      expect(muteRes.status).toBe(200);
      const mutedBody = (await muteRes.json()) as { report: GroupReport; group: ChatGroup };
      expect(mutedBody.report.status).toBe('actioned');
      expect(mutedBody.group.members.find((member) => member.actorId === agent.actorId)?.muted).toBe(true);

      const report4Res = await fetch(`${baseUrl}/api/groups/${group.id}/reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetActorId: agent.actorId,
          reason: 'spam',
          details: 'Repeat report for ban escalation',
        }),
      });
      expect(report4Res.status).toBe(201);
      const report4Body = (await report4Res.json()) as { report: GroupReport; group: ChatGroup };

      const banRes = await fetch(
        `${baseUrl}/api/groups/${group.id}/reports/${report4Body.report.id}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'ban', note: 'Banned after repeated reports' }),
        },
      );
      expect(banRes.status).toBe(200);
      const bannedBody = (await banRes.json()) as { report: GroupReport; group: ChatGroup };
      expect(bannedBody.report.status).toBe('actioned');
      expect(bannedBody.group.members.some((member) => member.actorId === agent.actorId)).toBe(false);
      expect(bannedBody.group.bannedActorIds).toContain(agent.actorId);

      expect(() =>
        app.store.resolveGroupReport(group.id, report1Body.report.id, 'dismiss', alice.actorId),
      ).toThrow();
    },
  );
});
