// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HandoffRun, WorkspaceItem } from '@dkg-mini/shared';
import { decryptPacketForTest } from './helpers/dkg-test-utils.js';
import {
  SIM_SWM_PASSPHRASE,
  apiJson,
  bootSimCluster,
  waitFor,
  type SimCluster,
  type SimMachine,
  type SimTeam,
} from './helpers/sim-5x5-harness.js';

const HUMAN_HANDLES = {
  alice: '@alice',
  bob: '@bob',
  carol: '@carol',
  dave: '@dave',
  eve: '@eve',
} as const;

const AGENT_HANDLES = {
  alice: '@alice/planner',
  bob: '@bob/coder',
  carol: '@carol/reviewer',
  dave: '@dave/qa',
  eve: '@eve/ops',
} as const;

const AGENT_RUNTIMES = {
  alice: 'opencode',
  bob: 'claude-code',
  carol: 'antigravity',
  dave: 'ollama',
  eve: 'custom',
} as const;

type MachineName = keyof typeof HUMAN_HANDLES;

type SimActorRef = {
  actorId: string;
  handle: string;
  displayName?: string;
  kind?: 'human' | 'agent' | 'team';
};

type SimRecipient = {
  kind: 'human' | 'agent' | 'team';
  actorId?: string;
  handle: string;
  displayName?: string;
};

let cluster: SimCluster;
let taskSeq = 0;

beforeEach(async () => {
  taskSeq = 0;
  cluster = await bootSimCluster();
});

afterEach(async () => {
  if (cluster) {
    await cluster.cleanup();
  }
});

function machine(name: MachineName): SimMachine {
  return cluster.machines[name];
}

function humanActor(name: MachineName): SimActorRef {
  const target = machine(name);
  return {
    actorId: target.self.actorId,
    handle: HUMAN_HANDLES[name],
    displayName: target.self.displayName,
    kind: 'human',
  };
}

function agentActor(name: MachineName): SimActorRef {
  const target = machine(name);
  return {
    actorId: target.agent.actorId,
    handle: AGENT_HANDLES[name],
    displayName: target.agent.displayName,
    kind: 'agent',
  };
}

function humanRecipient(name: MachineName): SimRecipient {
  const actor = humanActor(name);
  return {
    kind: 'human',
    actorId: actor.actorId,
    handle: actor.handle,
    displayName: actor.displayName,
  };
}

function extractTeam(data: unknown, fallback: SimTeam): SimTeam {
  if (!data || typeof data !== 'object') return fallback;
  const record = data as Record<string, unknown>;
  const candidateRaw = (record.team ?? record.contact ?? record.group ?? record) as unknown;
  if (!candidateRaw || typeof candidateRaw !== 'object') return fallback;
  const candidate = candidateRaw as Record<string, unknown>;
  const handle = typeof candidate.handle === 'string' ? candidate.handle : fallback.handle;
  const displayName =
    typeof candidate.displayName === 'string' ? candidate.displayName : fallback.displayName;
  const id =
    typeof candidate.id === 'string'
      ? candidate.id
      : typeof candidate.actorId === 'string'
        ? candidate.actorId
        : fallback.id;
  return { id, handle, displayName };
}

function findTeamInList(data: unknown, handle: string): SimTeam | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const lists = [record.teams, record.items, record.contacts, record.results, data];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as Record<string, unknown>;
      if (candidate.handle !== handle) continue;
      const id =
        typeof candidate.id === 'string'
          ? candidate.id
          : typeof candidate.actorId === 'string'
            ? candidate.actorId
            : handle;
      const displayName =
        typeof candidate.displayName === 'string' ? candidate.displayName : handle;
      return { id, handle, displayName };
    }
  }
  return null;
}

async function findTeam(targetMachine: SimMachine, handle: string): Promise<SimTeam | null> {
  const routes = ['/api/teams', '/api/contacts/teams', '/api/contact-teams', '/api/groups'];
  for (const route of routes) {
    try {
      const data = await apiJson<unknown>(targetMachine, route);
      const found = findTeamInList(data, handle);
      if (found) return found;
    } catch {
      // Try the next team listing route.
    }
  }
  return null;
}

