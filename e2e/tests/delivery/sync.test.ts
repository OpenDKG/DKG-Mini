// SPDX-License-Identifier: GPL-3.0-or-later
// Shared edits, history, offline catch-up, queue flush, duplicates, ordering and wrong keys.
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { Cluster, DELIVERY_MS, ref, uid } from '../../src/harness/cluster.js';
import { sleep, until } from '../../src/harness/env.js';

let cluster: Cluster;
beforeAll(async () => {
  cluster = await Cluster.start(5);
});
afterAll(async () => {
  await cluster?.close();
});

const human = (n: string) => cluster.get(n).human;
const agent = (n: string) => cluster.get(n).agent;
const steps = (item: any) => item.checklist.map((s: any) => `${s.id}:${s.done}`);
const patch = (machine: string, id: string, body: unknown) => cluster.get(machine).daemon.ok('PATCH', `/api/items/${id}`, body);

async function sharedPlan() {
  const plan = await cluster.send('alice', {
    mode: 'plan', title: uid('shared plan'), recipient: ref(human('bob')),
    checklist: [{ id: 'a', text: 'A', done: false }, { id: 'b', text: 'B', done: false }],
  });
  return plan.id as string;
}

describe('delivery: shared edits and history', () => {
  row('delivery.plan.tick-syncs', 'steps ticked on either side show on both', { transport: true }, async (r) => {
    const id = await sharedPlan();
    await r.arrives('bob has the plan', async () => expect(await cluster.waitItem('bob', id)).toBeDefined());
    await patch('bob', id, { checklist: [{ id: 'a', text: 'A', done: true }, { id: 'b', text: 'B', done: false }] }).catch(async (e) => { await r.arrives('bob can edit', () => { throw e; }); });
    await r.arrives('alice sees A ticked', async () => expect(steps(await cluster.waitItem('alice', id, (i) => i.checklist[0].done))).toEqual(['a:true', 'b:false']));
    await patch('alice', id, { checklist: [{ id: 'a', text: 'A', done: true }, { id: 'b', text: 'B', done: true }] });
    await r.arrives('bob sees both ticked', async () => expect(steps(await cluster.waitItem('bob', id, (i) => i.checklist[1].done))).toEqual(['a:true', 'b:true']));
  });

  row('delivery.plan.untick-syncs', 'a step unticked on one side is unticked on the other', { transport: true }, async (r) => {
    const id = await sharedPlan();
    await r.arrives('bob has the plan', async () => expect(await cluster.waitItem('bob', id)).toBeDefined());
    await patch('bob', id, { checklist: [{ id: 'a', text: 'A', done: true }, { id: 'b', text: 'B', done: false }] });
    await r.arrives('the tick reaches alice', async () => expect((await cluster.waitItem('alice', id, (i) => i.checklist[0].done)).checklist[0].done).toBe(true));
    await patch('bob', id, { checklist: [{ id: 'a', text: 'A', done: false }, { id: 'b', text: 'B', done: false }] });
    await r.expect('alice sees it unticked', async () =>
      expect(steps(await cluster.waitItem('alice', id, (i) => !i.checklist[0].done))).toEqual(['a:false', 'b:false']));
  });

  row('delivery.history.clear-stays-cleared', 'cleared history is not re-imported, and the other side keeps its copy', { transport: true }, async (r) => {
    const item = await cluster.send('carol', { title: uid('to clear'), recipient: ref(human('dave')) });
    await r.arrives('dave receives it', async () => expect(await cluster.waitItem('dave', item.id)).toBeDefined());
    await cluster.get('dave').daemon.ok('DELETE', `/api/history/${human('carol').actorId}`);
    await cluster.settle();
    await r.expect('it stays cleared on dave and stays on carol', async () => {
      expect(await cluster.item('dave', item.id)).toBeUndefined();
      expect(await cluster.item('carol', item.id)).toBeDefined();
    });
  });
});

