import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ActorKindSchema, WorkspaceModeSchema } from './schema.js';

export const EncryptedEnvelopeSchema = z.object({
  v: z.literal(1),
  alg: z.literal('aes-256-gcm'),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string().min(1),
});
export type EncryptedEnvelope = z.infer<typeof EncryptedEnvelopeSchema>;

export const SwmSubGraphSchema = z.enum(['chat', 'tasks', 'decisions', 'code', 'meta']);
export type SwmSubGraph = z.infer<typeof SwmSubGraphSchema>;

export const SwmWirePacketSchema = z.object({
  packetId: z.string().min(1),
  mode: WorkspaceModeSchema,
  subGraph: SwmSubGraphSchema,
  senderId: z.string().min(1),
  senderHandle: z.string().min(1),
  senderKind: ActorKindSchema,
  recipientId: z.string().optional(),
  recipientHandle: z.string().optional(),
  recipientKind: z.enum(['self', 'team', 'human', 'agent']).optional(),
  recipientIds: z.array(z.string()).optional(),
  recipientHandles: z.array(z.string()).optional(),
  timestamp: z.string(),
  encrypted: EncryptedEnvelopeSchema,
});
export type SwmWirePacket = z.infer<typeof SwmWirePacketSchema>;

const KEY_SALT = Buffer.from('dkg-mini-swm-v1-salt', 'utf8');
const KEY_INFO = Buffer.from('aes-256-gcm-payload', 'utf8');

function deriveAesKey(teamPassphrase: string): Buffer {
  if (!teamPassphrase || teamPassphrase.trim().length < 8) {
    throw new Error('TEAM_SWM_PASSPHRASE must be at least 8 characters to encrypt/decrypt SWM packets.');
  }
  return Buffer.from(hkdfSync('sha256', Buffer.from(teamPassphrase, 'utf8'), KEY_SALT, KEY_INFO, 32));
}

export function encryptSwmPayload(plaintextJson: string, teamPassphrase: string): EncryptedEnvelope {
  const key = deriveAesKey(teamPassphrase);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintextJson, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ciphertext: encrypted.toString('base64url'),
  };
}

export function decryptSwmPayload(envelope: EncryptedEnvelope, teamPassphrase: string): string {
  const parsed = EncryptedEnvelopeSchema.parse(envelope);
  const key = deriveAesKey(teamPassphrase);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(parsed.ciphertext, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
