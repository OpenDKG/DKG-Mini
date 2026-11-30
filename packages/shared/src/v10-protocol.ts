// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';

export const AgentAllowedSendersSchema = z.enum([
  'owner_only',
  'friends',
  'specific_groups',
  'allowlist',
]);
export type AgentAllowedSenders = z.infer<typeof AgentAllowedSendersSchema>;

export const ContactFriendStatusSchema = z.enum([
  'PENDING_OUT',
  'PENDING_IN',
  'ACCEPTED',
  'REJECTED',
  'BLOCKED',
]);
export type ContactFriendStatus = z.infer<typeof ContactFriendStatusSchema>;

export const P2pMessageStatusSchema = z.enum([
  'QUEUED',
  'SENT',
  'DELIVERED',
  'READ',
  'FAILED',
]);
export type P2pMessageStatus = z.infer<typeof P2pMessageStatusSchema>;

export const UnifiedMessageTypeSchema = z.enum([
  'DIRECT_MESSAGE',
  'FRIEND_REQUEST',
  'FRIEND_ACCEPT',
  'FRIEND_REJECT',
  'GROUP_INVITE',
  'GROUP_KEY_ROTATE',
  'GROUP_MEMBER_REMOVED',
  'SESSION_HANDOFF_OFFER',
  'SESSION_HANDOFF_ACCEPT',
  'SESSION_HANDOFF_REJECT',
  'SESSION_HANDOFF_COMPLETE',
  'ACK',
]);
export type UnifiedMessageType = z.infer<typeof UnifiedMessageTypeSchema>;

export const EnvelopeEndpointSchema = z.object({
  peerId: z.string().min(1),
  actorId: z.string().min(1),
  actorType: z.enum(['human', 'agent', 'group']),
});
export type EnvelopeEndpoint = z.infer<typeof EnvelopeEndpointSchema>;

export const EnvelopeRoutingSchema = z.object({
  hopCount: z.number().int().min(0).default(0),
  maxHops: z.number().int().min(1).max(16).default(3),
  replyToMessageId: z.string().nullable().default(null),
});
export type EnvelopeRouting = z.infer<typeof EnvelopeRoutingSchema>;

export const UnifiedMessageEnvelopeSchema = z.object({
  protocolVersion: z.literal('1.0'),
  messageId: z.string().min(1),
  timestamp: z.string().min(10),
  type: UnifiedMessageTypeSchema,
  conversationId: z.string().min(1),
  from: EnvelopeEndpointSchema.extend({
    actorType: z.enum(['human', 'agent']),
  }),
  to: EnvelopeEndpointSchema,
  routing: EnvelopeRoutingSchema,
  payload: z.record(z.string(), z.unknown()).default({}),
  signature: z.string().min(1),
});
export type UnifiedMessageEnvelope = z.infer<typeof UnifiedMessageEnvelopeSchema>;
export type UnsignedUnifiedMessageEnvelope = Omit<UnifiedMessageEnvelope, 'signature'>;

export function formatV10ActorId(peerId: string, kind: 'human' | 'agent', slug = 'owner'): string {
  const cleanPeer = peerId.trim();
  const cleanSlug = slug
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/^agent:/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || (kind === 'human' ? 'owner' : 'agent');
  return kind === 'human' ? `${cleanPeer}:human:${cleanSlug}` : `${cleanPeer}:agent:${cleanSlug}`;
}

export function parseV10ActorId(
  actorId: string,
): { peerId: string; actorType: 'human' | 'agent'; slug: string } | null {
  const idx = actorId.indexOf(':human:');
  if (idx > 0) {
    return {
      peerId: actorId.slice(0, idx),
      actorType: 'human',
      slug: actorId.slice(idx + ':human:'.length),
    };
  }
  const aIdx = actorId.indexOf(':agent:');
  if (aIdx > 0) {
    return {
      peerId: actorId.slice(0, aIdx),
      actorType: 'agent',
      slug: actorId.slice(aIdx + ':agent:'.length),
    };
  }
  return null;
}