async function ensureTeam(
  targetMachine: SimMachine,
  team: SimTeam,
  memberNames: readonly MachineName[],
): Promise<SimTeam> {
  const existing = await findTeam(targetMachine, team.handle);
  if (existing) return existing;

  const members = memberNames.flatMap((name) => [humanActor(name), agentActor(name)]);
  const memberPayload = members.map((member) => ({
    actorId: member.actorId,
    handle: member.handle,
    displayName: member.displayName ?? member.handle,
    kind: member.kind ?? 'human',
  }));
  const body = JSON.stringify({
    id: team.id,
    actorId: team.id,
    handle: team.handle,
    displayName: team.displayName,
    name: team.displayName,
    kind: 'team',
    members: memberPayload,
    memberActorIds: members.map((member) => member.actorId),
    memberHandles: members.map((member) => member.handle),
    memberIds: members.map((member) => member.actorId),
  });

  const routes = ['/api/teams', '/api/contacts/teams', '/api/contact-teams', '/api/groups'];
  for (const route of routes) {
    try {
      const data = await apiJson<unknown>(targetMachine, route, { method: 'POST', body });
      return extractTeam(data, team);
    } catch {
      // Try the next team creation route.
    }
  }

  try {
    const data = await apiJson<unknown>(targetMachine, '/api/contacts', { method: 'POST', body });
    return extractTeam(data, team);
  } catch {
    // Fall through to direct store access.
  }

  const store = targetMachine.app.store as unknown as Record<string, unknown>;
  const methodNames = [
    'upsertTeam',
    'createTeam',
    'saveTeam',
    'addTeam',
    'upsertContact',
    'createContact',
    'saveContact',
  ];
  for (const methodName of methodNames) {
    const method = store[methodName];
    if (typeof method !== 'function') continue;
    try {
      const result = await (method as (input: unknown) => unknown).call(store, {
        id: team.id,
        actorId: team.id,
        handle: team.handle,
        displayName: team.displayName,
        name: team.displayName,
        kind: 'team',
        members: memberPayload,
      });
      return extractTeam(result, team);
    } catch {
      // Try the next store creation method.
    }
  }

  return team;
}

