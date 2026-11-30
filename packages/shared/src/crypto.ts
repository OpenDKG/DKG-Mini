// SPDX-License-Identifier: GPL-3.0-or-later
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scryptSync,
  sign as edSign,
  verify as edVerify,
} from 'node:crypto';
import { z } from 'zod';
import {
  canonicalInviteCardSigningInput,
  encodeInviteCard,
  type ActorIdentity,
  type ActorInviteCardPayload,
} from './identity.js';
import { ActorKindSchema, WorkspaceItemSchema, WorkspaceModeSchema } from './schema.js';
import {
  GroupEncryptedPayloadSchema,
  UnifiedMessageEnvelopeSchema,
  type GroupEncryptedPayload,
  type UnifiedMessageEnvelope,
  type UnsignedUnifiedMessageEnvelope,
} from './v10-protocol.js';

/** Known public default/example passphrases that must never be used as SWM keys (#3). */
export const KNOWN_DEFAULT_TEAM_PASSPHRASES = new Set<string>([
  'dkg-mini-dev-passphrase-2026',
  'change-this-to-a-strong-team-passphrase',
]);

export function isDefaultTeamPassphrase(passphrase: string | undefined | null): boolean {
  if (!passphrase) return false;
  return KNOWN_DEFAULT_TEAM_PASSPHRASES.has(passphrase.trim().toLowerCase());
}

/** Standalone v2 payload envelope (used by direct encrypt/decrypt helpers and unit tests). */
export const EncryptedEnvelopeSchema = z.object({
  v: z.literal(2),
  alg: z.literal('aes-256-gcm'),
  kdf: z.literal('scrypt'),
  salt: z.string().min(16),
  iv: z.string().min(12),
  tag: z.string().min(16),
  ciphertext: z.string().min(1),
});
export type EncryptedEnvelope = z.infer<typeof EncryptedEnvelopeSchema>;

export const SwmSubGraphSchema = z.enum(['chat', 'tasks', 'decisions', 'code', 'meta']);
export type SwmSubGraph = z.infer<typeof SwmSubGraphSchema>;

/**
 * Minimal cleartext v2 SWM wire packet (#3, #16, #17, #18, #83).
 *
 * `mode`, `subGraph`, handles, recipient lists, and `item.id` live inside the encrypted
 * payload (`ct`) so passive observers on the DKG gossip topic do not see who talks to whom
 * or what item is being edited. The cleartext header is authenticated via both GCM AAD and
 * the sender's Ed25519 signature (`sig`).
 */
export const SwmWirePacketV2Schema = z.object({
  v: z.literal(2),
  alg: z.literal('aes-256-gcm'),
  sigAlg: z.literal('ed25519'),
  kid: z.string().min(8).max(64),
  /** Optional per-team scrypt salt (present only when encrypted with a passphrase-derived key). */
  kdfSalt: z.string().min(16).optional(),
  /** Opaque random packet identifier (never embeds itemId). */
  packetId: z.string().min(12).max(96),
  senderId: z.string().min(6),
  /** Raw 32-byte Ed25519 public key (base64url). */
  senderPublicKey: z.string().min(32),
  seq: z.number().int().min(1),
  timestamp: z.string().min(10),
  /** 12-byte AES-GCM IV (base64url). */
  nonce: z.string().min(12),
  /** 16-byte AES-GCM auth tag (base64url). */
  tag: z.string().min(16),
  /** Encrypted JSON payload (base64url). */
  ct: z.string().min(1),
  /** Ed25519 signature over canonical header + nonce + tag + ct (base64url). */
  sig: z.string().min(64),
});
export type SwmWirePacketV2 = z.infer<typeof SwmWirePacketV2Schema>;

/** Alias exported under the historical symbol name; strictly requires v2. */
export const SwmWirePacketSchema = SwmWirePacketV2Schema;
export type SwmWirePacket = SwmWirePacketV2;

export const SwmKeyGrantSchema = z.object({
  kind: z.literal('key_grant'),
  kid: z.string().min(8).max(64),
  recipientActorId: z.string().min(6),
  ephemeralPublicKey: z.string().min(32),
  nonce: z.string().min(12),
  tag: z.string().min(16),
  sealedKey: z.string().min(1),
});
export type SwmKeyGrant = z.infer<typeof SwmKeyGrantSchema>;

