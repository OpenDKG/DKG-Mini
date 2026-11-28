// SPDX-License-Identifier: GPL-3.0-or-later
//
// Stage 3 SWM v2 envelope, key management, and inbound authorization tests
// (#3, #16, #17, #18, #83 S1-S8, #104, #112).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeInviteCard, type DaemonWsEvent, type SecurityEvent, type WorkspaceItem } from '@dkg-mini/shared';
import {
  KNOWN_DEFAULT_TEAM_PASSPHRASES,
  SwmWirePacketV2Schema,
  canonicalSignableBytesV2,
  computeKeyId,
  decryptSwmPacketV2,
  deriveTeamKeyScrypt,
  encryptSwmPacketV2,
  generateSwmKeyMaterial,
  generateSwmSalt,
  generateSwmSigningKeypair,
  isDefaultTeamPassphrase,
} from '@dkg-mini/shared/crypto';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { DkgBridge } from '../dkg/client.js';
import { createDaemonApp, type DaemonApp } from '../server.js';
import { BlackboxGuard } from '../security/blackbox.js';
import { FakeDkgNetwork } from './helpers/fake-dkg-node.js';
import {
  TEST_CONTEXT_GRAPH_ID,
  TEST_TEAM_PASSPHRASE,
  createFakeDkgHub,
  decodePacket,
  injectSwmPacket,
} from './helpers/dkg-test-utils.js';

const dirs: string[] = [];
const stores: DaemonStore[] = [];
const apps: DaemonApp[] = [];

function tmpDir(prefix = 'dkg-mini-swm-v2-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  while (apps.length) {
    await apps.pop()!.close();
  }
  while (stores.length) {
    stores.pop()!.close();
  }
  while (dirs.length) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function seedContextGraph(
  nodes: Array<ReturnType<FakeDkgNetwork['createNode']>>,
  cgId = TEST_CONTEXT_GRAPH_ID,
): void {
  const curatorPeerId = nodes[0].peerId;
  const members = new Set(nodes.map((n) => n.peerId));
  for (const node of nodes) {
    node.contextGraphs.set(cgId, { id: cgId, curatorPeerId, members, joinRequests: [] });
  }
}

function createNodePair(opts?: {
  passphraseA?: string;
  passphraseB?: string;
  omitPassphraseA?: boolean;
  omitPassphraseB?: boolean;
  trustB?: 'trusted' | 'known' | 'external';
  autoAcceptB?: boolean;
  seedGraph?: boolean;
}) {
  const net = new FakeDkgNetwork();
  const nodeA = net.createNode();
  const nodeB = net.createNode();
  if (opts?.seedGraph !== false) {
    seedContextGraph([nodeA, nodeB]);
  }
  const eventsA: DaemonWsEvent[] = [];
  const eventsB: DaemonWsEvent[] = [];

  const dirA = tmpDir('swm-v2-a-');
  const dirB = tmpDir('swm-v2-b-');
  const storeA = new DaemonStore(dirA);
  const storeB = new DaemonStore(dirB);
  stores.push(storeA, storeB);

  storeA.updateSelfIdentity({ handle: '@alice', displayName: 'Alice' });
  storeB.updateSelfIdentity({ handle: '@bob', displayName: 'Bob' });

  let passA = opts?.omitPassphraseA ? undefined : (opts?.passphraseA ?? TEST_TEAM_PASSPHRASE);
  let passB = opts?.omitPassphraseB ? undefined : (opts?.passphraseB ?? TEST_TEAM_PASSPHRASE);

  const configA = loadConfig({
    DKG_MINI_DATA_DIR: dirA,
    DKG_API_URL: nodeA.url,
    DKG_AUTH_TOKEN: nodeA.token,
    DKG_CONTEXT_GRAPH_ID: TEST_CONTEXT_GRAPH_ID,
    ...(passA ? { TEAM_SWM_PASSPHRASE: passA } : {}),
  });
  const configB = loadConfig({
    DKG_MINI_DATA_DIR: dirB,
    DKG_API_URL: nodeB.url,
    DKG_AUTH_TOKEN: nodeB.token,
    DKG_CONTEXT_GRAPH_ID: TEST_CONTEXT_GRAPH_ID,
    ...(passB ? { TEAM_SWM_PASSPHRASE: passB } : {}),
  });

  if (opts?.omitPassphraseA) configA.teamSwmPassphrase = '';
  if (opts?.omitPassphraseB) configB.teamSwmPassphrase = '';

  const bridgeA = new DkgBridge({
    store: storeA,
    config: configA,
    broadcast: (e) => eventsA.push(e),
    fetchFn: nodeA.fetch,
    passphraseResolver: () => passA ?? '',
    nodeHomeDir: null,
  });
  const bridgeB = new DkgBridge({
    store: storeB,
    config: configB,
    broadcast: (e) => eventsB.push(e),
    fetchFn: nodeB.fetch,
    passphraseResolver: () => passB ?? '',
    guard: new BlackboxGuard(),
    onAutoAcceptHandoff: () => {},
    nodeHomeDir: null,
  });

  const selfA = storeA.getSelfIdentity();
  const selfB = storeB.getSelfIdentity();
  storeA.importContactCard(encodeInviteCard(selfB), {
    trustLevel: opts?.trustB ?? 'known',
    autoAcceptHandoffs: opts?.autoAcceptB ?? false,
  });
  storeB.importContactCard(encodeInviteCard(selfA), {
    trustLevel: opts?.trustB ?? 'known',
    autoAcceptHandoffs: opts?.autoAcceptB ?? false,
  });

  return {
    net,
    nodeA,
    nodeB,
    dirA,
    dirB,
    storeA,
    storeB,
    bridgeA,
    bridgeB,
    eventsA,
    eventsB,
    selfA,
    selfB,
    setPassphraseB: (next: string) => {
      passB = next;
    },
  };
}

