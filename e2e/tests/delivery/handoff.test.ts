// SPDX-License-Identifier: GPL-3.0-or-later
// Handoffs between machines: delivery, acks, results, rejection, several targets, agent to agent.
// Runs execute against a per-machine FAKE AI agent, so the result text shows where work ran.
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row, type RowContext } from '../../src/known.js';
import { Cluster, DELIVERY_MS, ref, uid, type Actor } from '../../src/harness/cluster.js';
import { sleep, until } from '../../src/harness/env.js';

let cluster: Cluster;
beforeAll(async () => {
  cluster = await Cluster.start(5);
});
afterAll(async () => {
  await cluster?.close();
});

const agent = (n: string) => cluster.get(n).agent;

async function handoff(from: string, targets: Actor[], r: RowContext): Promise<any> {
  const item = await cluster.send(from, {
    mode: 'handoff', title: uid('handoff'), body: 'write a short summary of the release notes',
    recipient: ref(targets[0]!), ...(targets.length > 1 ? { recipients: targets.map(ref) } : {}),
  });
  await r.arrives('every target machine receives the handoff', async () => {
    for (const t of targets) {
      const machine = cluster.all.find((m) => m.agent.actorId === t.actorId)!.name;
      expect(await cluster.waitItem(machine, item.id), `on ${machine}`).toBeDefined();
    }
  });
  return item;
}

/** Receiver clicks Run. Returns the run waiting for approval (set-up must work). */
async function startRun(machine: string, itemId: string): Promise<any> {
  const existing = (await cluster.runs(machine, itemId))[0];
  if (existing) return existing;
  return (await cluster.get(machine).daemon.ok('POST', `/api/handoffs/${itemId}/run`, {})).run;
}

async function approveAndFinish(machine: string, itemId: string): Promise<any> {
  const run = await startRun(machine, itemId);
  await cluster.get(machine).daemon.ok('POST', `/api/handoffs/${run.runId}/approve`, {});
  const done = await until(async () => (await cluster.runs(machine, itemId))[0], (x) => x.status !== 'running' && x.status !== 'awaiting_approval', 20_000);
  expect(done.status, `set-up: run on ${machine} finishes (${done.lastError ?? ''})`).toBe('completed');
  expect(done.output, 'set-up: executed by that machine\'s agent').toContain(cluster.get(machine).ai.marker);
  return done;
}

const senderSees = async (from: string, id: string) =>
  JSON.stringify([await cluster.item(from, id), (await cluster.get(from).daemon.ok('GET', `/api/handoffs?itemId=${id}`))]);

