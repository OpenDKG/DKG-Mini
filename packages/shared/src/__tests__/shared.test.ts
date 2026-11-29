// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  decodeInviteCard,
  encodeInviteCard,
  generateActorId,
  normalizeHandle,
  validateHandle,
  type ActorIdentity,
} from '../identity.js';
import {
  decryptSwmPacketV2,
  decryptSwmPayload,
  deriveSwmIdentityKeypairsFromSeed,
  encryptSwmPacketV2,
  encryptSwmPayload,
  sealTeamKeyForPeer,
  signInviteCard,
  unsealTeamKeyFromPeer,
  verifyInviteCardSignature,
  verifyLoginAssertion,
  verifySwmPacketV2Signature,
} from '../crypto.js';
import {
  BlackboxStatusSchema,
  DaemonWsEventSchema,
  DkgStatusSchema,
  ServiceHealthEntrySchema,
  ServiceHealthStateSchema,
  ServicesHealthSnapshotSchema,
  type ServiceHealthEntry,
  type ServicesHealthSnapshot,
} from '../protocol.js';

describe('@dkg-mini/shared identity', () => {
  it('validates human and agent handles accurately', () => {
    expect(validateHandle('@marko', 'human').valid).toBe(true);
    expect(validateHandle('@51-50', 'human').valid).toBe(true);
    expect(validateHandle('@marko/opencode', 'agent').valid).toBe(true);
    expect(validateHandle('@agent:axiom-guard', 'agent').valid).toBe(true);
    expect(validateHandle('@marko', 'agent').valid).toBe(false);
    expect(validateHandle('@marko/opencode', 'human').valid).toBe(false);
    expect(normalizeHandle('Marko Petrovic', 'human')).toBe('@marko-petrovic');
    expect(normalizeHandle('planner', 'agent')).toBe('@agent:planner');
  });

  it('round-trips actor invite cards', () => {
    const actor: ActorIdentity = {
      actorId: generateActorId('agent'),
      kind: 'agent',
      handle: '@51-50/opencode',
      displayName: 'OpenCode Runner',
      agentRuntime: 'opencode',
      capabilities: ['code', 'test', 'handoff'],
      trustLevel: 'self',
      autoAcceptHandoffs: false,
      createdAt: new Date().toISOString(),
    };
    const uri = encodeInviteCard(actor);
    expect(uri.startsWith('dkgmini://actor/')).toBe(true);
    const decoded = decodeInviteCard(uri);
    expect(decoded.actorId).toBe(actor.actorId);
    expect(decoded.handle).toBe('@51-50/opencode');
    expect(decoded.kind).toBe('agent');
    expect(decoded.capabilities).toEqual(['code', 'test', 'handoff']);
  });
});

describe('@dkg-mini/shared AES-256-GCM SWM crypto', () => {
  it('encrypts and decrypts payloads cleanly', () => {
    const secret = 'super-strong-team-passphrase-2026';
    const payload = JSON.stringify({ title: 'Review PR #42', mode: 'handoff', steps: 5 });
    const envelope = encryptSwmPayload(payload, secret);
    expect(envelope.alg).toBe('aes-256-gcm');
    expect(envelope.ciphertext).not.toContain('Review PR');
    expect(decryptSwmPayload(envelope, secret)).toBe(payload);
  });

  it('rejects wrong passphrase or tampered ciphertext', () => {
    const envelope = encryptSwmPayload('{"secret":true}', 'correct-passphrase-123');
    expect(() => decryptSwmPayload(envelope, 'wrong-passphrase-123')).toThrow();
    const tampered = { ...envelope, ciphertext: envelope.ciphertext.slice(0, -2) + 'aa' };
    expect(() => decryptSwmPayload(tampered, 'correct-passphrase-123')).toThrow();
  });
});

const buildEntry = (service: 'blackbox' | 'dkg'): ServiceHealthEntry => ({
  service,
  state: 'running',
  summary: `${service} healthy`,
  detail: `${service} reachable`,
  autoRepairEnabled: true,
  repairing: false,
  repairAttempts: 0,
  lastCheckedAt: new Date().toISOString(),
});

const buildSnapshot = (): ServicesHealthSnapshot => ({
  overall: 'running',
  blackbox: buildEntry('blackbox'),
  dkg: buildEntry('dkg'),
  updatedAt: new Date().toISOString(),
});

