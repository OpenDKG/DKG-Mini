// SPDX-License-Identifier: GPL-3.0-or-later
// Items, reminders, parser, AI assist, identity, contacts, teams and inbox, with error paths.
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { createItem, localHandoff, startSingle, type SingleDaemon } from '../../src/harness/api-fixtures.js';
import { sleep } from '../../src/harness/env.js';

let s: SingleDaemon;
beforeAll(async () => { s = await startSingle('workspace'); });
afterAll(async () => { await s?.close(); });

type Case = [label: string, method: string, path: string, body: unknown, expected: number | number[]];

/** Sends each case on a fresh connection and returns those whose status is not the expected one. */
async function wrongStatuses(cases: Case[]): Promise<Array<{ label: string; status: number; text: string }>> {
  const wrong: Array<{ label: string; status: number; text: string }> = [];
  for (const [label, method, path, body, expected] of cases) {
    const reply = await s.daemon.api(method, path, body, { connection: 'close' });
    if (![expected].flat().includes(reply.status)) wrong.push({ label, status: reply.status, text: `${label}: ${reply.status} ${JSON.stringify(reply.data).slice(0, 120)}` });
  }
  return wrong;
}
const describeWrong = (wrong: Array<{ text: string }>) => wrong.map((w) => w.text).join(' | ');

/**
 * `knownSymptom` is the only wrong status tolerated while the row is a known failure: any other
 * wrong answer is a hard failure, so a listed row cannot hide a new regression.
 */
const statusRow = (id: string, title: string, cases: () => Case[] | Promise<Case[]>, knownSymptom?: number) =>
  row(id, title, {}, async (r) => {
    const wrong = await wrongStatuses(await cases());
    if (knownSymptom !== undefined) expect(describeWrong(wrong.filter((w) => w.status !== knownSymptom)), 'a wrong status other than the known one').toBe('');
    await r.expect('every status matches', () => expect(describeWrong(wrong)).toBe(''));
  });

const is4xx = [400, 404, 409, 422];

describe('api: items', () => {
  row('api.items.crud', 'create all six modes, filter, search, reorder, edit and delete', {}, async (r) => {
    const made: any[] = [];
    for (const mode of ['note', 'sticky', 'reminder', 'plan', 'message', 'handoff']) made.push(await createItem(s.daemon, { mode, title: `crud ${mode}`, body: 'b' }));
    const notes = (await s.daemon.ok('GET', '/api/items?mode=note')).items;
    const found = (await s.daemon.ok('GET', '/api/items?q=crud%20sticky')).items;
    const patched = await s.daemon.ok('PATCH', `/api/items/${made[3].id}`, { checklist: [{ id: 'a', text: 'A', done: true }] });
    const reordered = await s.daemon.api('POST', '/api/items/reorder', { mode: 'sticky', orderedIds: [made[1].id] });
    const deleted = await s.daemon.api('DELETE', `/api/items/${made[0].id}`);
    await r.expect('all behave', () => {
      expect(notes.every((i: any) => i.mode === 'note')).toBe(true);
      expect(found.map((i: any) => i.id)).toContain(made[1].id);
      expect(patched.item.checklist[0].done).toBe(true);
      expect([reordered.status, deleted.status]).toEqual([200, 200]);
    });
  });

  statusRow('api.items.bad-input-4xx', 'bad input is refused with 4xx and an oversize body with 413', () => [
    ['empty title', 'POST', '/api/items', { mode: 'note', title: '' }, 400],
    ['title 201 chars', 'POST', '/api/items', { mode: 'note', title: 'x'.repeat(201) }, 400],
    ['unknown mode', 'POST', '/api/items', { mode: 'zzz', title: 't' }, 400],
    ['broken JSON', 'POST', '/api/items', '{nope', 400],
    ['no body', 'POST', '/api/items', '', 400],
    ['3 MB body', 'POST', '/api/items', { mode: 'note', title: 'big', body: 'x'.repeat(3 * 1024 * 1024) }, 413],
    ['bad status', 'PATCH', '/api/items/nope', { status: 'bogus' }, 400],
    ['bad mode filter', 'GET', '/api/items?mode=bad', undefined, 400],
    ['reorder without ids', 'POST', '/api/items/reorder', { mode: 'note' }, 400],
    ['unknown route', 'GET', '/api/nope', undefined, 404],
  ]);

  statusRow('api.items.unknown-id-404', 'unknown ids give 404', () => [
    ['patch', 'PATCH', '/api/items/nope', { title: 'a' }, 404],
    ['delete', 'DELETE', '/api/items/nope', undefined, 404],
    ['anchor', 'POST', '/api/items/nope/anchor-vm', {}, 404],
  ]);

  statusRow('api.errors.limit-not-a-number', 'a non-numeric limit is not a server error', () => [['limit=abc', 'GET', '/api/items?limit=abc', undefined, [200, ...is4xx]]], 500);
  statusRow('api.errors.bad-percent-encoding', 'a broken percent-encoding is a client error', () => [['%E0%A4%A', 'DELETE', '/api/items/%E0%A4%A', undefined, is4xx]], 500);

  row('api.errors.keepalive-after-413', 'requests after a 413 on the same client keep working', {}, async (r) => {
    const results: string[] = [];
    for (let round = 0; round < 3; round++) {
      await s.daemon.api('POST', '/api/items', { mode: 'note', title: 'big', body: 'x'.repeat(3 * 1024 * 1024) }).catch(() => undefined);
      for (let i = 0; i < 2; i++) {
        results.push(await s.daemon.api('PATCH', '/api/items/nope', { title: 'a' }).then((x) => String(x.status), (e) => `error ${e.cause?.code ?? e.message}`));
      }
    }
    await r.expect('all answered 404', () => expect(results).toEqual(Array(6).fill('404')));
  });

  row('api.items.anchor-without-node', 'anchoring with no DKG node fails clearly and does not mark the item', {}, async (r) => {
    const item = await createItem(s.daemon, { mode: 'note', title: 'anchor offline' });
    const reply = await s.daemon.api('POST', `/api/items/${item.id}/anchor-vm`, {}, { connection: 'close' });
    const after = (await s.daemon.ok('GET', '/api/items?q=anchor%20offline')).items[0];
    await r.expect('502/503 and still private', () => {
      expect([502, 503]).toContain(reply.status);
      expect(after.visibility).toBe('private');
      expect(after.dkgUal).toBeUndefined();
    });
  });
});