export const SwmPlaintextPayloadV2Schema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('item'),
    mode: WorkspaceModeSchema,
    subGraph: SwmSubGraphSchema,
    senderHandle: z.string().min(2),
    senderKind: ActorKindSchema,
    recipientId: z.string().optional(),
    recipientHandle: z.string().optional(),
    recipientKind: z.enum(['self', 'team', 'human', 'agent']).optional(),
    recipientIds: z.array(z.string()).optional(),
    recipientHandles: z.array(z.string()).optional(),
    /** Expanded member actorIds when sent to a named team (#104). */
    targetActorIds: z.array(z.string()).optional(),
    /** True only for explicit `@team` context-graph broadcasts (#104). */
    isBroadcast: z.boolean().default(false),
    item: WorkspaceItemSchema,
  }),
  z.object({
    kind: z.literal('key_rotation'),
    senderHandle: z.string().min(2),
    grants: z.array(SwmKeyGrantSchema),
  }),
]);
export type SwmPlaintextPayloadV2 = z.infer<typeof SwmPlaintextPayloadV2Schema>;

export interface SwmKeyRingEntry {
  kid: string;
  keyB64: string;
  source: 'random' | 'invite' | 'scrypt' | 'rotated';
  kdfSaltB64?: string;
  passphraseDigest?: string;
  createdAt: string;
  revoked?: boolean;
}

export interface SwmKeyRing {
  activeKid: string;
  keys: SwmKeyRingEntry[];
}

export interface SwmKeypair {
  publicKeyB64: string;
  privateKeyPkcs8B64: string;
}

/** Alias for clarity at call sites that distinguish SWM signing keys from encryption keys. */
export type SwmSigningKeypair = SwmKeypair;
export type SwmEncryptionKeypair = SwmKeypair;

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const KEY_GRANT_INFO = Buffer.from('dkg-mini-swm-key-grant-v2', 'utf8');

/**
 * Decodes PKCS#8 material stored as either standard base64 (deterministic identity keys)
 * or URL-safe base64 (locally generated keys).
 */
function decodePrivateKeyPkcs8B64(value: string): Buffer {
  return value.includes('+') || value.includes('/')
    ? Buffer.from(value, 'base64')
    : Buffer.from(value, 'base64url');
}

/** Stable short key identifier (`kid_<16 hex>`). */
export function computeKeyId(keyBytes: Buffer): string {
  if (keyBytes.length !== 32) {
    throw new Error('SWM AES-256-GCM key must be 32 bytes');
  }
  const digest = createHash('sha256').update('dkg-mini-kid-v2:').update(keyBytes).digest('hex');
  return `kid_${digest.slice(0, 16)}`;
}

export function generateSwmSalt(): Buffer {
  return randomBytes(16);
}

export function generateSwmKeyMaterial(): { kid: string; key: Buffer; keyB64: string } {
  const key = randomBytes(32);
  const kid = computeKeyId(key);
  return { kid, key, keyB64: key.toString('base64url') };
}

/** Memory-hard per-salt key derivation (scrypt) for explicit user-entered team passphrases (#16). */
export function deriveTeamKeyScrypt(teamPassphrase: string, salt: Buffer): Buffer {
  const trimmed = teamPassphrase?.trim() ?? '';
  if (trimmed.length < 8) {
    throw new Error('TEAM_SWM_PASSPHRASE must be at least 8 characters to encrypt/decrypt SWM packets.');
  }
  if (isDefaultTeamPassphrase(trimmed)) {
    throw new Error('Refusing built-in default or example SWM passphrase.');
  }
  if (salt.length < 16) {
    throw new Error('SWM KDF salt must be at least 16 bytes.');
  }
  return Buffer.from(
    scryptSync(Buffer.from(trimmed, 'utf8'), salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }),
  );
}

export function passphraseFingerprint(passphrase: string): string {
  return createHash('sha256').update('dkg-mini-pass-v2:').update(passphrase.trim(), 'utf8').digest('hex');
}