describe('@dkg-mini/shared service health schemas', () => {
  it('exposes the running/degraded/offline enum', () => {
    expect(ServiceHealthStateSchema.options).toEqual(['running', 'degraded', 'offline']);
    expect(ServiceHealthStateSchema.safeParse('running').success).toBe(true);
    expect(ServiceHealthStateSchema.safeParse('degraded').success).toBe(true);
    expect(ServiceHealthStateSchema.safeParse('offline').success).toBe(true);
    expect(ServiceHealthStateSchema.safeParse('bogus').success).toBe(false);
  });

  it('parses a valid ServicesHealthSnapshot with both entries', () => {
    const snapshot = buildSnapshot();
    const parsed = ServicesHealthSnapshotSchema.safeParse(snapshot);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.overall).toBe('running');
      expect(parsed.data.blackbox.service).toBe('blackbox');
      expect(parsed.data.dkg.service).toBe('dkg');
      expect(parsed.data.blackbox.repairAttempts).toBe(0);
      expect(parsed.data.blackbox.autoRepairEnabled).toBe(true);
      expect(parsed.data.dkg.repairing).toBe(false);
    }
  });

  it('parses a ServiceHealthEntry without optional fields', () => {
    const entry = {
      service: 'dkg',
      state: 'offline',
      summary: 'DKG node unreachable',
      autoRepairEnabled: true,
      repairing: false,
      repairAttempts: 2,
      lastCheckedAt: new Date().toISOString(),
    };
    expect(ServiceHealthEntrySchema.safeParse(entry).success).toBe(true);
  });

  it('rejects an invalid state enum value', () => {
    const snapshot = { ...buildSnapshot(), overall: 'bogus' };
    expect(ServicesHealthSnapshotSchema.safeParse(snapshot).success).toBe(false);
  });

  it('rejects negative repairAttempts', () => {
    const snapshot = buildSnapshot();
    const invalid = {
      ...snapshot,
      blackbox: { ...snapshot.blackbox, repairAttempts: -1 },
    };
    expect(ServicesHealthSnapshotSchema.safeParse(invalid).success).toBe(false);
  });

  it('rejects invalid service discriminator', () => {
    const snapshot = buildSnapshot();
    const invalid = {
      ...snapshot,
      dkg: { ...snapshot.dkg, service: 'wiki' },
    };
    expect(ServicesHealthSnapshotSchema.safeParse(invalid).success).toBe(false);
  });
});

describe('@dkg-mini/shared status schemas', () => {
  const baseBlackbox = {
    mode: 'strict',
    umanitekCliAvailable: false,
    totalEvents: 0,
    blockedCount: 0,
    quarantinedCount: 0,
    flaggedCount: 0,
  };

  it('parses BlackboxStatusSchema without optional healthState/lastError', () => {
    expect(BlackboxStatusSchema.safeParse(baseBlackbox).success).toBe(true);
  });

  it('parses BlackboxStatusSchema with healthState and lastError', () => {
    const parsed = BlackboxStatusSchema.safeParse({
      ...baseBlackbox,
      healthState: 'degraded',
      lastError: 'umanitek CLI not found',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.healthState).toBe('degraded');
      expect(parsed.data.lastError).toBe('umanitek CLI not found');
    }
  });

  it('rejects BlackboxStatusSchema with invalid healthState', () => {
    expect(
      BlackboxStatusSchema.safeParse({ ...baseBlackbox, healthState: 'bogus' }).success,
    ).toBe(false);
  });

  it('parses DkgStatusSchema with healthState included', () => {
    const parsed = DkgStatusSchema.safeParse({
      connected: true,
      url: 'http://127.0.0.1:9200',
      contextGraphId: 'context-graph-1',
      checkedAt: new Date().toISOString(),
      healthState: 'running',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.healthState).toBe('running');
      expect(parsed.data.queuedSyncCount).toBe(0);
    }
  });

  it('parses DkgStatusSchema offline with lastError', () => {
    const parsed = DkgStatusSchema.safeParse({
      connected: false,
      url: 'http://127.0.0.1:9200',
      contextGraphId: 'context-graph-1',
      checkedAt: new Date().toISOString(),
      healthState: 'offline',
      lastError: 'DKG node unreachable',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.healthState).toBe('offline');
      expect(parsed.data.lastError).toBe('DKG node unreachable');
    }
  });
});

describe('@dkg-mini/shared DaemonWsEventSchema services_health', () => {
  it('discriminates and parses a services_health event', () => {
    const event = {
      type: 'services_health',
      health: buildSnapshot(),
      timestamp: new Date().toISOString(),
    };
    const parsed = DaemonWsEventSchema.safeParse(event);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe('services_health');
      if (parsed.data.type === 'services_health') {
        expect(parsed.data.health.overall).toBe('running');
        expect(parsed.data.health.blackbox.service).toBe('blackbox');
      }
    }
  });

  it('rejects an unknown event type', () => {
    expect(
      DaemonWsEventSchema.safeParse({ type: 'unknown_event', timestamp: new Date().toISOString() })
        .success,
    ).toBe(false);
  });

  it('rejects a services_health event with a malformed health snapshot', () => {
    const invalid = {
      type: 'services_health',
      health: { ...buildSnapshot(), overall: 'bogus' },
      timestamp: new Date().toISOString(),
    };
    expect(DaemonWsEventSchema.safeParse(invalid).success).toBe(false);
  });
});

