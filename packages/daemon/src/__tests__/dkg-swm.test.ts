import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateActorId, type DaemonWsEvent, type WorkspaceItem } from '@dkg-mini/shared';
import { SwmWirePacketSchema, decryptSwmPayload, encryptSwmPayload } from '@dkg-mini/shared/crypto';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { DkgBridge, mapModeToSubGraph } from '../dkg/client.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-dkg-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('OriginTrail DKG V10 Bridge (WM / SWM / VM / Offline Queue)', () => {
  it('routes workspace modes to expected SWM subgraphs and encrypts payloads with AES-256-GCM', () => {
    expect(mapModeToSubGraph('message')).toBe('chat');
    expect(mapModeToSubGraph('plan')).toBe('tasks');
    expect(mapModeToSubGraph('handoff')).toBe('tasks');
    expect(mapModeToSubGraph('note')).toBe('decisions');
    expect(mapModeToSubGraph('sticky')).toBe('decisions');
    expect(mapModeToSubGraph('reminder')).toBe('decisions');

    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const config = loadConfig({
        DKG_MINI_DATA_DIR: dir,
        TEAM_SWM_PASSPHRASE: 'secret-team-passphrase-2026',
      });
      const bridge = new DkgBridge({ store, config, broadcast: () => {} });

      const item = store.createItem({
        mode: 'message',
        title: 'Confidential Team Note',
        body: 'Top secret API rollout coordinates',
        recipient: { kind: 'team', handle: '@team' },
        visibility: 'team_swm',
      });

      const packet = bridge.createEncryptedSwmPacket(item);
      expect(packet.subGraph).toBe('chat');
      expect(packet.encrypted.alg).toBe('aes-256-gcm');
      expect(packet.encrypted.ciphertext).not.toContain('Confidential');
      expect(packet.encrypted.ciphertext).not.toContain('rollout');

      const decrypted = JSON.parse(
        decryptSwmPayload(packet.encrypted, config.teamSwmPassphrase),
      ) as WorkspaceItem;
      expect(decrypted.title).toBe('Confidential Team Note');
      expect(decrypted.body).toBe('Top secret API rollout coordinates');
    } finally {
      store.close();
    }
  });

  it('queues WM & SWM publishes when DKG V10 is offline and flushes them when node recovers', async () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const config = loadConfig({
        DKG_MINI_DATA_DIR: dir,
        TEAM_SWM_PASSPHRASE: 'secret-team-passphrase-2026',
      });

      let online = false;
      const publishedPayloads: Array<Record<string, unknown>> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (!online) {
          throw new Error('connect ECONNREFUSED 127.0.0.1:9200');
        }
        if (url.endsWith('/api/health')) {
          return new Response(JSON.stringify({ ok: true, peerId: '12D3KooWTestPeer' }), {
            status: 200,
          });
        }
        if (url.endsWith('/api/knowledge-assets')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          publishedPayloads.push(parsed);
          return new Response(JSON.stringify({ ok: true }), { status: 201 });
        }
        if (url.endsWith('/api/query')) {
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      };

      const bridge = new DkgBridge({
        store,
        config,
        broadcast: () => {},
        fetchFn: mockFetch,
      });

      const item = store.createItem({
        mode: 'plan',
        title: 'Offline Queue Plan',
        body: 'Verify retry queue',
        visibility: 'team_swm',
      });

      await bridge.publishItem(item);
      expect(store.countSyncQueue()).toBe(2); // wm_publish + swm_publish
      expect(store.getItemById(item.id)?.swmSynced).toBe(false);

      // Now DKG node comes online
      online = true;
      const summary = await bridge.syncNow();
      expect(summary.status.connected).toBe(true);
      expect(summary.status.peerId).toBe('12D3KooWTestPeer');
      expect(summary.flushed).toBe(2);
      expect(store.countSyncQueue()).toBe(0);
      expect(store.getItemById(item.id)?.swmSynced).toBe(true);
      expect(publishedPayloads).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it('polls SWM packets, persists decrypted items to SQLite, auto-accepts trusted handoffs, and anchors VM', async () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const config = loadConfig({
        DKG_MINI_DATA_DIR: dir,
        TEAM_SWM_PASSPHRASE: 'secret-team-passphrase-2026',
      });

      const trustedSender = store.addContact({
        kind: 'human',
        handle: '@marko',
        displayName: 'Marko',
        capabilities: ['handoff'],
        trustLevel: 'trusted',
        autoAcceptHandoffs: true,
      });

      const localAgent = store.listLocalAgents()[0];
      const remoteItem: WorkspaceItem = {
        id: 'item_remote_handoff_1',
        mode: 'handoff',
        title: 'Run security audit',
        body: 'Inspect daemon routes',
        senderId: trustedSender.actorId,
        senderHandle: trustedSender.handle,
        senderKind: 'human',
        recipient: {
          kind: 'agent',
          actorId: localAgent.actorId,
          handle: localAgent.handle,
        },
        targetAgent: 'opencode',
        handoff: {
          taskId: 'task_remote_1',
          sourceActorId: trustedSender.actorId,
          sourceHandle: trustedSender.handle,
          targetActorId: localAgent.actorId,
          targetHandle: localAgent.handle,
          targetAgentRuntime: 'opencode',
          instructions: 'Inspect daemon routes',
          contextNotes: [],
          maxSteps: 10,
          stepTimeoutMs: 30_000,
          requireApproval: false,
        },
        status: 'active',
        visibility: 'team_swm',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const packet = SwmWirePacketSchema.parse({
        packetId: 'swm_pkt_remote_1',
        mode: 'handoff',
        subGraph: 'tasks',
        senderId: trustedSender.actorId,
        senderHandle: trustedSender.handle,
        senderKind: 'human',
        recipientId: localAgent.actorId,
        recipientHandle: localAgent.handle,
        recipientKind: 'agent',
        timestamp: remoteItem.updatedAt,
        encrypted: encryptSwmPayload(JSON.stringify(remoteItem), config.teamSwmPassphrase),
      });

      const autoAccepted: WorkspaceItem[] = [];
      const events: DaemonWsEvent[] = [];

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith('/api/health')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith('/api/query')) {
          return new Response(JSON.stringify({ results: [packet] }), { status: 200 });
        }
        if (url.endsWith('/api/knowledge-assets')) {
          return new Response(JSON.stringify({ ok: true }), { status: 201 });
        }
        if (url.includes('/vm/publish-async')) {
          return new Response(
            JSON.stringify({
              jobId: 'job_vm_123',
              ual: 'did:dkg:otp:20430/0xabc/42',
            }),
            { status: 202 },
          );
        }
        return new Response('not found', { status: 404 });
      };

      const bridge = new DkgBridge({
        store,
        config,
        broadcast: (e) => events.push(e),
        fetchFn: mockFetch,
        onAutoAcceptHandoff: (item) => autoAccepted.push(item),
      });

      const pulled = await bridge.pollSwm();
      expect(pulled).toBe(1);
      expect(store.getItemById(remoteItem.id)?.title).toBe('Run security audit');
      expect(autoAccepted.map((i) => i.id)).toEqual([remoteItem.id]);
      expect(events.some((e) => e.type === 'inbox_delivery')).toBe(true);

      // Re-polling same packetId should deduplicate
      expect(await bridge.pollSwm()).toBe(0);

      // Anchor item to VM
      const anchored = await bridge.anchorToVm(remoteItem.id);
      expect(anchored.ual).toBe('did:dkg:otp:20430/0xabc/42');
      expect(store.getItemById(remoteItem.id)?.dkgUal).toBe('did:dkg:otp:20430/0xabc/42');
      expect(store.getItemById(remoteItem.id)?.visibility).toBe('verifiable_vm');
    } finally {
      store.close();
    }
  });

  it('publishes handoff status back to requester over SWM and requester ingests status update without self-echo', async () => {
    const dirExecutor = createTempDir();
    const dirRequester = createTempDir();
    const storeExecutor = new DaemonStore(dirExecutor);
    const storeRequester = new DaemonStore(dirRequester);
    try {
      const passphrase = 'secret-team-passphrase-2026';
      const configExecutor = loadConfig({
        DKG_MINI_DATA_DIR: dirExecutor,
        TEAM_SWM_PASSPHRASE: passphrase,
      });
      const configRequester = loadConfig({
        DKG_MINI_DATA_DIR: dirRequester,
        TEAM_SWM_PASSPHRASE: passphrase,
      });

      const requesterSelf = storeRequester.updateSelfIdentity({
        handle: '@marko',
        displayName: 'Marko',
      });
      storeExecutor.updateSelfIdentity({
        handle: '@ana',
        displayName: 'Ana',
      });
      const executorAgent = storeExecutor.registerLocalAgent({
        handle: '@ana/opencode',
        displayName: 'Ana OpenCode',
        agentRuntime: 'opencode',
        capabilities: ['code'],
        autoAcceptHandoffs: true,
      });

      // Mutual contacts
      storeExecutor.addContact({
        kind: 'human',
        handle: requesterSelf.handle,
        displayName: requesterSelf.displayName,
        capabilities: [],
        trustLevel: 'trusted',
        autoAcceptHandoffs: true,
      });
      storeRequester.addContact({
        kind: 'agent',
        handle: executorAgent.handle,
        displayName: executorAgent.displayName,
        agentRuntime: 'opencode',
        capabilities: ['code'],
        trustLevel: 'trusted',
        autoAcceptHandoffs: false,
      });

      // Requester creates handoff addressed to executorAgent
      const originalItem = storeRequester.createItem({
        mode: 'handoff',
        title: 'Run CI checks',
        body: 'Execute vitest suite',
        recipient: {
          kind: 'agent',
          actorId: executorAgent.actorId,
          handle: executorAgent.handle,
        },
        targetAgent: 'opencode',
        visibility: 'team_swm',
      });

      // Executor already persisted incoming item
      const execPersisted = storeExecutor.upsertExternalItem({
        ...originalItem,
        swmSynced: true,
      }).item;

      const publishedPackets: unknown[] = [];
      const executorBridge = new DkgBridge({
        store: storeExecutor,
        config: configExecutor,
        broadcast: () => {},
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url.endsWith('/api/knowledge-assets')) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { content: unknown };
            publishedPackets.push(body.content);
            return new Response(JSON.stringify({ ok: true }), { status: 201 });
          }
          if (url.endsWith('/api/query')) {
            return new Response(JSON.stringify({ results: publishedPackets }), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      });

      const run = storeExecutor.createHandoffRun({
        itemId: execPersisted.id,
        taskId: execPersisted.handoff!.taskId,
        targetActorId: executorAgent.actorId,
        targetHandle: executorAgent.handle,
        status: 'completed',
        maxSteps: 10,
      });

      const ok = await executorBridge.publishHandoffStatusToSwm(run, execPersisted);
      expect(ok).toBe(true);
      expect(publishedPackets).toHaveLength(1);

      const statusPacket = SwmWirePacketSchema.parse(publishedPackets[0]);
      expect(statusPacket.senderId).toBe(executorAgent.actorId);
      expect(statusPacket.senderHandle).toBe(executorAgent.handle);
      expect(statusPacket.recipientId).toBe(requesterSelf.actorId);
      expect(statusPacket.recipientHandle).toBe(requesterSelf.handle);

      // Executor polling its own SWM output must ignore/not re-ingest it
      expect(await executorBridge.pollSwm()).toBe(0);

      // Requester polling SWM ingests status update and marks original item done
      const requesterEvents: DaemonWsEvent[] = [];
      const requesterBridge = new DkgBridge({
        store: storeRequester,
        config: configRequester,
        broadcast: (ev) => requesterEvents.push(ev),
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/api/query')) {
            return new Response(JSON.stringify({ results: publishedPackets }), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      });

      const pulled = await requesterBridge.pollSwm();
      expect(pulled).toBe(1);
      const updatedOriginal = storeRequester.getItemById(originalItem.id);
      expect(updatedOriginal?.status).toBe('done');
      expect(updatedOriginal?.recipient?.handle).toBe(executorAgent.handle);
      expect(requesterEvents.some((e) => e.type === 'item_updated' && e.item.status === 'done')).toBe(
        true,
      );
    } finally {
      storeExecutor.close();
      storeRequester.close();
    }
  });
});