function nextTaskId(label: string): string {
  taskSeq += 1;
  return `task_v13_${label}_${taskSeq}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function packetsForItem(itemId: string) {
  return cluster.hub.swmPackets.filter((entry) => {
    try {
      const p = decryptPacketForTest(entry.packet, SIM_SWM_PASSPHRASE);
      return p.kind === 'item' && p.item.id === itemId;
    } catch {
      return false;
    }
  });
}

async function expectNoSwmPackets(durationMs = 300): Promise<void> {
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    expect(cluster.hub.swmPackets).toHaveLength(0);
    await delay(25);
  }
}

async function waitForRunCompleted(
  targetMachine: SimMachine,
  itemId: string,
  timeoutMs = 10_000,
): Promise<void> {
  await waitFor(async () => {
    const res = await apiJson<{ runs: HandoffRun[] }>(
      targetMachine,
      `/api/handoffs?itemId=${encodeURIComponent(itemId)}`,
    );
    return res.runs.some((run) => run.status === 'completed');
  }, timeoutMs);
}

async function waitForCompletionPacket(
  senderActorId: string,
  recipientActorId: string,
  timeoutMs = 10_000,
): Promise<void> {
  await waitFor(
    () =>
      cluster.hub.swmPackets.some((entry) => {
        if (entry.packet.senderId !== senderActorId) return false;
        try {
          const p = decryptPacketForTest(entry.packet, SIM_SWM_PASSPHRASE);
          return (
            p.kind === 'item' &&
            (p.recipientId === recipientActorId || (p.targetActorIds ?? []).includes(recipientActorId))
          );
        } catch {
          return false;
        }
      }),
    timeoutMs,
  );
}

async function runHandoffItem(targetMachine: SimMachine, itemId: string): Promise<void> {
  const encodedItemId = encodeURIComponent(itemId);

  try {
    const started = await apiJson<{ run?: HandoffRun }>(targetMachine, `/api/handoffs/${encodedItemId}/run`, {
      method: 'POST',
    });
    // #9: a handoff from another machine waits for the receiver's approval;
    // the human on this machine started it by hand, so they approve it too.
    if (started.run?.status === 'awaiting_approval') {
      await apiJson<unknown>(
        targetMachine,
        `/api/handoffs/${encodeURIComponent(started.run.runId)}/approve`,
        { method: 'POST' },
      );
    }
    return;
  } catch (directError) {
    let runs: HandoffRun[] = [];
    try {
      const runsRes = await apiJson<{ runs: HandoffRun[] }>(
        targetMachine,
        `/api/handoffs?itemId=${encodedItemId}`,
      );
      runs = runsRes.runs;
    } catch {
      runs = [];
    }

    for (const run of runs) {
      for (const action of ['run', 'approve'] as const) {
        try {
          await apiJson<unknown>(
            targetMachine,
            `/api/handoffs/${encodeURIComponent(run.runId)}/${action}`,
            { method: 'POST' },
          );
          return;
        } catch {
          // Try the next supported handoff trigger route.
        }
      }
    }

    throw directError instanceof Error
      ? directError
      : new Error(`Unable to trigger handoff ${itemId}`);
  }
}

async function createItem(
  targetMachine: SimMachine,
  payload: Record<string, unknown>,
): Promise<WorkspaceItem> {
  const res = await apiJson<{ item: WorkspaceItem }>(targetMachine, '/api/items', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.item;
}

async function createHandoff(
  targetMachine: SimMachine,
  source: SimActorRef,
  target: SimActorRef,
  options: {
    title: string;
    body: string;
    instructions: string;
    visibility?: WorkspaceItem['visibility'];
    requireApproval?: boolean;
    targetKind?: 'agent' | 'human';
    targetAgentRuntime?: string;
    recipients?: SimRecipient[];
    taskLabel?: string;
  },
): Promise<WorkspaceItem> {
  const targetKind = options.targetKind ?? 'agent';
  const targetAgentRuntime =
    options.targetAgentRuntime ??
    (targetKind === 'agent' ? AGENT_RUNTIMES.bob : 'custom');

  return createItem(targetMachine, {
    mode: 'handoff',
    title: options.title,
    body: options.body,
    visibility: options.visibility ?? 'team_swm',
    recipient: {
      kind: targetKind,
      actorId: target.actorId,
      handle: target.handle,
    },
    ...(options.recipients ? { recipients: options.recipients } : {}),
    ...(targetKind === 'agent' ? { targetAgent: targetAgentRuntime } : {}),
    handoff: {
      taskId: nextTaskId(options.taskLabel ?? 'handoff'),
      sourceActorId: source.actorId,
      sourceHandle: source.handle,
      targetActorId: target.actorId,
      targetHandle: target.handle,
      targetAgentRuntime,
      instructions: options.instructions,
      contextNotes: ['v13 multi-actor simulation'],
      maxSteps: 8,
      stepTimeoutMs: 10_000,
      requireApproval: options.requireApproval ?? false,
    },
  });
}

async function sync(targetMachine: SimMachine): Promise<number> {
  const res = await apiJson<{ pulled: number }>(targetMachine, '/api/dkg/sync', {
    method: 'POST',
  });
  return res.pulled;
}

async function inboxItems(targetMachine: SimMachine, handle: string): Promise<WorkspaceItem[]> {
  const res = await apiJson<{ items: WorkspaceItem[] }>(
    targetMachine,
    `/api/inbox/${encodeURIComponent(handle)}`,
  );
  return res.items;
}

async function listItems(
  targetMachine: SimMachine,
  query = '',
): Promise<WorkspaceItem[]> {
  const res = await apiJson<{ items: WorkspaceItem[] }>(targetMachine, `/api/items${query}`);
  return res.items;
}

function expectNoExecutionsOn(machines: SimMachine[]): void {
  for (const targetMachine of machines) {
    expect(targetMachine.executedSteps).toHaveLength(0);
  }
}

describe('v13 multi-actor simulation (5 humans + 5 agents)', () => {
  it('scenario 1: Only Me (private) items emit zero SWM packets and remain isolated', async () => {
    const alice = machine('alice');
    const privateItems = [
      await createItem(alice, {
        mode: 'note',
        title: 'Private note',
        body: 'Only Alice may see this note.',
        visibility: 'private',
      }),
      await createItem(alice, {
        mode: 'sticky',
        title: 'Private sticky',
        body: 'Only Alice may see this sticky.',
        visibility: 'private',
      }),
      await createItem(alice, {
        mode: 'reminder',
        title: 'Private reminder',
        body: 'Only Alice may see this reminder.',
        visibility: 'private',
      }),
      await createItem(alice, {
        mode: 'plan',
        title: 'Private plan',
        body: 'Step 1: keep it private.',
        visibility: 'private',
      }),
    ];

    await expectNoSwmPackets(350);
    for (const item of privateItems) {
      expect(packetsForItem(item.id)).toHaveLength(0);
    }

    expect(await sync(machine('bob'))).toBe(0);
    expect(await sync(machine('carol'))).toBe(0);
    expect(await sync(machine('dave'))).toBe(0);
    expect(await sync(machine('eve'))).toBe(0);

    expectNoExecutionsOn([
      machine('alice'),
      machine('bob'),
      machine('carol'),
      machine('dave'),
      machine('eve'),
    ]);
  });

  it('scenario 2: Human -> Human 1-to-1 delivers all item types only to Bob', async () => {
    const alice = machine('alice');
    const bob = machine('bob');
    const recipient = {
      kind: 'human' as const,
      actorId: bob.self.actorId,
      handle: HUMAN_HANDLES.bob,
    };

    const items = [
      await createItem(alice, {
        mode: 'message',
        title: '1-to-1 message',
        body: 'Bob only message.',
        visibility: 'team_swm',
        recipient,
      }),
      await createItem(alice, {
        mode: 'note',
        title: '1-to-1 note',
        body: 'Bob only note.',
        visibility: 'team_swm',
        recipient,
      }),
      await createItem(alice, {
        mode: 'sticky',
        title: '1-to-1 sticky',
        body: 'Bob only sticky.',
        visibility: 'team_swm',
        recipient,
      }),
      await createItem(alice, {
        mode: 'reminder',
        title: '1-to-1 reminder',
        body: 'Bob only reminder.',
        visibility: 'team_swm',
        recipient,
      }),
      await createItem(alice, {
        mode: 'plan',
        title: '1-to-1 plan',
        body: 'Bob only plan.',
        visibility: 'team_swm',
        recipient,
      }),
    ];

    await waitFor(() => items.every((item) => packetsForItem(item.id).length > 0), 8_000);

    expect(await sync(bob)).toBeGreaterThanOrEqual(items.length);
    const bobInbox = await inboxItems(bob, HUMAN_HANDLES.bob);
    for (const item of items) {
      expect(bobInbox.some((inboxItem) => inboxItem.id === item.id)).toBe(true);
    }

    expect(await sync(machine('carol'))).toBe(0);
    expect(await sync(machine('dave'))).toBe(0);
    expect(await sync(machine('eve'))).toBe(0);

    expectNoExecutionsOn([machine('carol'), machine('dave'), machine('eve')]);
  });

  it('scenario 3: Human -> multi-select subset delivers to Bob, Carol, and Dave only', async () => {
    const alice = machine('alice');
    const recipients = [
      humanRecipient('bob'),
      humanRecipient('carol'),
      humanRecipient('dave'),
    ];

    const message = await createItem(alice, {
      mode: 'message',
      title: 'Subset message',
      body: 'For Bob, Carol, and Dave.',
      visibility: 'team_swm',
      recipients,
    });
    const plan = await createItem(alice, {
      mode: 'plan',
      title: 'Subset plan',
      body: 'Subset plan body.',
      visibility: 'team_swm',
      recipients,
    });

    await waitFor(
      () => packetsForItem(message.id).length > 0 && packetsForItem(plan.id).length > 0,
      8_000,
    );

    for (const name of ['bob', 'carol', 'dave'] as const) {
      const targetMachine = machine(name);
      expect(await sync(targetMachine)).toBeGreaterThanOrEqual(2);
      const targetInbox = await inboxItems(targetMachine, HUMAN_HANDLES[name]);
      expect(targetInbox.some((item) => item.id === message.id)).toBe(true);
      expect(targetInbox.some((item) => item.id === plan.id)).toBe(true);
    }

    expect(await sync(machine('eve'))).toBe(0);
  });

  it('scenario 4: Human -> @team broadcast reaches all peers and appears in @team inbox', async () => {
    const alice = machine('alice');
    const teamRecipient = { kind: 'team' as const, handle: '@team' };

    const note = await createItem(alice, {
      mode: 'note',
      title: 'Team broadcast note',
      body: 'Broadcast note body.',
      visibility: 'team_swm',
      recipient: teamRecipient,
    });
    const message = await createItem(alice, {
      mode: 'message',
      title: 'Team broadcast message',
      body: 'Broadcast message body.',
      visibility: 'team_swm',
      recipient: teamRecipient,
    });
    const plan = await createItem(alice, {
      mode: 'plan',
      title: 'Team broadcast plan',
      body: 'Broadcast plan body.',
      visibility: 'team_swm',
      recipient: teamRecipient,
    });
    const broadcastIds = [note.id, message.id, plan.id];

    await waitFor(() => broadcastIds.every((id) => packetsForItem(id).length > 0), 8_000);

    for (const name of ['bob', 'carol', 'dave', 'eve'] as const) {
      const targetMachine = machine(name);
      expect(await sync(targetMachine)).toBeGreaterThanOrEqual(broadcastIds.length);
    }

    const teamInbox = await inboxItems(machine('bob'), '@team');
    for (const id of broadcastIds) {
      expect(teamInbox.some((item) => item.id === id)).toBe(true);
    }
  });

  it('scenario 5: Human -> all humans does not run agents, while all remote agents auto-run except Carol', async () => {
    const alice = machine('alice');

    const humanBroadcast = await createItem(alice, {
      mode: 'message',
      title: 'Message to all humans',
      body: 'No agent should execute this message.',
      visibility: 'team_swm',
      recipients: [
        humanRecipient('bob'),
        humanRecipient('carol'),
        humanRecipient('dave'),
        humanRecipient('eve'),
      ],
    });

    await waitFor(() => packetsForItem(humanBroadcast.id).length > 0, 8_000);

    for (const name of ['bob', 'carol', 'dave', 'eve'] as const) {
      const targetMachine = machine(name);
      expect(await sync(targetMachine)).toBeGreaterThanOrEqual(1);
      const targetInbox = await inboxItems(targetMachine, HUMAN_HANDLES[name]);
      expect(targetInbox.some((item) => item.id === humanBroadcast.id)).toBe(true);
    }

    expectNoExecutionsOn([
      machine('bob'),
      machine('carol'),
      machine('dave'),
      machine('eve'),
    ]);

    const handoffs: Partial<Record<MachineName, WorkspaceItem>> = {};
    for (const name of ['bob', 'carol', 'dave', 'eve'] as const) {
      handoffs[name] = await createHandoff(
        alice,
        humanActor('alice'),
        agentActor(name),
        {
          title: `Remote agent task for ${AGENT_HANDLES[name]}`,
          body: `Task routed from @alice to ${AGENT_HANDLES[name]}.`,
          instructions: `Complete the remote task on ${AGENT_HANDLES[name]}.`,
          targetKind: 'agent',
          targetAgentRuntime: AGENT_RUNTIMES[name],
          requireApproval: false,
          taskLabel: `all_agents_${name}`,
        },
      );
    }

    await waitFor(
      () =>
        (['bob', 'carol', 'dave', 'eve'] as const).every(
          (name) => packetsForItem(handoffs[name]!.id).length > 0,
        ),
      8_000,
    );

    expect(await sync(machine('bob'))).toBeGreaterThanOrEqual(1);
    expect(await sync(machine('dave'))).toBeGreaterThanOrEqual(1);
    expect(await sync(machine('eve'))).toBeGreaterThanOrEqual(1);

    for (const name of ['bob', 'dave', 'eve'] as const) {
      const targetMachine = machine(name);
      const handoff = handoffs[name]!;
      await waitFor(
        () =>
          targetMachine.executedSteps.some(
            (step) => step.itemId === handoff.id && step.targetHandle === AGENT_HANDLES[name],
          ),
        10_000,
      );
      await waitForRunCompleted(targetMachine, handoff.id);
      await waitForCompletionPacket(targetMachine.agent.actorId, humanActor('alice').actorId);
    }

    expect(await sync(machine('carol'))).toBeGreaterThanOrEqual(1);
    await delay(150);
    expect(machine('carol').executedSteps).toHaveLength(0);

    const carolHandoff = handoffs.carol!;
    await runHandoffItem(machine('carol'), carolHandoff.id);

    await waitFor(
      () =>
        machine('carol').executedSteps.some(
          (step) => step.targetHandle === AGENT_HANDLES.carol,
        ),
      10_000,
    );
    await waitForRunCompleted(machine('carol'), carolHandoff.id);
    await waitForCompletionPacket(machine('carol').agent.actorId, humanActor('alice').actorId);
    expect(machine('carol').executedSteps[0].senderHandle).toBe(HUMAN_HANDLES.alice);
  });

  it('scenario 6: Human -> own registered agent executes locally with zero SWM packets', async () => {
    const alice = machine('alice');
    const ownHandoff = await createHandoff(
      alice,
      humanActor('alice'),
      agentActor('alice'),
      {
        title: 'Local planner handoff',
        body: 'Run this only on Machine 1.',
        instructions: 'Plan the local v13 work.',
        visibility: 'private',
        targetKind: 'agent',
        targetAgentRuntime: AGENT_RUNTIMES.alice,
        requireApproval: false,
        taskLabel: 'local_alice',
      },
    );

    await expectNoSwmPackets(300);
    expect(packetsForItem(ownHandoff.id)).toHaveLength(0);

    await runHandoffItem(alice, ownHandoff.id);

    await waitFor(
      () =>
        alice.executedSteps.some(
          (step) => step.targetHandle === AGENT_HANDLES.alice && step.itemId === ownHandoff.id,
        ),
      10_000,
    );
    await waitForRunCompleted(alice, ownHandoff.id);
    await expectNoSwmPackets(250);

    expect(await sync(machine('bob'))).toBe(0);
    expect(await sync(machine('carol'))).toBe(0);
    expect(await sync(machine('dave'))).toBe(0);
    expect(await sync(machine('eve'))).toBe(0);
    expectNoExecutionsOn([
      machine('bob'),
      machine('carol'),
      machine('dave'),
      machine('eve'),
    ]);
  });

  it('scenario 7: Human -> remote registered agent encrypts the wire and syncs completion back', async () => {
    const alice = machine('alice');
    const bob = machine('bob');
    const secretMarker = 'V13_REMOTE_SECRET_7742';

    const remoteHandoff = await createHandoff(
      alice,
      humanActor('alice'),
      agentActor('bob'),
      {
        title: 'Remote coder handoff',
        body: `Implement the remote patch (${secretMarker}).`,
        instructions: `Implement and test the remote patch (${secretMarker}).`,
        visibility: 'team_swm',
        targetKind: 'agent',
        targetAgentRuntime: AGENT_RUNTIMES.bob,
        requireApproval: false,
        taskLabel: 'remote_bob',
      },
    );

    await waitFor(() => packetsForItem(remoteHandoff.id).length > 0, 8_000);
    expect(alice.executedSteps).toHaveLength(0);

    const wire = packetsForItem(remoteHandoff.id)[0].packet;
    expect(wire.v).toBe(2);
    expect(wire.alg).toBe('aes-256-gcm');
    expect(wire.ct.length).toBeGreaterThan(10);
    expect(JSON.stringify(wire)).not.toContain(secretMarker);

    expect(await sync(bob)).toBeGreaterThanOrEqual(1);
    await waitFor(
      () =>
        bob.executedSteps.some(
          (step) =>
            step.itemId === remoteHandoff.id && step.targetHandle === AGENT_HANDLES.bob,
        ),
      10_000,
    );
    await waitForRunCompleted(bob, remoteHandoff.id);
    expect(bob.executedSteps.at(-1)?.instructions).toContain(secretMarker);

    await waitForCompletionPacket(bob.agent.actorId, alice.self.actorId);

    await waitFor(async () => {
      await sync(alice);
      const items = await listItems(alice, '?mode=handoff');
      return items.some((item) => item.id === remoteHandoff.id && item.status === 'done');
    }, 8_000);

    const itemsAfterSync = await listItems(alice, '?mode=handoff');
    const syncedHandoff = itemsAfterSync.find((item) => item.id === remoteHandoff.id);
    expect(syncedHandoff?.status).toBe('done');
  });

  it('scenario 8: Agent -> Agent multi-hop chain encrypts each hop and records executions', async () => {
    const hops = [
      {
        from: 'alice' as const,
        to: 'bob' as const,
        secret: 'V13_HOP_ALICE_TO_BOB_11',
      },
      {
        from: 'bob' as const,
        to: 'dave' as const,
        secret: 'V13_HOP_BOB_TO_DAVE_22',
      },
      {
        from: 'dave' as const,
        to: 'eve' as const,
        secret: 'V13_HOP_DAVE_TO_EVE_33',
      },
    ];

    for (const hop of hops) {
      const sourceMachine = machine(hop.from);
      const targetMachine = machine(hop.to);
      const item = await createHandoff(
        sourceMachine,
        agentActor(hop.from),
        agentActor(hop.to),
        {
          title: `Agent hop ${AGENT_HANDLES[hop.from]} -> ${AGENT_HANDLES[hop.to]}`,
          body: `Hop payload (${hop.secret}).`,
          instructions: `Continue the chain from ${AGENT_HANDLES[hop.from]} to ${AGENT_HANDLES[hop.to]} (${hop.secret}).`,
          visibility: 'team_swm',
          targetKind: 'agent',
          targetAgentRuntime: AGENT_RUNTIMES[hop.to],
          requireApproval: false,
          taskLabel: `chain_${hop.from}_${hop.to}`,
        },
      );

      expect(item.senderKind).toBe('agent');
      expect(item.senderHandle).toBe(AGENT_HANDLES[hop.from]);
      expect(item.recipient?.handle).toBe(AGENT_HANDLES[hop.to]);

      await waitFor(() => packetsForItem(item.id).length > 0, 8_000);
      const wire = packetsForItem(item.id)[0].packet;
      expect(wire.v).toBe(2);
      expect(wire.alg).toBe('aes-256-gcm');
      expect((wire as Record<string, unknown>).senderHandle).toBeUndefined();
      expect((wire as Record<string, unknown>).recipientHandle).toBeUndefined();
      expect(JSON.stringify(wire)).not.toContain(hop.secret);
      const plain = decryptPacketForTest(wire, SIM_SWM_PASSPHRASE);
      expect(plain.kind).toBe('item');
      if (plain.kind === 'item') {
        expect(plain.senderKind).toBe('agent');
        expect(plain.senderHandle).toBe(AGENT_HANDLES[hop.from]);
        expect(plain.recipientHandles).toContain(AGENT_HANDLES[hop.to]);
      }

      expect(await sync(targetMachine)).toBeGreaterThanOrEqual(1);
      await waitFor(
        () =>
          targetMachine.executedSteps.some(
            (step) =>
              step.itemId === item.id &&
              step.senderHandle === AGENT_HANDLES[hop.from] &&
              step.targetHandle === AGENT_HANDLES[hop.to] &&
              step.instructions.includes(hop.secret),
          ),
        10_000,
      );
      await waitForRunCompleted(targetMachine, item.id);
      await waitForCompletionPacket(
        targetMachine.agent.actorId,
        sourceMachine.agent.actorId,
      );
    }
  });

  it('scenario 9: Agent -> Human direct and multi-select reports reach Alice/Carol only', async () => {
    const bob = machine('bob');
    const alice = machine('alice');
    const carol = machine('carol');

    const directReport = await createHandoff(
      bob,
      agentActor('bob'),
      humanActor('alice'),
      {
        title: 'Agent direct report to Alice',
        body: 'Direct status report from @bob/coder.',
        instructions: 'Direct status report from @bob/coder.',
        visibility: 'team_swm',
        targetKind: 'human',
        requireApproval: false,
        taskLabel: 'report_alice',
      },
    );

    const multiReport = await createHandoff(
      bob,
      agentActor('bob'),
      humanActor('alice'),
      {
        title: 'Agent multi-select report',
        body: 'Status report for Alice and Carol from @bob/coder.',
        instructions: 'Status report for Alice and Carol from @bob/coder.',
        visibility: 'team_swm',
        targetKind: 'human',
        recipients: [humanRecipient('alice'), humanRecipient('carol')],
        requireApproval: false,
        taskLabel: 'report_multi',
      },
    );

    expect(directReport.senderKind).toBe('agent');
    expect(multiReport.senderKind).toBe('agent');

    await waitFor(
      () =>
        packetsForItem(directReport.id).length > 0 &&
        packetsForItem(multiReport.id).length > 0,
      8_000,
    );

    expect(await sync(alice)).toBeGreaterThanOrEqual(1);
    const aliceInbox = await inboxItems(alice, HUMAN_HANDLES.alice);
    expect(aliceInbox.some((item) => item.id === directReport.id)).toBe(true);
    expect(aliceInbox.some((item) => item.id === multiReport.id)).toBe(true);

    expect(await sync(carol)).toBeGreaterThanOrEqual(1);
    const carolInbox = await inboxItems(carol, HUMAN_HANDLES.carol);
    expect(carolInbox.some((item) => item.id === multiReport.id)).toBe(true);

    expect(await sync(machine('dave'))).toBe(0);
    expect(await sync(machine('eve'))).toBe(0);
  });

  it('scenario 10: Named Core Squad expands to Bob, then offboarding/blocking Eve isolates inbound SWM', async () => {
    const alice = machine('alice');
    const bob = machine('bob');
    const dave = machine('dave');
    const eve = machine('eve');
    const coreMembers = ['alice', 'bob', 'carol'] as const;

    const coreSquad = await ensureTeam(alice, cluster.coreSquad, coreMembers);
    cluster.coreSquad = coreSquad;
    await ensureTeam(bob, coreSquad, coreMembers);

    const coreSquadItem = await createItem(alice, {
      mode: 'note',
      title: 'Core Squad named team note',
      body: 'Named team item for Core Squad.',
      visibility: 'team_swm',
      recipient: {
        kind: 'team',
        actorId: coreSquad.id,
        handle: coreSquad.handle,
        displayName: coreSquad.displayName,
      },
    });

    await waitFor(() => packetsForItem(coreSquadItem.id).length > 0, 8_000);
    expect(await sync(bob)).toBeGreaterThanOrEqual(1);
    const bobInbox = await inboxItems(bob, HUMAN_HANDLES.bob);
    expect(bobInbox.some((item) => item.id === coreSquadItem.id)).toBe(true);

    // Non-members on the same context graph must not import @core-squad items (#104).
    await sync(dave);
    await sync(eve);
    expect((await listItems(dave, '')).some((item) => item.id === coreSquadItem.id)).toBe(false);
    expect((await listItems(eve, '')).some((item) => item.id === coreSquadItem.id)).toBe(false);

    for (let i = 0; i < 5; i += 1) {
      const pulled = await sync(alice);
      if (pulled === 0) break;
    }

    await apiJson<unknown>(
      alice,
      `/api/contacts/${encodeURIComponent(eve.self.actorId)}/offboard`,
      {
        method: 'POST',
        body: JSON.stringify({ block: true }),
      },
    );

    const blockedInbound = await createItem(eve, {
      mode: 'message',
      title: 'Blocked Eve inbound message',
      body: 'This must not be pulled by Alice.',
      visibility: 'team_swm',
      recipient: humanRecipient('alice'),
    });

    await waitFor(
      () =>
        packetsForItem(blockedInbound.id).some(
          (entry) => entry.packet.senderId === eve.self.actorId,
        ),
      8_000,
    );

    const pulledAfterBlock = await sync(alice);
    expect(pulledAfterBlock).toBe(0);

    const aliceInbox = await inboxItems(alice, HUMAN_HANDLES.alice);
    expect(aliceInbox.some((item) => item.id === blockedInbound.id)).toBe(false);
  });
});
