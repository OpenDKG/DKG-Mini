// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import {
  buildHandoffContextJsonLd,
  buildHandoffResultJsonLd,
  parseV10ActorId,
  SessionHandoffAcceptPayloadSchema,
  SessionHandoffCompletePayloadSchema,
  SessionHandoffOfferPayloadSchema,
  SessionHandoffRejectPayloadSchema,
  validateInlineJsonLdContext,
  type DaemonWsEvent,
  type HandoffArtifactJsonLd,
  type HandoffContextJsonLd,
  type HandoffDecisionJsonLd,
  type HandoffResultJsonLd,
  type HandoffSession,
  type HandoffTaskJsonLd,
  type UnifiedMessageEnvelope,
} from '@dkg-mini/shared';
import type { DaemonStore } from '../db.js';
import { buildHandoffJsonLdQuads, extractHandoffJsonLdFromQuads } from '../dkg/rdf.js';
import type { IDkgTransportAdapter } from '../dkg/transport-adapter.js';
import type { V10MessagingService } from './v10-messaging-service.js';

export interface SessionHandoffEngineOptions {
  store: DaemonStore;
  adapter: IDkgTransportAdapter;
  messaging: V10MessagingService;
  broadcast: (event: DaemonWsEvent) => void;
}

export class SessionHandoffEngine {
  private readonly store: DaemonStore;
  private readonly adapter: IDkgTransportAdapter;
  private readonly messaging: V10MessagingService;
  private readonly broadcast: (event: DaemonWsEvent) => void;

  constructor(opts: SessionHandoffEngineOptions) {
    this.store = opts.store;
    this.adapter = opts.adapter;
    this.messaging = opts.messaging;
    this.broadcast = opts.broadcast;
  }

  private engineErr(status: number, code: string, message: string): Error {
    return Object.assign(new Error(message), { name: 'SessionHandoffError', status, code });
  }

  public async offerHandoff(input: {
    sessionId?: string;
    handoffId?: string;
    parentHandoffId?: string | null;
    contextGraphId?: string;
    fromActorId?: string;
    toPeerId?: string;
    toActorId: string;
    objective: string;
    summary?: string;
    decisions?: Array<Omit<HandoffDecisionJsonLd, '@type'>>;
    openTasks?: Array<Omit<HandoffTaskJsonLd, '@type'>>;
    artifacts?: Array<Omit<HandoffArtifactJsonLd, '@type'>>;
    allowedTools?: string[];
    forbiddenActions?: string[];
    maxHops?: number;
    hopCount?: number;
    ttlSeconds?: number;
    /** Explicit opt-in only; defaults strictly to false (zero-gas). */
    anchorOnChain?: boolean;
  }): Promise<{
    session: HandoffSession;
    contextDoc: HandoffContextJsonLd;
    envelope: UnifiedMessageEnvelope;
  }> {
    const identity = await this.messaging.syncNodeIdentity();
    const fromActor = this.messaging.resolveLocalActor(input.fromActorId) ?? this.store.getSelfIdentity();
    if (fromActor.kind === 'agent') {
      const manifest = this.store.getActorManifest(fromActor.actorId);
      if (!manifest?.canInitiateHandoff) {
        throw this.engineErr(
          403,
          'HANDOFF_INITIATE_DENIED',
          `Agent ${fromActor.handle} is not permitted to initiate handoffs`,
        );
      }
    }

    const fromV10ActorId = this.messaging.formatActorAddress(identity.peerId, fromActor);
    const parsedTarget = parseV10ActorId(input.toActorId);
    const toPeerId = input.toPeerId?.trim() || parsedTarget?.peerId || identity.peerId;
    const toActorType = parsedTarget?.actorType ?? 'agent';

    const handoffId = input.handoffId?.trim() || crypto.randomUUID();
    const sessionId = input.sessionId?.trim() || crypto.randomUUID();
    const contextGraphId = input.contextGraphId?.trim() || `handoff-swm-${sessionId}`;
    const ttlSeconds = Math.max(1, Math.min(input.ttlSeconds ?? 300, 86_400));
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.parse(nowIso) + ttlSeconds * 1000).toISOString();
    const anchorOnChain = input.anchorOnChain === true;

