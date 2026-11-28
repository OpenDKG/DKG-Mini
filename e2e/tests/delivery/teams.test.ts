// SPDX-License-Identifier: GPL-3.0-or-later
// Multi-recipient, @team, named teams, member removal and offboarding.
// Each row uses its own sender where it can, because a daemon allows 3 team broadcasts a minute.
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { Cluster, ref, uid, type Actor } from '../../src/harness/cluster.js';

let cluster: Cluster;
beforeAll(async () => {
  cluster = await Cluster.start(5);
});
afterAll(async () => {
  await cluster?.close();
});

const human = (n: string) => cluster.get(n).human;
const agent = (n: string) => cluster.get(n).agent;

async function makeTeam(owner: string, members: Actor[]): Promise<{ teamRef: any; id: string }> {
  const name = uid('Core');
  const { team } = await cluster.get(owner).daemon.ok('POST', '/api/teams', { name, memberActorIds: members.map((m) => m.actorId) });
  const handle = `@${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  return { id: team.id, teamRef: { kind: 'team', actorId: team.id, handle, displayName: name } };
}

/** The shape the UI's "Whole Team" button sends: the team first, then each member. */
const asUi = (teamRef: any, members: Actor[]) => ({ recipient: teamRef, recipients: [teamRef, ...members.map(ref)] });

async function expectInboxes(id: string, members: Array<[string, Actor]>) {
  for (const [machine, actor] of members) {
    await cluster.waitItem(machine, id);
    expect((await cluster.inbox(machine, actor)).map((i) => i.id), `inbox of ${actor.handle}`).toContain(id);
  }
}

describe('delivery: groups', () => {
  row('delivery.group.multi-recipient', 'a message to three picked actors reaches exactly those three', { transport: true }, async (r) => {
    const to: Array<[string, Actor]> = [['bob', human('bob')], ['carol', agent('carol')], ['dave', human('dave')]];
    const item = await cluster.send('alice', { title: uid('multi'), recipient: ref(to[0]![1]), recipients: to.map(([, a]) => ref(a)) });
    await r.arrives('all three have it in their inbox', () => expectInboxes(item.id, to));
    await cluster.settle();
    await r.expect('nobody else holds it', async () => expect(await cluster.holders(item.id)).toEqual(['alice', 'bob', 'carol', 'dave']));
  });

  row('delivery.group.all-team', 'an @team broadcast reaches every machine', { transport: true }, async (r) => {
    const item = await cluster.send('bob', { title: uid('broadcast'), recipient: { kind: 'team', handle: '@team' } });
    await cluster.settle();
    await r.arrives('every machine holds it', async () => expect(await cluster.holders(item.id)).toEqual(cluster.all.map((m) => m.name).sort()));
  });

  row('delivery.team.members-receive', 'a named-team message reaches each member\'s inbox', { transport: true }, async (r) => {
    const members: Actor[] = [human('alice'), agent('dave')];
    const { teamRef } = await makeTeam('carol', members);
    const item = await cluster.send('carol', { title: uid('named team'), ...asUi(teamRef, members) });
    await r.arrives('members have it', () => expectInboxes(item.id, [['alice', members[0]!], ['dave', members[1]!]]));
  });

  row('delivery.team.non-members-excluded', 'a named-team message is not delivered to non-members', { transport: true }, async (r) => {
    const members: Actor[] = [human('alice'), agent('bob')];
    const { teamRef } = await makeTeam('dave', members);
    const item = await cluster.send('dave', { title: uid('members only'), ...asUi(teamRef, members) });
    await r.arrives('members have it', () => expectInboxes(item.id, [['alice', members[0]!], ['bob', members[1]!]]));
    await cluster.settle();
    await r.expect('only the sender and members hold it', async () => expect(await cluster.holders(item.id)).toEqual(['alice', 'bob', 'dave']));
  });

  row('delivery.team.team-ref-only-in-member-inbox', 'a message addressed to the team alone (API form) shows in member inboxes', { transport: true }, async (r) => {
    const members: Actor[] = [human('bob'), agent('carol')];
    const { teamRef } = await makeTeam('eve', members);
    const item = await cluster.send('eve', { title: uid('team ref only'), recipient: teamRef });
    await r.arrives('the members\' machines receive it', async () => {
      expect(await cluster.waitItem('bob', item.id)).toBeDefined();
      expect(await cluster.waitItem('carol', item.id)).toBeDefined();
    });
    await r.expect('it is in each member inbox', async () => {
      expect((await cluster.inbox('bob', members[0]!)).map((i) => i.id)).toContain(item.id);
      expect((await cluster.inbox('carol', members[1]!)).map((i) => i.id)).toContain(item.id);
    });
  });

  row('delivery.team.removed-member', 'a member removed from a team no longer receives its messages', { transport: true }, async (r) => {
    const { id, teamRef } = await makeTeam('alice', [human('bob'), agent('carol')]);
    await cluster.get('alice').daemon.ok('DELETE', `/api/teams/${id}/members/${human('bob').actorId}`);
    const item = await cluster.send('alice', { title: uid('after removal'), ...asUi(teamRef, [agent('carol')]) });
    await r.arrives('the remaining member receives it', () => expectInboxes(item.id, [['carol', agent('carol')]]));
    await cluster.settle();
    await r.expect('the removed member does not', async () => expect(await cluster.holders(item.id)).not.toContain('bob'));
  });
});

describe('delivery: offboarding', () => {
  beforeAll(async () => {
    await cluster.get('eve').daemon.ok('POST', `/api/contacts/${human('dave').actorId}/offboard`, {});
  });

  row('delivery.offboard.blocked-sender-dropped', 'messages from an offboarded person are dropped', { transport: true }, async (r) => {
    const blocked = await cluster.send('dave', { title: uid('from blocked'), recipient: ref(human('eve')) });
    const control = await cluster.send('carol', { title: uid('control'), recipient: ref(human('eve')) });
    await r.arrives('the control message arrives', async () => expect(await cluster.waitItem('eve', control.id)).toBeDefined());
    await cluster.settle();
    await r.expect('the blocked one does not', async () => expect(await cluster.item('eve', blocked.id)).toBeUndefined());
  });

  row('delivery.offboard.blocked-persons-agent-dropped', 'an offboarded person cannot get through with their own agent', { transport: true }, async (r) => {
    const title = uid('from blocked agent');
    const item = (await cluster.get('dave').daemon.ok('POST', '/api/items', {
      mode: 'handoff', title, body: 'write notes', visibility: 'team_swm', recipient: ref(human('eve')),
      handoff: { taskId: uid('task'), sourceActorId: agent('dave').actorId, sourceHandle: agent('dave').handle, targetActorId: human('eve').actorId, targetHandle: human('eve').handle, instructions: 'write notes' },
    })).item;
    const control = await cluster.send('bob', { title: uid('control'), recipient: ref(human('eve')) });
    await r.arrives('the control message arrives', async () => expect(await cluster.waitItem('eve', control.id)).toBeDefined());
    await cluster.settle();
    await r.expect('the agent\'s handoff does not', async () => expect(await cluster.item('eve', item.id)).toBeUndefined());
  });

  row('delivery.offboard.no-send-to-blocked', 'nothing is delivered to a person you offboarded', { transport: true }, async (r) => {
    const reply = await cluster.get('eve').daemon.api('POST', '/api/items', { mode: 'message', title: uid('to blocked'), body: 'x', visibility: 'team_swm', recipient: ref(human('dave')) });
    expect([201, 400, 403, 409], 'set-up: accepted or refused, not a crash').toContain(reply.status);
    const control = await cluster.send('eve', { title: uid('control'), recipient: ref(human('bob')) });
    await r.arrives('the control message arrives', async () => expect(await cluster.waitItem('bob', control.id)).toBeDefined());
    await cluster.settle();
    await r.expect('dave never gets it', async () => {
      if (reply.status === 201) expect(await cluster.item('dave', reply.data.item.id)).toBeUndefined();
    });
  });
});
