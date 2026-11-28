// SPDX-License-Identifier: GPL-3.0-or-later
// Every cross-machine 1:1 direction, each actor using the real "send" path it has:
// humans -> POST /api/items (team_swm); agents -> MCP dkg_send_agent_message.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { Cluster, DELIVERY_MS, ref, uid, type Actor, type Machine } from '../../src/harness/cluster.js';
import { Daemon } from '../../src/harness/daemon.js';
import { artifactPath, sleep } from '../../src/harness/env.js';

interface Sent {
  from: Actor;
  to: Actor;
  sender: Machine;
  target: Machine;
  id: string;
  title: string;
  sentAt: number;
  received?: boolean;
  latencyMs?: number;
}

let cluster: Cluster;
const sent: Sent[] = [];

const kinds = (from: Actor['kind'], to: Actor['kind']) => sent.filter((s) => s.from.kind === from && s.to.kind === to);
const label = (s: Sent) => `${s.from.handle} -> ${s.to.handle}`;
const missing = (list: Sent[]) => list.filter((s) => !s.received).map(label);

beforeAll(async () => {
  cluster = await Cluster.start();
  const actors = cluster.all.flatMap((m) => [{ m, a: m.human }, { m, a: m.agent }]);
  for (const from of actors) {
    for (const to of actors) {
      if (from.m === to.m) continue;
      const title = uid(`matrix ${from.a.handle} to ${to.a.handle}`);
      const sentAt = Date.now();
      let id: string;
      if (from.a.kind === 'human') {
        id = (await cluster.send(from.m.name, { title, recipient: ref(to.a) })).id;
      } else {
        const result = await from.m.daemon.mcpTool('dkg_send_agent_message', {
          fromAgent: from.a.handle, toAgent: to.a.handle, message: title, title,
        });
        // Set-up check: the daemon accepted the agent's send and says so.
        if (result.isError || !result.payload.itemId) throw new Error(`MCP send failed: ${JSON.stringify(result.payload)}`);
        id = result.payload.itemId;
      }
      sent.push({ from: from.a, to: to.a, sender: from.m, target: to.m, id, title, sentAt });
    }
  }
  const deadline = Date.now() + DELIVERY_MS;
  do {
    await cluster.settle();
    for (const m of cluster.all) {
      for (const actor of [m.human, m.agent]) {
        const inbox = new Set((await cluster.inbox(m.name, actor)).map((i) => i.id));
        for (const s of sent) if (s.to.actorId === actor.actorId && inbox.has(s.id)) s.received = true;
      }
    }
  } while (sent.some((s) => s.from.kind === 'human' && !s.received) && Date.now() < deadline);
  for (const s of sent) {
    const event = s.target.feed.events.find((e) => e.type === 'item_created' && e.item.id === s.id);
    if (event) s.latencyMs = event.receivedAt - s.sentAt;
  }
  fs.writeFileSync(
    artifactPath('delivery', 'matrix.json'),
    JSON.stringify({ transport: cluster.transport.label, messages: sent.map((s) => ({ from: s.from.handle, to: s.to.handle, id: s.id, received: Boolean(s.received), latencyMsIncludingForcedSync: s.latencyMs ?? null })) }, null, 1),
  );
});

afterAll(async () => {
  await cluster?.close();
});