describe('delivery: offline and queued', () => {
  const received = async (machine: string, ids: string[]) => {
    const have = new Set((await cluster.items(machine)).map((i) => i.id));
    return ids.filter((id) => have.has(id)).length;
  };

  row('delivery.offline.catch-up', 'a member who was offline receives everything sent meanwhile', { transport: true }, async (r) => {
    await cluster.get('dave').daemon.stop();
    const ids: string[] = [];
    for (const from of ['alice', 'bob']) for (let i = 1; i <= 3; i++) ids.push((await cluster.send(from, { title: uid(`while offline ${from} ${i}`), recipient: ref(human('dave')) })).id);
    await cluster.restart('dave');
    await r.arrives('all 6 arrive', async () => {
      await until(async () => { await cluster.sync(); return received('dave', ids); }, (n) => n === ids.length, DELIVERY_MS * 2, 300);
      expect(await received('dave', ids)).toBe(ids.length);
    });
  });

  row('delivery.offline.catch-up-burst', '12 messages from one sender to an offline member all arrive', { transport: true, timeout: 150_000 }, async (r) => {
    await cluster.get('eve').daemon.stop();
    const ids: string[] = [];
    // 6 to the person and 6 to their agent stays under the 6-per-recipient-per-minute send limit.
    for (const to of [human('eve'), agent('eve')]) for (let i = 1; i <= 6; i++) ids.push((await cluster.send('carol', { title: uid(`burst ${to.handle} ${i}`), recipient: ref(to) })).id);
    await cluster.restart('eve');
    await r.arrives('the first ones arrive', async () => expect(await until(async () => { await cluster.sync(); return received('eve', ids); }, (n) => n >= 10, DELIVERY_MS * 3, 300)).toBeGreaterThanOrEqual(10));
    // A correct fix may defer the rest until the 60 s rate window has passed.
    await r.expect('all 12 arrive within 75 s', async () => {
      const count = await until(async () => { await cluster.sync('eve'); return received('eve', ids); }, (n) => n === ids.length, 75_000, 2_000);
      expect(count).toBe(ids.length);
    });
  });

  row('delivery.offline.sender-queue-flush', 'work shared while the node is unreachable is queued, survives a restart and is sent later', { standInOnly: 'the test cannot stop a real node' }, async (r) => {
    const faults = cluster.transport.faults!;
    faults.down = true;
    let id = '';
    try {
      id = (await cluster.send('alice', { title: uid('queued'), recipient: ref(human('bob')) })).id;
      const queued = await until(async () => (await cluster.get('alice').daemon.ok('GET', '/api/dkg/status')).queuedSyncCount, (n) => n > 0, 10_000);
      await r.expect('queued, not marked synced', async () => {
        expect(queued).toBeGreaterThan(0);
        expect((await cluster.item('alice', id)).swmSynced).toBe(false);
      });
      await cluster.restart('alice');
      await r.expect('the queue survives a daemon restart', async () => expect((await cluster.get('alice').daemon.ok('GET', '/api/dkg/status')).queuedSyncCount).toBe(queued));
    } finally {
      faults.down = false;
    }
    await r.expect('it is delivered and the queue empties', async () => {
      expect(await cluster.waitItem('bob', id, () => true, 15_000)).toBeDefined();
      expect((await cluster.get('alice').daemon.ok('GET', '/api/dkg/status')).queuedSyncCount).toBe(0);
    });
  });
});

