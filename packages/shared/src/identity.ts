// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import {
  ActorKindSchema,
  AgentRuntimeSchema,
  TrustLevelSchema,
  type ActorKind,
} from './schema.js';

/**
 * Valid human handles: `@name` (e.g. `@marko`, `@51-50`)
 * Valid agent handles: `@owner/agent` or `@agent:name` (e.g. `@marko/opencode`, `@agent:axiom-reviewer`)
 */
const HUMAN_HANDLE_REGEX = /^@[a-z0-9][a-z0-9._-]{1,31}$/;
const AGENT_HANDLE_REGEX = /^@(?:[a-z0-9][a-z0-9._-]{1,31}\/[a-z0-9][a-z0-9._-]{1,31}|agent:[a-z0-9][a-z0-9._-]{1,31})$/;

export const ActorIdentitySchema = z.object({
  actorId: z.string().min(6),
  kind: ActorKindSchema,
  handle: z.string().min(3),
  displayName: z.string().min(1).max(64),
  email: z.string().email().optional(),
  emailVerified: z.boolean().optional(),
  ownerActorId: z.string().optional(),
  agentRuntime: AgentRuntimeSchema.optional(),
  dkgPeerId: z.string().optional(),
  /** Base64url-encoded 32-byte Ed25519 public key used to authenticate SWM packets. */
  swmPublicKey: z.string().min(32).optional(),
  /** Base64url-encoded 32-byte X25519 public key used to seal rotated team keys. */
  swmEncPublicKey: z.string().min(32).optional(),
  capabilities: z.array(z.string()).default([]),
  trustLevel: TrustLevelSchema.default('known'),
  autoAcceptHandoffs: z.boolean().default(false),
  blocked: z.boolean().optional(),
  allowedSenders: z.enum(['owner_only', 'friends', 'specific_groups', 'allowlist']).optional(),
  allowlist: z.array(z.string()).optional(),
  canInitiateHandoff: z.boolean().optional(),
  autoReplyEnabled: z.boolean().optional(),
  maxRepliesPerMinute: z.number().int().min(1).max(120).optional(),
  friendStatus: z.enum(['PENDING_OUT', 'PENDING_IN', 'ACCEPTED', 'REJECTED', 'BLOCKED']).optional(),
  relayMultiaddrs: z.array(z.string()).optional(),
  createdAt: z.string(),
});
export type ActorIdentity = z.infer<typeof ActorIdentitySchema>;

export const ActorInviteCardPayloadSchema = z.object({
  v: z.literal(1),
  actorId: z.string().min(6),
  kind: ActorKindSchema,
  handle: z.string().min(3),
  displayName: z.string().min(1).max(64),
  email: z.string().email().optional(),
  emailVerified: z.boolean().optional(),
  agentRuntime: AgentRuntimeSchema.optional(),
  dkgPeerId: z.string().optional(),
  /** Base64url-encoded 32-byte Ed25519 public key used to authenticate SWM packets. */
  swmPublicKey: z.string().min(32).optional(),
  /** Base64url-encoded 32-byte X25519 public key used to seal rotated team keys. */
  swmEncPublicKey: z.string().min(32).optional(),
  capabilities: z.array(z.string()).default([]),
  sig: z.string().min(64).max(160).optional(),
  loginAssertion: z.string().min(32).max(2048).optional(),
});
export type ActorInviteCardPayload = z.infer<typeof ActorInviteCardPayloadSchema>;

export function canonicalInviteCardSigningInput(
  payload: Omit<ActorInviteCardPayload, 'sig'>,
): string {
  return (
    'dkg-mini-invite-v1\n' +
    JSON.stringify({
      v: payload.v,
      actorId: payload.actorId,
      kind: payload.kind,
      handle: payload.handle,
      displayName: payload.displayName,
      email: payload.email ?? null,
      emailVerified: payload.emailVerified ?? null,
      agentRuntime: payload.agentRuntime ?? null,
      dkgPeerId: payload.dkgPeerId ?? null,
      swmPublicKey: payload.swmPublicKey ?? null,
      swmEncPublicKey: payload.swmEncPublicKey ?? null,
      capabilities: payload.capabilities ?? [],
      loginAssertion: payload.loginAssertion ?? null,
    })
  );
}

