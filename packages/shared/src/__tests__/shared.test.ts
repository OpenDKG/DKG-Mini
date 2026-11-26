import { describe, expect, it } from 'vitest';
import {
  decodeInviteCard,
  encodeInviteCard,
  generateActorId,
  normalizeHandle,
  validateHandle,
  type ActorIdentity,
} from '../identity.js';
import { decryptSwmPayload, encryptSwmPayload } from '../crypto.js';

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
