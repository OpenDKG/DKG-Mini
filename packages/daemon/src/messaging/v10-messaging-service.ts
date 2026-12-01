// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import {
  buildHandoffContextJsonLd,
  decodeInviteCard,
  formatV10ActorId,
  parseV10ActorId,
  UnifiedMessageEnvelopeSchema,
  type ActorIdentity,
  type AgentManifestUpdate,
  type ChatGroup,
  type ContactFriendStatus,
  type DaemonWsEvent,
  type GroupEncryptedPayload,
  type GroupMessage,
  type UnifiedMessageEnvelope,
  type UnifiedMessageType,
  type UnsignedUnifiedMessageEnvelope,
} from '@dkg-mini/shared';
import {
  computeDmConversationId,
  computeKeyId,
  decryptGroupPayload,
  encryptGroupPayload,
  generateSwmKeyMaterial,
  sealTeamKeyForPeer,
  signInviteCard,
  signUnifiedEnvelope,
  SwmKeyGrantSchema,
  unsealTeamKeyFromPeer,
  verifyInviteCardSignature,
  verifyUnifiedEnvelopeSignature,
} from '@dkg-mini/shared/crypto';
import type { DaemonStore } from '../db.js';
import type { DkgQuad } from '../dkg/rdf.js';
import type { IDkgTransportAdapter } from '../dkg/transport-adapter.js';

export interface V10MessagingServiceOptions {
  store: DaemonStore;
  adapter: IDkgTransportAdapter;
  broadcast: (event: DaemonWsEvent) => void;
  onSessionHandoffEnvelope?: (envelope: UnifiedMessageEnvelope) => Promise<void> | void;
}

const DEFAULT_MAX_FRIEND_REQ_PER_MIN = 10;

export class V10MessagingService {
  private readonly store: DaemonStore;
  private readonly adapter: IDkgTransportAdapter;
  private readonly broadcast: (event: DaemonWsEvent) => void;
  private onSessionHandoffEnvelope?: (envelope: UnifiedMessageEnvelope) => Promise<void> | void;
  private lastPolledMessageId: number | undefined;

  constructor(opts: V10MessagingServiceOptions) {
    this.store = opts.store;
    this.adapter = opts.adapter;
    this.broadcast = opts.broadcast;
    this.onSessionHandoffEnvelope = opts.onSessionHandoffEnvelope;
  }

  public setSessionHandoffHandler(
    handler: (envelope: UnifiedMessageEnvelope) => Promise<void> | void,
  ): void {
    this.onSessionHandoffEnvelope = handler;
  }

  private serviceErr(status: number, code: string, message: string): Error {
    return Object.assign(new Error(message), { name: 'V10ServiceError', status, code });
  }

  public async resolveLocalPeerId(): Promise<string> {
    const self = this.store.getSelfIdentity();
    const livePeerId = await this.adapter.getLocalPeerId();
    const peerId = livePeerId?.trim() || self.dkgPeerId?.trim() || self.actorId;
    if (livePeerId && livePeerId.trim() && self.dkgPeerId !== livePeerId.trim()) {
      this.store.updateSelfIdentity({ dkgPeerId: livePeerId.trim() });
    }
    return peerId;
  }

  public async syncNodeIdentity(): Promise<{
    peerId: string;
    displayName: string;
    publicKey: string;
    encPublicKey: string;
    relayMultiaddrs: string[];
    contactCardUri: string;
    v10OwnerActorId: string;
    actors: Array<{ actor: ActorIdentity; v10ActorId: string }>;
  }> {
    const peerId = await this.resolveLocalPeerId();
    const self = this.store.getSelfIdentity();
    const signingKey = this.store.getActorSwmSigningKey(self.actorId);
    const encPublicKey =
      self.swmEncPublicKey ?? this.store.ensureActorSwmKeys(self.actorId).encPublicKey;
    const selfWithPeer: ActorIdentity = {
      ...self,
      dkgPeerId: peerId,
      swmPublicKey: signingKey.publicKeyB64,
      ...(encPublicKey ? { swmEncPublicKey: encPublicKey } : {}),
    };
    const contactCardUri = signInviteCard(selfWithPeer, signingKey.privateKeyPkcs8B64);
    const relayMultiaddrs = self.relayMultiaddrs ?? [];

    this.store.upsertNodeIdentity({
      peerId,
      displayName: self.displayName,
      publicKey: signingKey.publicKeyB64,
      relayMultiaddrs,
      contactCardUri,
    });

    const ownedActors = [selfWithPeer, ...this.store.listLocalAgents()];
    return {
      peerId,
      displayName: self.displayName,
      publicKey: signingKey.publicKeyB64,
      encPublicKey: encPublicKey ?? '',
      relayMultiaddrs,
      contactCardUri,
      v10OwnerActorId: this.formatActorAddress(peerId, selfWithPeer),
      actors: ownedActors.map((actor) => ({
        actor,
        v10ActorId: this.formatActorAddress(peerId, actor),
      })),
    };
  }