export function normalizeHandle(raw: string, kind: ActorKind = 'human'): string {
  const trimmed = raw.trim().toLowerCase().replace(/\s+/g, '-');
  const withAt = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
  if (kind === 'agent' && !withAt.includes('/') && !withAt.startsWith('@agent:')) {
    return `@agent:${withAt.slice(1)}`;
  }
  return withAt;
}

export function validateHandle(handle: string, kind?: ActorKind): { valid: boolean; inferredKind?: ActorKind; reason?: string } {
  const normalized = handle.trim().toLowerCase();
  if (AGENT_HANDLE_REGEX.test(normalized)) {
    if (kind && kind !== 'agent') {
      return { valid: false, reason: 'Handle matches agent syntax (@owner/agent or @agent:name) but kind is human.' };
    }
    return { valid: true, inferredKind: 'agent' };
  }
  if (HUMAN_HANDLE_REGEX.test(normalized)) {
    if (kind === 'agent') {
      return { valid: false, reason: 'Agent handles must use @owner/agent or @agent:name format.' };
    }
    return { valid: true, inferredKind: 'human' };
  }
  return {
    valid: false,
    reason: 'Handle must start with @ and use lowercase letters, digits, ., _, - (agents: @owner/agent or @agent:name).',
  };
}

export function generateActorId(kind: ActorKind): string {
  const prefix = kind === 'human' ? 'dkgm_u_' : 'dkgm_a_';
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}${hex}`;
}

function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): string {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((encoded.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export const INVITE_CARD_PREFIX = 'dkgmini://actor/';

export function encodeInviteCard(
  actor: ActorIdentity,
  opts?: { sig?: string; loginAssertion?: string },
): string {
  const payload: ActorInviteCardPayload = {
    v: 1,
    actorId: actor.actorId,
    kind: actor.kind,
    handle: actor.handle,
    displayName: actor.displayName,
    ...(actor.email ? { email: actor.email } : {}),
    ...(actor.emailVerified !== undefined ? { emailVerified: actor.emailVerified } : {}),
    ...(actor.agentRuntime ? { agentRuntime: actor.agentRuntime } : {}),
    ...(actor.dkgPeerId ? { dkgPeerId: actor.dkgPeerId } : {}),
    ...(actor.swmPublicKey ? { swmPublicKey: actor.swmPublicKey } : {}),
    ...(actor.swmEncPublicKey ? { swmEncPublicKey: actor.swmEncPublicKey } : {}),
    capabilities: actor.capabilities,
    ...(opts?.sig ? { sig: opts.sig } : {}),
    ...(opts?.loginAssertion ? { loginAssertion: opts.loginAssertion } : {}),
  };
  return `${INVITE_CARD_PREFIX}${toBase64Url(JSON.stringify(payload))}`;
}

export function decodeInviteCard(uri: string): ActorInviteCardPayload {
  const trimmed = uri.trim();
  if (!trimmed.startsWith(INVITE_CARD_PREFIX)) {
    throw new Error('Invalid invite card URI prefix; expected dkgmini://actor/...');
  }
  const encoded = trimmed.slice(INVITE_CARD_PREFIX.length);
  if (!encoded) {
    throw new Error('Invite card payload is empty');
  }
  const parsedJson = JSON.parse(fromBase64Url(encoded));
  const payload = ActorInviteCardPayloadSchema.parse(parsedJson);
  const check = validateHandle(payload.handle, payload.kind);
  if (!check.valid) {
    throw new Error(check.reason ?? 'Invalid handle inside invite card');
  }
  return payload;
}

export const RAW_DKG_ACTOR_ID_REGEX = /^dkgm_(u|a)_[a-z0-9_-]{6,64}$/i;

export function parseRawDkgActorId(
  raw: string,
): { valid: true; actorId: string; kind: ActorKind } | { valid: false } {
  const trimmed = (raw ?? '').trim();
  if (!RAW_DKG_ACTOR_ID_REGEX.test(trimmed)) return { valid: false };
  const kind: ActorKind = trimmed.slice(5, 6).toLowerCase() === 'a' ? 'agent' : 'human';
  const actorId = `dkgm_${kind === 'agent' ? 'a' : 'u'}_${trimmed.slice(7)}`;
  return { valid: true, actorId, kind };
}
