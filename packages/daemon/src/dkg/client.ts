import crypto from 'node:crypto';
import {
  DkgStatusSchema,
  WorkspaceItemSchema,
  type ActorIdentity,
  type DaemonWsEvent,
  type DkgStatus,
  type HandoffRun,
  type ServiceHealthState,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import {
  SwmWirePacketSchema,
  decryptSwmPayload,
  encryptSwmPayload,
  type SwmSubGraph,
  type SwmWirePacket,
} from '@dkg-mini/shared/crypto';
import type { FetchLike } from '../ai/parser.js';
import type { DaemonConfig } from '../config.js';
import type { DaemonStore } from '../db.js';
import type { SwmAntiSpamGuard } from '../security/antispam.js';
import { BlackboxGuard, maxFindingSeverity } from '../security/blackbox.js';

export function mapModeToSubGraph(mode: WorkspaceMode): SwmSubGraph {
  switch (mode) {
    case 'message':
      return 'chat';
    case 'plan':
    case 'handoff':
      return 'tasks';
    case 'note':
    case 'sticky':
    case 'reminder':
      return 'decisions';
  }
}

export function buildWorkspaceItemJsonLd(item: WorkspaceItem): Record<string, unknown> {
  const isAction = item.mode === 'plan' || item.mode === 'handoff' || item.mode === 'message';
  return {
    '@context': 'https://schema.org/',
    '@type': isAction ? 'Action' : 'NoteDigitalDocument',
    '@id': `urn:dkg-mini:item:${item.id}`,
    identifier: item.id,
    name: item.title,
    text: item.body,
    dateCreated: item.createdAt,
    dateModified: item.updatedAt,
    ...(item.dueAt ? { scheduledTime: item.dueAt } : {}),
    author: {
      '@type': item.senderKind === 'agent' ? 'SoftwareApplication' : 'Person',
      identifier: item.senderId,
      alternateName: item.senderHandle,
    },
    ...(item.recipient
      ? {
          recipient: {
            '@type': item.recipient.kind === 'agent' ? 'SoftwareApplication' : 'Person',
            identifier: item.recipient.actorId ?? item.recipient.handle,
            alternateName: item.recipient.handle,
          },
        }
      : {}),
    additionalType: `dkg-mini:${item.mode}`,
    actionStatus: item.status,
  };
}

export interface DkgBridgeOptions {
  store: DaemonStore;
  config: DaemonConfig;
  broadcast: (event: DaemonWsEvent) => void;
  guard?: BlackboxGuard;
  antiSpam?: SwmAntiSpamGuard;
  fetchFn?: FetchLike;
  onAutoAcceptHandoff?: (item: WorkspaceItem) => void;
  passphraseResolver?: () => string;
}

export interface DkgSyncSummary {
  status: DkgStatus;
  flushed: number;
  pulled: number;
}

export class DkgBridge {
  private readonly store: DaemonStore;
  private readonly config: DaemonConfig;
  private readonly broadcast: (event: DaemonWsEvent) => void;
  private readonly guard: BlackboxGuard;
  private readonly antiSpam?: SwmAntiSpamGuard;
  private readonly fetchFn: FetchLike;
  private readonly onAutoAcceptHandoff?: (item: WorkspaceItem) => void;
  private readonly passphraseResolver?: () => string;
  private pollTimer: NodeJS.Timeout | undefined;
  private lastStatus: DkgStatus;
  private discoveredApiUrl: string | undefined;

  constructor(options: DkgBridgeOptions) {
    this.store = options.store;
    this.config = options.config;
    this.broadcast = options.broadcast;
    this.guard = options.guard ?? new BlackboxGuard();
    this.antiSpam = options.antiSpam;
    this.fetchFn = options.fetchFn ?? fetch;
    this.onAutoAcceptHandoff = options.onAutoAcceptHandoff;
    this.passphraseResolver = options.passphraseResolver;
    this.lastStatus = DkgStatusSchema.parse({
      connected: false,
      url: this.getApiUrl(),
      contextGraphId: this.getContextGraphId(),
      queuedSyncCount: this.store.countSyncQueue(),
      checkedAt: new Date().toISOString(),
    });
  }

  public startPolling(intervalMs = this.config.dkgPollMs): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.syncNow().catch(() => {});
    }, intervalMs);
    this.pollTimer.unref();
    void this.syncNow().catch(() => {});
  }

  public stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  public getCachedStatus(): DkgStatus {
    return {
      ...this.lastStatus,
      url: this.getApiUrl(),
      contextGraphId: this.getContextGraphId(),
      queuedSyncCount: this.store.countSyncQueue(),
    };
  }

  public async checkStatus(): Promise<DkgStatus> {
    const url = this.getApiUrl();
    const contextGraphId = this.getContextGraphId();
    const checkedAt = new Date().toISOString();

    let connected = false;
    let peerId: string | undefined;
    let lastError: string | undefined;

    for (const probePath of ['/api/health', '/api/info', '/info', '/health']) {
      try {
        const res = await this.request(probePath, { method: 'GET' }, 2_500);
        if (res.ok) {
          connected = true;
          try {
            const data = (await res.json()) as Record<string, unknown>;
            if (typeof data.peerId === 'string') peerId = data.peerId;
            else if (typeof data.peer_id === 'string') peerId = data.peer_id;
          } catch {
            // Health response may not be JSON
          }
          break;
        }
        lastError = `DKG node responded with HTTP ${res.status}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    const next = DkgStatusSchema.parse({
      connected,
      url,
      ...(peerId ? { peerId } : {}),
      contextGraphId,
      queuedSyncCount: this.store.countSyncQueue(),
      ...(connected ? {} : { lastError: lastError ?? 'DKG node unreachable' }),
      checkedAt,
    });

    const changed =
      next.connected !== this.lastStatus.connected ||
      next.queuedSyncCount !== this.lastStatus.queuedSyncCount;
    this.lastStatus = next;

    if (changed) {
      this.broadcast({ type: 'dkg_status', status: next });
    }
    return next;
  }

  public async repair(): Promise<{
    repaired: boolean;
    status: DkgStatus;
    state: ServiceHealthState;
    summary: string;
    detail?: string;
    actions: string[];
  }> {
    const actions: string[] = [];
    let status = await this.checkStatus();

    if (!status.connected) {
      const currentUrl = this.getApiUrl();
      const isLocal = /(?:127\.0\.0\.1|localhost)/i.test(currentUrl);
      if (isLocal) {
        for (const port of [9200, 8900, 9201]) {
          let candidateUrl: string;
          try {
            const parsed = new URL(currentUrl);
            parsed.port = String(port);
            candidateUrl = parsed.toString().replace(/\/+$/, '');
          } catch {
            continue;
          }
          if (candidateUrl === currentUrl) continue;
          try {
            const res = await this.requestUrl(
              candidateUrl,
              '/api/health',
              { method: 'GET' },
              2_500,
            );
            if (res.ok) {
              this.discoveredApiUrl = candidateUrl;
              const storeWithSetter = this.store as unknown as {
                setSetting?: (key: string, value: string) => void;
              };
              storeWithSetter.setSetting?.('dkgApiUrl', candidateUrl);
              actions.push(`rediscovered-port-${port}`);
              break;
            }
          } catch {
            // try next port
          }
        }
        status = await this.checkStatus();
      }
    }

    if (status.connected) {
      const flushed = await this.flushSyncQueue().catch(() => 0);
      if (flushed > 0) actions.push(`flushed-${flushed}`);
      return {
        repaired: true,
        status,
        state: 'running',
        summary: 'DKG node reachable',
        actions,
      };
    }

    const queued = this.store.countSyncQueue();
    if (queued > 0) {
      return {
        repaired: false,
        status,
        state: 'degraded',
        summary: 'DKG node unreachable · Local offline queue active',
        detail: `${queued} item(s) queued for sync`,
        actions,
      };
    }

    return {
      repaired: false,
      status,
      state: 'offline',
      summary: 'DKG node unreachable',
      ...(status.lastError ? { detail: status.lastError } : {}),
      actions,
    };
  }

  public async publishItem(item: WorkspaceItem): Promise<void> {
    const settings = this.store.getRuntimeSettings(this.config);
    if (!settings.autoSyncDkg && item.visibility === 'private') {
      return;
    }

    // Always mirror to local WM when DKG autoSync is enabled or item is shared
    if (settings.autoSyncDkg || item.visibility !== 'private') {
      await this.publishToWm(item);
    }

    if (item.visibility === 'team_swm' || item.visibility === 'verifiable_vm') {
      await this.publishToSwm(item);
    }
  }

  public async publishToWm(item: WorkspaceItem): Promise<boolean> {
    const payload = {
      name: `dkg-mini-${item.id}`,
      contextGraphId: this.getContextGraphId(),
      visibility: 'wm',
      content: buildWorkspaceItemJsonLd(item),
    };

    try {
      await this.sendKnowledgeAsset(payload);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.enqueueSync('wm_publish', payload, item.id);
      this.updateStatusError(msg);
      return false;
    }
  }

  private getTeamSwmPassphrase(): string {
    const resolved = this.passphraseResolver?.().trim();
    return resolved || this.config.teamSwmPassphrase;
  }

  public createEncryptedSwmPacket(item: WorkspaceItem): SwmWirePacket {
    const subGraph = mapModeToSubGraph(item.mode);
    const encrypted = encryptSwmPayload(JSON.stringify(item), this.getTeamSwmPassphrase());
    const self = this.store.getSelfIdentity();
    const isLocalOrigin = this.store.isSelfOrOwnedActor(item.senderId);
    const packetSender = isLocalOrigin
      ? { senderId: item.senderId, senderHandle: item.senderHandle, senderKind: item.senderKind }
      : { senderId: self.actorId, senderHandle: self.handle, senderKind: self.kind };
    const allRecipients = [
      ...(item.recipient ? [item.recipient] : []),
      ...(item.recipients ?? []),
    ];
    const primaryRecipient = allRecipients[0];
    const recipientIdSet = new Set<string>();
    const recipientHandlesByKey = new Map<string, string>();
    for (const recipient of allRecipients) {
      if (recipient.actorId) {
        recipientIdSet.add(recipient.actorId);
      }
      if (recipient.handle) {
        const handleKey = recipient.handle.toLowerCase();
        if (!recipientHandlesByKey.has(handleKey)) {
          recipientHandlesByKey.set(handleKey, recipient.handle);
        }
      }
    }
    const recipientIds = Array.from(recipientIdSet);
    const recipientHandles = Array.from(recipientHandlesByKey.values());

    return SwmWirePacketSchema.parse({
      packetId: `swm_${item.id}_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
      mode: item.mode,
      subGraph,
      ...packetSender,
      recipientId: primaryRecipient?.actorId,
      recipientHandle: primaryRecipient?.handle,
      recipientKind: primaryRecipient?.kind,
      ...(recipientIds.length > 0 ? { recipientIds } : {}),
      ...(recipientHandles.length > 0 ? { recipientHandles } : {}),
      timestamp: item.updatedAt,
      encrypted,
    });
  }

  public async publishToSwm(item: WorkspaceItem): Promise<boolean> {
    const packet = this.createEncryptedSwmPacket(item);
    const payload = {
      name: packet.packetId,
      contextGraphId: this.getContextGraphId(),
      subGraph: packet.subGraph,
      visibility: 'swm',
      content: packet,
    };

    try {
      await this.sendKnowledgeAsset(payload);
      this.store.setItemSwmSynced(item.id, true);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.enqueueSync('swm_publish', payload, item.id);
      this.updateStatusError(msg);
      return false;
    }
  }

  public async publishHandoffStatusToSwm(run: HandoffRun, item: WorkspaceItem): Promise<boolean> {
    if (item.visibility === 'private') return false;
    const candidate = this.store.findActorByHandleOrId(run.targetActorId ?? run.targetHandle);
    const localExecutor =
      candidate && candidate.trustLevel === 'self' ? candidate : this.store.getSelfIdentity();

    const statusItem: WorkspaceItem = {
      ...item,
      senderId: localExecutor.actorId,
      senderHandle: localExecutor.handle,
      senderKind: localExecutor.kind,
      recipient: {
        kind: item.senderKind,
        actorId: item.senderId,
        handle: item.senderHandle,
      },
      status:
        run.status === 'completed'
          ? 'done'
          : run.status === 'failed' || run.status === 'circuit_broken' || run.status === 'rejected'
            ? 'failed'
            : run.status === 'running'
              ? 'running'
              : 'accepted',
      updatedAt: run.updatedAt,
    };
    const packet = this.createEncryptedSwmPacket(statusItem);
    this.store.markSeenSwmPacket(packet.packetId);

    const payload = {
      name: `status_${run.runId}_${run.status}_${Date.now()}`,
      contextGraphId: this.getContextGraphId(),
      subGraph: 'tasks' as SwmSubGraph,
      visibility: 'swm',
      content: packet,
    };

    try {
      await this.sendKnowledgeAsset(payload);
      return true;
    } catch {
      this.store.enqueueSync('swm_status', payload, item.id);
      return false;
    }
  }

  public async pollSwm(): Promise<number> {
    const contextGraphId = this.getContextGraphId();
    const res = await this.request(
      '/api/query',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contextGraphId,
          subGraphs: ['chat', 'tasks', 'decisions'],
          limit: 50,
        }),
      },
      6_000,
    );

    if (!res.ok) {
      throw new Error(`DKG /api/query failed with HTTP ${res.status}`);
    }

    const body = (await res.json()) as unknown;
    const rawEntries = this.extractQueryResults(body);
    let importedCount = 0;

    for (const raw of rawEntries) {
      const candidate =
        raw && typeof raw === 'object' && 'content' in raw
          ? (raw as Record<string, unknown>).content
          : raw;
      const parsedPacket = SwmWirePacketSchema.safeParse(candidate);
      if (!parsedPacket.success) continue;

      const packet = parsedPacket.data;
      if (this.store.hasSeenSwmPacket(packet.packetId)) continue;

      // Ignore packets originating from our own local actors
      if (this.store.isSelfOrOwnedActor(packet.senderId)) {
        this.store.markSeenSwmPacket(packet.packetId);
        continue;
      }

      const packetSenderActor =
        this.store.findActorByHandleOrId(packet.senderId) ??
        this.store.findActorByHandleOrId(packet.senderHandle);
      if (packetSenderActor?.blocked) {
        this.store.markSeenSwmPacket(packet.packetId);
        continue;
      }

      if (!this.isAddressedToLocalWorkspace(packet)) {
        continue;
      }

      let decryptedItem: WorkspaceItem;
      try {
        const jsonStr = decryptSwmPayload(packet.encrypted, this.getTeamSwmPassphrase());
        decryptedItem = WorkspaceItemSchema.parse(JSON.parse(jsonStr));
      } catch {
        // Cannot decrypt (wrong team passphrase or malformed); skip without crashing loop
        continue;
      }

      const isNewInboundItem = !this.store.getItemById(decryptedItem.id);
      if (isNewInboundItem && this.antiSpam) {
        const inboundCheck = this.antiSpam.checkInbound({
          senderId: packet.senderId || decryptedItem.senderId,
          mode: decryptedItem.mode,
          title: decryptedItem.title,
          body: decryptedItem.body,
        });
        if (!inboundCheck.allowed) {
          this.store.markSeenSwmPacket(packet.packetId);
          const event = this.store.appendSecurityEvent({
            source: 'swm_inbound',
            sourceId: decryptedItem.id,
            actorHandle: decryptedItem.senderHandle || packet.senderHandle,
            action: 'block',
            severity: 'medium',
            riskScore: 65,
            summary: inboundCheck.reason ?? 'Anti-spam: inbound SWM packet blocked',
            findings: [],
            engineUsed: 'local',
          });
          this.broadcast({ type: 'security_event', event });
          continue;
        }
      }

      const persisted = this.store.upsertExternalItem({
        ...decryptedItem,
        swmSynced: true,
      });
      this.store.markSeenSwmPacket(packet.packetId);
      importedCount += 1;

      const senderActor =
        this.store.findActorByHandleOrId(persisted.item.senderId) ??
        this.store.findActorByHandleOrId(persisted.item.senderHandle);
      const inboundText = [
        persisted.item.title,
        persisted.item.body,
        persisted.item.handoff?.instructions,
        ...(persisted.item.handoff?.contextNotes ?? []),
        ...(persisted.item.attachments ?? []).map((a) => a.extractedText ?? ''),
      ]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join('\n');

      const guardMode = this.store.getRuntimeSettings(this.config).guardMode;
      const scan = this.guard.scanSync({
        text: inboundText,
        source: 'swm_inbound',
        mode: guardMode,
        trustLevel: senderActor?.trustLevel ?? 'external',
      });

      if (scan.findings.length > 0) {
        const event = this.store.appendSecurityEvent({
          source: 'swm_inbound',
          sourceId: persisted.item.id,
          actorHandle: persisted.item.senderHandle,
          action: scan.action,
          severity: maxFindingSeverity(scan.findings),
          riskScore: scan.riskScore,
          summary: scan.findings.map((f) => f.message).slice(0, 3).join('; '),
          findings: scan.findings,
          engineUsed: scan.engineUsed,
        });
        this.broadcast({ type: 'security_event', event });
      }

      this.broadcast({
        type: persisted.created ? 'item_created' : 'item_updated',
        item: persisted.item,
      });

      const recipientHandle =
        packet.recipientHandle ??
        persisted.item.recipient?.handle ??
        this.store.getSelfIdentity().handle;
      this.broadcast({
        type: 'inbox_delivery',
        recipientHandle,
        item: persisted.item,
      });

      if (
        persisted.created &&
        (persisted.item.mode === 'message' || persisted.item.mode === 'handoff')
      ) {
        this.broadcast({
          type: 'peek_notification',
          id: `peek_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
          mode: persisted.item.mode,
          title: persisted.item.title,
          body:
            persisted.item.body ||
            `Incoming ${persisted.item.mode} from ${persisted.item.senderHandle}`,
          itemId: persisted.item.id,
          actionLabel: persisted.item.mode === 'handoff' ? 'Inspect' : 'Open',
          timestamp: new Date().toISOString(),
        });
      }

      const guardBlockedAutoAccept = scan.action === 'block' || scan.action === 'quarantine';
      if (persisted.created && persisted.item.mode === 'handoff' && !guardBlockedAutoAccept) {
        this.maybeAutoAcceptHandoff(persisted.item);
      }
    }

    return importedCount;
  }

  public async anchorToVm(
    itemId: string,
  ): Promise<{ item: WorkspaceItem; ual: string; jobId?: string }> {
    const item = this.store.getItemById(itemId);
    if (!item) {
      throw new Error(`Item ${itemId} not found`);
    }

    const assetName = `dkg-mini-${item.id}`;
    // Ensure asset exists in WM first before anchoring to VM
    try {
      await this.sendKnowledgeAsset({
        name: assetName,
        contextGraphId: this.getContextGraphId(),
        visibility: 'wm',
        content: buildWorkspaceItemJsonLd(item),
      });
    } catch {
      // Proceed to VM publish endpoint in case asset already exists or node handles directly
    }

    const res = await this.request(
      `/api/knowledge-assets/${encodeURIComponent(assetName)}/vm/publish-async`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contextGraphId: this.getContextGraphId(),
          content: buildWorkspaceItemJsonLd(item),
        }),
      },
      10_000,
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`DKG VM anchor failed (HTTP ${res.status}): ${errText || 'unavailable'}`);
    }

    const data = (await res.json()) as Record<string, unknown>;
    const jobId = typeof data.jobId === 'string' ? data.jobId : undefined;
    const ual =
      (typeof data.ual === 'string' && data.ual) ||
      (typeof data.UAL === 'string' && data.UAL) ||
      (typeof data.assertionId === 'string' && data.assertionId) ||
      `did:dkg:v10:${this.getContextGraphId()}:${assetName}`;

    const updated = this.store.setItemDkgUal(item.id, ual, 'verifiable_vm')!;
    this.broadcast({ type: 'item_updated', item: updated });
    this.broadcast({ type: 'bot_mood', mood: 'happy', reason: `Anchored ${ual}` });

    return { item: updated, ual, ...(jobId ? { jobId } : {}) };
  }

  public async flushSyncQueue(): Promise<number> {
    const entries = this.store.listSyncQueue(50);
    let flushed = 0;

    for (const entry of entries) {
      try {
        const payload = JSON.parse(entry.payloadJson) as Record<string, unknown>;
        await this.sendKnowledgeAsset(payload);
        this.store.deleteSyncQueueEntry(entry.id);
        if (entry.opType === 'swm_publish' && entry.itemId) {
          this.store.setItemSwmSynced(entry.itemId, true);
        }
        flushed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.markSyncQueueAttempt(entry.id, msg);
        // Stop flushing further queued items if node is offline
        break;
      }
    }

    return flushed;
  }

  public async syncNow(): Promise<DkgSyncSummary> {
    const statusBefore = await this.checkStatus();
    if (!statusBefore.connected) {
      return { status: statusBefore, flushed: 0, pulled: 0 };
    }

    const flushed = await this.flushSyncQueue();
    let pulled = 0;
    try {
      pulled = await this.pollSwm();
    } catch (err) {
      this.updateStatusError(err instanceof Error ? err.message : String(err));
    }

    const status = await this.checkStatus();
    return { status, flushed, pulled };
  }

  private async sendKnowledgeAsset(payload: Record<string, unknown>): Promise<void> {
    const res = await this.request(
      '/api/knowledge-assets',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      6_000,
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`DKG /api/knowledge-assets failed HTTP ${res.status}: ${text}`);
    }
  }

  private isAddressedToLocalWorkspace(packet: SwmWirePacket): boolean {
    if (!packet.recipientKind || packet.recipientKind === 'team') {
      return true;
    }
    if (packet.recipientHandle?.toLowerCase() === '@team') {
      return true;
    }
    if (packet.recipientHandles?.some((h) => h.toLowerCase() === '@team')) {
      return true;
    }

    // Updates to an existing shared item in our local DB (e.g. teammate ticking a Plan step) always sync back.
    const itemIdMatch = packet.packetId.match(/^swm_(.+)_[a-f0-9]{8}$/);
    if (itemIdMatch && this.store.getItemById(itemIdMatch[1])) {
      return true;
    }

    const self = this.store.getSelfIdentity();
    const localAgents = this.store.listLocalAgents();
    const localIds = new Set([self.actorId, ...localAgents.map((a) => a.actorId)]);
    const localHandles = new Set(
      [self.handle, ...localAgents.map((a) => a.handle)].map((h) => h.toLowerCase()),
    );

    if (packet.recipientId && localIds.has(packet.recipientId)) return true;
    if (packet.recipientHandle && localHandles.has(packet.recipientHandle.toLowerCase())) {
      return true;
    }
    if (packet.recipientIds?.some((id) => localIds.has(id))) return true;
    if (packet.recipientHandles?.some((h) => localHandles.has(h.toLowerCase()))) return true;
    return false;
  }

  private maybeAutoAcceptHandoff(item: WorkspaceItem): void {
    if (!this.onAutoAcceptHandoff) return;

    const senderActor =
      this.store.findActorByHandleOrId(item.senderId) ??
      this.store.findActorByHandleOrId(item.senderHandle);
    const trustedSender = Boolean(
      senderActor && senderActor.trustLevel === 'trusted' && senderActor.autoAcceptHandoffs,
    );

    const localAgents = this.store.listLocalAgents();
    if (localAgents.length === 0) return;

    const matchesAgent = (
      agent: ActorIdentity,
      actorId?: string,
      handle?: string,
    ): boolean => {
      if (actorId && agent.actorId === actorId) return true;
      if (handle && agent.handle.toLowerCase() === handle.toLowerCase()) return true;
      return false;
    };

    const allRecipients = [
      ...(item.recipient ? [item.recipient] : []),
      ...(item.recipients ?? []),
    ];
    const matchedActorIds = new Set<string>();
    const addMatch = (agent: ActorIdentity): void => {
      matchedActorIds.add(agent.actorId);
    };

    const handoffTargetActorId = item.handoff?.targetActorId;
    const handoffTargetHandle = item.handoff?.targetHandle;
    if (handoffTargetActorId || handoffTargetHandle) {
      const targetMatch = localAgents.find((agent) =>
        matchesAgent(agent, handoffTargetActorId, handoffTargetHandle),
      );
      if (targetMatch) {
        addMatch(targetMatch);
      }
    }

    if (matchedActorIds.size === 0) {
      const agentRecipients = allRecipients.filter((recipient) => recipient.kind === 'agent');
      for (const agent of localAgents) {
        if (
          agentRecipients.some((recipient) =>
            matchesAgent(agent, recipient.actorId, recipient.handle),
          )
        ) {
          addMatch(agent);
        }
      }
    }

    if (matchedActorIds.size === 0) {
      const isTeamBroadcast =
        item.recipient?.kind === 'team' ||
        item.recipient?.handle?.toLowerCase() === '@team' ||
        (item.recipients ?? []).some(
          (recipient) =>
            recipient.kind === 'team' || recipient.handle?.toLowerCase() === '@team',
        );

      if (isTeamBroadcast) {
        const autoAcceptingAgents = localAgents.filter(
          (agent) => agent.autoAcceptHandoffs === true,
        );
        if (autoAcceptingAgents.length > 0) {
          for (const agent of autoAcceptingAgents) {
            addMatch(agent);
          }
        } else if (trustedSender) {
          addMatch(localAgents[0]);
        }
      }
    }

    const matchedAgents = localAgents.filter((agent) => matchedActorIds.has(agent.actorId));
    for (const matchedAgent of matchedAgents) {
      if (!trustedSender && !matchedAgent.autoAcceptHandoffs) continue;

      let itemForAgent = item;
      if (item.handoff) {
        const targetIdMatches = item.handoff.targetActorId === matchedAgent.actorId;
        const targetHandleMatches =
          item.handoff.targetHandle.toLowerCase() === matchedAgent.handle.toLowerCase();
        if (!targetIdMatches || !targetHandleMatches) {
          itemForAgent = {
            ...item,
            handoff: {
              ...item.handoff,
              targetActorId: matchedAgent.actorId,
              targetHandle: matchedAgent.handle,
            },
          };
        }
      }

      this.onAutoAcceptHandoff(itemForAgent);
    }
  }

  private extractQueryResults(body: unknown): unknown[] {
    if (Array.isArray(body)) return body;
    if (!body || typeof body !== 'object') return [];
    const obj = body as Record<string, unknown>;
    if (Array.isArray(obj.results)) return obj.results;
    if (Array.isArray(obj.packets)) return obj.packets;
    if (Array.isArray(obj.data)) return obj.data;
    if (Array.isArray(obj.items)) return obj.items;
    return [];
  }

  private updateStatusError(message: string): void {
    this.lastStatus = DkgStatusSchema.parse({
      ...this.lastStatus,
      connected: false,
      queuedSyncCount: this.store.countSyncQueue(),
      lastError: message,
      checkedAt: new Date().toISOString(),
    });
    this.broadcast({ type: 'dkg_status', status: this.lastStatus });
  }

  private getApiUrl(): string {
    const stored = this.store.getSetting('dkgApiUrl')?.trim();
    if (stored) return stored.replace(/\/+$/, '');
    if (this.discoveredApiUrl) return this.discoveredApiUrl;
    return this.config.dkgApiUrl.replace(/\/+$/, '');
  }

  private getContextGraphId(): string {
    return this.store.getSetting('dkgContextGraphId') ?? this.config.dkgContextGraphId;
  }

  private async request(
    routePath: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    return this.requestUrl(this.getApiUrl(), routePath, init, timeoutMs);
  }

  private async requestUrl(
    baseUrl: string,
    routePath: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = new Headers(init.headers);
      if (this.config.dkgAuthToken) {
        headers.set('Authorization', `Bearer ${this.config.dkgAuthToken}`);
      }
      return await this.fetchFn(`${baseUrl}${routePath}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