describe('delivery: invite cards', () => {
  row('delivery.cards.exchange', 'every machine imports every other human and agent card', {}, async (r) => {
    await r.expect('each machine lists all other actors as contacts', async () => {
      for (const m of cluster.all) {
        const { contacts } = await m.daemon.ok('GET', '/api/contacts');
        const ids = new Set(contacts.map((c: any) => c.actorId));
        const want = cluster.all.filter((o) => o !== m).flatMap((o) => [o.human.actorId, o.agent.actorId]);
        expect(want.filter((id) => !ids.has(id))).toEqual([]);
      }
    });
  });

  row('delivery.cards.default-installs', 'two fresh installs import each other\'s cards without renaming anything first', {}, async (r) => {
    const a = await Daemon.start({ name: 'fresh-a' });
    const b = await Daemon.start({ name: 'fresh-b' });
    try {
      const other = await b.ok('GET', '/api/identity/self');
      const defaultAgent = other.agents[0];
      const agentCard = `dkgmini://actor/${Buffer.from(JSON.stringify({ v: 1, actorId: defaultAgent.actorId, kind: 'agent', handle: defaultAgent.handle, displayName: defaultAgent.displayName, agentRuntime: defaultAgent.agentRuntime, capabilities: defaultAgent.capabilities })).toString('base64url')}`;
      const human = await a.api('POST', '/api/contacts/import-card', { uri: other.inviteCard });
      const agent = await a.api('POST', '/api/contacts/import-card', { uri: agentCard });
      await r.expect('both cards import', () => expect([human.status, agent.status]).toEqual([201, 201]));
    } finally {
      await a.dispose();
      await b.dispose();
    }
  });
});

describe('delivery: every cross-machine 1:1 direction', () => {
  const direction = (from: Actor['kind'], to: Actor['kind']) =>
    row(`delivery.matrix.${from}-${to}`, `${from} -> ${to}: every message reaches the recipient's inbox`, { transport: true }, async (r) => {
      const list = kinds(from, to);
      expect(list.length).toBe(cluster.all.length * (cluster.all.length - 1));
      await r.expect('no message is missing', () => expect(missing(list)).toEqual([]));
    });
  direction('human', 'human');
  direction('human', 'agent');
  direction('agent', 'human');
  direction('agent', 'agent');

  row('delivery.matrix.no-leak', 'a 1:1 message is stored only by its sender and its recipient machine', { transport: true }, async (r) => {
    const list = sent.filter((s) => s.from.kind === 'human');
    await r.arrives('the messages were delivered', () => expect(missing(list)).toEqual([]));
    const leaks: string[] = [];
    for (const m of cluster.all) {
      const held = new Set((await cluster.items(m.name)).map((i) => i.id));
      for (const s of sent) if (held.has(s.id) && m !== s.sender && m !== s.target) leaks.push(`${m.name} holds ${label(s)}`);
    }
    await r.expect('no other machine holds it', () => expect(leaks).toEqual([]));
  });

  row('delivery.poll.automatic', 'a message arrives through the daemons\' own 10 s poll, with no forced sync', { transport: true }, async (r) => {
    const alice = cluster.get('alice');
    const bob = cluster.get('bob');
    const item = await cluster.send('alice', { title: uid('automatic poll'), recipient: ref(bob.human) });
    const event = await bob.feed.waitFor((e) => e.type === 'item_created' && e.item.id === item.id, 25_000);
    await r.arrives('bob is told about it within 25 s', () => expect(event, `${alice.name} -> bob`).toBeDefined());
  });
});

describe('delivery: what leaves the machine', () => {
  const shareWrites = () =>
    cluster.transport.wire.filter((w) => w.path === '/api/knowledge-assets' && (w.body?.visibility === 'swm' || w.body?.alsoShareSwm === true));

  row('delivery.wire.shared-payload-encrypted', 'message text never appears in clear in a shared-memory write', {}, async (r) => {
    const writes = shareWrites();
    expect(writes.length, 'set-up: shared writes were captured').toBeGreaterThan(0);
    const raw = writes.map((w) => JSON.stringify(w.body)).join('\n');
    await r.expect('no title is readable', () => expect(sent.filter((s) => raw.includes(s.title)).map(label)).toEqual([]));
  });

  row('delivery.wire.private-stays-local', 'an "Only Me" note is not sent to the DKG node in clear text', {}, async (r) => {
    const marker = uid('private-note-marker');
    const alice = cluster.get('alice');
    const before = cluster.transport.wire.length;
    await alice.daemon.ok('POST', '/api/items', { mode: 'note', title: marker, body: marker, visibility: 'private' });
    await alice.daemon.api('POST', '/api/dkg/sync', {});
    await sleep(800);
    const after = cluster.transport.wire.slice(before).map((w) => JSON.stringify(w.body ?? ''));
    await r.expect('the text is in no request', () => expect(after.filter((b) => b.includes(marker)).length).toBe(0));
  });
});