    const contextDoc = buildHandoffContextJsonLd({
      sessionId,
      handoffId,
      parentHandoffId: input.parentHandoffId ?? null,
      fromActor: fromV10ActorId,
      toActor: input.toActorId,
      status: 'OFFERED',
      objective: input.objective,
      summary: input.summary ?? '',
      decisions: input.decisions ?? [],
      openTasks: input.openTasks ?? [],
      artifacts: input.artifacts ?? [],
      constraints: {
        allowedTools: input.allowedTools ?? [],
        forbiddenActions: input.forbiddenActions ?? (anchorOnChain ? [] : ['onchain_publish']),
        maxHops: input.maxHops ?? 3,
        anchorOnChain,
      },
      ttlSeconds,
      createdAt: nowIso,
      expiresAt,
    });

    const ctxCheck = validateInlineJsonLdContext(contextDoc as unknown as Record<string, unknown>);
    if (!ctxCheck.valid) {
      throw this.engineErr(400, 'INVALID_JSONLD_CONTEXT', ctxCheck.reason ?? 'Invalid inline @context');
    }

    const assetName = `handoff-ctx-${handoffId}`;
    const quads = buildHandoffJsonLdQuads(contextDoc as unknown as Record<string, unknown>);
    await this.adapter.createPrivateContextGraph(
      contextGraphId,
      `Session ${sessionId.slice(0, 8)}`,
      input.objective.slice(0, 120),
      toPeerId !== identity.peerId ? [identity.peerId, toPeerId] : [identity.peerId],
    ).catch(() => {});

    let swmAssetUri = `swm://${encodeURIComponent(contextGraphId)}/${encodeURIComponent(assetName)}`;
    try {
      const published = await this.adapter.publishSwmQuads(contextGraphId, assetName, quads);
      swmAssetUri = published.assetUri;
    } catch {
      // Keep canonical SWM URI even when daemon operates offline before sync
    }

    const session = this.store.createHandoffSession({
      handoffId,
      sessionId,
      parentHandoffId: input.parentHandoffId ?? null,
      contextGraphId,
      swmAssetUri,
      fromPeerId: identity.peerId,
      fromActorId: fromV10ActorId,
      toPeerId,
      toActorId: input.toActorId,
      state: 'OFFERED',
      ttlSeconds,
      expiresAt,
      objective: input.objective,
    });

    const envelope = this.messaging.signOutgoingEnvelope({
      type: 'SESSION_HANDOFF_OFFER',
      conversationId: `grp:${contextGraphId}`,
      fromPeerId: identity.peerId,
      fromActorId: fromV10ActorId,
      fromActorType: fromActor.kind,
      toPeerId,
      toActorId: input.toActorId,
      toActorType,
      hopCount: input.hopCount ?? 0,
      maxHops: input.maxHops ?? 3,
      payload: {
        sessionId,
        handoffId,
        parentHandoffId: input.parentHandoffId ?? null,
        contextGraphId,
        swmAssetUri,
        objective: input.objective,
        ttlSeconds,
        expiresAt,
      },
    });

    if (toPeerId !== identity.peerId) {
      await this.adapter.sendP2pEnvelope(toPeerId, envelope, { contextGraphId }).catch(() => {});
    }