export function generateSwmSigningKeypair(): SwmKeypair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  return {
    publicKeyB64: rawPub.toString('base64url'),
    privateKeyPkcs8B64: pkcs8.toString('base64url'),
  };
}

export function generateSwmEncryptionKeypair(): SwmKeypair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  return {
    publicKeyB64: rawPub.toString('base64url'),
    privateKeyPkcs8B64: pkcs8.toString('base64url'),
  };
}

/**
 * Derives deterministic SWM identity signing (Ed25519) and encryption (X25519) keypairs
 * from an account seed. This keeps SWM peer key pinning stable across devices when the
 * same 12-word recovery phrase is restored.
 */
export function deriveSwmIdentityKeypairsFromSeed(seed: Uint8Array): {
  signing: SwmSigningKeypair;
  encryption: SwmEncryptionKeypair;
} {
  if (!seed || seed.length < 16) {
    throw new Error('SWM identity seed must be at least 16 bytes');
  }

  const seedBytes = Buffer.from(seed);
  const hkdfSalt = Buffer.from('dkg-mini-swm-identity-v1', 'utf8');

  const signSeed = Buffer.from(
    hkdfSync('sha256', seedBytes, hkdfSalt, Buffer.from('ed25519-sign', 'utf8'), 32),
  );
  const signingPkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, signSeed]);
  const signingPrivate = createPrivateKey({
    key: signingPkcs8Der,
    format: 'der',
    type: 'pkcs8',
  });
  const signingSpki = createPublicKey(signingPrivate).export({ format: 'der', type: 'spki' });
  const signingRawPublic = signingSpki.subarray(signingSpki.length - 32);

  const encSeed = Buffer.from(
    hkdfSync('sha256', seedBytes, hkdfSalt, Buffer.from('x25519-enc', 'utf8'), 32),
  );
  const encryptionPkcs8Der = Buffer.concat([X25519_PKCS8_PREFIX, encSeed]);
  const encryptionPrivate = createPrivateKey({
    key: encryptionPkcs8Der,
    format: 'der',
    type: 'pkcs8',
  });
  const encryptionSpki = createPublicKey(encryptionPrivate).export({
    format: 'der',
    type: 'spki',
  });
  const encryptionRawPublic = encryptionSpki.subarray(encryptionSpki.length - 32);

  return {
    signing: {
      publicKeyB64: signingRawPublic.toString('base64url'),
      privateKeyPkcs8B64: signingPkcs8Der.toString('base64'),
    },
    encryption: {
      publicKeyB64: encryptionRawPublic.toString('base64url'),
      privateKeyPkcs8B64: encryptionPkcs8Der.toString('base64'),
    },
  };
}