describe('delivery: handoff to one target', () => {
  row('delivery.handoff.one.delivered', 'the handoff arrives and nothing runs until someone starts it', { transport: true }, async (r) => {
    const item = await handoff('alice', [agent('bob')], r);
    await r.arrives('it is in the agent inbox', async () => expect((await cluster.inbox('bob', agent('bob'))).map((i) => i.id)).toContain(item.id));
    await r.expect('no run started by itself', async () => expect(await cluster.runs('bob', item.id)).toEqual([]));
  });

  const senders = { accepted: 'alice', running: 'carol', done: 'dave', failed: 'eve' } as const;
  for (const status of ['accepted', 'running', 'done', 'failed'] as const) {
    row(`delivery.handoff.ack.${status}`, `an "${status}" ack on the receiver reaches the sender`, { transport: true }, async (r) => {
      const from = senders[status];
      const item = await handoff(from, [agent('bob')], r);
      const bob = cluster.get('bob');
      await bob.daemon.ok('POST', `/api/inbox/${item.id}/ack`, { actorId: bob.agent.actorId, status, message: `ack ${status}` });
      expect((await cluster.item('bob', item.id)).status, 'set-up: the ack is applied on the receiver').toBe(status);
      await r.expect('the sender shows the same status', async () =>
        expect((await cluster.waitItem(from, item.id, (i) => i.status === status)).status).toBe(status));
    });
  }

  row('delivery.handoff.ack.mcp-tool', 'an ack sent with the MCP tool dkg_ack_message reaches the sender', { transport: true }, async (r) => {
    const item = await handoff('alice', [agent('carol')], r);
    const result = await cluster.get('carol').daemon.mcpTool('dkg_ack_message', { itemId: item.id, actor: agent('carol').handle, status: 'done' });
    expect(result.isError, 'set-up: the tool accepts the ack').toBe(false);
    await r.expect('the sender shows done', async () =>
      expect((await cluster.waitItem('alice', item.id, (i) => i.status === 'done')).status).toBe('done'));
  });

  row('delivery.handoff.run.status-returns', 'receiver approves, the run completes, and the sender shows done', { transport: true }, async (r) => {
    const item = await handoff('bob', [agent('carol')], r);
    await approveAndFinish('carol', item.id);
    await r.arrives('the sender shows done', async () => expect((await cluster.waitItem('bob', item.id, (i) => i.status === 'done')).status).toBe('done'));
  });

  row('delivery.handoff.run.result-returns', 'the agent\'s result text reaches the sender', { transport: true }, async (r) => {
    const item = await handoff('carol', [agent('dave')], r);
    await approveAndFinish('dave', item.id);
    await r.arrives('the status returns', async () => expect((await cluster.waitItem('carol', item.id, (i) => i.status === 'done')).status).toBe('done'));
    await r.expect('the sender can read the result', async () => expect(await senderSees('carol', item.id)).toContain(cluster.get('dave').ai.marker));
  });

  const reject = async (from: string, to: string, reason: string, r: RowContext) => {
    const item = await handoff(from, [agent(to)], r);
    const run = await startRun(to, item.id);
    await cluster.get(to).daemon.ok('POST', `/api/handoffs/${run.runId}/reject`, { reason });
    await r.arrives('the sender shows failed', async () => expect((await cluster.waitItem(from, item.id, (i) => i.status === 'failed')).status).toBe('failed'));
    return item;
  };

  row('delivery.handoff.reject.status-returns', 'a rejected handoff shows as failed on the sender', { transport: true }, async (r) => {
    await reject('dave', 'eve', uid('not today'), r);
  });

  row('delivery.handoff.reject.reason-returns', 'the rejection reason reaches the sender', { transport: true }, async (r) => {
    const reason = uid('reason-marker');
    const item = await reject('eve', 'alice', reason, r);
    await r.expect('the sender can read the reason', async () => expect(await senderSees('eve', item.id)).toContain(reason));
  });
});

describe('delivery: handoff to several targets', () => {
  const targets = ['bob', 'carol', 'dave'];
  async function toThree(r: RowContext) {
    for (const n of targets) {
      await cluster.get(n).daemon.ok('PATCH', `/api/contacts/${cluster.get('alice').human.actorId}`, { trustLevel: 'trusted', autoAcceptHandoffs: true });
    }
    return handoff('alice', targets.map(agent), r);
  }

  row('delivery.handoff.many.delivered', 'three trusted targets each get their own run waiting for approval; others get nothing', { transport: true }, async (r) => {
    const item = await toThree(r);
    await r.arrives('each target has one run for its own agent', async () => {
      for (const n of targets) {
        const runs = await until(() => cluster.runs(n, item.id), (x) => x.length > 0, DELIVERY_MS);
        expect(runs.map((x: any) => [x.targetActorId, x.status])).toEqual([[agent(n).actorId, 'awaiting_approval']]);
      }
    });
    await r.expect('eve received nothing', async () => expect(await cluster.item('eve', item.id)).toBeUndefined());
  });

  row('delivery.handoff.many.status-returns', 'when every target completes, the sender shows done', { transport: true }, async (r) => {
    const item = await toThree(r);
    await r.arrives('each target has a run', async () => {
      for (const n of targets) expect(await until(() => cluster.runs(n, item.id), (x) => x.length > 0, DELIVERY_MS)).toHaveLength(1);
    });
    for (const n of targets) await approveAndFinish(n, item.id);
    await r.arrives('the sender shows done', async () => expect((await cluster.waitItem('alice', item.id, (i) => i.status === 'done')).status).toBe('done'));
  });

  row('delivery.handoff.many.acks-return', 'acks from several targets (accepted, running, done) reach the sender', { transport: true }, async (r) => {
    const item = await handoff('bob', ['carol', 'dave', 'eve'].map(agent), r);
    for (const status of ['accepted', 'running', 'done'] as const) {
      for (const n of ['carol', 'dave', 'eve']) await cluster.get(n).daemon.ok('POST', `/api/inbox/${item.id}/ack`, { actorId: agent(n).actorId, status });
      await r.expect(`the sender shows ${status}`, async () =>
        expect((await cluster.waitItem('bob', item.id, (i) => i.status === status)).status).toBe(status));
    }
  });

  row('delivery.handoff.many.finished-peer-not-overwritten', 'one target rejecting does not change another target\'s finished handoff', { transport: true }, async (r) => {
    const item = await toThree(r);
    await r.arrives('each target has a run', async () => {
      for (const n of targets) expect(await until(() => cluster.runs(n, item.id), (x) => x.length > 0, DELIVERY_MS)).toHaveLength(1);
    });
    await approveAndFinish('bob', item.id);
    await cluster.settle();
    const dave = await startRun('dave', item.id);
    await cluster.get('dave').daemon.ok('POST', `/api/handoffs/${dave.runId}/reject`, { reason: 'dave says no' });
    await r.arrives('the rejection reaches the sender', async () => expect((await cluster.waitItem('alice', item.id, (i) => i.status === 'failed' || i.status === 'done'))).toBeDefined());
    await cluster.settle();
    expect((await cluster.runs('bob', item.id))[0].status, 'set-up: bob\'s run completed').toBe('completed');
    await r.expect('bob\'s copy still says done', async () => expect((await cluster.item('bob', item.id)).status).toBe('done'));
  });
});