describe('api: reminders', () => {
  /** Creates reminders with the given due strings and returns the names that fire within the window. */
  async function fired(dues: Record<string, string>, windowMs = 7_000): Promise<{ fired: string[]; statuses: number[] }> {
    const tap = await s.daemon.ws();
    const statuses: number[] = [];
    const tag = `r${Math.random().toString(36).slice(2, 8)}`;
    for (const [name, dueAt] of Object.entries(dues)) statuses.push((await s.daemon.api('POST', '/api/items', { mode: 'reminder', title: `${tag} ${name}`, dueAt })).status);
    await sleep(windowMs);
    const out = tap.events.filter((e) => e.type === 'reminder_alert' && e.item.title.startsWith(tag)).map((e) => e.item.title.slice(tag.length + 1));
    tap.close();
    return { fired: out.sort(), statuses };
  }
  /** The same instant written with a UTC offset of `hours`. */
  const offset = (ms: number, hours: number) =>
    new Date(ms + hours * 3_600_000).toISOString().replace('Z', `${hours < 0 ? '-' : '+'}${String(Math.abs(hours)).padStart(2, '0')}:00`);

  row('api.reminders.utc-fires', 'a due UTC reminder fires and a future one does not', {}, async (r) => {
    const got = await fired({ due: new Date(Date.now() - 1000).toISOString(), later: new Date(Date.now() + 3_600_000).toISOString() });
    await r.expect('only the due one', () => expect(got.fired).toEqual(['due']));
  });
  row('api.reminders.offset-due-fires', 'a due time written with a +02:00 offset fires', {}, async (r) => {
    const got = await fired({ plus: offset(Date.now() - 5_000, 2) });
    expect(got.statuses).toEqual([201]);
    await r.expect('it fires', () => expect(got.fired).toEqual(['plus']));
  });
  row('api.reminders.offset-future-not-early', 'a time 2 h ahead written with a -05:00 offset does not fire now', {}, async (r) => {
    const got = await fired({ future: offset(Date.now() + 2 * 3_600_000, -5) });
    expect(got.statuses).toEqual([201]);
    await r.expect('nothing fires', () => expect(got.fired).toEqual([]));
  });
  row('api.reminders.unreadable-date-refused', 'a due time that is not a date is refused', {}, async (r) => {
    const reply = await s.daemon.api('POST', '/api/items', { mode: 'reminder', title: 'bad date', dueAt: 'tomorrow at 5pm' });
    await r.expect('400', () => expect(reply.status).toBe(400));
  });
});