function ed25519PublicKeyFromRawB64(rawB64: string) {
  const raw = Buffer.from(rawB64, 'base64url');
  if (raw.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

function x25519PublicKeyFromRawB64(rawB64: string) {
  const raw = Buffer.from(rawB64, 'base64url');
  if (raw.length !== 32) throw new Error('X25519 public key must be 32 bytes');
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

export function buildSwmPacketAad(packet: {
  v: 2;
  alg: 'aes-256-gcm';
  sigAlg: 'ed25519';
  kid: string;
  kdfSalt?: string;
  packetId: string;
  senderId: string;
  senderPublicKey: string;
  seq: number;
  timestamp: string;
}): Buffer {
  return Buffer.from(
    JSON.stringify([
      packet.v,
      packet.alg,
      packet.sigAlg,
      packet.kid,
      packet.kdfSalt ?? '',
      packet.packetId,
      packet.senderId,
      packet.senderPublicKey,
      packet.seq,
      packet.timestamp,
    ]),
    'utf8',
  );
}

export function canonicalSignableBytesV2(packet: Omit<SwmWirePacketV2, 'sig'>): Buffer {
  return Buffer.from(
    JSON.stringify([
      'dkg-mini-swm-sig-v2',
      packet.v,
      packet.alg,
      packet.sigAlg,
      packet.kid,
      packet.kdfSalt ?? '',
      packet.packetId,
      packet.senderId,
      packet.senderPublicKey,
      packet.seq,
      packet.timestamp,
      packet.nonce,
      packet.tag,
      packet.ct,
    ]),
    'utf8',
  );
}

export function verifySwmPacketV2Signature(packet: SwmWirePacketV2): boolean {
  try {
    const pubKey = ed25519PublicKeyFromRawB64(packet.senderPublicKey);
    const { sig, ...unsigned } = packet;
    const msg = canonicalSignableBytesV2(unsigned);
    const sigBytes = Buffer.from(sig, 'base64url');
    if (sigBytes.length !== 64) return false;
    return edVerify(null, msg, pubKey, sigBytes);
  } catch {
    return false;
  }
}

export function encryptSwmPacketV2(input: {
  payload: SwmPlaintextPayloadV2;
  key: Buffer;
  kid: string;
  kdfSalt?: string;
  senderId: string;
  senderSigningKey: SwmKeypair;
  seq: number;
  timestamp?: string;
  packetId?: string;
}): SwmWirePacketV2 {
  if (input.key.length !== 32) throw new Error('SWM AES-256-GCM key must be 32 bytes');
  const timestamp = input.timestamp ?? new Date().toISOString();
  const packetId = input.packetId ?? `swm2_${randomBytes(12).toString('hex')}`;
  const nonce = randomBytes(12);
  const header = {
    v: 2 as const,
    alg: 'aes-256-gcm' as const,
    sigAlg: 'ed25519' as const,
    kid: input.kid,
    ...(input.kdfSalt ? { kdfSalt: input.kdfSalt } : {}),
    packetId,
    senderId: input.senderId,
    senderPublicKey: input.senderSigningKey.publicKeyB64,
    seq: input.seq,
    timestamp,
  };
  const aad = buildSwmPacketAad(header);
  const cipher = createCipheriv('aes-256-gcm', input.key, nonce);
  cipher.setAAD(aad);
  const plaintext = JSON.stringify(SwmPlaintextPayloadV2Schema.parse(input.payload));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const unsigned: Omit<SwmWirePacketV2, 'sig'> = {
    ...header,
    nonce: nonce.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  };
  const privateKey = createPrivateKey({
    key: decodePrivateKeyPkcs8B64(input.senderSigningKey.privateKeyPkcs8B64),
    format: 'der',
    type: 'pkcs8',
  });
  const sig = edSign(null, canonicalSignableBytesV2(unsigned), privateKey).toString('base64url');
  return SwmWirePacketV2Schema.parse({ ...unsigned, sig });
}

export function decryptSwmPacketV2(packet: SwmWirePacketV2, key: Buffer): SwmPlaintextPayloadV2 {
  const parsed = SwmWirePacketV2Schema.parse(packet);
  if (!verifySwmPacketV2Signature(parsed)) {
    throw new Error('Invalid SWM v2 packet signature');
  }
  if (key.length !== 32) {
    throw new Error('SWM AES-256-GCM key must be 32 bytes');
  }
  const aad = buildSwmPacketAad(parsed);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.nonce, 'base64url'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64url'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(parsed.ct, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
  return SwmPlaintextPayloadV2Schema.parse(JSON.parse(plaintext));
}

/** Seals a rotated 32-byte team key to a peer's X25519 public key using ephemeral ECDH + HKDF + AES-256-GCM. */
export function sealTeamKeyForPeer(input: {
  recipientActorId: string;
  recipientEncPublicKeyB64: string;
  kid: string;
  teamKey: Buffer;
}): SwmKeyGrant {
  if (input.teamKey.length !== 32) throw new Error('Team key must be 32 bytes');
  const eph = generateKeyPairSync('x25519');
  const ephSpki = eph.publicKey.export({ format: 'der', type: 'spki' });
  const ephRaw = ephSpki.subarray(ephSpki.length - 32).toString('base64url');
  const peerPub = x25519PublicKeyFromRawB64(input.recipientEncPublicKeyB64);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: peerPub });
  const wrapKey = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.from(`${input.kid}:${input.recipientActorId}`, 'utf8'),
      KEY_GRANT_INFO,
      32,
    ),
  );
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', wrapKey, nonce);
  cipher.setAAD(Buffer.from(`${input.kid}:${input.recipientActorId}:${ephRaw}`, 'utf8'));
  const sealed = Buffer.concat([cipher.update(input.teamKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  return SwmKeyGrantSchema.parse({
    kind: 'key_grant',
    kid: input.kid,
    recipientActorId: input.recipientActorId,
    ephemeralPublicKey: ephRaw,
    nonce: nonce.toString('base64url'),
    tag: tag.toString('base64url'),
    sealedKey: sealed.toString('base64url'),
  });
}

/** Unseals a rotated 32-byte team key addressed to the local actor. */
export function unsealTeamKeyFromPeer(
  grant: SwmKeyGrant,
  recipientEncPrivateKeyPkcs8B64: string,
): Buffer {
  const parsed = SwmKeyGrantSchema.parse(grant);
  const priv = createPrivateKey({
    key: decodePrivateKeyPkcs8B64(recipientEncPrivateKeyPkcs8B64),
    format: 'der',
    type: 'pkcs8',
  });
  const ephPub = x25519PublicKeyFromRawB64(parsed.ephemeralPublicKey);
  const shared = diffieHellman({ privateKey: priv, publicKey: ephPub });
  const wrapKey = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.from(`${parsed.kid}:${parsed.recipientActorId}`, 'utf8'),
      KEY_GRANT_INFO,
      32,
    ),
  );
  const decipher = createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(parsed.nonce, 'base64url'));
  decipher.setAAD(
    Buffer.from(`${parsed.kid}:${parsed.recipientActorId}:${parsed.ephemeralPublicKey}`, 'utf8'),
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64url'));
  const key = Buffer.concat([
    decipher.update(Buffer.from(parsed.sealedKey, 'base64url')),
    decipher.final(),
  ]);
  if (key.length !== 32) throw new Error('Unsealed team key has invalid length');
  return key;
}