    return { session, contextDoc, envelope };
  }

  public async handleIncomingEnvelope(envelope: UnifiedMessageEnvelope): Promise<void> {
    switch (envelope.type) {
      case 'SESSION_HANDOFF_OFFER': {
        const offer = SessionHandoffOfferPayloadSchema.parse(envelope.payload);
        const targetActor =
          this.messaging.resolveLocalActor(envelope.to.actorId) ?? this.store.getSelfIdentity();
        if (targetActor.kind === 'agent') {
          const policy = this.messaging.enforceAgentPolicy(
            targetActor,
            envelope.from.peerId,
            envelope.from.actorId,
          );
          if (!policy.allowed) {
            this.store.createHandoffSession({
              handoffId: offer.handoffId,
              sessionId: offer.sessionId,
              parentHandoffId: offer.parentHandoffId,
              contextGraphId: offer.contextGraphId,
              swmAssetUri: offer.swmAssetUri,
              fromPeerId: envelope.from.peerId,
              fromActorId: envelope.from.actorId,
              toPeerId: envelope.to.peerId,
              toActorId: envelope.to.actorId,
              state: 'REJECTED',
              ttlSeconds: offer.ttlSeconds,
              expiresAt: offer.expiresAt,
              objective: offer.objective,
            });
            this.store.updateHandoffSession(offer.handoffId, {
              rejectReason: policy.reason ?? 'Denied by agent manifest',
            });
            await this.rejectHandoff(offer.handoffId, policy.reason ?? 'Denied by agent manifest').catch(() => {});
            return;
          }
        }

        if (!this.store.getHandoffSession(offer.handoffId)) {
          this.store.createHandoffSession({
            handoffId: offer.handoffId,
            sessionId: offer.sessionId,
            parentHandoffId: offer.parentHandoffId,
            contextGraphId: offer.contextGraphId,
            swmAssetUri: offer.swmAssetUri,
            fromPeerId: envelope.from.peerId,
            fromActorId: envelope.from.actorId,
            toPeerId: envelope.to.peerId,
            toActorId: envelope.to.actorId,
            state: 'OFFERED',
            ttlSeconds: offer.ttlSeconds,
            expiresAt: offer.expiresAt,
            objective: offer.objective,
          });
        }
        return;
      }

      case 'SESSION_HANDOFF_ACCEPT': {
        const accept = SessionHandoffAcceptPayloadSchema.parse(envelope.payload);
        const session = this.store.getHandoffSession(accept.handoffId);
        if (session) {
          if (envelope.from.peerId !== session.toPeerId) {
            throw this.engineErr(403, 'HANDOFF_SENDER_MISMATCH', 'Only the target peer can accept this handoff');
          }
          if (session.sessionId !== accept.sessionId) {
            throw this.engineErr(400, 'HANDOFF_SESSION_MISMATCH', 'Handoff sessionId does not match');
          }
          if (session.state !== 'OFFERED') {
            throw this.engineErr(409, 'HANDOFF_INVALID_STATE', `Cannot accept handoff in state ${session.state}`);
          }
          this.store.updateHandoffSession(accept.handoffId, {
            state: 'ACCEPTED',
            lockHolderActorId: accept.lockHolderActorId,
          });
        }
        return;
      }

      case 'SESSION_HANDOFF_REJECT': {
        const reject = SessionHandoffRejectPayloadSchema.parse(envelope.payload);
        const session = this.store.getHandoffSession(reject.handoffId);
        if (session) {
          if (envelope.from.peerId !== session.toPeerId && envelope.from.peerId !== session.fromPeerId) {
            throw this.engineErr(403, 'HANDOFF_SENDER_MISMATCH', 'Only a handoff participant can reject this handoff');
          }
          if (session.sessionId !== reject.sessionId) {
            throw this.engineErr(400, 'HANDOFF_SESSION_MISMATCH', 'Handoff sessionId does not match');
          }
          if (session.state !== 'OFFERED' && session.state !== 'ACCEPTED') {
            throw this.engineErr(409, 'HANDOFF_INVALID_STATE', `Cannot reject handoff in state ${session.state}`);
          }
          this.store.updateHandoffSession(reject.handoffId, {
            state: 'REJECTED',
            lockHolderActorId: null,
            rejectReason: reject.reason,
          });
        }
        return;
      }

      case 'SESSION_HANDOFF_COMPLETE': {
        const complete = SessionHandoffCompletePayloadSchema.parse(envelope.payload);
        const session = this.store.getHandoffSession(complete.handoffId);
        if (session) {
          if (envelope.from.peerId !== session.toPeerId) {
            throw this.engineErr(403, 'HANDOFF_SENDER_MISMATCH', 'Only the target peer can complete this handoff');
          }
          if (session.sessionId !== complete.sessionId) {
            throw this.engineErr(400, 'HANDOFF_SESSION_MISMATCH', 'Handoff sessionId does not match');
          }
          if (session.state !== 'ACCEPTED') {
            throw this.engineErr(409, 'HANDOFF_INVALID_STATE', `Cannot complete handoff in state ${session.state}`);
          }
          this.store.updateHandoffSession(complete.handoffId, {
            state: 'COMPLETED',
            lockHolderActorId: null,
            resultSwmUri: complete.resultSwmUri,
          });
        }
        return;
      }
    }
  }

  public async readContextFromSwm(handoffId: string): Promise<Record<string, unknown> | undefined> {
    const session = this.store.getHandoffSession(handoffId);
    if (!session) return undefined;
    const assetName = `handoff-ctx-${handoffId}`;
    const quads = await this.adapter.readSwmAssetQuads(session.contextGraphId, assetName);
    return extractHandoffJsonLdFromQuads(quads);
  }

  public async readResultFromSwm(handoffId: string): Promise<Record<string, unknown> | undefined> {
    const session = this.store.getHandoffSession(handoffId);
    if (!session) return undefined;
    const assetName = `handoff-res-${handoffId}`;
    const quads = await this.adapter.readSwmAssetQuads(session.contextGraphId, assetName);
    return extractHandoffJsonLdFromQuads(quads);
  }

  public async acceptHandoff(
    handoffId: string,
    acceptingActorId?: string,
    nowIso?: string,
  ): Promise<{ session: HandoffSession; contextDoc?: Record<string, unknown> }> {
    const existing = this.store.getHandoffSession(handoffId);
    if (!existing) throw this.engineErr(404, 'HANDOFF_NOT_FOUND', `Handoff ${handoffId} not found`);

    const localActor =
      this.messaging.resolveLocalActor(acceptingActorId ?? existing.toActorId) ??
      this.store.getSelfIdentity();
    if (localActor.kind === 'agent') {
      const policy = this.messaging.enforceAgentPolicy(
        localActor,
        existing.fromPeerId,
        existing.fromActorId,
      );
      if (!policy.allowed) {
        throw this.engineErr(403, 'AGENT_POLICY_DENIED', policy.reason ?? 'Denied by agent manifest');
      }
    }

    const identity = await this.messaging.syncNodeIdentity();
    const lockHolderActorId = acceptingActorId?.trim() || this.messaging.formatActorAddress(identity.peerId, localActor);
    const locked = this.store.acquireHandoffTurnLock(handoffId, lockHolderActorId, nowIso);
    const contextDoc = await this.readContextFromSwm(handoffId).catch(() => undefined);

    if (locked.fromPeerId !== identity.peerId) {
      const envelope = this.messaging.signOutgoingEnvelope({
        type: 'SESSION_HANDOFF_ACCEPT',
        conversationId: `grp:${locked.contextGraphId}`,
        fromPeerId: identity.peerId,
        fromActorId: lockHolderActorId,
        fromActorType: localActor.kind,
        toPeerId: locked.fromPeerId,
        toActorId: locked.fromActorId,
        toActorType: parseV10ActorId(locked.fromActorId)?.actorType ?? 'agent',
        payload: {
          sessionId: locked.sessionId,
          handoffId: locked.handoffId,
          lockHolderActorId,
          acceptedAt: new Date().toISOString(),
        },
      });
      await this.adapter.sendP2pEnvelope(locked.fromPeerId, envelope, { contextGraphId: locked.contextGraphId }).catch(() => {});
    }

    return { session: locked, ...(contextDoc ? { contextDoc } : {}) };
  }

  public async rejectHandoff(
    handoffId: string,
    reason: string,
    rejectingActorId?: string,
  ): Promise<HandoffSession> {
    const existing = this.store.getHandoffSession(handoffId);
    if (!existing) throw this.engineErr(404, 'HANDOFF_NOT_FOUND', `Handoff ${handoffId} not found`);

    const updated = this.store.updateHandoffSession(handoffId, {
      state: 'REJECTED',
      lockHolderActorId: null,
      rejectReason: reason,
    });
    const identity = await this.messaging.syncNodeIdentity();
    if (existing.fromPeerId !== identity.peerId) {
      const actor = this.messaging.resolveLocalActor(rejectingActorId ?? existing.toActorId) ?? this.store.getSelfIdentity();
      const envelope = this.messaging.signOutgoingEnvelope({
        type: 'SESSION_HANDOFF_REJECT',
        conversationId: `grp:${existing.contextGraphId}`,
        fromPeerId: identity.peerId,
        fromActorId: this.messaging.formatActorAddress(identity.peerId, actor),
        fromActorType: actor.kind,
        toPeerId: existing.fromPeerId,
        toActorId: existing.fromActorId,
        toActorType: parseV10ActorId(existing.fromActorId)?.actorType ?? 'agent',
        payload: {
          sessionId: existing.sessionId,
          handoffId: existing.handoffId,
          reason,
          rejectedAt: new Date().toISOString(),
        },
      });
      await this.adapter.sendP2pEnvelope(existing.fromPeerId, envelope, { contextGraphId: existing.contextGraphId }).catch(() => {});
    }
    return updated;
  }

  public async completeHandoff(
    handoffId: string,
    input: {
      completedByActorId?: string;
      outcome?: 'SUCCESS' | 'FAILED' | 'PARTIAL';
      summary: string;
      producedArtifacts?: Array<Omit<HandoffArtifactJsonLd, '@type'>>;
      /** Strictly explicit opt-in for on-chain Verifiable Memory anchoring. */
      anchorOnChain?: boolean;
    },
  ): Promise<{
    session: HandoffSession;
    resultDoc: HandoffResultJsonLd;
    envelope: UnifiedMessageEnvelope;
  }> {
    const existing = this.store.getHandoffSession(handoffId);
    if (!existing) throw this.engineErr(404, 'HANDOFF_NOT_FOUND', `Handoff ${handoffId} not found`);
    if (existing.state !== 'ACCEPTED' || !existing.lockHolderActorId) {
      throw this.engineErr(
        409,
        'HANDOFF_NOT_LOCKED',
        `Handoff ${handoffId} must be ACCEPTED with an active turn lock before completion`,
      );
    }

    const identity = await this.messaging.syncNodeIdentity();
    const actor =
      this.messaging.resolveLocalActor(input.completedByActorId ?? existing.lockHolderActorId) ??
      this.store.getSelfIdentity();
    const completedBy =
      input.completedByActorId?.trim() || this.messaging.formatActorAddress(identity.peerId, actor);

    if (existing.lockHolderActorId !== completedBy && existing.lockHolderActorId !== actor.actorId) {
      throw this.engineErr(
        409,
        'HANDOFF_LOCK_MISMATCH',
        `Turn lock is held by ${existing.lockHolderActorId}, not ${completedBy}`,
      );
    }

    const completedAt = new Date().toISOString();
    const resultDoc = buildHandoffResultJsonLd({
      sessionId: existing.sessionId,
      handoffId: existing.handoffId,
      completedBy,
      outcome: input.outcome ?? 'SUCCESS',
      summary: input.summary,
      producedArtifacts: input.producedArtifacts ?? [],
      completedAt,
    });

    const ctxCheck = validateInlineJsonLdContext(resultDoc as unknown as Record<string, unknown>);
    if (!ctxCheck.valid) {
      throw this.engineErr(400, 'INVALID_JSONLD_CONTEXT', ctxCheck.reason ?? 'Invalid inline @context');
    }

    const assetName = `handoff-res-${handoffId}`;
    const quads = buildHandoffJsonLdQuads(resultDoc as unknown as Record<string, unknown>);
    let resultSwmUri = `swm://${encodeURIComponent(existing.contextGraphId)}/${encodeURIComponent(assetName)}`;
    try {
      const published = await this.adapter.publishSwmQuads(existing.contextGraphId, assetName, quads);
      resultSwmUri = published.assetUri;
    } catch {
      // Offline resilient fallback
    }

    let anchoredUal: string | null = null;
    if (input.anchorOnChain === true) {
      const anchored = await this.adapter.anchorSwmAssetToVm(existing.contextGraphId, assetName);
      anchoredUal = anchored.ual ?? anchored.jobId ?? `vm:${assetName}`;
    }

    const updated = this.store.updateHandoffSession(handoffId, {
      state: 'COMPLETED',
      lockHolderActorId: null,
      resultSwmUri,
      anchoredUal,
    });

    const envelope = this.messaging.signOutgoingEnvelope({
      type: 'SESSION_HANDOFF_COMPLETE',
      conversationId: `grp:${existing.contextGraphId}`,
      fromPeerId: identity.peerId,
      fromActorId: completedBy,
      fromActorType: actor.kind,
      toPeerId: existing.fromPeerId,
      toActorId: existing.fromActorId,
      toActorType: parseV10ActorId(existing.fromActorId)?.actorType ?? 'agent',
      payload: {
        sessionId: existing.sessionId,
        handoffId: existing.handoffId,
        contextGraphId: existing.contextGraphId,
        resultSwmUri,
        outcome: input.outcome ?? 'SUCCESS',
        summary: input.summary,
        completedAt,
      },
    });

    if (existing.fromPeerId !== identity.peerId) {
      await this.adapter.sendP2pEnvelope(existing.fromPeerId, envelope, { contextGraphId: existing.contextGraphId }).catch(() => {});
    }

    return { session: updated, resultDoc, envelope };
  }

  public expireStaleHandoffs(nowIso?: string): HandoffSession[] {
    return this.store.expireStaleHandoffSessions(nowIso);
  }
}