  public formatActorAddress(peerId: string, actor: Pick<ActorIdentity, 'kind' | 'handle'>): string {
    if (actor.kind === 'human') {
      return formatV10ActorId(peerId, 'human', 'owner');
    }
    const slug = actor.handle
      .replace(/^@/, '')
      .replace(/^agent:/, '')
      .replace(/^[^/]+\//, '');
    return formatV10ActorId(peerId, 'agent', slug);
  }

  public resolveLocalActor(actorIdOrHandle?: string): ActorIdentity | undefined {
    const self = this.store.getSelfIdentity();
    if (!actorIdOrHandle || !actorIdOrHandle.trim()) return self;
    const direct = this.store.findActorByHandleOrId(actorIdOrHandle);
    if (direct && this.store.isSelfOrOwnedActor(direct.actorId)) return direct;

    const parsed = parseV10ActorId(actorIdOrHandle.trim());
    if (!parsed) return undefined;
    if (parsed.actorType === 'human') return self;

    const agents = this.store.listLocalAgents();
    return agents.find((a) => {
      const bare = a.handle.replace(/^@/, '').replace(/^agent:/, '').replace(/^[^/]+\//, '');
      return bare.toLowerCase() === parsed.slug.toLowerCase();
    });
  }

  public updateAgentManifest(actorId: string, patch: AgentManifestUpdate): ActorIdentity {
    return this.store.updateAgentManifest(actorId, patch);
  }

  public signOutgoingEnvelope(input: {
    messageId?: string;
    timestamp?: string;
    type: UnifiedMessageType;
    conversationId: string;
    fromPeerId: string;
    fromActorId: string;
    fromActorType: 'human' | 'agent';
    toPeerId: string;
    toActorId: string;
    toActorType: 'human' | 'agent' | 'group';
    hopCount?: number;
    maxHops?: number;
    replyToMessageId?: string | null;
    payload: Record<string, unknown>;
    signingActorId?: string;
  }): UnifiedMessageEnvelope {
    const self = this.store.getSelfIdentity();
    const signingKey = this.store.getActorSwmSigningKey(input.signingActorId ?? self.actorId);
    const unsigned: UnsignedUnifiedMessageEnvelope = {
      protocolVersion: '1.0',
      messageId: input.messageId ?? crypto.randomUUID(),
      timestamp: input.timestamp ?? new Date().toISOString(),
      type: input.type,
      conversationId: input.conversationId,
      from: {
        peerId: input.fromPeerId,
        actorId: input.fromActorId,
        actorType: input.fromActorType,
      },
      to: {
        peerId: input.toPeerId,
        actorId: input.toActorId,
        actorType: input.toActorType,
      },
      routing: {
        hopCount: input.hopCount ?? 0,
        maxHops: input.maxHops ?? 3,
        replyToMessageId: input.replyToMessageId ?? null,
      },
      payload: input.payload,
    };
    return signUnifiedEnvelope(unsigned, signingKey);
  }

  private isAcceptedFriend(contact: ActorIdentity | undefined): boolean {
    if (!contact || contact.blocked) return false;
    const status = contact.friendStatus ?? (contact.trustLevel === 'trusted' ? 'ACCEPTED' : undefined);
    return status === 'ACCEPTED';
  }

  public enforceAgentPolicy(
    targetActor: ActorIdentity,
    fromPeerId: string,
    fromActorId: string,
  ): { allowed: boolean; reason?: string } {
    const self = this.store.getSelfIdentity();
    if (this.store.isSelfOrOwnedActor(fromActorId) || (self.dkgPeerId && self.dkgPeerId === fromPeerId)) {
      return { allowed: true };
    }

    const manifest = this.store.getActorManifest(targetActor.actorId);
    const mode = manifest?.allowedSenders ?? 'owner_only';
    const senderContact =
      this.store.getActorById(fromActorId) ?? this.store.findContactByPeerId(fromPeerId);

    if (senderContact?.blocked) {
      return { allowed: false, reason: 'Sender is blocked' };
    }

    switch (mode) {
      case 'owner_only':
        return { allowed: false, reason: `Agent ${targetActor.handle} only accepts messages from owner` };
      case 'friends':
        return this.isAcceptedFriend(senderContact)
          ? { allowed: true }
          : { allowed: false, reason: `Agent ${targetActor.handle} only accepts accepted friends` };
      case 'specific_groups': {
        const allowlist = new Set(manifest?.allowlist ?? []);
        const groups = this.store.listGroups();
        const sharesGroup = groups.some((g) => {
          if (allowlist.size > 0 && !allowlist.has(g.id) && (!g.contextGraphId || !allowlist.has(g.contextGraphId))) {
            return false;
          }
          const hasAgent = g.members.some((m) => m.actorId === targetActor.actorId);
          const hasSender = g.members.some(
            (m) =>
              m.actorId === fromActorId ||
              (senderContact && m.actorId === senderContact.actorId),
          );
          return hasAgent && hasSender;
        });
        return sharesGroup
          ? { allowed: true }
          : { allowed: false, reason: `Sender does not share an allowed group with ${targetActor.handle}` };
      }
      case 'allowlist': {
        const allowlist = new Set((manifest?.allowlist ?? []).map((x) => x.toLowerCase()));
        const matches =
          allowlist.has(fromActorId.toLowerCase()) ||
          allowlist.has(fromPeerId.toLowerCase()) ||
          (senderContact ? allowlist.has(senderContact.actorId.toLowerCase()) || allowlist.has(senderContact.handle.toLowerCase()) : false);
        return matches
          ? { allowed: true }
          : { allowed: false, reason: `Sender not in ${targetActor.handle} allowlist` };
      }
    }
  }

  public async sendFriendRequest(input: {
    contactCardUri?: string;
    peerId?: string;
    handle?: string;
    displayName?: string;
    publicKey?: string;
    encPublicKey?: string;
    note?: string;
  }) {
    const identity = await this.syncNodeIdentity();
    let targetPeerId = input.peerId?.trim() ?? '';
    let targetHandle = input.handle?.trim() ?? '';
    let targetDisplayName = input.displayName?.trim() ?? '';
    let targetPublicKey = input.publicKey?.trim();
    let targetEncPublicKey = input.encPublicKey?.trim();

    if (input.contactCardUri?.trim()) {
      const card = decodeInviteCard(input.contactCardUri.trim());
      if (card.sig) {
        const check = verifyInviteCardSignature(card);
        if (check.status === 'invalid') {
          throw this.serviceErr(400, 'INVALID_INVITE_CARD', check.reason ?? 'Invalid invite card signature');
        }
      }
      targetPeerId = card.dkgPeerId?.trim() || card.actorId;
      targetHandle = card.handle;
      targetDisplayName = card.displayName;
      targetPublicKey = card.swmPublicKey;
      targetEncPublicKey = card.swmEncPublicKey;
    }

    if (!targetPeerId) {
      throw this.serviceErr(400, 'PEER_ID_REQUIRED', 'peerId or contactCardUri is required');
    }
    if (!targetDisplayName) targetDisplayName = targetPeerId.slice(0, 12);
    if (!targetHandle) {
      const clean = targetDisplayName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'peer';
      targetHandle = `@${clean.slice(0, 24)}`;
    }

    let contact = this.store.findContactByPeerId(targetPeerId);
    if (!contact) {
      const byHandle = this.store.findActorByHandleOrId(targetHandle);
      const uniqueHandle = byHandle ? `@${targetHandle.replace(/^@/, '').slice(0, 18)}-${targetPeerId.slice(-4).toLowerCase()}` : targetHandle;
      contact = this.store.addContact({
        kind: 'human',
        handle: uniqueHandle,
        displayName: targetDisplayName,
        dkgPeerId: targetPeerId,
        swmPublicKey: targetPublicKey,
        swmEncPublicKey: targetEncPublicKey,
        capabilities: [],
        trustLevel: 'known',
        autoAcceptHandoffs: false,
      });
    }
    contact = this.store.setContactFriendStatus(contact.actorId, 'PENDING_OUT') ?? contact;

    const toV10ActorId = formatV10ActorId(targetPeerId, 'human', 'owner');
    const envelope = this.signOutgoingEnvelope({
      type: 'FRIEND_REQUEST',
      conversationId: computeDmConversationId(identity.peerId, targetPeerId),
      fromPeerId: identity.peerId,
      fromActorId: identity.v10OwnerActorId,
      fromActorType: 'human',
      toPeerId: targetPeerId,
      toActorId: toV10ActorId,
      toActorType: 'human',
      payload: {
        contactCardUri: identity.contactCardUri,
        displayName: identity.displayName,
        publicKey: identity.publicKey,
        encPublicKey: identity.encPublicKey,
        ...(input.note ? { note: input.note } : {}),
      },
    });

    const msg = await this.persistAndDispatchOutbox(envelope, targetPeerId);
    return { contact, message: msg, envelope };
  }

  public async respondFriendRequest(
    peerIdOrActorId: string,
    decision: 'accept' | 'reject' | 'block',
  ) {
    const contact =
      this.store.findContactByPeerId(peerIdOrActorId) ?? this.store.getActorById(peerIdOrActorId);
    if (!contact) {
      throw this.serviceErr(404, 'CONTACT_NOT_FOUND', `Contact ${peerIdOrActorId} not found`);
    }
    const statusMap: Record<'accept' | 'reject' | 'block', ContactFriendStatus> = {
      accept: 'ACCEPTED',
      reject: 'REJECTED',
      block: 'BLOCKED',
    };
    const updated = this.store.setContactFriendStatus(contact.actorId, statusMap[decision])!;
    const targetPeerId = updated.dkgPeerId;
    let msg;
    if (targetPeerId) {
      const identity = await this.syncNodeIdentity();
      const envelope = this.signOutgoingEnvelope({
        type: decision === 'accept' ? 'FRIEND_ACCEPT' : 'FRIEND_REJECT',
        conversationId: computeDmConversationId(identity.peerId, targetPeerId),
        fromPeerId: identity.peerId,
        fromActorId: identity.v10OwnerActorId,
        fromActorType: 'human',
        toPeerId: targetPeerId,
        toActorId: formatV10ActorId(targetPeerId, 'human', 'owner'),
        toActorType: 'human',
        payload:
          decision === 'accept'
            ? {
                contactCardUri: identity.contactCardUri,
                displayName: identity.displayName,
                publicKey: identity.publicKey,
                encPublicKey: identity.encPublicKey,
              }
            : { reason: decision === 'block' ? 'Blocked' : 'Rejected' },
      });
      msg = await this.persistAndDispatchOutbox(envelope, targetPeerId);
    }
    return { contact: updated, ...(msg ? { message: msg } : {}) };
  }

  public async sendDirectMessage(input: {
    toPeerId?: string;
    toActorId: string;
    toActorType?: 'human' | 'agent';
    fromActorId?: string;
    body: string;
    replyToMessageId?: string | null;
    hopCount?: number;
    maxHops?: number;
  }) {
    const identity = await this.syncNodeIdentity();
    const fromActor = this.resolveLocalActor(input.fromActorId) ?? this.store.getSelfIdentity();
    const fromV10ActorId = this.formatActorAddress(identity.peerId, fromActor);

    const hopCount = input.hopCount ?? 0;
    const maxHops = input.maxHops ?? 3;
    if (hopCount >= maxHops) {
      throw this.serviceErr(429, 'MAX_HOPS_EXCEEDED', `hopCount (${hopCount}) reached maxHops (${maxHops})`);
    }

    const parsedTarget = parseV10ActorId(input.toActorId);
    const toPeerId = input.toPeerId?.trim() || parsedTarget?.peerId || '';
    const toActorType = input.toActorType ?? parsedTarget?.actorType ?? 'human';
    if (!toPeerId) {
      throw this.serviceErr(400, 'TARGET_PEER_REQUIRED', 'toPeerId or qualified actorId is required');
    }

    const isSelfNode = toPeerId === identity.peerId;
    if (!isSelfNode) {
      const contact = this.store.findContactByPeerId(toPeerId) ?? this.store.getActorById(input.toActorId);
      if (!this.isAcceptedFriend(contact)) {
        throw this.serviceErr(403, 'NOT_FRIENDS', `Peer ${toPeerId} is not an accepted friend`);
      }
    }

    const conversationId = computeDmConversationId(fromV10ActorId, input.toActorId);
    if (fromActor.kind === 'agent') {
      const manifest = this.store.getActorManifest(fromActor.actorId);
      const rl = this.store.checkAndIncrementRateLimit(
        conversationId,
        fromActor.actorId,
        manifest?.maxRepliesPerMinute ?? 6,
      );
      if (!rl.allowed) {
        throw this.serviceErr(429, 'RATE_LIMIT_EXCEEDED', `Agent ${fromActor.handle} rate limit (${rl.limit}/min) exceeded`);
      }
    }

    const envelope = this.signOutgoingEnvelope({
      type: 'DIRECT_MESSAGE',
      conversationId,
      fromPeerId: identity.peerId,
      fromActorId: fromV10ActorId,
      fromActorType: fromActor.kind,
      toPeerId,
      toActorId: input.toActorId,
      toActorType,
      hopCount,
      maxHops,
      replyToMessageId: input.replyToMessageId ?? null,
      payload: { text: input.body },
    });

    const saved = await this.persistAndDispatchOutbox(envelope, toPeerId);
    return { message: saved, envelope };
  }

  public async markMessageRead(messageId: string) {
    const existing = this.store.getP2pMessageById(messageId);
    if (!existing) throw this.serviceErr(404, 'MESSAGE_NOT_FOUND', `Message ${messageId} not found`);
    const updated = this.store.updateP2pMessageStatus(messageId, 'READ')!;
    if (existing.direction === 'IN' && existing.fromPeerId) {
      const identity = await this.syncNodeIdentity();
      const ackEnvelope = this.signOutgoingEnvelope({
        type: 'ACK',
        conversationId: existing.conversationId,
        fromPeerId: identity.peerId,
        fromActorId: identity.v10OwnerActorId,
        fromActorType: 'human',
        toPeerId: existing.fromPeerId,
        toActorId: existing.fromActorId,
        toActorType: 'human',
        payload: { ackMessageId: messageId, status: 'READ' },
      });
      await this.persistAndDispatchOutbox(ackEnvelope, existing.fromPeerId).catch(() => {});
    }
    return updated;
  }

  private async persistAndDispatchOutbox(
    envelope: UnifiedMessageEnvelope,
    toPeerId: string,
    keyVersion?: number,
  ) {
    const saved = this.store.saveP2pMessage({
      messageId: envelope.messageId,
      conversationId: envelope.conversationId,
      direction: 'OUT',
      type: envelope.type,
      fromPeerId: envelope.from.peerId,
      fromActorId: envelope.from.actorId,
      toPeerId: envelope.to.peerId,
      toActorId: envelope.to.actorId,
      hopCount: envelope.routing.hopCount,
      maxHops: envelope.routing.maxHops,
      replyToMessageId: envelope.routing.replyToMessageId,
      payload: envelope.payload,
      signature: envelope.signature,
      keyVersion: keyVersion ?? null,
      status: 'QUEUED',
      createdAt: envelope.timestamp,
    });

    try {
      const res = await this.adapter.sendP2pEnvelope(toPeerId, envelope);
      if (res.accepted) {
        return this.store.updateP2pMessageStatus(envelope.messageId, 'SENT') ?? saved;
      }
      return saved;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return this.store.updateP2pMessageStatus(envelope.messageId, 'QUEUED', reason) ?? saved;
    }
  }

  public async flushOutbox(limit = 50): Promise<{ attempted: number; sent: number }> {
    const queued = this.store.listQueuedP2pMessages(limit);
    let sent = 0;
    for (const row of queued) {
      const envelope = UnifiedMessageEnvelopeSchema.parse({
        protocolVersion: '1.0',
        messageId: row.messageId,
        timestamp: row.createdAt,
        type: row.type,
        conversationId: row.conversationId,
        from: {
          peerId: row.fromPeerId,
          actorId: row.fromActorId,
          actorType: parseV10ActorId(row.fromActorId)?.actorType ?? 'human',
        },
        to: {
          peerId: row.toPeerId,
          actorId: row.toActorId,
          actorType: parseV10ActorId(row.toActorId)?.actorType ?? 'human',
        },
        routing: {
          hopCount: row.hopCount,
          maxHops: row.maxHops,
          replyToMessageId: row.replyToMessageId,
        },
        payload: row.payload,
        signature: row.signature,
      });
      try {
        const res = await this.adapter.sendP2pEnvelope(row.toPeerId, envelope);
        if (res.accepted) {
          this.store.updateP2pMessageStatus(row.messageId, 'SENT');
          sent += 1;
        }
      } catch (err) {
        this.store.updateP2pMessageStatus(
          row.messageId,
          'QUEUED',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return { attempted: queued.length, sent };
  }

  public async pollIncoming(): Promise<{ polled: number; processed: number }> {
    const rawList = await this.adapter.pollP2pEnvelopes({
      direction: 'in',
      order: 'asc',
      limit: 100,
      ...(this.lastPolledMessageId !== undefined ? { sinceId: this.lastPolledMessageId } : {}),
    });
    let processed = 0;
    for (const item of rawList) {
      if (typeof item.id === 'number' && (this.lastPolledMessageId === undefined || item.id > this.lastPolledMessageId)) {
        this.lastPolledMessageId = item.id;
      }
      try {
        const parsed = JSON.parse(item.text) as unknown;
        const result = await this.handleIncomingEnvelope(parsed);
        if (!result.duplicate) processed += 1;
      } catch {
        // Ignore malformed or untrusted non-V10 chat payloads
      }
    }
    return { polled: rawList.length, processed };
  }

  private findGroupMemberForSender(
    group: ChatGroup,
    senderPeerId: string,
    senderActorId: string,
    senderContact: ActorIdentity | undefined,
    self: ActorIdentity,
    isSelfSender: boolean,
  ) {
    return group.members.find((m) => {
      if (m.actorId === senderActorId) return true;
      if (senderContact && m.actorId === senderContact.actorId) return true;
      if (isSelfSender && m.actorId === self.actorId) return true;
      const actor = this.store.getActorById(m.actorId);
      return Boolean(actor?.dkgPeerId && actor.dkgPeerId === senderPeerId);
    });
  }

  public async handleIncomingEnvelope(rawEnvelope: unknown): Promise<{
    accepted: boolean;
    duplicate?: boolean;
    escalatedToHuman?: boolean;
    reason?: string;
  }> {
    const envelope = UnifiedMessageEnvelopeSchema.parse(rawEnvelope);
    const self = this.store.getSelfIdentity();
    const senderContact = this.store.findContactByPeerId(envelope.from.peerId);
    const isSelfSender = Boolean(self.dkgPeerId && self.dkgPeerId === envelope.from.peerId);

    // Determine trusted/candidate Ed25519 public key before ANY DB write.
    let candidatePubKey = isSelfSender ? self.swmPublicKey : senderContact?.swmPublicKey;
    let decodedCard: ReturnType<typeof decodeInviteCard> | undefined;
    if (envelope.type === 'FRIEND_REQUEST') {
      if (typeof envelope.payload.contactCardUri === 'string') {
        decodedCard = decodeInviteCard(envelope.payload.contactCardUri);
        const cardCheck = verifyInviteCardSignature(decodedCard);
        if (cardCheck.status === 'invalid') {
          throw this.serviceErr(401, 'INVALID_INVITE_CARD', cardCheck.reason ?? 'Invalid contact card signature');
        }
        candidatePubKey = candidatePubKey ?? decodedCard.swmPublicKey;
      } else if (!candidatePubKey && typeof envelope.payload.publicKey === 'string') {
        candidatePubKey = envelope.payload.publicKey;
      }
    } else if (envelope.type === 'FRIEND_ACCEPT' && !candidatePubKey && typeof envelope.payload.publicKey === 'string') {
      candidatePubKey = envelope.payload.publicKey;
    }

    if (!candidatePubKey || !verifyUnifiedEnvelopeSignature(envelope, candidatePubKey)) {
      throw this.serviceErr(401, 'INVALID_SIGNATURE', 'Envelope Ed25519 signature verification failed');
    }

    // Idempotency deduplication (#processed_messages)
    if (this.store.hasProcessedMessage(envelope.messageId)) {
      return { accepted: true, duplicate: true };
    }

    // Default-deny gateway before trusting non-handshake traffic
    if (envelope.type !== 'FRIEND_REQUEST' && !isSelfSender) {
      const isPendingHandshakeReply =
        (envelope.type === 'FRIEND_ACCEPT' || envelope.type === 'FRIEND_REJECT') &&
        Boolean(senderContact) &&
        !senderContact?.blocked &&
        senderContact?.friendStatus === 'PENDING_OUT';
      if (!isPendingHandshakeReply && !this.isAcceptedFriend(senderContact)) {
        throw this.serviceErr(
          403,
          'GATEWAY_DEFAULT_DENY',
          `Rejected ${envelope.type} from untrusted peer ${envelope.from.peerId}`,
        );
      }
    }

    if (envelope.type === 'FRIEND_REQUEST') {
      if (senderContact?.blocked) {
        throw this.serviceErr(403, 'PEER_BLOCKED', `Peer ${envelope.from.peerId} is blocked`);
      }
      const rl = this.store.checkAndIncrementRateLimit(
        'friend_requests',
        envelope.from.peerId,
        DEFAULT_MAX_FRIEND_REQ_PER_MIN,
      );
      if (!rl.allowed) {
        throw this.serviceErr(429, 'FRIEND_REQUEST_RATE_LIMIT', 'Too many friend requests');
      }
    }

    // Record processed message ID after signature & gateway checks succeed
    this.store.markProcessedMessage(envelope.messageId, envelope.from.peerId);

    switch (envelope.type) {
      case 'FRIEND_REQUEST': {
        const displayName =
          decodedCard?.displayName ??
          (typeof envelope.payload.displayName === 'string'
            ? envelope.payload.displayName
            : envelope.from.peerId.slice(0, 12));
        const encPublicKey =
          decodedCard?.swmEncPublicKey ??
          (typeof envelope.payload.encPublicKey === 'string'
            ? envelope.payload.encPublicKey
            : undefined);
        const handleBase =
          decodedCard?.handle ??
          `@${displayName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'peer'}`;

        let contact = senderContact;
        if (!contact) {
          const existingHandle = this.store.findActorByHandleOrId(handleBase);
          const uniqueHandle = existingHandle
            ? `@${handleBase.replace(/^@/, '').slice(0, 18)}-${envelope.from.peerId.slice(-4).toLowerCase()}`
            : handleBase;
          contact = this.store.addContact({
            kind: 'human',
            handle: uniqueHandle,
            displayName,
            dkgPeerId: envelope.from.peerId,
            swmPublicKey: candidatePubKey,
            swmEncPublicKey: encPublicKey,
            capabilities: [],
            trustLevel: 'known',
            autoAcceptHandoffs: false,
          });
        }
        this.store.setContactFriendStatus(contact.actorId, 'PENDING_IN');
        this.saveIncomingMessageRecord(envelope, 'DELIVERED');
        return { accepted: true };
      }

      case 'FRIEND_ACCEPT':
      case 'FRIEND_REJECT': {
        if (senderContact) {
          const acceptKeys =
            envelope.type === 'FRIEND_ACCEPT'
              ? {
                  swmPublicKey:
                    typeof envelope.payload.publicKey === 'string'
                      ? envelope.payload.publicKey
                      : undefined,
                  swmEncPublicKey:
                    typeof envelope.payload.encPublicKey === 'string'
                      ? envelope.payload.encPublicKey
                      : undefined,
                }
              : undefined;
          this.store.setContactFriendStatus(
            senderContact.actorId,
            envelope.type === 'FRIEND_ACCEPT' ? 'ACCEPTED' : 'REJECTED',
            acceptKeys,
          );
        }
        this.saveIncomingMessageRecord(envelope, 'DELIVERED');
        return { accepted: true };
      }

      case 'ACK': {
        const ackId = typeof envelope.payload.ackMessageId === 'string' ? envelope.payload.ackMessageId : '';
        const ackStatus = envelope.payload.status === 'READ' ? 'READ' : 'DELIVERED';
        if (ackId) {
          this.store.updateP2pMessageStatus(ackId, ackStatus);
        }
        return { accepted: true };
      }

      case 'DIRECT_MESSAGE': {
        const targetActor = this.resolveLocalActor(envelope.to.actorId) ?? self;
        if (envelope.to.actorType === 'agent' || targetActor.kind === 'agent') {
          const policy = this.enforceAgentPolicy(
            targetActor,
            envelope.from.peerId,
            envelope.from.actorId,
          );
          if (!policy.allowed) {
            throw this.serviceErr(403, 'AGENT_POLICY_DENIED', policy.reason ?? 'Denied by agent manifest');
          }
          const manifest = this.store.getActorManifest(targetActor.actorId);
          const rl = this.store.checkAndIncrementRateLimit(
            envelope.conversationId,
            targetActor.actorId,
            manifest?.maxRepliesPerMinute ?? 6,
          );
          if (!rl.allowed) {
            throw this.serviceErr(429, 'AGENT_RATE_LIMITED', 'Conversation rate limit reached');
          }
        }

        const escalatedToHuman = envelope.routing.hopCount >= envelope.routing.maxHops;
        this.saveIncomingMessageRecord(envelope, 'DELIVERED');

        // Send DELIVERED ACK if from remote peer
        if (!isSelfSender) {
          const identity = await this.syncNodeIdentity();
          const ack = this.signOutgoingEnvelope({
            type: 'ACK',
            conversationId: envelope.conversationId,
            fromPeerId: identity.peerId,
            fromActorId: this.formatActorAddress(identity.peerId, targetActor),
            fromActorType: targetActor.kind,
            toPeerId: envelope.from.peerId,
            toActorId: envelope.from.actorId,
            toActorType: envelope.from.actorType,
            payload: { ackMessageId: envelope.messageId, status: 'DELIVERED' },
          });
          await this.persistAndDispatchOutbox(ack, envelope.from.peerId).catch(() => {});
        }
        return { accepted: true, ...(escalatedToHuman ? { escalatedToHuman: true } : {}) };
      }

      case 'GROUP_INVITE': {
        const groupId = String(envelope.payload.groupId ?? '');
        const contextGraphId = String(envelope.payload.contextGraphId ?? '');
        const name = String(envelope.payload.name ?? 'Shared Group');
        const keyVersion = Number(envelope.payload.keyVersion ?? 1);
        if (!Number.isInteger(keyVersion) || keyVersion < 1) {
          throw this.serviceErr(400, 'INVALID_GROUP_KEY_VERSION', 'keyVersion must be a positive integer');
        }
        const rawGrant = envelope.payload.grant;
        if (groupId && contextGraphId && rawGrant) {
          let group = this.store.getGroupById(groupId);
          if (group) {
            const senderMember = this.findGroupMemberForSender(
              group,
              envelope.from.peerId,
              envelope.from.actorId,
              senderContact,
              self,
              isSelfSender,
            );
            if (!senderMember || (senderMember.role !== 'owner' && senderMember.role !== 'admin')) {
              throw this.serviceErr(
                403,
                'GROUP_INVITE_UNAUTHORIZED',
                'Only group owners or admins can update an existing group',
              );
            }
            if (keyVersion < (group.currentKeyVersion ?? 1)) {
              throw this.serviceErr(
                409,
                'GROUP_KEY_VERSION_STALE',
                `Stale group key version ${keyVersion}`,
              );
            }
          }
          const grant = SwmKeyGrantSchema.parse(rawGrant);
          const encPriv = this.store.getActorSwmEncryptionPrivateKey(self.actorId);
          if (encPriv) {
            const groupKey = unsealTeamKeyFromPeer(grant, encPriv);
            if (!group) {
              group = this.store.createGroup(
                {
                  name,
                  requireJoinApproval: false,
                  allowAgentDiscussion: true,
                  maxAgentTurns: 3,
                },
                senderContact ?? self,
                groupId,
              );
              this.store.addGroupMember(group.id, self, (senderContact ?? self).actorId, 'member');
            }
            this.store.setGroupContextGraph(group.id, contextGraphId);
            this.store.saveGroupKeyBytes(group.id, keyVersion, groupKey);
            this.store.setGroupKeyVersion(group.id, keyVersion);
            await this.adapter.subscribeContextGraph(contextGraphId).catch(() => {});
            this.broadcast({ type: 'group_updated', group: this.store.getGroupById(group.id)! });
          }
        }
        this.saveIncomingMessageRecord(envelope, 'DELIVERED');
        return { accepted: true };
      }

      case 'GROUP_KEY_ROTATE': {
        const groupId = String(envelope.payload.groupId ?? '');
        const keyVersion = Number(envelope.payload.keyVersion ?? 1);
        const group = groupId ? this.store.getGroupById(groupId) : undefined;
        if (!group) {
          throw this.serviceErr(404, 'GROUP_NOT_FOUND', `Group ${groupId || '(missing)'} not found`);
        }
        const senderMember = this.findGroupMemberForSender(
          group,
          envelope.from.peerId,
          envelope.from.actorId,
          senderContact,
          self,
          isSelfSender,
        );
        if (!senderMember || (senderMember.role !== 'owner' && senderMember.role !== 'admin')) {
          throw this.serviceErr(
            403,
            'GROUP_KEY_ROTATE_UNAUTHORIZED',
            'Only group owners or admins can rotate group keys',
          );
        }
        if (!Number.isInteger(keyVersion) || keyVersion <= (group.currentKeyVersion ?? 0)) {
          throw this.serviceErr(
            409,
            'GROUP_KEY_VERSION_STALE',
            `Stale group key version ${keyVersion}`,
          );
        }
        const rawGrant = envelope.payload.grant;
        if (rawGrant) {
          const grant = SwmKeyGrantSchema.parse(rawGrant);
          const encPriv = this.store.getActorSwmEncryptionPrivateKey(self.actorId);
          if (encPriv) {
            const nextKey = unsealTeamKeyFromPeer(grant, encPriv);
            this.store.saveGroupKeyBytes(groupId, keyVersion, nextKey);
            const updated = this.store.setGroupKeyVersion(groupId, keyVersion);
            this.broadcast({ type: 'group_updated', group: updated });
          }
        }
        this.saveIncomingMessageRecord(envelope, 'DELIVERED');
        return { accepted: true };
      }

      case 'GROUP_MEMBER_REMOVED': {
        const groupId = String(envelope.payload.groupId ?? '');
        const removedActorId = String(envelope.payload.removedActorId ?? '');
        const group = groupId ? this.store.getGroupById(groupId) : undefined;
        if (!group) {
          throw this.serviceErr(404, 'GROUP_NOT_FOUND', `Group ${groupId || '(missing)'} not found`);
        }
        const senderMember = this.findGroupMemberForSender(
          group,
          envelope.from.peerId,
          envelope.from.actorId,
          senderContact,
          self,
          isSelfSender,
        );
        if (!senderMember) {
          throw this.serviceErr(
            403,
            'GROUP_MEMBER_REMOVE_UNAUTHORIZED',
            'Only group members can signal removal',
          );
        }
        const isAdminOrOwner = senderMember.role === 'owner' || senderMember.role === 'admin';
        const isSelfLeave = Boolean(removedActorId && senderMember.actorId === removedActorId);
        const targetMember = group.members.find((m) => m.actorId === removedActorId);
        if (!isAdminOrOwner && !isSelfLeave) {
          throw this.serviceErr(
            403,
            'GROUP_MEMBER_REMOVE_UNAUTHORIZED',
            'Only group owners or admins can remove another member',
          );
        }
        if (removedActorId === group.ownerActorId) {
          throw this.serviceErr(403, 'GROUP_FORBIDDEN', 'Cannot remove the group owner');
        }
        if (!isSelfLeave && senderMember.role === 'admin' && targetMember?.role === 'admin') {
          throw this.serviceErr(403, 'GROUP_FORBIDDEN', 'Admins cannot remove another admin');
        }
        if (removedActorId) {
          try {
            const updated = this.store.kickGroupMember(
              groupId,
              removedActorId,
              isAdminOrOwner ? senderMember.actorId : group.ownerActorId,
              false,
            );
            this.broadcast({ type: 'group_updated', group: updated });
          } catch {
            // already removed locally
          }
        }
        this.saveIncomingMessageRecord(envelope, 'DELIVERED');
        return { accepted: true };
      }

      case 'SESSION_HANDOFF_OFFER':
      case 'SESSION_HANDOFF_ACCEPT':
      case 'SESSION_HANDOFF_REJECT':
      case 'SESSION_HANDOFF_COMPLETE': {
        if (this.onSessionHandoffEnvelope) {
          await this.onSessionHandoffEnvelope(envelope);
        }
        this.saveIncomingMessageRecord(envelope, 'DELIVERED');
        return { accepted: true };
      }
    }
  }

  private saveIncomingMessageRecord(envelope: UnifiedMessageEnvelope, status: 'DELIVERED' | 'READ') {
    if (this.store.getP2pMessageById(envelope.messageId)) return;
    this.store.saveP2pMessage({
      messageId: envelope.messageId,
      conversationId: envelope.conversationId,
      direction: 'IN',
      type: envelope.type,
      fromPeerId: envelope.from.peerId,
      fromActorId: envelope.from.actorId,
      toPeerId: envelope.to.peerId,
      toActorId: envelope.to.actorId,
      hopCount: envelope.routing.hopCount,
      maxHops: envelope.routing.maxHops,
      replyToMessageId: envelope.routing.replyToMessageId,
      payload: envelope.payload,
      signature: envelope.signature,
      status,
      createdAt: envelope.timestamp,
    });
  }

  // ---------------------------------------------------------------------------
  // Multi-Node Encrypted Groups (SWM Context Graph + Key Rotation)
  // ---------------------------------------------------------------------------

  public async initializeGroupCrypto(
    groupId: string,
    contextGraphIdOverride?: string,
  ): Promise<{ group: ChatGroup; contextGraphId: string; keyVersion: number }> {
    const existing = this.store.getGroupById(groupId);
    if (!existing) throw this.serviceErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);

    const contextGraphId =
      contextGraphIdOverride?.trim() || existing.contextGraphId || `grp-swm-${groupId}`;
    this.store.setGroupContextGraph(groupId, contextGraphId);

    let keyVersion = existing.currentKeyVersion ?? 1;
    if (!this.store.getLatestGroupKey(groupId)) {
      const material = generateSwmKeyMaterial();
      keyVersion = 1;
      this.store.saveGroupKeyBytes(groupId, keyVersion, material.key);
      this.store.setGroupKeyVersion(groupId, keyVersion);
    }

    const allowedPeers = Array.from(
      new Set(
        existing.members
          .map((m) => this.store.getActorById(m.actorId)?.dkgPeerId)
          .filter((p): p is string => Boolean(p)),
      ),
    );
    await this.adapter
      .createPrivateContextGraph(
        contextGraphId,
        existing.name,
        existing.description ?? existing.topic ?? existing.name,
        allowedPeers,
      )
      .catch(() => {});

    return {
      group: this.store.getGroupById(groupId)!,
      contextGraphId,
      keyVersion,
    };
  }

  public async invitePeerToGroup(groupId: string, memberActor: ActorIdentity): Promise<boolean> {
    const group = this.store.getGroupById(groupId);
    if (!group) throw this.serviceErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    const { contextGraphId, keyVersion } = group.contextGraphId
      ? {
          contextGraphId: group.contextGraphId,
          keyVersion: group.currentKeyVersion ?? 1,
        }
      : await this.initializeGroupCrypto(groupId);

    const keyBytes = this.store.getGroupKeyBytes(groupId, keyVersion);
    if (!keyBytes || !memberActor.dkgPeerId || !memberActor.swmEncPublicKey) {
      return false;
    }

    await this.adapter.addContextGraphPeer(contextGraphId, memberActor.dkgPeerId).catch(() => {});
    const grant = sealTeamKeyForPeer({
      recipientActorId: memberActor.actorId,
      recipientEncPublicKeyB64: memberActor.swmEncPublicKey,
      kid: computeKeyId(keyBytes),
      teamKey: keyBytes,
    });

    const identity = await this.syncNodeIdentity();
    const envelope = this.signOutgoingEnvelope({
      type: 'GROUP_INVITE',
      conversationId: `grp:${contextGraphId}`,
      fromPeerId: identity.peerId,
      fromActorId: identity.v10OwnerActorId,
      fromActorType: 'human',
      toPeerId: memberActor.dkgPeerId,
      toActorId: formatV10ActorId(memberActor.dkgPeerId, memberActor.kind, 'owner'),
      toActorType: memberActor.kind,
      payload: {
        groupId: group.id,
        contextGraphId,
        name: group.name,
        keyVersion,
        grant,
      },
    });
    await this.persistAndDispatchOutbox(envelope, memberActor.dkgPeerId, keyVersion);
    return true;
  }

  public async publishEncryptedGroupMessage(
    groupId: string,
    message: GroupMessage,
  ): Promise<{
    keyVersion: number;
    encryptedPayload: GroupEncryptedPayload;
    contextGraphId: string;
    assetUri?: string;
  }> {
    const init = await this.initializeGroupCrypto(groupId);
    const keyBytes = this.store.getGroupKeyBytes(groupId, init.keyVersion);
    if (!keyBytes) {
      throw this.serviceErr(500, 'GROUP_KEY_MISSING', `Missing key version ${init.keyVersion} for group ${groupId}`);
    }
    const encryptedPayload = encryptGroupPayload(
      {
        id: message.id,
        groupId: message.groupId,
        senderActorId: message.senderActorId,
        senderHandle: message.senderHandle,
        senderDisplayName: message.senderDisplayName,
        senderKind: message.senderKind,
        kind: message.kind,
        body: message.body,
        replyToMessageId: message.replyToMessageId ?? null,
        createdAt: message.createdAt,
      },
      keyBytes,
      groupId,
      init.keyVersion,
    );

    const assetName = `grpmsg-${groupId}-v${init.keyVersion}-${message.id}`;
    const subject = `urn:dkg-msg:group:${encodeURIComponent(groupId)}:msg:${encodeURIComponent(message.id)}`;
    const quads: DkgQuad[] = [
      {
        subject,
        predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
        object: 'urn:dkg-msg:group:v1:EncryptedMessage',
        graph: '',
      },
      {
        subject,
        predicate: 'urn:dkg-msg:group:v1#keyVersion',
        object: `"${init.keyVersion}"`,
        graph: '',
      },
      {
        subject,
        predicate: 'urn:dkg-msg:group:v1#ciphertextJson',
        object: JSON.stringify(JSON.stringify(encryptedPayload)),
        graph: '',
      },
    ];

    let assetUri: string | undefined;
    try {
      const published = await this.adapter.publishSwmQuads(init.contextGraphId, assetName, quads);
      assetUri = published.assetUri;
    } catch {
      // Node offline or local-only mode: encrypted message remains safely persisted locally.
    }

    return {
      keyVersion: init.keyVersion,
      encryptedPayload,
      contextGraphId: init.contextGraphId,
      ...(assetUri ? { assetUri } : {}),
    };
  }

  public decryptGroupMessage(
    groupId: string,
    encryptedPayload: GroupEncryptedPayload,
  ): Record<string, unknown> {
    const keyBytes = this.store.getGroupKeyBytes(groupId, encryptedPayload.keyVersion);
    if (!keyBytes) {
      throw this.serviceErr(
        403,
        'GROUP_KEY_UNAVAILABLE',
        `Key version ${encryptedPayload.keyVersion} unavailable for group ${groupId}`,
      );
    }
    return decryptGroupPayload(encryptedPayload, keyBytes, groupId);
  }

  public async rotateGroupKeyAndRemoveMember(
    groupId: string,
    removedActorId: string,
    actingActorId?: string,
  ): Promise<{
    group: ChatGroup;
    newKeyVersion: number;
    rotatedForActorIds: string[];
  }> {
    const existing = this.store.getGroupById(groupId);
    if (!existing) throw this.serviceErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);

    const acting = actingActorId ?? this.store.getSelfIdentity().actorId;
    const isStillMember = existing.members.some((m) => m.actorId === removedActorId);
    const updatedGroup = isStillMember
      ? this.store.kickGroupMember(groupId, removedActorId, acting, false)
      : existing;

    const init = await this.initializeGroupCrypto(groupId);
    const removedActor = this.store.getActorById(removedActorId);
    if (removedActor?.dkgPeerId) {
      await this.adapter.removeContextGraphPeer(init.contextGraphId, removedActor.dkgPeerId).catch(() => {});
    }

    const nextVersion = (updatedGroup.currentKeyVersion ?? init.keyVersion) + 1;
    const nextMaterial = generateSwmKeyMaterial();
    this.store.saveGroupKeyBytes(groupId, nextVersion, nextMaterial.key);
    const finalGroup = this.store.setGroupKeyVersion(groupId, nextVersion);

    const identity = await this.syncNodeIdentity();
    const rotatedForActorIds: string[] = [];

    for (const member of finalGroup.members) {
      if (member.actorId === removedActorId) continue;
      const actorRecord = this.store.getActorById(member.actorId);
      if (!actorRecord || !actorRecord.dkgPeerId || !actorRecord.swmEncPublicKey) continue;
      if (actorRecord.dkgPeerId === identity.peerId) {
        rotatedForActorIds.push(member.actorId);
        continue;
      }

      const grant = sealTeamKeyForPeer({
        recipientActorId: actorRecord.actorId,
        recipientEncPublicKeyB64: actorRecord.swmEncPublicKey,
        kid: computeKeyId(nextMaterial.key),
        teamKey: nextMaterial.key,
      });

      const rotateEnv = this.signOutgoingEnvelope({
        type: 'GROUP_KEY_ROTATE',
        conversationId: `grp:${init.contextGraphId}`,
        fromPeerId: identity.peerId,
        fromActorId: identity.v10OwnerActorId,
        fromActorType: 'human',
        toPeerId: actorRecord.dkgPeerId,
        toActorId: formatV10ActorId(actorRecord.dkgPeerId, actorRecord.kind, 'owner'),
        toActorType: actorRecord.kind,
        payload: {
          groupId: finalGroup.id,
          contextGraphId: init.contextGraphId,
          keyVersion: nextVersion,
          grant,
        },
      });
      await this.persistAndDispatchOutbox(rotateEnv, actorRecord.dkgPeerId, nextVersion);

      const removedEnv = this.signOutgoingEnvelope({
        type: 'GROUP_MEMBER_REMOVED',
        conversationId: `grp:${init.contextGraphId}`,
        fromPeerId: identity.peerId,
        fromActorId: identity.v10OwnerActorId,
        fromActorType: 'human',
        toPeerId: actorRecord.dkgPeerId,
        toActorId: formatV10ActorId(actorRecord.dkgPeerId, actorRecord.kind, 'owner'),
        toActorType: actorRecord.kind,
        payload: {
          groupId: finalGroup.id,
          removedActorId,
          keyVersion: nextVersion,
        },
      });
      await this.persistAndDispatchOutbox(removedEnv, actorRecord.dkgPeerId, nextVersion);
      rotatedForActorIds.push(member.actorId);
    }

    this.broadcast({ type: 'group_updated', group: finalGroup });
    return { group: finalGroup, newKeyVersion: nextVersion, rotatedForActorIds };
  }

  /** Test & runtime helper matching the inline JSON-LD helper export. */
  public buildHandoffContextPreview = buildHandoffContextJsonLd;
}