/** Encrypts a standalone UTF-8 JSON payload using scrypt + per-message salt + AES-256-GCM + AAD (v2). */
export function encryptSwmPayload(plaintextJson: string, teamPassphrase: string): EncryptedEnvelope {
  const salt = generateSwmSalt();
  const key = deriveTeamKeyScrypt(teamPassphrase, salt);
  const iv = randomBytes(12);
  const saltB64 = salt.toString('base64url');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify([2, 'aes-256-gcm', 'scrypt', saltB64]), 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintextJson, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 2,
    alg: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: saltB64,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ciphertext: encrypted.toString('base64url'),
  };
}

/** Decrypts a v2 standalone encrypted payload (rejects v1 envelopes). */
export function decryptSwmPayload(envelope: EncryptedEnvelope, teamPassphrase: string): string {
  const parsed = EncryptedEnvelopeSchema.parse(envelope);
  const key = deriveTeamKeyScrypt(teamPassphrase, Buffer.from(parsed.salt, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64url'));
  decipher.setAAD(Buffer.from(JSON.stringify([parsed.v, parsed.alg, parsed.kdf, parsed.salt]), 'utf8'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(parsed.ciphertext, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export const LoginAssertionPayloadSchema = z.object({
  v: z.literal(1),
  iss: z.string().min(1),
  sub: z.string().min(6),
  handle: z.string().min(3),
  publicKey: z.string().min(64).max(64).optional(),
  emailVerified: z.boolean().optional(),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string().min(8),
});
export type LoginAssertionPayload = z.infer<typeof LoginAssertionPayloadSchema>;

function buildUnsignedInviteCardPayload(
  actor: ActorIdentity,
  loginAssertion?: string,
): Omit<ActorInviteCardPayload, 'sig'> {
  return {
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
    ...(loginAssertion ? { loginAssertion } : {}),
  };
}

export function signInviteCard(
  actor: ActorIdentity,
  signingKeyPkcs8B64: string,
  opts?: { loginAssertion?: string },
): string {
  const loginAssertion = opts?.loginAssertion;
  const payload = buildUnsignedInviteCardPayload(actor, loginAssertion);
  const signingInput = canonicalInviteCardSigningInput(payload);
  const privateKey = createPrivateKey({
    key: decodePrivateKeyPkcs8B64(signingKeyPkcs8B64),
    format: 'der',
    type: 'pkcs8',
  });
  const sig = edSign(null, Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url');
  return encodeInviteCard(actor, {
    sig,
    ...(loginAssertion ? { loginAssertion } : {}),
  });
}

export function verifyInviteCardSignature(
  payload: ActorInviteCardPayload,
): { status: 'verified' | 'unsigned' | 'invalid'; reason?: string } {
  if (!payload.sig) {
    return { status: 'unsigned' };
  }
  if (!payload.swmPublicKey) {
    return { status: 'invalid', reason: 'Signed invite card is missing swmPublicKey' };
  }

  const sigBytes = Buffer.from(payload.sig, 'base64url');
  if (sigBytes.length !== 64) {
    return { status: 'invalid', reason: 'Invalid Ed25519 invite card signature length' };
  }

  try {
    const publicKey = ed25519PublicKeyFromRawB64(payload.swmPublicKey);
    const { sig: _sig, ...unsigned } = payload;
    const signingInput = canonicalInviteCardSigningInput(unsigned);
    const ok = edVerify(null, Buffer.from(signingInput, 'utf8'), publicKey, sigBytes);
    return ok
      ? { status: 'verified' }
      : { status: 'invalid', reason: 'Invalid Ed25519 invite card signature' };
  } catch (err) {
    return {
      status: 'invalid',
      reason: err instanceof Error ? err.message : 'Invalid Ed25519 invite card signature',
    };
  }
}

function decodeAuthPublicKey(authPublicKey: string): Buffer {
  const trimmed = authPublicKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const raw = Buffer.from(trimmed, 'base64url');
  if (raw.length !== 32) {
    throw new Error('Auth public key must be 32 raw bytes');
  }
  return raw;
}

export function verifyLoginAssertion(
  token: string,
  authPublicKey: string,
  opts?: {
    nowSec?: number;
    expectedActorId?: string;
    expectedHandle?: string;
    expectedPublicKeyHex?: string;
  },
): { valid: true; payload: LoginAssertionPayload } | { valid: false; reason: string } {
  const parts = token.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'Invalid login assertion format' };
  }
  const [payloadPartEncoded, sigPartEncoded] = parts;

  let payloadPart: string;
  try {
    payloadPart = Buffer.from(payloadPartEncoded, 'base64url').toString('utf8');
  } catch {
    return { valid: false, reason: 'Invalid login assertion payload encoding' };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(payloadPart);
  } catch {
    return { valid: false, reason: 'Invalid login assertion payload JSON' };
  }

  const parsed = LoginAssertionPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { valid: false, reason: 'Invalid login assertion payload' };
  }
  const payload = parsed.data;

  const sigBytes = Buffer.from(sigPartEncoded, 'base64url');
  if (sigBytes.length !== 64) {
    return { valid: false, reason: 'Invalid login assertion signature length' };
  }

  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, decodeAuthPublicKey(authPublicKey)]),
      format: 'der',
      type: 'spki',
    });
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : 'Invalid auth public key',
    };
  }

  const verified = edVerify(null, Buffer.from(payloadPartEncoded, 'utf8'), publicKey, sigBytes);
  if (!verified) {
    return { valid: false, reason: 'Login assertion signature verification failed' };
  }

  const nowSec = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  if (payload.exp <= payload.iat) {
    return { valid: false, reason: 'Invalid login assertion expiry window' };
  }
  if (payload.exp <= nowSec - 30) {
    return { valid: false, reason: 'Login assertion expired' };
  }
  if (payload.iat > nowSec + 60) {
    return { valid: false, reason: 'Login assertion issued in the future' };
  }
  if (opts?.expectedActorId && payload.sub !== opts.expectedActorId) {
    return { valid: false, reason: 'Login assertion actor mismatch' };
  }
  if (opts?.expectedHandle && payload.handle.toLowerCase() !== opts.expectedHandle.trim().toLowerCase()) {
    return { valid: false, reason: 'Login assertion handle mismatch' };
  }
  if (opts?.expectedPublicKeyHex) {
    if (
      !payload.publicKey ||
      payload.publicKey.toLowerCase() !== opts.expectedPublicKeyHex.trim().toLowerCase()
    ) {
      return { valid: false, reason: 'Login assertion public key mismatch' };
    }
  }

  return { valid: true, payload };
}

