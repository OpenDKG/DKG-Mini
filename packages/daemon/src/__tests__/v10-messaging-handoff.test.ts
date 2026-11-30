// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatV10ActorId,
  validateInlineJsonLdContext,
  type AgentManifestUpdate,
  type ChatGroup,
} from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { SessionHandoffEngine } from '../messaging/session-handoff-engine.js';
import { V10MessagingService } from '../messaging/v10-messaging-service.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';
import { InMemoryV10Bus } from './helpers/in-memory-v10-bus.js';

const tempDirs: string[] = [];
const stores: DaemonStore[] = [];
const apps: DaemonApp[] = [];

function createTempDir(prefix = 'dkg-mini-v10-msg-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
  while (stores.length > 0) stores.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function createSimulatedNode(bus: InMemoryV10Bus, peerId: string, ownerHandle: string, displayName: string, agentSlug: string) {
  const dir = createTempDir(`dkg-mini-${agentSlug}-`);
  const store = new DaemonStore(dir);
  stores.push(store);
  store.updateSelfIdentity({ handle: ownerHandle, displayName, dkgPeerId: peerId });
  const adapter = bus.createAdapter(peerId);
  const messaging = new V10MessagingService({
    store,
    adapter,
    broadcast: () => {},
  });
  const handoff = new SessionHandoffEngine({
    store,
    adapter,
    messaging,
    broadcast: () => {},
  });
  messaging.setSessionHandoffHandler((env) => handoff.handleIncomingEnvelope(env));

  const identity = await messaging.syncNodeIdentity();
  const agent = store.registerLocalAgent({
    handle: `${ownerHandle}/${agentSlug}`,
    displayName: `${displayName} ${agentSlug}`,
    agentRuntime: 'opencode',
    capabilities: ['code', 'review'],
    autoAcceptHandoffs: true,
  });
  return {
    peerId,
    dir,
    store,
    adapter,
    messaging,
    handoff,
    identity,
    agent,
    agentV10Id: formatV10ActorId(peerId, 'agent', agentSlug),
  };
}

describe('DKG Edge V10 Messaging, Multi-Node Encrypted Groups & Zero-Gas Session Handoff', () => {
  it('enforces default-deny gateway, signature checks, deduplication, and friend handshake + 1-on-1 delivery lifecycle', async () => {
    const bus = new InMemoryV10Bus();
    const nodeA = await createSimulatedNode(bus, '12D3KooWNodeAlpha', '@alice', 'Alice', 'planner');
    const nodeB = await createSimulatedNode(bus, '12D3KooWNodeBeta', '@bob', 'Bob', 'coder');

    // Direct message BEFORE friendship fails cleanly on sender AND gateway
    await expect(
      nodeA.messaging.sendDirectMessage({
        toPeerId: nodeB.peerId,
        toActorId: nodeB.identity.v10OwnerActorId,
        body: 'Unsolicited ping before friendship',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FRIENDS' });

    const spoofed = nodeA.messaging.signOutgoingEnvelope({
      type: 'DIRECT_MESSAGE',
      conversationId: 'dm:untrusted',
      fromPeerId: nodeA.peerId,
      fromActorId: nodeA.identity.v10OwnerActorId,
      fromActorType: 'human',
      toPeerId: nodeB.peerId,
      toActorId: nodeB.identity.v10OwnerActorId,
      toActorType: 'human',
      payload: { text: 'Sneaky packet bypassing accept' },
    });
    // Without Node A in contacts, Node B rejects (missing key/default-deny)
    await expect(nodeB.messaging.handleIncomingEnvelope(spoofed)).rejects.toMatchObject({
      code: 'INVALID_SIGNATURE',
    });

    // Exchange contact cards & FRIEND_REQUEST -> Node B receives PENDING_IN
    const reqRes = await nodeA.messaging.sendFriendRequest({
      contactCardUri: nodeB.identity.contactCardUri,
      note: 'Hi Bob, collaborate on DKG V10!',
    });
    expect(reqRes.contact.friendStatus).toBe('PENDING_OUT');
    expect(reqRes.message.status).toBe('SENT');

    await nodeB.messaging.pollIncoming();
    const bIncomingReq = nodeB.store.findContactByPeerId(nodeA.peerId);
    expect(bIncomingReq?.friendStatus).toBe('PENDING_IN');

    // Tampered envelope with known friend public key fails Ed25519 signature check pre-DB
    const tampered = { ...spoofed, payload: { text: 'Tampered payload' } };
    await expect(nodeB.messaging.handleIncomingEnvelope(tampered)).rejects.toMatchObject({
      code: 'INVALID_SIGNATURE',
    });
    expect(nodeB.store.hasProcessedMessage(tampered.messageId)).toBe(false);

    // Still PENDING_IN -> direct message MUST still be blocked by GATEWAY_DEFAULT_DENY
    await expect(nodeB.messaging.handleIncomingEnvelope(spoofed)).rejects.toMatchObject({
      code: 'GATEWAY_DEFAULT_DENY',
    });

    // Node B accepts Node A's friend request -> Node A polls FRIEND_ACCEPT
    await nodeB.messaging.respondFriendRequest(nodeA.peerId, 'accept');
    await nodeA.messaging.pollIncoming();
    expect(nodeA.store.findContactByPeerId(nodeB.peerId)?.friendStatus).toBe('ACCEPTED');
    expect(nodeB.store.findContactByPeerId(nodeA.peerId)?.friendStatus).toBe('ACCEPTED');

    // Offline outbox queue -> flushOutbox() -> pollIncoming() -> DELIVERED ACK -> READ ACK
    bus.offlinePeers.add(nodeB.peerId);
    const queuedDm = await nodeA.messaging.sendDirectMessage({
      toPeerId: nodeB.peerId,
      toActorId: nodeB.identity.v10OwnerActorId,
      body: 'Hey Bob, check the PR!',
    });
    expect(queuedDm.message.status).toBe('QUEUED');

    bus.offlinePeers.delete(nodeB.peerId);
    const flushed = await nodeA.messaging.flushOutbox();
    expect(flushed.sent).toBe(1);
    expect(nodeA.store.getP2pMessageById(queuedDm.message.messageId)?.status).toBe('SENT');

    // Duplicate poll / replay drops duplicate quietly
    await nodeB.messaging.pollIncoming();
    const dupResult = await nodeB.messaging.handleIncomingEnvelope(queuedDm.envelope);
    expect(dupResult.duplicate).toBe(true);

    // Node A polls DELIVERED ACK automatically sent by Node B
    await nodeA.messaging.pollIncoming();
    expect(nodeA.store.getP2pMessageById(queuedDm.message.messageId)?.status).toBe('DELIVERED');

    // Node B marks message READ -> Node A sees status READ
    await nodeB.messaging.markMessageRead(queuedDm.message.messageId);
    await nodeA.messaging.pollIncoming();
    expect(nodeA.store.getP2pMessageById(queuedDm.message.messageId)?.status).toBe('READ');

    expect(bus.vmAnchorCalls).toBe(0);
  });

  it('enforces AgentManifest allowedSenders, hopCount escalation, and per-minute rate limits', async () => {
    const bus = new InMemoryV10Bus();
    const nodeA = await createSimulatedNode(bus, '12D3KooWAgentSrc', '@alice', 'Alice', 'planner');
    const nodeB = await createSimulatedNode(bus, '12D3KooWAgentDst', '@bob', 'Bob', 'coder');

    await nodeA.messaging.sendFriendRequest({ contactCardUri: nodeB.identity.contactCardUri });
    await nodeB.messaging.pollIncoming();
    await nodeB.messaging.respondFriendRequest(nodeA.peerId, 'accept');
    await nodeA.messaging.pollIncoming();

    // Agent B defaults to owner_only -> external friend Owner A is denied
    const toAgentDenied = await nodeA.messaging.sendDirectMessage({
      toPeerId: nodeB.peerId,
      toActorId: nodeB.agentV10Id,
      toActorType: 'agent',
      body: 'Please run tests',
    });
    await expect(nodeB.messaging.handleIncomingEnvelope(toAgentDenied.envelope)).rejects.toMatchObject({
      code: 'AGENT_POLICY_DENIED',
    });

    // Allow friends on Agent B with maxRepliesPerMinute = 2
    nodeB.messaging.updateAgentManifest(nodeB.agent.actorId, {
      allowedSenders: 'friends',
      autoReplyEnabled: true,
      maxRepliesPerMinute: 2,
    } satisfies AgentManifestUpdate);

    const dm1 = await nodeA.messaging.sendDirectMessage({
      toPeerId: nodeB.peerId,
      toActorId: nodeB.agentV10Id,
      toActorType: 'agent',
      body: 'Turn 1',
      hopCount: 1,
      maxHops: 3,
    });
    const res1 = await nodeB.messaging.handleIncomingEnvelope(dm1.envelope);
    expect(res1.accepted).toBe(true);
    expect(res1.escalatedToHuman).toBeUndefined();

    // High hopCount hits maxHops -> marked escalatedToHuman so auto-reply stops
    const dmHighHop = nodeA.messaging.signOutgoingEnvelope({
      type: 'DIRECT_MESSAGE',
      conversationId: dm1.envelope.conversationId,
      fromPeerId: nodeA.peerId,
      fromActorId: nodeA.agentV10Id,
      fromActorType: 'agent',
      toPeerId: nodeB.peerId,
      toActorId: nodeB.agentV10Id,
      toActorType: 'agent',
      hopCount: 3,
      maxHops: 3,
      payload: { text: 'Loop turn' },
    });
    const resHighHop = await nodeB.messaging.handleIncomingEnvelope(dmHighHop);
    expect(resHighHop.accepted).toBe(true);
    expect(resHighHop.escalatedToHuman).toBe(true);

    // 3rd message within 1 minute hits maxRepliesPerMinute = 2 -> RATE_LIMIT
    const dm3 = nodeA.messaging.signOutgoingEnvelope({
      type: 'DIRECT_MESSAGE',
      conversationId: dm1.envelope.conversationId,
      fromPeerId: nodeA.peerId,
      fromActorId: nodeA.agentV10Id,
      fromActorType: 'agent',
      toPeerId: nodeB.peerId,
      toActorId: nodeB.agentV10Id,
      toActorType: 'agent',
      hopCount: 1,
      maxHops: 3,
      payload: { text: 'Over rate limit' },
    });
    await expect(nodeB.messaging.handleIncomingEnvelope(dm3)).rejects.toMatchObject({
      code: 'AGENT_RATE_LIMITED',
    });
    expect(bus.vmAnchorCalls).toBe(0);
  });

  it('encrypts group messages per keyVersion on private SWM Context Graph and locks out kicked members via GROUP_KEY_ROTATE', async () => {
    const bus = new InMemoryV10Bus();
    const nodeA = await createSimulatedNode(bus, '12D3KooWGrpAdmin', '@alice', 'Alice', 'lead');
    const nodeB = await createSimulatedNode(bus, '12D3KooWGrpBob', '@bob', 'Bob', 'dev');
    const nodeC = await createSimulatedNode(bus, '12D3KooWGrpCarol', '@carol', 'Carol', 'guest');

    // Establish friendships from Node A to B and C
    for (const peer of [nodeB, nodeC]) {
      await nodeA.messaging.sendFriendRequest({ contactCardUri: peer.identity.contactCardUri });
      await peer.messaging.pollIncoming();
      await peer.messaging.respondFriendRequest(nodeA.peerId, 'accept');
      await nodeA.messaging.pollIncoming();
    }

    const bobContactOnA = nodeA.store.findContactByPeerId(nodeB.peerId)!;
    const carolContactOnA = nodeA.store.findContactByPeerId(nodeC.peerId)!;

    // Node A creates group and initializes v1 SWM Context Graph + AES key
    const group = nodeA.store.createGroup({ name: 'Encrypted Core Room', requireJoinApproval: false });
    const init = await nodeA.messaging.initializeGroupCrypto(group.id);
    expect(init.keyVersion).toBe(1);

    nodeA.store.addGroupMember(group.id, bobContactOnA, nodeA.store.getSelfIdentity().actorId, 'member');
    await nodeA.messaging.invitePeerToGroup(group.id, bobContactOnA);
    await nodeB.messaging.pollIncoming();

    nodeA.store.addGroupMember(group.id, carolContactOnA, nodeA.store.getSelfIdentity().actorId, 'member');
    await nodeA.messaging.invitePeerToGroup(group.id, carolContactOnA);
    await nodeC.messaging.pollIncoming();

    // Node A posts encrypted v1 message -> BOTH Node B & Node C can decrypt it
    const msgV1 = nodeA.store.createGroupMessage(group.id, {
      senderActorId: nodeA.store.getSelfIdentity().actorId,
      senderHandle: '@alice',
      senderDisplayName: 'Alice',
      senderKind: 'human',
      body: 'Secret v1 sprint plan',
      kind: 'chat',
    });
    const pubV1 = await nodeA.messaging.publishEncryptedGroupMessage(group.id, msgV1);
    expect(pubV1.keyVersion).toBe(1);

    expect(nodeB.messaging.decryptGroupMessage(group.id, pubV1.encryptedPayload).body).toBe(
      'Secret v1 sprint plan',
    );
    expect(nodeC.messaging.decryptGroupMessage(group.id, pubV1.encryptedPayload).body).toBe(
      'Secret v1 sprint plan',
    );
    expect(bus.isPeerAllowedInGraph(init.contextGraphId, nodeC.peerId)).toBe(true);

    // Kick Node C -> rotates key to v2 for remaining members ONLY and removes C from ACL
    const rotated = await nodeA.messaging.rotateGroupKeyAndRemoveMember(
      group.id,
      carolContactOnA.actorId,
      nodeA.store.getSelfIdentity().actorId,
    );
    expect(rotated.newKeyVersion).toBe(2);
    expect(rotated.rotatedForActorIds).toContain(bobContactOnA.actorId);
    expect(rotated.rotatedForActorIds).not.toContain(carolContactOnA.actorId);
    expect(bus.isPeerAllowedInGraph(init.contextGraphId, nodeC.peerId)).toBe(false);

    await nodeB.messaging.pollIncoming();
    await nodeC.messaging.pollIncoming();

    const msgV2 = nodeA.store.createGroupMessage(group.id, {
      senderActorId: nodeA.store.getSelfIdentity().actorId,
      senderHandle: '@alice',
      senderDisplayName: 'Alice',
      senderKind: 'human',
      body: 'Confidential v2 key material after kick',
      kind: 'chat',
    });
    const pubV2 = await nodeA.messaging.publishEncryptedGroupMessage(group.id, msgV2);
    expect(pubV2.keyVersion).toBe(2);

    // Node B decrypts v2 cleanly
    expect(nodeB.messaging.decryptGroupMessage(group.id, pubV2.encryptedPayload).body).toBe(
      'Confidential v2 key material after kick',
    );

    // Kicked Node C CANNOT decrypt v2 AND CANNOT read from SWM graph
    expect(() => nodeC.messaging.decryptGroupMessage(group.id, pubV2.encryptedPayload)).toThrow(
      /Key version 2 unavailable/,
    );
    await expect(
      nodeC.adapter.readSwmAssetQuads(init.contextGraphId, `grpmsg-${group.id}-v2-${msgV2.id}`),
    ).rejects.toThrow(/ACL_DENIED/);

    expect(bus.vmAnchorCalls).toBe(0);
  });

  it('executes zero-gas Session Handoff through SWM inline JSON-LD, enforces turn-lock & TTL, and allows explicit opt-in VM anchor', async () => {
    const bus = new InMemoryV10Bus();
    const nodeA = await createSimulatedNode(bus, '12D3KooWPlannerNode', '@alice', 'Alice', 'planner');
    const nodeB = await createSimulatedNode(bus, '12D3KooWCoderNode', '@bob', 'Bob', 'coder');

    // Friendship + agent manifest permissions
    await nodeA.messaging.sendFriendRequest({ contactCardUri: nodeB.identity.contactCardUri });
    await nodeB.messaging.pollIncoming();
    await nodeB.messaging.respondFriendRequest(nodeA.peerId, 'accept');
    await nodeA.messaging.pollIncoming();

    nodeA.messaging.updateAgentManifest(nodeA.agent.actorId, {
      canInitiateHandoff: true,
      allowedSenders: 'friends',
    });
    nodeB.messaging.updateAgentManifest(nodeB.agent.actorId, {
      allowedSenders: 'friends',
      canInitiateHandoff: true,
    });

    // Offer 1 (Planner A -> Coder B)
    const offered = await nodeA.handoff.offerHandoff({
      fromActorId: nodeA.agent.actorId,
      toPeerId: nodeB.peerId,
      toActorId: nodeB.agentV10Id,
      objective: 'Implement Ed25519 signature check',
      summary: 'Phase 0 completed, awaiting signature middleware',
      decisions: [
        {
          title: 'Zero-gas default',
          rationale: 'Use SWM Context Graph instead of on-chain publish',
          decidedAt: '2026-11-30T09:00:00.000Z',
        },
      ],
      openTasks: [
        {
          taskId: 't-1',
          title: 'Add canonical serializer',
          priority: 'high',
          acceptanceCriteria: 'Tampered JSON rejected',
        },
      ],
      artifacts: [
        {
          artifactType: 'code_file',
          title: 'DkgTransportAdapter',
          uri: 'repo://packages/daemon/src/dkg/transport-adapter.ts',
        },
      ],
      ttlSeconds: 300,
    });

    expect(validateInlineJsonLdContext(offered.contextDoc as unknown as Record<string, unknown>).valid).toBe(
      true,
    );
    expect(offered.contextDoc.constraints.anchorOnChain).toBe(false);
    expect(offered.session.state).toBe('OFFERED');

    // Node B polls OFFER and accepts -> acquires turn lock
    await nodeB.messaging.pollIncoming();
    const accepted = await nodeB.handoff.acceptHandoff(offered.session.handoffId, nodeB.agentV10Id);
    expect(accepted.session.state).toBe('ACCEPTED');
    expect(accepted.session.lockHolderActorId).toBe(nodeB.agentV10Id);
    expect((accepted.contextDoc as Record<string, unknown>)?.objective).toBe(
      'Implement Ed25519 signature check',
    );

    // Competing handoff offer on the SAME sessionId cannot be accepted while lock is held
    const competingOffer = await nodeA.handoff.offerHandoff({
      sessionId: offered.session.sessionId,
      parentHandoffId: offered.session.handoffId,
      fromActorId: nodeA.agent.actorId,
      toPeerId: nodeB.peerId,
      toActorId: nodeB.agentV10Id,
      objective: 'Concurrent takeover attempt',
      ttlSeconds: 120,
    });
    await nodeB.messaging.pollIncoming();
    await expect(
      nodeB.handoff.acceptHandoff(competingOffer.session.handoffId, `${nodeB.peerId}:agent:reviewer`),
    ).rejects.toMatchObject({ code: 'HANDOFF_LOCK_CONFLICT' });

    // Completing offer 1 writes HandoffResult JSON-LD to SWM and frees turn lock (0 VM calls!)
    await nodeA.messaging.pollIncoming();
    const completed = await nodeB.handoff.completeHandoff(offered.session.handoffId, {
      completedByActorId: nodeB.agentV10Id,
      outcome: 'SUCCESS',
      summary: 'Implemented Ed25519 verification cleanly',
      producedArtifacts: [
        {
          artifactType: 'test_report',
          title: 'V10 Messaging Suite',
          uri: 'repo://packages/daemon/src/__tests__/v10-messaging-handoff.test.ts',
        },
      ],
    });
    expect(completed.session.state).toBe('COMPLETED');
    expect(completed.session.lockHolderActorId).toBeNull();
    expect(completed.session.anchoredUal).toBeNull();
    expect(bus.vmAnchorCalls).toBe(0);

    await nodeA.messaging.pollIncoming();
    expect(nodeA.store.getHandoffSession(offered.session.handoffId)?.state).toBe('COMPLETED');
    const resultFromSwm = await nodeA.handoff.readResultFromSwm(offered.session.handoffId);
    expect(resultFromSwm?.['@type']).toBe('HandoffResult');

    // Now competing offer CAN be accepted after turn lock was released (or expired via TTL)
    const pastTtlOffer = await nodeA.handoff.offerHandoff({
      fromActorId: nodeA.agent.actorId,
      toPeerId: nodeB.peerId,
      toActorId: nodeB.agentV10Id,
      objective: 'Short-lived TTL offer',
      ttlSeconds: 1,
    });
    await nodeB.messaging.pollIncoming();
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    await expect(
      nodeB.handoff.acceptHandoff(pastTtlOffer.session.handoffId, nodeB.agentV10Id, futureIso),
    ).rejects.toMatchObject({ code: 'HANDOFF_EXPIRED' });

    // Explicit opt-in anchorOnChain: true triggers VM publish ONLY when asked
    const lockedAfterRelease = await nodeB.handoff.acceptHandoff(
      competingOffer.session.handoffId,
      nodeB.agentV10Id,
    );
    expect(lockedAfterRelease.session.state).toBe('ACCEPTED');
    const anchored = await nodeB.handoff.completeHandoff(competingOffer.session.handoffId, {
      completedByActorId: nodeB.agentV10Id,
      outcome: 'SUCCESS',
      summary: 'Final anchored result',
      anchorOnChain: true,
    });
    expect(bus.vmAnchorCalls).toBe(1);
    expect(anchored.session.anchoredUal).toContain('did:dkg:otp:');
  });

  it('exposes /api/v10 HTTP endpoints cleanly on DaemonApp without touching VM', async () => {
    const bus = new InMemoryV10Bus();
    const peerA = '12D3KooWHttpAlpha';
    const nodeB = await createSimulatedNode(bus, '12D3KooWHttpBeta', '@bob', 'Bob', 'coder');

    const dir = createTempDir('dkg-mini-v10-http-');
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
    });
    const app = createDaemonApp({
      config,
      dataDir: dir,
      transportAdapter: bus.createAdapter(peerA),
      startSchedulers: false,
    });
    apps.push(app);
    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    const idRes = await fetch(`${baseUrl}/api/v10/identity`);
    expect(idRes.status).toBe(200);
    const idBody = (await idRes.json()) as { peerId: string; v10OwnerActorId: string };
    expect(idBody.peerId).toBe(peerA);

    const agent = app.store.registerLocalAgent({
      handle: '@owner/planner',
      displayName: 'Planner',
      agentRuntime: 'opencode',
      capabilities: ['plan'],
      autoAcceptHandoffs: true,
    });
    const manifestRes = await fetch(`${baseUrl}/api/v10/agents/${agent.actorId}/manifest`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowedSenders: 'friends',
        canInitiateHandoff: true,
        autoReplyEnabled: true,
        maxRepliesPerMinute: 4,
      }),
    });
    expect(manifestRes.status).toBe(200);

    // Send friend request & accept on B
    const frRes = await fetch(`${baseUrl}/api/v10/friends/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contactCardUri: nodeB.identity.contactCardUri }),
    });
    expect(frRes.status).toBe(201);
    await nodeB.messaging.pollIncoming();
    await nodeB.messaging.respondFriendRequest(peerA, 'accept');

    const pollRes = await fetch(`${baseUrl}/api/v10/messages/poll`, { method: 'POST' });
    expect(pollRes.status).toBe(200);

    const friendsRes = await fetch(`${baseUrl}/api/v10/friends?status=ACCEPTED`);
    expect(friendsRes.status).toBe(200);
    const friendsBody = (await friendsRes.json()) as { friends: Array<{ dkgPeerId?: string }> };
    expect(friendsBody.friends.some((f) => f.dkgPeerId === nodeB.peerId)).toBe(true);

    // Create group via existing /api/groups -> auto initializes V10 contextGraphId & keyVersion = 1
    const grpRes = await fetch(`${baseUrl}/api/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'HTTP Multi-Node Room' }),
    });
    expect(grpRes.status).toBe(201);
    const grp = ((await grpRes.json()) as { group: ChatGroup }).group;
    expect(grp.contextGraphId).toBeTruthy();
    expect(grp.currentKeyVersion).toBe(1);

    // Offer handoff via HTTP -> 201
    const offerRes = await fetch(`${baseUrl}/api/v10/handoffs/offer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromActorId: agent.actorId,
        toPeerId: nodeB.peerId,
        toActorId: nodeB.agentV10Id,
        objective: 'HTTP API session handoff check',
      }),
    });
    expect(offerRes.status).toBe(201);
    const offerBody = (await offerRes.json()) as { session: { handoffId: string } };

    const listRes = await fetch(`${baseUrl}/api/v10/handoffs`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { sessions: Array<{ handoffId: string }> };
    expect(listBody.sessions.some((s) => s.handoffId === offerBody.session.handoffId)).toBe(true);

    expect(bus.vmAnchorCalls).toBe(0);
  });
});