describe('@dkg-mini/shared deterministic SWM identity key derivation', () => {
  const seed = new Uint8Array(32).fill(0x42);

  it('derives identical signing and encryption keypairs for the same seed', () => {
    const first = deriveSwmIdentityKeypairsFromSeed(seed);
    const second = deriveSwmIdentityKeypairsFromSeed(seed);

    expect(second.signing.publicKeyB64).toBe(first.signing.publicKeyB64);
    expect(second.signing.privateKeyPkcs8B64).toBe(first.signing.privateKeyPkcs8B64);
    expect(second.encryption.publicKeyB64).toBe(first.encryption.publicKeyB64);
    expect(second.encryption.privateKeyPkcs8B64).toBe(first.encryption.privateKeyPkcs8B64);

    // Raw Ed25519/X25519 public keys are exactly 32 bytes once decoded.
    expect(Buffer.from(first.signing.publicKeyB64, 'base64url').length).toBe(32);
    expect(Buffer.from(first.encryption.publicKeyB64, 'base64url').length).toBe(32);
    expect(first.signing.publicKeyB64).not.toBe(first.encryption.publicKeyB64);
  });

  it('derives distinct keys for distinct seeds', () => {
    const otherSeed = new Uint8Array(32).fill(0x24);
    const baseline = deriveSwmIdentityKeypairsFromSeed(seed);
    const other = deriveSwmIdentityKeypairsFromSeed(otherSeed);

    expect(other.signing.publicKeyB64).not.toBe(baseline.signing.publicKeyB64);
    expect(other.signing.privateKeyPkcs8B64).not.toBe(baseline.signing.privateKeyPkcs8B64);
    expect(other.encryption.publicKeyB64).not.toBe(baseline.encryption.publicKeyB64);
    expect(other.encryption.privateKeyPkcs8B64).not.toBe(baseline.encryption.privateKeyPkcs8B64);
  });

  it('rejects seeds shorter than 16 bytes and accepts boundary-length seeds', () => {
    expect(() => deriveSwmIdentityKeypairsFromSeed(new Uint8Array(0))).toThrow();
    expect(() => deriveSwmIdentityKeypairsFromSeed(new Uint8Array(8))).toThrow();
    expect(() => deriveSwmIdentityKeypairsFromSeed(new Uint8Array(15))).toThrow();
    expect(() => deriveSwmIdentityKeypairsFromSeed(new Uint8Array(16))).not.toThrow();
  });

  it('produces a signing keypair that signs verifiable SWM v2 packets', () => {
    const { signing } = deriveSwmIdentityKeypairsFromSeed(seed);
    const teamKey = Buffer.alloc(32, 0x11);

    const packet = encryptSwmPacketV2({
      payload: {
        kind: 'key_rotation',
        senderHandle: '@alice',
        grants: [],
      },
      key: teamKey,
      kid: 'kid_test_12345678',
      senderId: 'actor_sender_123456',
      senderSigningKey: signing,
      seq: 1,
    });

    expect(packet.senderPublicKey).toBe(signing.publicKeyB64);
    expect(verifySwmPacketV2Signature(packet)).toBe(true);

    // Any header mutation must invalidate the Ed25519 signature.
    expect(verifySwmPacketV2Signature({ ...packet, seq: 2 })).toBe(false);

    const decoded = decryptSwmPacketV2(packet, teamKey);
    expect(decoded.kind).toBe('key_rotation');
  });

  it('round-trips an X25519 team key grant sealed to a derived encryption key', () => {
    const peerA = deriveSwmIdentityKeypairsFromSeed(new Uint8Array(32).fill(0x01));
    const peerB = deriveSwmIdentityKeypairsFromSeed(new Uint8Array(32).fill(0x02));
    expect(peerA.encryption.publicKeyB64).not.toBe(peerB.encryption.publicKeyB64);

    const teamKey = Buffer.alloc(32, 0x5a);
    const grant = sealTeamKeyForPeer({
      recipientActorId: 'actor_peer_b_123456',
      recipientEncPublicKeyB64: peerB.encryption.publicKeyB64,
      kid: 'kid_teamb_12345678',
      teamKey,
    });

    const unsealed = unsealTeamKeyFromPeer(grant, peerB.encryption.privateKeyPkcs8B64);
    expect(unsealed.toString('base64url')).toBe(teamKey.toString('base64url'));

    // A different identity must not be able to unseal the grant.
    expect(() => unsealTeamKeyFromPeer(grant, peerA.encryption.privateKeyPkcs8B64)).toThrow();
  });
});