/** Deterministic sorted-key JSON serialization for Ed25519 envelope signing. */
export function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonString(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(obj[k])}`).join(',')}}`;
}

/** Deterministic 1-on-1 DM conversation identifier from either pair of peer/actor IDs. */
export function computeDmConversationId(peerOrActorA: string, peerOrActorB: string): string {
  const sorted = [peerOrActorA.trim(), peerOrActorB.trim()].sort();
  const digest = createHash('sha256')
    .update('dkg-v10-dm:')
    .update(sorted[0])
    .update('\0')
    .update(sorted[1])
    .digest('hex');
  return `dm:${digest.slice(0, 24)}`;
}

function envelopeSigningBytes(unsigned: UnsignedUnifiedMessageEnvelope): Buffer {
  return Buffer.from(`dkg-v10-envelope-v1\n${canonicalJsonString(unsigned)}`, 'utf8');
}

export function signUnifiedEnvelope(
  unsigned: UnsignedUnifiedMessageEnvelope,
  signingKey: SwmKeypair,
): UnifiedMessageEnvelope {
  const privateKey = createPrivateKey({
    key: decodePrivateKeyPkcs8B64(signingKey.privateKeyPkcs8B64),
    format: 'der',
    type: 'pkcs8',
  });
  const sig = edSign(null, envelopeSigningBytes(unsigned), privateKey).toString('base64url');
  return UnifiedMessageEnvelopeSchema.parse({ ...unsigned, signature: sig });
}

