import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { SwmWirePacket } from '@dkg-mini/shared/crypto';
import type { ActorIdentity, DaemonWsEvent, TeamGroup, WorkspaceItem } from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

const tempDirs: string[] = [];
const storesToClose: DaemonStore[] = [];
const appsToClose: DaemonApp[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v07-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (appsToClose.length > 0) {
    await appsToClose.pop()!.close();
  }
  while (storesToClose.length > 0) {
    storesToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.7 Teams, Member Blocking, Offboarding, SWM Key Rotation & Item Reordering', () => {
  it('supports Teams CRUD and team member add/remove via HTTP API', async () => {
    const dir = createTempDir();
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
    });
    const app = createDaemonApp({ config, dataDir: dir, startSchedulers: false });
    appsToClose.push(app);
    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;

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

    const initialListRes = await fetch(`${baseUrl}/api/teams`);
    expect(initialListRes.status).toBe(200);
    expect(((await initialListRes.json()) as { teams: TeamGroup[] }).teams).toEqual([]);

    const createRes = await fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Core Engineering',
        description: 'Backend & protocol team',
        memberActorIds: [alice.actorId],
      }),
    });
    expect(createRes.status).toBe(201);
    const { team: created } = (await createRes.json()) as { team: TeamGroup };
    expect(created.name).toBe('Core Engineering');
    expect(created.description).toBe('Backend & protocol team');
    expect(created.memberActorIds).toEqual([alice.actorId]);

    // Add member (and verify duplicate add is idempotent)
    const addMemberRes = await fetch(`${baseUrl}/api/teams/${created.id}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actorId: bob.actorId }),
    });
    expect(addMemberRes.status).toBe(200);
    const { team: withBob } = (await addMemberRes.json()) as { team: TeamGroup };
    expect(withBob.memberActorIds).toEqual([alice.actorId, bob.actorId]);

    const addDupRes = await fetch(`${baseUrl}/api/teams/${created.id}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actorId: bob.actorId }),
    });
    expect(addDupRes.status).toBe(200);
    expect(((await addDupRes.json()) as { team: TeamGroup }).team.memberActorIds).toEqual([
      alice.actorId,
      bob.actorId,
    ]);

    // Update team name & description
    const patchRes = await fetch(`${baseUrl}/api/teams/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Platform Engineering',
        description: 'Updated description',
      }),
    });
    expect(patchRes.status).toBe(200);
    const { team: updated } = (await patchRes.json()) as { team: TeamGroup };
    expect(updated.name).toBe('Platform Engineering');
    expect(updated.description).toBe('Updated description');
    expect(updated.memberActorIds).toEqual([alice.actorId, bob.actorId]);

    // Remove/kick member
    const kickRes = await fetch(
      `${baseUrl}/api/teams/${created.id}/members/${encodeURIComponent(alice.actorId)}`,
      { method: 'DELETE' },
    );
    expect(kickRes.status).toBe(200);
    expect(((await kickRes.json()) as { team: TeamGroup }).team.memberActorIds).toEqual([
      bob.actorId,
    ]);

    // Delete team
    const delRes = await fetch(`${baseUrl}/api/teams/${created.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, id: created.id });

    const listAfterRes = await fetch(`${baseUrl}/api/teams`);
    expect(((await listAfterRes.json()) as { teams: TeamGroup[] }).teams).toEqual([]);

    // 404 on missing team
    const missingRes = await fetch(`${baseUrl}/api/teams/team_missing`, { method: 'DELETE' });
    expect(missingRes.status).toBe(404);
  });

  it('blocks/unblocks contacts and performs one-click offboarding across all teams', async () => {
    const dir = createTempDir();
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
    });
    const app = createDaemonApp({ config, dataDir: dir, startSchedulers: false });
    appsToClose.push(app);
    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    const bob = app.store.addContact({
      kind: 'human',
      handle: '@bob',
      displayName: 'Bob',
      capabilities: [],
      trustLevel: 'trusted',
      autoAcceptHandoffs: true,
    });
    const carol = app.store.addContact({
      kind: 'human',
      handle: '@carol',
      displayName: 'Carol',
      capabilities: [],
      trustLevel: 'trusted',
      autoAcceptHandoffs: true,
    });
    expect(bob.blocked).toBe(false);

    // Block Bob -> forces autoAcceptHandoffs = false
    const blockRes = await fetch(`${baseUrl}/api/contacts/${bob.actorId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocked: true }),
    });
    expect(blockRes.status).toBe(200);
    const { contact: blockedBob } = (await blockRes.json()) as { contact: ActorIdentity };
    expect(blockedBob.blocked).toBe(true);
    expect(blockedBob.autoAcceptHandoffs).toBe(false);

    // Unblock Bob and re-enable autoAcceptHandoffs
    const unblockRes = await fetch(`${baseUrl}/api/contacts/${bob.actorId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocked: false, autoAcceptHandoffs: true }),
    });
    expect(unblockRes.status).toBe(200);
    const { contact: unblockedBob } = (await unblockRes.json()) as { contact: ActorIdentity };
    expect(unblockedBob.blocked).toBe(false);
    expect(unblockedBob.autoAcceptHandoffs).toBe(true);

    // Put Bob and Carol into two teams
    const teamA = app.store.createTeam({
      name: 'Alpha',
      memberActorIds: [bob.actorId, carol.actorId],
    });
    const teamB = app.store.createTeam({
      name: 'Beta',
      memberActorIds: [bob.actorId],
    });

    // Offboard Bob (default: block = true, deleteContact = false)
    const offboardRes = await fetch(`${baseUrl}/api/contacts/${bob.actorId}/offboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(offboardRes.status).toBe(200);
    const offboardJson = (await offboardRes.json()) as {
      actorId: string;
      removedFromTeams: string[];
      blocked: boolean;
      deleted: boolean;
    };
    expect(offboardJson.actorId).toBe(bob.actorId);
    expect(offboardJson.removedFromTeams).toEqual([teamA.id, teamB.id]);
    expect(offboardJson.blocked).toBe(true);
    expect(offboardJson.deleted).toBe(false);

    const bobAfter = app.store.getActorById(bob.actorId)!;
    expect(bobAfter.blocked).toBe(true);
    expect(bobAfter.autoAcceptHandoffs).toBe(false);
    expect(app.store.getTeamById(teamA.id)?.memberActorIds).toEqual([carol.actorId]);
    expect(app.store.getTeamById(teamB.id)?.memberActorIds).toEqual([]);

    // Offboard Carol with deleteContact: true
    const offboardCarolRes = await fetch(`${baseUrl}/api/contacts/${carol.actorId}/offboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteContact: true }),
    });
    expect(offboardCarolRes.status).toBe(200);
    const carolJson = (await offboardCarolRes.json()) as {
      actorId: string;
      removedFromTeams: string[];
      blocked: boolean;
      deleted: boolean;
    };
    expect(carolJson).toEqual({
      actorId: carol.actorId,
      removedFromTeams: [teamA.id],
      blocked: false,
      deleted: true,
    });
    expect(app.store.getActorById(carol.actorId)).toBeUndefined();
    expect(app.store.getTeamById(teamA.id)?.memberActorIds).toEqual([]);

    // Direct deleteContact(actorId) also prunes the deleted actor from all teams
    const dave = app.store.addContact({
      kind: 'human',
      handle: '@dave',
      displayName: 'Dave',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: false,
    });
    app.store.addTeamMember(teamA.id, dave.actorId);
    app.store.addTeamMember(teamB.id, dave.actorId);
    expect(app.store.getTeamById(teamA.id)?.memberActorIds).toEqual([dave.actorId]);
    expect(app.store.getTeamById(teamB.id)?.memberActorIds).toEqual([dave.actorId]);

    expect(app.store.deleteContact(dave.actorId)).toBe(true);
    expect(app.store.getActorById(dave.actorId)).toBeUndefined();
    expect(app.store.getTeamById(teamA.id)?.memberActorIds).toEqual([]);
    expect(app.store.getTeamById(teamB.id)?.memberActorIds).toEqual([]);
  });

  it('drops inbound SWM packets from blocked actors before decrypting or persisting', async () => {
    const dirSender = createTempDir();
    const dirReceiver = createTempDir();
    const sharedPassphrase = 'team-swm-v07-block-drop';
    const dkgPackets: SwmWirePacket[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/knowledge-assets') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { visibility?: string; content?: SwmWirePacket };
        if (body.visibility === 'swm' && body.content) {
          dkgPackets.push(body.content);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/query') && init?.method === 'POST') {
        return new Response(JSON.stringify({ results: dkgPackets }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const appSender = createDaemonApp({
      config: loadConfig({
        DKG_MINI_DATA_DIR: dirSender,
        DAEMON_HOST: '127.0.0.1',
        DAEMON_PORT: '0',
        TEAM_SWM_PASSPHRASE: sharedPassphrase,
        DKG_API_URL: 'http://127.0.0.1:9200',
      }),
      dataDir: dirSender,
      fetchFn: mockFetch,
      startSchedulers: false,
    });
    const appReceiver = createDaemonApp({
      config: loadConfig({
        DKG_MINI_DATA_DIR: dirReceiver,
        DAEMON_HOST: '127.0.0.1',
        DAEMON_PORT: '0',
        TEAM_SWM_PASSPHRASE: sharedPassphrase,
        DKG_API_URL: 'http://127.0.0.1:9200',
      }),
      dataDir: dirReceiver,
      fetchFn: mockFetch,
      startSchedulers: false,
    });
    appsToClose.push(appSender, appReceiver);

    const senderSelf = appSender.store.updateSelfIdentity({ handle: '@ex-member', displayName: 'Ex Member' });
    appReceiver.store.updateSelfIdentity({ handle: '@lead', displayName: 'Team Lead' });

    const events: DaemonWsEvent[] = [];
    appReceiver.wsHub.broadcast = ((orig) => (evt: DaemonWsEvent) => {
      events.push(evt);
      orig(evt);
    })(appReceiver.wsHub.broadcast.bind(appReceiver.wsHub));

    // Receiver has @ex-member blocked (via offboarding or contact update)
    const contact = appReceiver.store.addContact({
      kind: 'human',
      handle: senderSelf.handle,
      displayName: 'Ex Member',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: true,
    });
    appReceiver.store.offboardContact(contact.actorId);

    const blockedItem = appSender.store.createItem({
      mode: 'message',
      title: 'Should be dropped',
      body: 'Message from blocked actor',
      visibility: 'team_swm',
      recipient: { kind: 'team', handle: '@team' },
    });
    await appSender.dkg.publishToSwm(blockedItem);
    expect(dkgPackets).toHaveLength(1);
    const droppedPacketId = dkgPackets[0].packetId;

    const imported = await appReceiver.dkg.pollSwm();
    expect(imported).toBe(0);
    expect(appReceiver.store.getItemById(blockedItem.id)).toBeUndefined();
    expect(appReceiver.store.hasSeenSwmPacket(droppedPacketId)).toBe(true);
    expect(events.some((e) => e.type === 'item_created')).toBe(false);

    // Unblock contact and send a new packet -> should be accepted
    appReceiver.store.updateContact(contact.actorId, { blocked: false });
    const allowedItem = appSender.store.createItem({
      mode: 'message',
      title: 'Allowed after unblock',
      body: 'Welcome back',
      visibility: 'team_swm',
      recipient: { kind: 'team', handle: '@team' },
    });
    await appSender.dkg.publishToSwm(allowedItem);

    const importedAfter = await appReceiver.dkg.pollSwm();
    expect(importedAfter).toBe(1);
    expect(appReceiver.store.getItemById(allowedItem.id)?.title).toBe('Allowed after unblock');
  });

  it('rotates Team SWM passphrase via PUT /api/settings (encrypted at rest) and prevents old-key decryption', async () => {
    const dirAlice = createTempDir();
    const dirBob = createTempDir();
    const initialPassphrase = 'initial-swm-passphrase-2026';
    const rotatedPassphrase = 'rotated-swm-passphrase-v07-999';
    const dkgPackets: SwmWirePacket[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/knowledge-assets') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { visibility?: string; content?: SwmWirePacket };
        if (body.visibility === 'swm' && body.content) {
          dkgPackets.push(body.content);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/query') && init?.method === 'POST') {
        return new Response(JSON.stringify({ results: dkgPackets }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const appAlice = createDaemonApp({
      config: loadConfig({
        DKG_MINI_DATA_DIR: dirAlice,
        DAEMON_HOST: '127.0.0.1',
        DAEMON_PORT: '0',
        TEAM_SWM_PASSPHRASE: initialPassphrase,
        DKG_API_URL: 'http://127.0.0.1:9200',
      }),
      dataDir: dirAlice,
      fetchFn: mockFetch,
      startSchedulers: false,
    });
    const appBob = createDaemonApp({
      config: loadConfig({
        DKG_MINI_DATA_DIR: dirBob,
        DAEMON_HOST: '127.0.0.1',
        DAEMON_PORT: '0',
        TEAM_SWM_PASSPHRASE: initialPassphrase,
        DKG_API_URL: 'http://127.0.0.1:9200',
      }),
      dataDir: dirBob,
      fetchFn: mockFetch,
      startSchedulers: false,
    });
    appsToClose.push(appAlice, appBob);
    appAlice.store.updateSelfIdentity({ handle: '@alice', displayName: 'Alice' });
    appBob.store.updateSelfIdentity({ handle: '@bob', displayName: 'Bob' });

    const addrAlice = await appAlice.listen();
    const addrBob = await appBob.listen();
    const aliceUrl = `http://${addrAlice.host}:${addrAlice.port}`;
    const bobUrl = `http://${addrBob.host}:${addrBob.port}`;

    // Before rotation: hasCustomSwmPassphrase is false
    const getInit = await fetch(`${aliceUrl}/api/settings`);
    expect(getInit.status).toBe(200);
    const initSettings = (await getInit.json()) as {
      settings: { hasCustomSwmPassphrase: boolean; hasTeamSwmPassphrase: boolean };
    };
    expect(initSettings.settings.hasCustomSwmPassphrase).toBe(false);
    expect(initSettings.settings.hasTeamSwmPassphrase).toBe(true);

    // Alice rotates Team SWM passphrase via PUT /api/settings
    const rotateRes = await fetch(`${aliceUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ teamSwmPassphrase: rotatedPassphrase }),
    });
    expect(rotateRes.status).toBe(200);
    const rotateJson = (await rotateRes.json()) as {
      settings: Record<string, unknown>;
    };
    expect(rotateJson.settings.hasCustomSwmPassphrase).toBe(true);
    expect(rotateJson.settings.teamSwmPassphrase).toBeUndefined();

    const storedEnc = appAlice.store.getSetting('teamSwmPassphraseEnc');
    expect(storedEnc).toBeTruthy();
    expect(storedEnc).not.toContain(rotatedPassphrase);

    // Alice publishes a post-rotation item
    const secretItem = appAlice.store.createItem({
      mode: 'note',
      title: 'Post-rotation roadmap',
      body: 'Only holders of rotated key can decrypt',
      visibility: 'team_swm',
      recipient: { kind: 'team', handle: '@team' },
    });
    await appAlice.dkg.publishToSwm(secretItem);

    // Bob (still on old key) cannot decrypt
    const bobOldKeyCount = await appBob.dkg.pollSwm();
    expect(bobOldKeyCount).toBe(0);
    expect(appBob.store.getItemById(secretItem.id)).toBeUndefined();

    // Bob updates to the rotated passphrase and polls -> succeeds
    const bobRotateRes = await fetch(`${bobUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ teamSwmPassphrase: rotatedPassphrase }),
    });
    expect(bobRotateRes.status).toBe(200);

    const bobNewKeyCount = await appBob.dkg.pollSwm();
    expect(bobNewKeyCount).toBe(1);
    expect(appBob.store.getItemById(secretItem.id)?.title).toBe('Post-rotation roadmap');

    // Clearing teamSwmPassphrase reverts to config fallback
    const clearRes = await fetch(`${aliceUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ teamSwmPassphrase: '' }),
    });
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as {
      settings: { hasCustomSwmPassphrase: boolean };
    };
    expect(clearJson.settings.hasCustomSwmPassphrase).toBe(false);
    expect(appAlice.store.getSetting('teamSwmPassphraseEnc')).toBeUndefined();
  });

  it('persists custom sortOrder via POST /api/items/reorder across restarts and keeps other modes untouched', async () => {
    const dir = createTempDir();
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
    });
    const app1 = createDaemonApp({ config, dataDir: dir, startSchedulers: false });
    appsToClose.push(app1);
    const addr1 = await app1.listen();
    const baseUrl1 = `http://${addr1.host}:${addr1.port}`;

    const n1 = app1.store.createItem({ mode: 'note', title: 'Note 1', body: 'First', visibility: 'private' });
    const n2 = app1.store.createItem({ mode: 'note', title: 'Note 2', body: 'Second', visibility: 'private' });
    const n3 = app1.store.createItem({ mode: 'note', title: 'Note 3', body: 'Third', visibility: 'private' });
    const s1 = app1.store.createItem({ mode: 'sticky', title: 'Sticky 1', body: 'Pin', visibility: 'private' });

    const reorderRes = await fetch(`${baseUrl1}/api/items/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'note',
        orderedIds: [n3.id, n1.id, n2.id],
      }),
    });
    expect(reorderRes.status).toBe(200);
    const { items: reordered } = (await reorderRes.json()) as { items: WorkspaceItem[] };
    expect(reordered.map((i) => i.id)).toEqual([n3.id, n1.id, n2.id]);
    expect(reordered.map((i) => i.sortOrder)).toEqual([0, 1, 2]);

    // Un-reordered sticky keeps sortOrder undefined
    expect(app1.store.getItemById(s1.id)?.sortOrder).toBeUndefined();

    // Newly created note without sortOrder sorts after ordered notes
    const n4 = app1.store.createItem({ mode: 'note', title: 'Note 4', body: 'Fourth', visibility: 'private' });
    expect(n4.sortOrder).toBeUndefined();

    await app1.close();
    appsToClose.pop();

    // Reopen store on same dataDir and verify order persists
    const store2 = new DaemonStore(dir);
    storesToClose.push(store2);
    const persistedNotes = store2.listItems({ mode: 'note' });
    expect(persistedNotes.map((i) => i.id)).toEqual([n3.id, n1.id, n2.id, n4.id]);
    expect(persistedNotes.slice(0, 3).map((i) => i.sortOrder)).toEqual([0, 1, 2]);
    expect(persistedNotes[3].sortOrder).toBeUndefined();
  });

  it('safely migrates an existing database missing actors.blocked, items.sort_order, and teams table', () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'dkg-mini.sqlite');
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        due_at TEXT,
        sender_id TEXT NOT NULL,
        sender_handle TEXT NOT NULL,
        sender_kind TEXT NOT NULL DEFAULT 'human',
        recipient_json TEXT,
        recipients_json TEXT,
        target_agent TEXT,
        checklist_json TEXT,
        sticky_json TEXT,
        handoff_json TEXT,
        attachments_json TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        visibility TEXT NOT NULL DEFAULT 'private',
        dkg_ual TEXT,
        swm_synced INTEGER NOT NULL DEFAULT 0,
        reminder_notified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE actors (
        actor_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        handle TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        owner_actor_id TEXT,
        agent_runtime TEXT,
        dkg_peer_id TEXT,
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        trust_level TEXT NOT NULL DEFAULT 'known',
        auto_accept_handoffs INTEGER NOT NULL DEFAULT 0,
        is_self INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacyDb.close();

    const store = new DaemonStore(dir);
    storesToClose.push(store);

    const contact = store.addContact({
      kind: 'human',
      handle: '@legacy-peer',
      displayName: 'Legacy Peer',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: false,
    });
    expect(contact.blocked).toBe(false);

    const team = store.createTeam({ name: 'Migrated Team', memberActorIds: [contact.actorId] });
    expect(team.memberActorIds).toEqual([contact.actorId]);

    const item = store.createItem({ mode: 'note', title: 'Legacy Note', body: 'ok', visibility: 'private' });
    const reordered = store.reorderItems('note', [item.id]);
    expect(reordered[0].sortOrder).toBe(0);
  });
});