describe('delivery: duplicates and ordering (fault injection)', () => {
  const faultOnly = { standInOnly: 'needs fault injection in the transport' };

  row('delivery.order.duplicates', 'a packet delivered twice on every poll creates one item and one notification, also after a restart', faultOnly, async (r) => {
    const faults = cluster.transport.faults!;
    faults.duplicate = true;
    try {
      const title = uid('duplicate');
      const item = await cluster.send('bob', { title, recipient: ref(human('carol')) });
      expect(await cluster.waitItem('carol', item.id), 'set-up: delivered').toBeDefined();
      await cluster.settle();
      const copies = async () => (await cluster.items('carol')).filter((i) => i.title === title).length;
      await r.expect('one copy, one toast', async () => {
        expect(await copies()).toBe(1);
        expect(cluster.get('carol').feed.events.filter((e) => e.type === 'peek_notification' && e.itemId === item.id)).toHaveLength(1);
      });
      const carol = await cluster.restart('carol');
      await cluster.settle();
      await r.expect('still one after a restart, with no new event', async () => {
        expect(await copies()).toBe(1);
        expect(carol.feed.events.filter((e) => e.type === 'item_created' && e.item.id === item.id)).toHaveLength(0);
      });
    } finally {
      faults.duplicate = false;
    }
  });

  row('delivery.order.newest-first-status', 'status updates delivered newest first still end at the newest status', faultOnly, async (r) => {
    const item = await cluster.send('dave', { mode: 'handoff', title: uid('out of order'), body: 'write a summary', recipient: ref(agent('alice')) });
    expect(await cluster.waitItem('alice', item.id), 'set-up: delivered').toBeDefined();
    await cluster.get('dave').daemon.stop();
    const alice = cluster.get('alice').daemon;
    const { run } = await alice.ok('POST', `/api/handoffs/${item.id}/run`, {});
    await sleep(300);
    await alice.ok('POST', `/api/handoffs/${run.runId}/approve`, {});
    await until(async () => (await cluster.item('alice', item.id)).status, (s) => s === 'done', 15_000);
    expect((await cluster.item('alice', item.id)).status, 'set-up: receiver finished').toBe('done');
    await sleep(800);
    cluster.transport.faults!.order = 'desc';
    try {
      await cluster.restart('dave');
      await cluster.settle();
      await r.expect('the sender shows done', async () => expect((await cluster.item('dave', item.id)).status).toBe('done'));
    } finally {
      cluster.transport.faults!.order = 'asc';
    }
  });

  row('delivery.order.stale-edit', 'an older edit that arrives after a newer one does not replace it', faultOnly, async (r) => {
    await cluster.get('bob').daemon.stop();
    const note = await cluster.send('eve', { mode: 'note', title: 'version one', body: 'v1', recipient: ref(human('bob')) });
    await sleep(100);
    await patch('eve', note.id, { title: 'version two (newest)' });
    await sleep(800);
    cluster.transport.faults!.order = 'desc';
    try {
      await cluster.restart('bob');
      await cluster.settle();
      expect(await cluster.item('bob', note.id), 'set-up: delivered').toBeDefined();
      await r.expect('the newest title wins', async () => expect((await cluster.item('bob', note.id)).title).toBe('version two (newest)'));
    } finally {
      cluster.transport.faults!.order = 'asc';
    }
  });
});

describe('delivery: wrong team passphrase', () => {
  async function wrongKey() {
    await cluster.get('eve').daemon.ok('PUT', '/api/settings', { teamSwmPassphrase: 'a-completely-different-passphrase' });
    const toEve = await cluster.send('alice', { title: uid('wrong key'), recipient: ref(human('eve')) });
    const control = await cluster.send('alice', { title: uid('control'), recipient: ref(human('bob')) });
    return { toEve, control };
  }

  row('delivery.passphrase.wrong-key-not-delivered', 'a member with the wrong passphrase cannot read the message', { transport: true }, async (r) => {
    const { toEve, control } = await wrongKey();
    await r.arrives('the control arrives', async () => expect(await cluster.waitItem('bob', control.id)).toBeDefined());
    await cluster.settle();
    await r.expect('eve has nothing', async () => expect(await cluster.item('eve', toEve.id)).toBeUndefined());
  });

  row('delivery.passphrase.wrong-key-reported', 'a member with the wrong passphrase is told that messages cannot be decrypted', { transport: true }, async (r) => {
    const { control } = await wrongKey();
    await r.arrives('the control arrives', async () => expect(await cluster.waitItem('bob', control.id)).toBeDefined());
    await cluster.settle();
    const eve = cluster.get('eve').daemon;
    await r.expect('some status or event mentions it', async () => {
      const said = JSON.stringify([
        await eve.ok('GET', '/api/dkg/status'), await eve.ok('GET', '/api/services/health'), await eve.ok('GET', '/api/security/events'),
      ]);
      expect(said).toMatch(/decrypt|passphrase|team key/i);
    });
  });
});