describe('@dkg-mini/shared bounded array caps (#28)', () => {
  it('rejects oversized user-supplied collections before DoS amplification', async () => {
    const {
      CreateItemRequestSchema,
      ReorderItemsRequestSchema,
      RegisterAgentRequestSchema,
    } = await import('../protocol.js');

    const tooManyOrdered = Array.from({ length: 201 }, (_, idx) => `item_${idx}`);
    expect(ReorderItemsRequestSchema.safeParse({ mode: 'note', orderedIds: tooManyOrdered }).success).toBe(false);

    const tooManyCaps = Array.from({ length: 33 }, (_, idx) => `cap_${idx}`);
    expect(
      RegisterAgentRequestSchema.safeParse({
        handle: 'bot-a',
        displayName: 'Bot A',
        capabilities: tooManyCaps,
      }).success,
    ).toBe(false);

    const tooManyChecklist = Array.from({ length: 101 }, (_, idx) => ({
      id: `step_${idx}`,
      text: 'step',
      done: false,
    }));
    expect(
      CreateItemRequestSchema.safeParse({
        mode: 'plan',
        title: 'Oversized checklist',
        checklist: tooManyChecklist,
      }).success,
    ).toBe(false);
  });
});

describe('@dkg-mini/shared signed invite cards and login assertions (#40)', () => {
  it('signs and verifies Ed25519 invite cards while preserving legacy unsigned fallback', () => {
    const { signing, encryption } = deriveSwmIdentityKeypairsFromSeed(new Uint8Array(32).fill(0x2a));
    const actor: ActorIdentity = {
      actorId: 'dkgm_u_signed123456',
      kind: 'human',
      handle: '@signed_user',
      displayName: 'Signed User',
      swmPublicKey: signing.publicKeyB64,
      swmEncPublicKey: encryption.publicKeyB64,
      capabilities: ['chat'],
      trustLevel: 'self',
      autoAcceptHandoffs: false,
      createdAt: new Date().toISOString(),
    };

    const legacyCard = encodeInviteCard(actor);
    expect(verifyInviteCardSignature(decodeInviteCard(legacyCard))).toEqual({ status: 'unsigned' });

    const signedCard = signInviteCard(actor, signing.privateKeyPkcs8B64);
    const decodedSigned = decodeInviteCard(signedCard);
    expect(decodedSigned.sig).toBeTruthy();
    expect(verifyInviteCardSignature(decodedSigned)).toEqual({ status: 'verified' });

    expect(
      verifyInviteCardSignature({
        ...decodedSigned,
        handle: '@attacker',
      }).status,
    ).toBe('invalid');
  });

  it('verifies Ed25519 login assertions and rejects tampered, expired, or mismatched claims', async () => {
    const nodeCrypto = await import('node:crypto');
    const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync('ed25519');
    const spki = publicKey.export({ format: 'der', type: 'spki' });
    const pubHex = spki.subarray(spki.length - 32).toString('hex');
    const nowSec = Math.floor(Date.now() / 1000);

    const payloadObj = {
      v: 1,
      iss: 'auth.opendkg.org',
      sub: 'dkgm_u_assert123456',
      handle: '@asserted',
      publicKey: 'a'.repeat(64),
      emailVerified: true,
      iat: nowSec,
      exp: nowSec + 600,
      jti: 'jti_12345678',
    };
    const payloadPart = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sigPart = nodeCrypto.sign(null, Buffer.from(payloadPart, 'utf8'), privateKey).toString('base64url');
    const token = `${payloadPart}.${sigPart}`;

    const ok = verifyLoginAssertion(token, pubHex, {
      nowSec,
      expectedActorId: 'dkgm_u_assert123456',
      expectedHandle: '@asserted',
      expectedPublicKeyHex: 'a'.repeat(64),
    });
    expect(ok.valid).toBe(true);

    expect(verifyLoginAssertion(token, pubHex, { nowSec: nowSec + 1000 }).valid).toBe(false);
    expect(verifyLoginAssertion(token, pubHex, { expectedActorId: 'dkgm_u_other123' }).valid).toBe(false);
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...payloadObj, handle: '@evil' }),
      'utf8',
    ).toString('base64url');
    expect(verifyLoginAssertion(`${tamperedPayload}.${sigPart}`, pubHex).valid).toBe(false);

    const invertedWindowPayload = Buffer.from(
      JSON.stringify({ ...payloadObj, iat: nowSec + 60, exp: nowSec }),
      'utf8',
    ).toString('base64url');
    const invertedSig = nodeCrypto.sign(null, Buffer.from(invertedWindowPayload, 'utf8'), privateKey).toString('base64url');
    expect(verifyLoginAssertion(`${invertedWindowPayload}.${invertedSig}`, pubHex, { nowSec }).valid).toBe(false);
  });
});