export const AgentManifestUpdateSchema = z.object({
  allowedSenders: AgentAllowedSendersSchema.optional(),
  allowlist: z.array(z.string().min(1)).max(128).optional(),
  canInitiateHandoff: z.boolean().optional(),
  autoReplyEnabled: z.boolean().optional(),
  maxRepliesPerMinute: z.number().int().min(1).max(120).optional(),
});
export type AgentManifestUpdate = z.infer<typeof AgentManifestUpdateSchema>;

export const GroupEncryptedPayloadSchema = z.object({
  keyVersion: z.number().int().min(1),
  alg: z.literal('AES-256-GCM'),
  nonce: z.string().min(12),
  tag: z.string().min(16),
  ct: z.string().min(1),
});
export type GroupEncryptedPayload = z.infer<typeof GroupEncryptedPayloadSchema>;

export const HandoffSessionStateSchema = z.enum([
  'OFFERED',
  'ACCEPTED',
  'REJECTED',
  'COMPLETED',
  'EXPIRED',
  'CANCELLED',
]);
export type HandoffSessionState = z.infer<typeof HandoffSessionStateSchema>;

export const HandoffSessionSchema = z.object({
  handoffId: z.string().min(1),
  sessionId: z.string().min(1),
  parentHandoffId: z.string().nullable().default(null),
  contextGraphId: z.string().min(1),
  swmAssetUri: z.string().min(1),
  fromPeerId: z.string().min(1),
  fromActorId: z.string().min(1),
  toPeerId: z.string().min(1),
  toActorId: z.string().min(1),
  state: HandoffSessionStateSchema,
  lockHolderActorId: z.string().nullable().default(null),
  ttlSeconds: z.number().int().min(1).max(86_400).default(300),
  expiresAt: z.string().min(10),
  objective: z.string().min(1),
  rejectReason: z.string().nullable().default(null),
  resultSwmUri: z.string().nullable().default(null),
  anchoredUal: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HandoffSession = z.infer<typeof HandoffSessionSchema>;

export const SessionHandoffOfferPayloadSchema = z.object({
  sessionId: z.string().min(1),
  handoffId: z.string().min(1),
  parentHandoffId: z.string().nullable().default(null),
  contextGraphId: z.string().min(1),
  swmAssetUri: z.string().min(1),
  objective: z.string().min(1).max(2000),
  ttlSeconds: z.number().int().min(1).max(86_400),
  expiresAt: z.string().min(10),
});
export type SessionHandoffOfferPayload = z.infer<typeof SessionHandoffOfferPayloadSchema>;

export const SessionHandoffAcceptPayloadSchema = z.object({
  sessionId: z.string().min(1),
  handoffId: z.string().min(1),
  lockHolderActorId: z.string().min(1),
  acceptedAt: z.string().min(10),
});
export type SessionHandoffAcceptPayload = z.infer<typeof SessionHandoffAcceptPayloadSchema>;

export const SessionHandoffRejectPayloadSchema = z.object({
  sessionId: z.string().min(1),
  handoffId: z.string().min(1),
  reason: z.string().min(1).max(500),
  rejectedAt: z.string().min(10),
});
export type SessionHandoffRejectPayload = z.infer<typeof SessionHandoffRejectPayloadSchema>;

export const SessionHandoffCompletePayloadSchema = z.object({
  sessionId: z.string().min(1),
  handoffId: z.string().min(1),
  contextGraphId: z.string().min(1),
  resultSwmUri: z.string().min(1),
  outcome: z.enum(['SUCCESS', 'FAILED', 'PARTIAL']).default('SUCCESS'),
  summary: z.string().min(1).max(8000),
  completedAt: z.string().min(10),
});
export type SessionHandoffCompletePayload = z.infer<typeof SessionHandoffCompletePayloadSchema>;

export const HANDOFF_CONTEXT_INLINE_JSONLD = {
  schema: 'https://schema.org/',
  prov: 'http://www.w3.org/ns/prov#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  ho: 'urn:dkg-msg:handoff:v1:',
  HandoffContext: 'ho:HandoffContext',
  HandoffTask: 'ho:HandoffTask',
  HandoffArtifact: 'ho:HandoffArtifact',
  HandoffDecision: 'ho:HandoffDecision',
  HandoffConstraints: 'ho:HandoffConstraints',
  sessionId: 'ho:sessionId',
  handoffId: 'ho:handoffId',
  parentHandoffId: 'ho:parentHandoffId',
  fromActor: { '@id': 'prov:wasAttributedTo', '@type': '@id' },
  toActor: { '@id': 'ho:targetActor', '@type': '@id' },
  objective: 'schema:description',
  summary: 'ho:summary',
  decisions: { '@id': 'ho:hasDecision', '@container': '@list' },
  openTasks: { '@id': 'ho:hasOpenTask', '@container': '@list' },
  artifacts: { '@id': 'ho:hasArtifact', '@container': '@set' },
  constraints: 'ho:hasConstraints',
  ttlSeconds: { '@id': 'ho:ttlSeconds', '@type': 'xsd:integer' },
  createdAt: { '@id': 'schema:dateCreated', '@type': 'xsd:dateTime' },
  expiresAt: { '@id': 'schema:expires', '@type': 'xsd:dateTime' },
  status: 'ho:status',
  taskId: 'ho:taskId',
  title: 'schema:name',
  priority: 'ho:priority',
  acceptanceCriteria: 'ho:acceptanceCriteria',
  rationale: 'ho:rationale',
  decidedAt: { '@id': 'ho:decidedAt', '@type': 'xsd:dateTime' },
  artifactType: 'ho:artifactType',
  uri: 'schema:url',
  sha256: 'ho:sha256',
  mimeType: 'schema:encodingFormat',
  allowedTools: { '@id': 'ho:allowedTools', '@container': '@set' },
  forbiddenActions: { '@id': 'ho:forbiddenActions', '@container': '@set' },
  maxHops: { '@id': 'ho:maxHops', '@type': 'xsd:integer' },
  anchorOnChain: { '@id': 'ho:anchorOnChain', '@type': 'xsd:boolean' },
} as const;

export const HANDOFF_RESULT_INLINE_JSONLD = {
  schema: 'https://schema.org/',
  prov: 'http://www.w3.org/ns/prov#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  ho: 'urn:dkg-msg:handoff:v1:',
  HandoffResult: 'ho:HandoffResult',
  HandoffArtifact: 'ho:HandoffArtifact',
  handoffId: 'ho:handoffId',
  sessionId: 'ho:sessionId',
  completedBy: { '@id': 'prov:wasAttributedTo', '@type': '@id' },
  outcome: 'ho:outcome',
  summary: 'ho:summary',
  producedArtifacts: { '@id': 'ho:producedArtifact', '@container': '@set' },
  completedAt: { '@id': 'schema:dateModified', '@type': 'xsd:dateTime' },
  artifactType: 'ho:artifactType',
  title: 'schema:name',
  uri: 'schema:url',
  sha256: 'ho:sha256',
} as const;

export const HandoffArtifactJsonLdSchema = z.object({
  '@type': z.literal('HandoffArtifact').default('HandoffArtifact'),
  artifactType: z.string().min(1),
  title: z.string().min(1),
  uri: z.string().min(1),
  sha256: z.string().optional(),
  mimeType: z.string().optional(),
});
export type HandoffArtifactJsonLd = z.infer<typeof HandoffArtifactJsonLdSchema>;

export const HandoffDecisionJsonLdSchema = z.object({
  '@type': z.literal('HandoffDecision').default('HandoffDecision'),
  title: z.string().min(1),
  rationale: z.string().min(1),
  decidedAt: z.string().min(10),
});
export type HandoffDecisionJsonLd = z.infer<typeof HandoffDecisionJsonLdSchema>;

export const HandoffTaskJsonLdSchema = z.object({
  '@type': z.literal('HandoffTask').default('HandoffTask'),
  taskId: z.string().min(1),
  title: z.string().min(1),
  priority: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  acceptanceCriteria: z.string().min(1),
});
export type HandoffTaskJsonLd = z.infer<typeof HandoffTaskJsonLdSchema>;

export const HandoffConstraintsJsonLdSchema = z.object({
  '@type': z.literal('HandoffConstraints').default('HandoffConstraints'),
  allowedTools: z.array(z.string()).default([]),
  forbiddenActions: z.array(z.string()).default(['onchain_publish']),
  maxHops: z.number().int().min(1).max(16).default(3),
  anchorOnChain: z.boolean().default(false),
});
export type HandoffConstraintsJsonLd = z.infer<typeof HandoffConstraintsJsonLdSchema>;

export const HandoffContextJsonLdSchema = z.object({
  '@context': z.record(z.string(), z.unknown()),
  '@id': z.string().min(1),
  '@type': z.literal('HandoffContext'),
  sessionId: z.string().min(1),
  handoffId: z.string().min(1),
  parentHandoffId: z.string().nullable().default(null),
  fromActor: z.string().min(1),
  toActor: z.string().min(1),
  status: HandoffSessionStateSchema,
  objective: z.string().min(1),
  summary: z.string().default(''),
  decisions: z.array(HandoffDecisionJsonLdSchema).default([]),
  openTasks: z.array(HandoffTaskJsonLdSchema).default([]),
  artifacts: z.array(HandoffArtifactJsonLdSchema).default([]),
  constraints: HandoffConstraintsJsonLdSchema,
  ttlSeconds: z.number().int().min(1),
  createdAt: z.string().min(10),
  expiresAt: z.string().min(10),
});
export type HandoffContextJsonLd = z.infer<typeof HandoffContextJsonLdSchema>;

export const HandoffResultJsonLdSchema = z.object({
  '@context': z.record(z.string(), z.unknown()),
  '@id': z.string().min(1),
  '@type': z.literal('HandoffResult'),
  sessionId: z.string().min(1),
  handoffId: z.string().min(1),
  completedBy: z.string().min(1),
  outcome: z.enum(['SUCCESS', 'FAILED', 'PARTIAL']),
  summary: z.string().min(1),
  producedArtifacts: z.array(HandoffArtifactJsonLdSchema).default([]),
  completedAt: z.string().min(10),
});
export type HandoffResultJsonLd = z.infer<typeof HandoffResultJsonLdSchema>;

/** Validates that a JSON-LD document carries a self-contained inline `@context` with core terms. */
export function validateInlineJsonLdContext(doc: Record<string, unknown>): { valid: boolean; reason?: string } {
  const ctx = doc['@context'];
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) {
    return { valid: false, reason: 'JSON-LD @context must be a self-contained inline object (no external URL)' };
  }
  const record = ctx as Record<string, unknown>;
  for (const key of ['schema', 'prov', 'xsd', 'ho']) {
    if (typeof record[key] !== 'string' || !String(record[key]).trim()) {
      return { valid: false, reason: `JSON-LD @context missing required namespace "${key}"` };
    }
  }
  return { valid: true };
}

export function buildHandoffContextJsonLd(input: {
  sessionId: string;
  handoffId: string;
  parentHandoffId?: string | null;
  fromActor: string;
  toActor: string;
  status?: z.infer<typeof HandoffSessionStateSchema>;
  objective: string;
  summary?: string;
  decisions?: Array<Omit<HandoffDecisionJsonLd, '@type'>>;
  openTasks?: Array<Omit<HandoffTaskJsonLd, '@type'>>;
  artifacts?: Array<Omit<HandoffArtifactJsonLd, '@type'>>;
  constraints?: Partial<Omit<HandoffConstraintsJsonLd, '@type'>>;
  ttlSeconds?: number;
  createdAt?: string;
  expiresAt?: string;
}): HandoffContextJsonLd {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const ttlSeconds = input.ttlSeconds ?? 300;
  const expiresAt =
    input.expiresAt ?? new Date(Date.parse(createdAt) + ttlSeconds * 1000).toISOString();

  const doc = HandoffContextJsonLdSchema.parse({
    '@context': { ...HANDOFF_CONTEXT_INLINE_JSONLD },
    '@id': `urn:dkg-msg:handoff:${input.handoffId}`,
    '@type': 'HandoffContext',
    sessionId: input.sessionId.startsWith('urn:') ? input.sessionId : `urn:dkg-msg:session:${input.sessionId}`,
    handoffId: input.handoffId,
    parentHandoffId: input.parentHandoffId ?? null,
    fromActor: input.fromActor.startsWith('urn:') ? input.fromActor : `urn:dkg-msg:actor:${input.fromActor}`,
    toActor: input.toActor.startsWith('urn:') ? input.toActor : `urn:dkg-msg:actor:${input.toActor}`,
    status: input.status ?? 'OFFERED',
    objective: input.objective,
    summary: input.summary ?? '',
    decisions: (input.decisions ?? []).map((d) => ({ '@type': 'HandoffDecision' as const, ...d })),
    openTasks: (input.openTasks ?? []).map((t) => ({ '@type': 'HandoffTask' as const, ...t })),
    artifacts: (input.artifacts ?? []).map((a) => ({ '@type': 'HandoffArtifact' as const, ...a })),
    constraints: {
      '@type': 'HandoffConstraints' as const,
      allowedTools: input.constraints?.allowedTools ?? [],
      forbiddenActions: input.constraints?.forbiddenActions ?? ['onchain_publish'],
      maxHops: input.constraints?.maxHops ?? 3,
      anchorOnChain: input.constraints?.anchorOnChain ?? false,
    },
    ttlSeconds,
    createdAt,
    expiresAt,
  });
  const check = validateInlineJsonLdContext(doc as unknown as Record<string, unknown>);
  if (!check.valid) {
    throw new Error(check.reason ?? 'Invalid inline JSON-LD context');
  }
  return doc;
}

export function buildHandoffResultJsonLd(input: {
  sessionId: string;
  handoffId: string;
  completedBy: string;
  outcome?: 'SUCCESS' | 'FAILED' | 'PARTIAL';
  summary: string;
  producedArtifacts?: Array<Omit<HandoffArtifactJsonLd, '@type'>>;
  completedAt?: string;
}): HandoffResultJsonLd {
  const completedAt = input.completedAt ?? new Date().toISOString();
  const doc = HandoffResultJsonLdSchema.parse({
    '@context': { ...HANDOFF_RESULT_INLINE_JSONLD },
    '@id': `urn:dkg-msg:handoff-result:${input.handoffId}`,
    '@type': 'HandoffResult',
    sessionId: input.sessionId.startsWith('urn:') ? input.sessionId : `urn:dkg-msg:session:${input.sessionId}`,
    handoffId: input.handoffId,
    completedBy: input.completedBy.startsWith('urn:') ? input.completedBy : `urn:dkg-msg:actor:${input.completedBy}`,
    outcome: input.outcome ?? 'SUCCESS',
    summary: input.summary,
    producedArtifacts: (input.producedArtifacts ?? []).map((a) => ({
      '@type': 'HandoffArtifact' as const,
      ...a,
    })),
    completedAt,
  });
  const check = validateInlineJsonLdContext(doc as unknown as Record<string, unknown>);
  if (!check.valid) {
    throw new Error(check.reason ?? 'Invalid inline JSON-LD context');
  }
  return doc;
}