describe('api: parse and assist', () => {
  row('api.parse.heuristic', 'without an AI provider the parser still classifies and can save', {}, async (r) => {
    const parse = async (text: string, autoSave = false) => (await s.daemon.ok('POST', '/api/parse', { text, autoSave }));
    const reminder = await parse('remind me in 10 minutes to stretch', true);
    const message = await parse('message @bob the build is green');
    const handoff = await parse('hand off to @owner/opencode: write unit tests');
    await r.expect('modes and fields', () => {
      expect(reminder.parsed.mode).toBe('reminder');
      expect(Date.parse(reminder.parsed.dueAt) - Date.now()).toBeGreaterThan(8 * 60_000);
      expect(reminder.item.id).toBeDefined();
      expect([message.parsed.mode, message.parsed.recipientHandle]).toEqual(['message', '@bob']);
      expect(handoff.parsed.mode).toBe('handoff');
    });
  });
  statusRow('api.parse-assist.bad-input-4xx', 'empty text and an unknown assist action are refused', () => [
    ['empty parse', 'POST', '/api/parse', { text: '' }, 400],
    ['unknown action', 'POST', '/api/ai/assist', { mode: 'note', action: 'nope' }, 400],
  ]);
  row('api.assist.checklist', 'the checklist action returns steps', {}, async (r) => {
    const { result } = await s.daemon.ok('POST', '/api/ai/assist', { mode: 'plan', action: 'checklist', prompt: 'Ship on Friday. Test installers.' });
    await r.expect('steps', () => expect(result.checklist.length).toBeGreaterThan(1));
  });
  row('api.assist.translate-without-provider', 'translate with no translating provider does not return the text unchanged as a result', {}, async (r) => {
    const heuristic = await startSingle('translate', { AI_PROVIDER: 'heuristic', OPENCODE_URL: 'http://[::1]:1' });
    try {
      const text = 'Dobro jutro, sastanak je u petak';
      const reply = await heuristic.daemon.api('POST', '/api/ai/assist', { mode: 'note', action: 'translate', prompt: text, currentBody: text, targetLanguage: 'English' });
      await r.expect('an error, or a different text', () => {
        if (reply.status === 200) expect(reply.data.result.text.toLowerCase().replace(/[.!]$/, '')).not.toBe(text.toLowerCase());
        else expect([400, 409, 422, 501, 502, 503]).toContain(reply.status);
      });
    } finally {
      await heuristic.close();
    }
  });
});