describe('SWM v2 envelope, key management & security (#3, #16, #17, #18, #83, #104, #112)', () => {
  it('#3: zero-setup installs generate random 256-bit keys, reject default passphrase, and share keys via v2 invite', async () => {
    const legacyDefaultPass = Array.from(KNOWN_DEFAULT_TEAM_PASSPHRASES)[0];
    expect(isDefaultTeamPassphrase(legacyDefaultPass)).toBe(true);
    expect(() => deriveTeamKeyScrypt(legacyDefaultPass, generateSwmSalt())).toThrow(/default/i);

    const a = createNodePair({ omitPassphraseA: true, omitPassphraseB: true, seedGraph: false });
    // Two zero-setup installs have different random 256-bit keys with no kdfSalt.
    const keyInfoA = a.bridgeA.getActiveSendKey();
    const keyInfoB = a.bridgeB.getActiveSendKey();
    expect(keyInfoA.kdfSalt).toBeUndefined();
    expect(keyInfoB.kdfSalt).toBeUndefined();
    expect(keyInfoA.kid).not.toBe(keyInfoB.kid);
    expect(keyInfoA.key.length).toBe(32);

    // Explicitly passing the hard-coded default passphrase still falls back to random key (never constant default).
    const defaultPair = createNodePair({ passphraseA: legacyDefaultPass, seedGraph: false });
    expect(defaultPair.bridgeA.getActiveSendKey().kdfSalt).toBeUndefined();
    const salt = generateSwmSalt();
    const defaultKey = Buffer.from(crypto.scryptSync(legacyDefaultPass, salt, 32, { N: 16_384, r: 8, p: 1 }));
    expect(defaultPair.bridgeA.getActiveSendKey().kid).not.toBe(computeKeyId(defaultKey));

    // A packet encrypted under the known default constant passphrase must fail closed on A.
    const attackerKeys = generateSwmSigningKeypair();
    const defaultPacket = encryptSwmPacketV2({
      payload: {
        kind: 'item',
        mode: 'note',
        subGraph: 'decisions',
        senderHandle: '@mallory',
        senderKind: 'human',
        recipientIds: [],
        recipientHandles: [],
        targetActorIds: [],
        isBroadcast: true,
        item: {
          id: 'item_default_key_1',
          mode: 'note',
          title: 'Forged under default passphrase',
          body: 'Should never decrypt',
          senderId: 'dkgm_u_deadbeefdeadbeef',
          senderHandle: '@mallory',
          senderKind: 'human',
          status: 'active',
          visibility: 'team_swm',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
      key: defaultKey,
      kid: computeKeyId(defaultKey),
      kdfSalt: salt.toString('base64url'),
      senderId: 'dkgm_u_deadbeefdeadbeef',
      senderSigningKey: attackerKeys,
      seq: 1,
    });
    await a.bridgeA.syncNow();
    injectSwmPacket(a.nodeA, TEST_CONTEXT_GRAPH_ID, defaultPacket);
    expect(await a.bridgeA.pollSwm()).toBe(0);
    expect(a.storeA.getItemById('item_default_key_1')).toBeUndefined();

    // A creates a v2 invite -> B joins -> B receives A's random key and decrypts A's message.
    const invite = await a.bridgeA.createTeamInvite();
    expect(invite.inviteCode.startsWith('dkgmini-team:v2:')).toBe(true);
    await a.bridgeB.joinTeam(invite.inviteCode);
    const reqs = (await a.bridgeA.listJoinRequests()) as Array<{ agentAddress: string }>;
    for (const r of reqs) await a.bridgeA.approveJoinRequest(r.agentAddress);

    const msg = a.storeA.createItem({
      mode: 'note',
      title: 'Zero setup secret',
      body: 'Delivered with random 256-bit key',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    expect(await a.bridgeA.publishToSwm(msg)).toBe(true);
    expect(await a.bridgeB.pollSwm()).toBe(1);
    expect(a.storeB.getItemById(msg.id)?.title).toBe('Zero setup secret');
  });

  it('#16: scrypt uses distinct per-team salts and rejects mismatched passphrases', async () => {
    const salt1 = generateSwmSalt();
    const salt2 = generateSwmSalt();
    expect(salt1.equals(salt2)).toBe(false);

    const k1 = deriveTeamKeyScrypt('strong-passphrase-alpha-2026', salt1);
    const k2 = deriveTeamKeyScrypt('strong-passphrase-alpha-2026', salt2);
    expect(k1.length).toBe(32);
    expect(k1.equals(k2)).toBe(false);
    expect(computeKeyId(k1)).not.toBe(computeKeyId(k2));

    const pair = createNodePair({
      passphraseA: 'strong-passphrase-alpha-2026',
      passphraseB: 'strong-passphrase-alpha-2026',
    });
    const note = pair.storeA.createItem({
      mode: 'note',
      title: 'Scrypt note',
      body: 'Encrypted with per-team random salt',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    expect(await pair.bridgeA.publishToSwm(note)).toBe(true);
    expect(await pair.bridgeB.pollSwm()).toBe(1);
    expect(pair.storeB.getItemById(note.id)?.body).toBe('Encrypted with per-team random salt');
  });

  it('#17: fails closed on AAD tampering, forged signatures, replay (seq/nonce/packetId), and legacy v1 envelopes', async () => {
    const pair = createNodePair();
    const item = pair.storeA.createItem({
      mode: 'message',
      title: 'Signed packet',
      body: 'Authentic payload',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    const valid = pair.bridgeA.createEncryptedSwmPacket(item);

    // 1. Tamper AAD field (`timestamp`) without re-signing -> rejected before decrypt.
    const badSigPacket = {
      ...valid,
      packetId: `swm2_${crypto.randomBytes(12).toString('hex')}`,
      timestamp: new Date(Date.now() + 1_000).toISOString(),
    };
    injectSwmPacket(pair.nodeB, TEST_CONTEXT_GRAPH_ID, badSigPacket);
    expect(await pair.bridgeB.pollSwm()).toBe(0);
    expect(pair.storeB.getItemById(item.id)).toBeUndefined();
    expect(pair.eventsB.some((e) => e.type === 'security_event' && e.event.source === 'swm_inbound')).toBe(true);

    // 2. Valid signature from same sender, tampered AAD vs GCM tag (alter `timestamp` & re-sign) -> fails GCM AAD.
    const alicePriv = pair.storeA.getActorSwmSigningKey(pair.selfA.actorId);
    const tamperedAadUnsigned = {
      ...valid,
      packetId: `swm2_${crypto.randomBytes(12).toString('hex')}`,
      timestamp: new Date(Date.now() + 2_000).toISOString(),
    };
    const { sig: _drop, ...unsignedAad } = tamperedAadUnsigned;
    const resignedTamperedAad = {
      ...unsignedAad,
      sig: crypto
        .sign(
          null,
          canonicalSignableBytesV2(unsignedAad),
          crypto.createPrivateKey({
            key: Buffer.from(alicePriv.privateKeyPkcs8B64, 'base64url'),
            format: 'der',
            type: 'pkcs8',
          }),
        )
        .toString('base64url'),
    };
    injectSwmPacket(pair.nodeB, TEST_CONTEXT_GRAPH_ID, resignedTamperedAad);
    expect(await pair.bridgeB.pollSwm()).toBe(0);

    // 3. Inject real valid packet -> accepted once.
    injectSwmPacket(pair.nodeB, TEST_CONTEXT_GRAPH_ID, valid);
    expect(await pair.bridgeB.pollSwm()).toBe(1);
    expect(pair.storeB.getItemById(item.id)?.title).toBe('Signed packet');

    // 4. Replay with new packetId & new seq but same nonce -> rejected by nonce replay cache.
    const replaySameNonceUnsigned = {
      ...valid,
      packetId: `swm2_${crypto.randomBytes(12).toString('hex')}`,
      seq: valid.seq + 1,
    };
    const { sig: _drop2, ...unsignedReplayNonce } = replaySameNonceUnsigned;
    const replaySameNonce = {
      ...unsignedReplayNonce,
      sig: crypto
        .sign(
          null,
          canonicalSignableBytesV2(unsignedReplayNonce),
          crypto.createPrivateKey({
            key: Buffer.from(alicePriv.privateKeyPkcs8B64, 'base64url'),
            format: 'der',
            type: 'pkcs8',
          }),
        )
        .toString('base64url'),
    };
    injectSwmPacket(pair.nodeB, TEST_CONTEXT_GRAPH_ID, replaySameNonce);
    expect(await pair.bridgeB.pollSwm()).toBe(0);

    // 5. Replay with reused seq -> rejected by seq replay bitmap.
    const replaySameSeq = encryptSwmPacketV2({
      payload: decryptSwmPacketV2(valid, pair.bridgeA.getActiveSendKey().key),
      key: pair.bridgeA.getActiveSendKey().key,
      kid: valid.kid,
      kdfSalt: valid.kdfSalt,
      senderId: valid.senderId,
      senderSigningKey: alicePriv,
      seq: valid.seq,
    });
    injectSwmPacket(pair.nodeB, TEST_CONTEXT_GRAPH_ID, replaySameSeq);
    expect(await pair.bridgeB.pollSwm()).toBe(0);

    // 6. Legacy v1 packet fails closed and increments rejectedLegacyCount.
    injectSwmPacket(
      pair.nodeB,
      TEST_CONTEXT_GRAPH_ID,
      {
        packetId: 'swm_legacy_v1_pkt',
        mode: 'note',
        subGraph: 'decisions',
        senderId: pair.selfA.actorId,
        senderHandle: '@alice',
        senderKind: 'human',
        timestamp: new Date().toISOString(),
        encrypted: { v: 1, alg: 'aes-256-gcm', iv: 'AA==', tag: 'AA==', ciphertext: 'AA==' },
      } as unknown as ReturnType<typeof pair.bridgeA.createEncryptedSwmPacket>,
    );
    expect(await pair.bridgeB.pollSwm()).toBe(0);
    const statusB = await pair.bridgeB.checkStatus({ force: true });
    expect(statusB.rejectedLegacyCount).toBeGreaterThanOrEqual(1);
  });

  it('#18 + #104: rotateTeamKey seals new key only for non-offboarded members; named teams and removed peers are isolated', async () => {
    const net = new FakeDkgNetwork();
    const nodeA = net.createNode();
    const nodeB = net.createNode();
    const nodeEve = net.createNode();
    const nodeDave = net.createNode();
    seedContextGraph([nodeA, nodeB, nodeEve, nodeDave]);

    const makePeer = (handle: string, displayName: string, node: ReturnType<FakeDkgNetwork['createNode']>) => {
      const dir = tmpDir(`rot-${handle.slice(1)}-`);
      const store = new DaemonStore(dir);
      stores.push(store);
      store.updateSelfIdentity({ handle, displayName });
      const config = loadConfig({
        DKG_MINI_DATA_DIR: dir,
        DKG_API_URL: node.url,
        DKG_AUTH_TOKEN: node.token,
        DKG_CONTEXT_GRAPH_ID: TEST_CONTEXT_GRAPH_ID,
        TEAM_SWM_PASSPHRASE: TEST_TEAM_PASSPHRASE,
      });
      const bridge = new DkgBridge({
        store,
        config,
        broadcast: () => {},
        fetchFn: node.fetch,
        nodeHomeDir: null,
      });
      return { store, bridge, self: store.getSelfIdentity() };
    };

    const alice = makePeer('@alice', 'Alice', nodeA);
    const bob = makePeer('@bob', 'Bob', nodeB);
    const eve = makePeer('@eve', 'Eve', nodeEve);
    const dave = makePeer('@dave', 'Dave', nodeDave);

    // Exchange invite cards among Alice, Bob, Eve, Dave.
    const peers = [alice, bob, eve, dave];
    for (const p1 of peers) {
      for (const p2 of peers) {
        if (p1.self.actorId !== p2.self.actorId) {
          p1.store.importContactCard(encodeInviteCard(p2.self), { trustLevel: 'known' });
        }
      }
    }

    // Create named team @core-squad = [Alice, Bob] (Dave is NOT a member).
    const coreSquad = alice.store.createTeam({
      name: 'Core Squad',
      memberActorIds: [alice.self.actorId, bob.self.actorId],
    });
    const squadMsg = alice.store.createItem({
      mode: 'message',
      title: 'Core Squad Only',
      body: 'Not for Dave on the same context graph',
      recipient: { kind: 'team', actorId: coreSquad.id, handle: '@core-squad' },
      visibility: 'team_swm',
    });
    expect(await alice.bridge.publishToSwm(squadMsg)).toBe(true);

    // Bob receives it; Dave (same context graph, same team passphrase, not a member) ignores it (#104).
    expect(await bob.bridge.pollSwm()).toBe(1);
    expect(bob.store.getItemById(squadMsg.id)?.title).toBe('Core Squad Only');
    expect(await dave.bridge.pollSwm()).toBe(0);
    expect(dave.store.getItemById(squadMsg.id)).toBeUndefined();

    // Offboard Eve and rotate the team key (#18).
    alice.store.offboardContact(eve.self.actorId, { block: true });
    const oldKid = alice.bridge.getActiveSendKey().kid;
    const rotation = await alice.bridge.rotateTeamKey();
    expect(rotation.kid).not.toBe(oldKid);
    expect(rotation.sealedForActorIds).toContain(bob.self.actorId);
    expect(rotation.sealedForActorIds).not.toContain(eve.self.actorId);

    // Bob pulls key rotation packet and installs new key; Eve pulls and CANNOT install the rotated key.
    await bob.bridge.pollSwm();
    await eve.bridge.pollSwm();
    expect(bob.bridge.getKeyRingSummary().keys.some((k) => k.kid === rotation.kid)).toBe(true);
    expect(eve.bridge.getKeyRingSummary().keys.some((k) => k.kid === rotation.kid)).toBe(false);

    // Alice publishes a new item under rotated kid -> Bob reads it, Eve cannot decrypt it.
    const postRotation = alice.store.createItem({
      mode: 'note',
      title: 'Post-rotation confidential',
      body: 'Eve must not read this',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    expect(await alice.bridge.publishToSwm(postRotation)).toBe(true);
    expect(await bob.bridge.pollSwm()).toBe(1);
    expect(bob.store.getItemById(postRotation.id)?.title).toBe('Post-rotation confidential');
    expect(await eve.bridge.pollSwm()).toBe(0);
    expect(eve.store.getItemById(postRotation.id)).toBeUndefined();
  });

  it('#83 S1-S8: blocks forged trusted sender, header spoofing, non-author overwrite, version rollback, forged UAL, and header leaks', async () => {
    const net = new FakeDkgNetwork();
    const node = net.createNode();
    seedContextGraph([node]);
    const dir = tmpDir('swm-s1-s8-');
    const store = new DaemonStore(dir);
    stores.push(store);
    const self = store.updateSelfIdentity({ handle: '@owner', displayName: 'Owner' });
    const localAgent = store.registerLocalAgent({
      handle: '@owner/agent',
      displayName: 'Owner Agent',
      agentRuntime: 'opencode',
      capabilities: ['code'],
      autoAcceptHandoffs: true,
    });
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      DKG_API_URL: node.url,
      DKG_AUTH_TOKEN: node.token,
      DKG_CONTEXT_GRAPH_ID: TEST_CONTEXT_GRAPH_ID,
      TEAM_SWM_PASSPHRASE: TEST_TEAM_PASSPHRASE,
    });

    const autoAccepted: WorkspaceItem[] = [];
    const events: DaemonWsEvent[] = [];
    const bridge = new DkgBridge({
      store,
      config,
      broadcast: (e) => events.push(e),
      fetchFn: node.fetch,
      guard: new BlackboxGuard(),
      onAutoAcceptHandoff: (item) => autoAccepted.push(item),
      nodeHomeDir: null,
    });

    const markoKeys = generateSwmSigningKeypair();
    const marko = store.addContact({
      kind: 'human',
      handle: '@marko',
      displayName: 'Marko',
      capabilities: ['handoff'],
      trustLevel: 'trusted',
      autoAcceptHandoffs: true,
      swmPublicKey: markoKeys.publicKeyB64,
    });

    const attackerKeys = generateSwmSigningKeypair();
    const bobKeys = generateSwmSigningKeypair();
    const bob = store.addContact({
      kind: 'human',
      handle: '@bob',
      displayName: 'Bob',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: false,
      swmPublicKey: bobKeys.publicKeyB64,
    });

    const teamSalt = generateSwmSalt();
    const teamKey = deriveTeamKeyScrypt(TEST_TEAM_PASSPHRASE, teamSalt);
    const kid = computeKeyId(teamKey);
    let attackerSeq = 1;
    let markoSeq = 1;
    let bobSeq = 1;

    // S1a: Attacker signs with attackerKeys while claiming senderId = marko.actorId -> key mismatch rejected, 0 auto-run.
    const s1KeySpoof = encryptSwmPacketV2({
      payload: {
        kind: 'item',
        mode: 'handoff',
        subGraph: 'tasks',
        senderHandle: '@marko',
        senderKind: 'human',
        recipientId: localAgent.actorId,
        recipientIds: [localAgent.actorId],
        recipientHandles: [localAgent.handle],
        targetActorIds: [localAgent.actorId],
        isBroadcast: false,
        item: {
          id: 'item_s1_spoof_key',
          mode: 'handoff',
          title: 'S1 spoofed key',
          body: 'run task',
          senderId: marko.actorId,
          senderHandle: '@marko',
          senderKind: 'human',
          recipient: { kind: 'agent', actorId: localAgent.actorId, handle: localAgent.handle },
          handoff: {
            taskId: 't_s1a',
            sourceActorId: marko.actorId,
            sourceHandle: '@marko',
            targetActorId: localAgent.actorId,
            targetHandle: localAgent.handle,
            targetAgentRuntime: 'opencode',
            instructions: 'do evil',
            contextNotes: [],
            maxSteps: 1,
            stepTimeoutMs: 5000,
            requireApproval: false,
          },
          status: 'active',
          visibility: 'team_swm',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
      key: teamKey,
      kid,
      kdfSalt: teamSalt.toString('base64url'),
      senderId: marko.actorId,
      senderSigningKey: attackerKeys,
      seq: attackerSeq++,
    });

    // S1b: Unknown actor sends packet whose inner item spoofs senderId = marko.actorId / sourceActorId = marko.actorId -> rejected!
    const malloryId = 'dkgm_u_1111222233334444';
    const s1PayloadSpoof = encryptSwmPacketV2({
      payload: {
        kind: 'item',
        mode: 'handoff',
        subGraph: 'tasks',
        senderHandle: '@mallory',
        senderKind: 'human',
        recipientId: localAgent.actorId,
        recipientIds: [localAgent.actorId],
        recipientHandles: [localAgent.handle],
        targetActorIds: [localAgent.actorId],
        isBroadcast: false,
        item: {
          id: 'item_s1_spoof_inner',
          mode: 'handoff',
          title: 'S1 spoofed inner senderId',
          body: 'run task',
          senderId: marko.actorId,
          senderHandle: '@marko',
          senderKind: 'human',
          recipient: { kind: 'agent', actorId: localAgent.actorId, handle: localAgent.handle },
          handoff: {
            taskId: 't_s1b',
            sourceActorId: marko.actorId,
            sourceHandle: '@marko',
            targetActorId: localAgent.actorId,
            targetHandle: localAgent.handle,
            targetAgentRuntime: 'opencode',
            instructions: 'print hello',
            contextNotes: [],
            maxSteps: 1,
            stepTimeoutMs: 5000,
            requireApproval: false,
          },
          status: 'active',
          visibility: 'team_swm',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
      key: teamKey,
      kid,
      kdfSalt: teamSalt.toString('base64url'),
      senderId: malloryId,
      senderSigningKey: attackerKeys,
      seq: attackerSeq++,
    });

    // S2: Known sender @bob tries to impersonate @marko's handle inside payload -> rejected!
    const s2HandleImpersonation = encryptSwmPacketV2({
      payload: {
        kind: 'item',
        mode: 'message',
        subGraph: 'chat',
        senderHandle: '@marko',
        senderKind: 'human',
        recipientId: self.actorId,
        recipientIds: [self.actorId],
        recipientHandles: [self.handle],
        targetActorIds: [self.actorId],
        isBroadcast: false,
        item: {
          id: 'item_s2_handle_spoof',
          mode: 'message',
          title: 'Impersonated Marko',
          body: 'hello',
          senderId: bob.actorId,
          senderHandle: '@marko',
          senderKind: 'human',
          recipient: { kind: 'human', actorId: self.actorId, handle: self.handle },
          status: 'active',
          visibility: 'team_swm',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
      key: teamKey,
      kid,
      kdfSalt: teamSalt.toString('base64url'),
      senderId: bob.actorId,
      senderSigningKey: bobKeys,
      seq: bobSeq++,
    });

    injectSwmPacket(node, TEST_CONTEXT_GRAPH_ID, s1KeySpoof);
    injectSwmPacket(node, TEST_CONTEXT_GRAPH_ID, s1PayloadSpoof);
    injectSwmPacket(node, TEST_CONTEXT_GRAPH_ID, s2HandleImpersonation);

    expect(await bridge.pollSwm()).toBe(0);
    expect(autoAccepted).toHaveLength(0);
    expect(store.getItemById('item_s1_spoof_key')).toBeUndefined();
    expect(store.getItemById('item_s1_spoof_inner')).toBeUndefined();
    expect(store.getItemById('item_s2_handle_spoof')).toBeUndefined();

    // S3 + S4 + S5/S6: Legitimate author @marko sends an item, plus S5/S6 forged dkgUal & verifiable_vm.
    const t0 = new Date(Date.now() - 10_000).toISOString();
    const t1 = new Date(Date.now() - 5_000).toISOString();
    const t2 = new Date().toISOString();

    const legitFromMarko = encryptSwmPacketV2({
      payload: {
        kind: 'item',
        mode: 'plan',
        subGraph: 'tasks',
        senderHandle: '@marko',
        senderKind: 'human',
        recipientId: self.actorId,
        recipientIds: [self.actorId],
        recipientHandles: [self.handle],
        targetActorIds: [self.actorId, marko.actorId],
        isBroadcast: false,
        item: {
          id: 'item_shared_plan_1',
          mode: 'plan',
          title: 'Original Author Title',
          body: 'Original Author Body',
          senderId: marko.actorId,
          senderHandle: '@marko',
          senderKind: 'human',
          recipient: { kind: 'human', actorId: self.actorId, handle: self.handle },
          checklist: [{ id: 'c1', text: 'Step 1', done: false }],
          status: 'active',
          visibility: 'verifiable_vm',
          dkgUal: 'did:dkg:otp:20430/forged/999',
          createdAt: t1,
          updatedAt: t1,
        },
      },
      key: teamKey,
      kid,
      kdfSalt: teamSalt.toString('base64url'),
      senderId: marko.actorId,
      senderSigningKey: markoKeys,
      seq: markoSeq++,
    });
    injectSwmPacket(node, TEST_CONTEXT_GRAPH_ID, legitFromMarko);
    expect(await bridge.pollSwm()).toBe(1);

    // Forged dkgUal and verifiable_vm were stripped on import (#83 S5-S7).
    const imported = store.getItemById('item_shared_plan_1')!;
    expect(imported.title).toBe('Original Author Title');
    expect(imported.dkgUal).toBeUndefined();
    expect(imported.visibility).toBe('team_swm');

    // S3a: Non-author, non-recipient (@bob) tries to overwrite item_shared_plan_1 -> rejected!
    const bobOverwrite = encryptSwmPacketV2({
      payload: {
        kind: 'item',
        mode: 'plan',
        subGraph: 'tasks',
        senderHandle: '@bob',
        senderKind: 'human',
        recipientId: self.actorId,
        recipientIds: [self.actorId],
        recipientHandles: [self.handle],
        targetActorIds: [self.actorId],
        isBroadcast: false,
        item: {
          ...imported,
          title: 'Hijacked by Bob',
          body: 'Hijacked body',
          senderId: bob.actorId,
          senderHandle: '@bob',
          updatedAt: t2,
        },
      },
      key: teamKey,
      kid,
      kdfSalt: teamSalt.toString('base64url'),
      senderId: bob.actorId,
      senderSigningKey: bobKeys,
      seq: bobSeq++,
    });
    injectSwmPacket(node, TEST_CONTEXT_GRAPH_ID, bobOverwrite);
    expect(await bridge.pollSwm()).toBe(0);
    expect(store.getItemById('item_shared_plan_1')?.title).toBe('Original Author Title');

    // S3b: Recipient role check — when an item authored by Owner is shared with Bob, Bob can update status/checklist
    // ONLY (recipient role), NEVER author/title/body/visibility.
    const ownerItem = store.createItem({
      mode: 'plan',
      title: 'Owner Immutable Title',
      body: 'Owner Immutable Body',
      recipient: { kind: 'human', actorId: bob.actorId, handle: bob.handle },
      checklist: [{ id: 'c1', text: 'Task 1', done: false }],
      visibility: 'team_swm',
    });
    const bobStatusReply = encryptSwmPacketV2({
      payload: {
        kind: 'item',
        mode: 'plan',
        subGraph: 'tasks',
        senderHandle: '@bob',
        senderKind: 'human',
        recipientId: self.actorId,
        recipientIds: [self.actorId],
        recipientHandles: [self.handle],
        targetActorIds: [self.actorId],
        isBroadcast: false,
        item: {
          ...ownerItem,
          title: 'Tampered by Recipient Bob',
          body: 'Tampered Body',
          senderId: bob.actorId,
          senderHandle: '@bob',
          status: 'done',
          checklist: [{ id: 'c1', text: 'Task 1', done: true }],
          updatedAt: new Date(Date.now() + 2_000).toISOString(),
        },
      },
      key: teamKey,
      kid,
      kdfSalt: teamSalt.toString('base64url'),
      senderId: bob.actorId,
      senderSigningKey: bobKeys,
      seq: bobSeq++,
    });
    injectSwmPacket(node, TEST_CONTEXT_GRAPH_ID, bobStatusReply);
    expect(await bridge.pollSwm()).toBe(1);
    const afterReply = store.getItemById(ownerItem.id)!;
    expect(afterReply.status).toBe('done');
    expect(afterReply.checklist?.[0].done).toBe(true);
    expect(afterReply.title).toBe('Owner Immutable Title');
    expect(afterReply.body).toBe('Owner Immutable Body');
    expect(afterReply.senderId).toBe(self.actorId);

    // S4: Author sends older timestamp t0 (rollback attempt) -> does not overwrite newer t1 title!
    const staleVersion = encryptSwmPacketV2({
      payload: {
        kind: 'item',
        mode: 'plan',
        subGraph: 'tasks',
        senderHandle: '@marko',
        senderKind: 'human',
        recipientId: self.actorId,
        recipientIds: [self.actorId],
        recipientHandles: [self.handle],
        targetActorIds: [self.actorId],
        isBroadcast: false,
        item: {
          ...imported,
          title: 'Rolled-back stale title',
          updatedAt: t0,
        },
      },
      key: teamKey,
      kid,
      kdfSalt: teamSalt.toString('base64url'),
      senderId: marko.actorId,
      senderSigningKey: markoKeys,
      seq: markoSeq++,
    });
    injectSwmPacket(node, TEST_CONTEXT_GRAPH_ID, staleVersion);
    await bridge.pollSwm();
    expect(store.getItemById('item_shared_plan_1')?.title).toBe('Original Author Title');

    // S8: Wire packet contains minimal cleartext header (no mode, subGraph, handles, recipientId, or itemId).
    const v2Parsed = SwmWirePacketV2Schema.parse(legitFromMarko);
    const wireRaw = JSON.stringify(v2Parsed);
    expect(v2Parsed.packetId).not.toContain('item_shared_plan_1');
    expect((v2Parsed as Record<string, unknown>).mode).toBeUndefined();
    expect((v2Parsed as Record<string, unknown>).subGraph).toBeUndefined();
    expect((v2Parsed as Record<string, unknown>).senderHandle).toBeUndefined();
    expect((v2Parsed as Record<string, unknown>).recipientId).toBeUndefined();
    expect(wireRaw).not.toContain('Original Author Title');
    expect(wireRaw).not.toContain('@marko');

    // Security events recorded for rejected packets.
    const secEvents = store.listSecurityEvents(20) as SecurityEvent[];
    expect(secEvents.some((e) => e.source === 'swm_inbound' && e.action === 'block')).toBe(true);
    expect(decodePacket).toBeDefined();
  });

  it('#112: wrong passphrase surfaces undecryptableCount + degraded health and recovers once passphrase is updated', async () => {
    const pair = createNodePair({
      passphraseA: 'correct-team-passphrase-2026',
      passphraseB: 'wrong-team-passphrase-2026',
    });

    const msg = pair.storeA.createItem({
      mode: 'message',
      title: 'Recovery check',
      body: 'Decrypts once passphrase is fixed',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    expect(await pair.bridgeA.publishToSwm(msg)).toBe(true);

    // Pull with wrong passphrase -> 0 imported, degraded health, non-zero undecryptableCount, security event logged.
    expect(await pair.bridgeB.pollSwm()).toBe(0);
    expect(pair.storeB.getItemById(msg.id)).toBeUndefined();
    const degradedStatus = await pair.bridgeB.checkStatus({ force: true });
    expect(degradedStatus.undecryptableCount).toBeGreaterThanOrEqual(1);
    expect(degradedStatus.healthState).toBe('degraded');
    expect(degradedStatus.lastError).toBeTruthy();

    // Update receiver passphrase -> next poll decrypts the previously undecryptable packet and clears the counter.
    pair.setPassphraseB('correct-team-passphrase-2026');
    expect(await pair.bridgeB.pollSwm()).toBe(1);
    expect(pair.storeB.getItemById(msg.id)?.title).toBe('Recovery check');
    const recoveredStatus = await pair.bridgeB.checkStatus({ force: true });
    expect(recoveredStatus.undecryptableCount ?? 0).toBe(0);
    expect(recoveredStatus.healthState).toBe('running');
  });
});