export function verifyUnifiedEnvelopeSignature(
  envelope: UnifiedMessageEnvelope,
  senderPublicKeyB64: string,
): boolean {
  try {
    const parsed = UnifiedMessageEnvelopeSchema.parse(envelope);
    const pubKey = ed25519PublicKeyFromRawB64(senderPublicKeyB64);
    const sigBytes = Buffer.from(parsed.signature, 'base64url');
    if (sigBytes.length !== 64) return false;
    const { signature: _sig, ...unsigned } = parsed;
    return edVerify(null, envelopeSigningBytes(unsigned), pubKey, sigBytes);
  } catch {
    return false;
  }
}

export function encryptGroupPayload(
  plaintext: Record<string, unknown>,
  keyBytes: Buffer,
  groupId: string,
  keyVersion: number,
): GroupEncryptedPayload {
  if (keyBytes.length !== 32) {
    throw new Error('Group AES-256-GCM key must be 32 bytes');
  }
  const nonce = randomBytes(12);
  const aad = Buffer.from(JSON.stringify(['dkg-v10-group-v1', groupId, keyVersion]), 'utf8');
  const cipher = createCipheriv('aes-256-gcm', keyBytes, nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(JSON.stringify(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return GroupEncryptedPayloadSchema.parse({
    keyVersion,
    alg: 'AES-256-GCM',
    nonce: nonce.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  });
}

export function decryptGroupPayload<T extends Record<string, unknown> = Record<string, unknown>>(
  encrypted: GroupEncryptedPayload,
  keyBytes: Buffer,
  groupId: string,
): T {
  const parsed = GroupEncryptedPayloadSchema.parse(encrypted);
  if (keyBytes.length !== 32) {
    throw new Error('Group AES-256-GCM key must be 32 bytes');
  }
  const aad = Buffer.from(JSON.stringify(['dkg-v10-group-v1', groupId, parsed.keyVersion]), 'utf8');
  const decipher = createDecipheriv('aes-256-gcm', keyBytes, Buffer.from(parsed.nonce, 'base64url'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64url'));
  const plainBuf = Buffer.concat([
    decipher.update(Buffer.from(parsed.ct, 'base64url')),
    decipher.final(),
  ]);
  return JSON.parse(plainBuf.toString('utf8')) as T;
}