describe('api: identity, contacts, teams, inbox', () => {
  row('api.identity.manage', 'rename, register and remove an agent, and export a card', {}, async (r) => {
    const me = await s.daemon.ok('PUT', '/api/identity/self', { handle: '@marko', displayName: 'Marko' });
    const { agent } = await s.daemon.ok('POST', '/api/identity/agents', { handle: 'coder', displayName: 'Coder', agentRuntime: 'opencode' });
    const removed = await s.daemon.api('DELETE', `/api/identity/agents/${agent.actorId}`);
    const again = await s.daemon.api('DELETE', `/api/identity/agents/${agent.actorId}`, undefined, { connection: 'close' });
    await r.expect('all behave', () => {
      expect(me.self.handle).toBe('@marko');
      expect(me.inviteCard).toMatch(/^dkgmini:\/\/actor\//);
      expect(agent.handle).toBe('@marko/coder');
      expect([removed.status, again.status]).toEqual([200, 404]);
    });
  });
  statusRow('api.errors.invalid-handle', 'an invalid handle is a client error', () => [
    ['self', 'PUT', '/api/identity/self', { handle: '@@ bad!!' }, is4xx],
    ['agent', 'POST', '/api/identity/agents', { handle: '@bad handle!', displayName: 'x', agentRuntime: 'opencode' }, is4xx],
  ], 500);
  statusRow('api.errors.duplicate-handle', 'a duplicate handle is a client error', async () => {
    await s.daemon.api('POST', '/api/identity/agents', { handle: 'twin', displayName: 'Twin', agentRuntime: 'opencode' });
    await s.daemon.api('POST', '/api/contacts', { kind: 'human', handle: '@dupe', displayName: 'Dupe' });
    return [
      ['agent', 'POST', '/api/identity/agents', { handle: 'twin', displayName: 'Twin 2', agentRuntime: 'opencode' }, is4xx],
      ['contact', 'POST', '/api/contacts', { kind: 'human', handle: '@dupe', displayName: 'Dupe 2' }, [201, ...is4xx]],
    ];
  }, 500);

  row('api.contacts.manage', 'add, import by card and raw id, update, offboard and delete', {}, async (r) => {
    const { contact } = await s.daemon.ok('POST', '/api/contacts', { kind: 'human', handle: '@bob', displayName: 'Bob' });
    const card = `dkgmini://actor/${Buffer.from(JSON.stringify({ v: 1, actorId: 'dkgm_u_e2ecard0000001', kind: 'human', handle: '@carol', displayName: 'Carol', capabilities: [] })).toString('base64url')}`;
    const imported = await s.daemon.api('POST', '/api/contacts/import-card', { uri: card, trustLevel: 'trusted' });
    const raw = await s.daemon.api('POST', '/api/contacts/import-card', { uri: 'dkgm_u_bbbbbbbbbbbbbbbb' });
    const patched = await s.daemon.ok('PATCH', `/api/contacts/${contact.actorId}`, { trustLevel: 'trusted', autoAcceptHandoffs: true });
    const off = await s.daemon.ok('POST', `/api/contacts/${contact.actorId}/offboard`, {});
    const deleted = await s.daemon.api('DELETE', `/api/contacts/${contact.actorId}`);
    await r.expect('all behave', () => {
      expect([imported.status, raw.status, deleted.status]).toEqual([201, 201, 200]);
      expect(imported.data.contact.trustLevel).toBe('trusted');
      expect(patched.contact.autoAcceptHandoffs).toBe(true);
      expect(off.blocked).toBe(true);
    });
  });
  statusRow('api.contacts.bad-input-4xx', 'bad cards and unknown contacts are refused', () => [
    ['not a card', 'POST', '/api/contacts/import-card', { uri: 'hello' }, 400],
    ['broken base64', 'POST', '/api/contacts/import-card', { uri: 'dkgmini://actor/%%%' }, 400],
    ['empty name', 'POST', '/api/contacts', { kind: 'human', handle: '!!', displayName: '' }, 400],
    ['unknown patch', 'PATCH', '/api/contacts/nope', { trustLevel: 'trusted' }, 404],
    ['unknown delete', 'DELETE', '/api/contacts/nope', undefined, 404],
    ['unknown offboard', 'POST', '/api/contacts/nope/offboard', {}, 404],
  ]);

  row('api.teams.manage', 'create, add and remove members, rename and delete', {}, async (r) => {
    const { contact } = await s.daemon.ok('POST', '/api/contacts', { kind: 'human', handle: '@teammate', displayName: 'Mate' });
    const { team } = await s.daemon.ok('POST', '/api/teams', { name: 'Core', memberActorIds: [] });
    const added = await s.daemon.ok('POST', `/api/teams/${team.id}/members`, { actorId: contact.actorId });
    const removed = await s.daemon.ok('DELETE', `/api/teams/${team.id}/members/${contact.actorId}`);
    const renamed = await s.daemon.ok('PATCH', `/api/teams/${team.id}`, { name: 'Core 2' });
    const listed = (await s.daemon.ok('GET', '/api/teams')).teams;
    const deleted = await s.daemon.api('DELETE', `/api/teams/${team.id}`);
    const wrong = await wrongStatuses([
      ['empty name', 'POST', '/api/teams', { name: '' }, 400],
      ['unknown team', 'PATCH', '/api/teams/nope', { name: 'x' }, 404],
    ]);
    await r.expect('all behave', () => {
      expect(added.team.memberActorIds).toEqual([contact.actorId]);
      expect(removed.team.memberActorIds).toEqual([]);
      expect(listed.map((t: any) => t.name)).toContain(renamed.team.name);
      expect(deleted.status).toBe(200);
      expect(describeWrong(wrong)).toBe('');
    });
  });

  row('api.inbox.local', 'the inbox lists work for an agent; ack validates and 404s', {}, async (r) => {
    const item = await localHandoff(s.daemon, 'inbox check');
    const { agents } = await s.daemon.ok('GET', '/api/identity/self');
    const inbox = await s.daemon.ok('GET', `/api/inbox/${encodeURIComponent(agents[0].handle)}`);
    const wrong = await wrongStatuses([
      ['bad status', 'POST', `/api/inbox/${item.id}/ack`, { actorId: 'a', status: 'bogus' }, 400],
      ['unknown item', 'POST', '/api/inbox/nope/ack', { actorId: 'a', status: 'done' }, 404],
    ]);
    await r.expect('listed and validated', () => {
      expect(inbox.items.map((i: any) => i.id)).toContain(item.id);
      expect(describeWrong(wrong)).toBe('');
    });
  });

  row('api.session.accounts', 'local accounts: register, duplicate 409, switch and log out', {}, async (r) => {
    const before = (await s.daemon.ok('GET', '/api/auth/session')).activeUser;
    const made = await s.daemon.api('POST', '/api/auth/register', { handle: '@second', displayName: 'Second' });
    const dup = await s.daemon.api('POST', '/api/auth/register', { handle: '@second', displayName: 'Second' });
    const back = await s.daemon.api('POST', '/api/auth/switch', { userIdOrHandle: before.userId });
    const ghost = await s.daemon.api('POST', '/api/auth/switch', { userIdOrHandle: '@ghost' }, { connection: 'close' });
    const out = await s.daemon.ok('POST', '/api/auth/logout', {});
    await s.daemon.ok('POST', '/api/auth/switch', { userIdOrHandle: before.userId });
    await r.expect('all behave', () => {
      expect([made.status, dup.status, back.status, ghost.status]).toEqual([201, 409, 200, 404]);
      expect(out.session.authenticated).toBe(false);
    });
  });
});