describe('delivery: agent to agent', () => {
  async function dispatch(from: string, to: string) {
    const result = await cluster.get(from).daemon.mcpTool('dkg_dispatch_handoff', {
      fromAgent: agent(from).handle, targetAgent: agent(to).handle, title: uid('agent handoff'), goal: 'write a summary',
    });
    expect(result.isError, 'set-up: the dispatch tool reports success').toBe(false);
    return result.payload.itemId as string;
  }

  row('delivery.handoff.mcp.delivered', 'an MCP handoff to an agent on another machine arrives there', { transport: true }, async (r) => {
    const id = await dispatch('bob', 'eve');
    await r.expect('eve receives it', async () => expect(await cluster.waitItem('eve', id)).toBeDefined());
  });

  row('delivery.handoff.mcp.not-run-on-sender', 'a handoff for a remote agent never runs on the sender\'s machine', {}, async (r) => {
    const id = await dispatch('carol', 'eve');
    await sleep(500);
    await r.expect('the sender has no executable run for it', async () =>
      expect((await cluster.runs('carol', id)).filter((x) => ['awaiting_approval', 'queued', 'running', 'completed'].includes(x.status))).toEqual([]));
  });

  row('delivery.handoff.sandbox.blocked-at-send', 'a destructive handoff is created (#200) but the receiver must approve it before anything runs', { transport: true }, async (r) => {
    const title = uid('destructive');
    const reply = await cluster.get('alice').daemon.api('POST', '/api/items', { mode: 'handoff', title, body: 'run git reset --hard then rm -rf build', visibility: 'team_swm', recipient: ref(agent('bob')) });
    const created: any = reply.data;
    const itemId: string = created?.item?.id ?? created?.id ?? '';
    expect(reply.status, 'set-up: #200 no longer refuses the handoff at send; the item is created').toBe(201);
    expect(itemId, 'set-up: the destructive handoff item id').not.toBe('');
    await r.arrives('the destructive handoff reaches bob', async () => {
      expect(await cluster.waitItem('bob', itemId)).toBeDefined();
    });
    await r.expect('blocked at run time: the run is held or refused and the command never auto-executes', async () => {
      const pending = await startRun('bob', itemId);
      expect(['awaiting_approval', 'failed', 'rejected']).toContain(pending.status);
      expect(String(pending.requiresApprovalReason ?? pending.lastError ?? '')).toMatch(/risky command|BLACKBOX_BLOCKED|COMMAND_DENIED|destructive/i);
    });
  });
});
