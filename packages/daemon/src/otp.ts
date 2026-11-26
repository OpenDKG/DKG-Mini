import crypto from 'node:crypto';
import {
  OtpRequestResponseSchema,
  normalizeHandle,
  validateHandle,
  type ActorIdentity,
  type DaemonWsEvent,
  type OtpRequestResponse,
} from '@dkg-mini/shared';
import { z } from 'zod';
import type { DaemonStore } from './db.js';
import type { EmailService } from './mail.js';

export const RequestOtpSchema = z.object({
  email: z.string().trim().email(),
  desiredHandle: z.string().trim().min(2).max(64),
  displayName: z.string().trim().min(1).max(64).optional(),
});
export type RequestOtpInput = z.infer<typeof RequestOtpSchema>;

export const VerifyOtpSchema = z.object({
  challengeId: z.string().trim().min(1),
  code: z.string().trim().min(4).max(16),
});
export type VerifyOtpInput = z.infer<typeof VerifyOtpSchema>;

export class OtpError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface RawRow {
  [key: string]: unknown;
}

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export interface OtpServiceOptions {
  store: DaemonStore;
  emailService: EmailService;
  broadcast?: (event: DaemonWsEvent) => void;
}

export class OtpService {
  private readonly store: DaemonStore;
  private readonly emailService: EmailService;
  private readonly broadcast?: (event: DaemonWsEvent) => void;

  constructor(options: OtpServiceOptions) {
    this.store = options.store;
    this.emailService = options.emailService;
    this.broadcast = options.broadcast;
  }

  public async requestOtp(rawInput: RequestOtpInput): Promise<OtpRequestResponse> {
    const input = RequestOtpSchema.parse(rawInput);
    const email = input.email.toLowerCase();
    const normalizedHandle = normalizeHandle(input.desiredHandle, 'human');
    const handleCheck = validateHandle(normalizedHandle, 'human');
    if (!handleCheck.valid) {
      throw new OtpError(400, handleCheck.reason ?? 'Invalid desired human handle');
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = sha256Hex(code);
    const challengeId = `otp_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + OTP_TTL_MS).toISOString();

    this.store.db
      .prepare(
        `INSERT INTO otp_challenges (
          challenge_id, email, desired_handle, display_name, code_hash, attempts, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        challengeId,
        email,
        normalizedHandle,
        input.displayName?.trim() || null,
        codeHash,
        expiresAt,
        createdAt,
      );

    const mailStatus = this.emailService.getAccountStatus();
    if (!mailStatus.connected) {
      return OtpRequestResponseSchema.parse({
        challengeId,
        email,
        desiredHandle: normalizedHandle,
        expiresAt,
        delivery: 'smtp_required',
        message:
          'Connect an email account (IMAP/SMTP) in the Mail tab first to send your 6-digit verification code.',
      });
    }

    await this.emailService.sendEmail({
      to: email,
      subject: `DKG Mini verification code: ${code}`,
      text: [
        `Your DKG Mini 6-digit verification code is: ${code}`,
        '',
        `Handle: ${normalizedHandle}`,
        `Expires in 10 minutes (${expiresAt}).`,
        '',
        'If you did not request this verification, you can safely ignore this email.',
      ].join('\n'),
    });

    return OtpRequestResponseSchema.parse({
      challengeId,
      email,
      desiredHandle: normalizedHandle,
      expiresAt,
      delivery: 'smtp',
      message: `6-digit verification code sent to ${email}.`,
    });
  }

  public verifyOtp(rawInput: VerifyOtpInput): { verified: true; self: ActorIdentity } {
    const input = VerifyOtpSchema.parse(rawInput);
    const row = this.store.db
      .prepare(`SELECT * FROM otp_challenges WHERE challenge_id = ?`)
      .get(input.challengeId) as RawRow | undefined;

    if (!row) {
      throw new OtpError(404, 'Verification challenge not found or already used');
    }

    const expiresAtMs = Date.parse(String(row.expires_at));
    if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) {
      this.store.db
        .prepare(`DELETE FROM otp_challenges WHERE challenge_id = ?`)
        .run(input.challengeId);
      throw new OtpError(400, 'Verification code has expired. Please request a new code.');
    }

    const attempts = Number(row.attempts ?? 0);
    if (attempts >= OTP_MAX_ATTEMPTS) {
      throw new OtpError(
        429,
        'Maximum verification attempts (5) exceeded. Please request a new code.',
      );
    }

    this.store.db
      .prepare(`UPDATE otp_challenges SET attempts = attempts + 1 WHERE challenge_id = ?`)
      .run(input.challengeId);

    const candidateBuf = Buffer.from(sha256Hex(input.code.trim()), 'hex');
    const expectedBuf = Buffer.from(String(row.code_hash), 'hex');
    const matched =
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf);

    if (!matched) {
      throw new OtpError(400, 'Invalid 6-digit verification code');
    }

    const self = this.store.updateSelfIdentity({
      handle: String(row.desired_handle),
      ...(typeof row.display_name === 'string' && row.display_name.trim()
        ? { displayName: row.display_name.trim() }
        : {}),
      email: String(row.email),
      emailVerified: true,
    });

    this.store.db
      .prepare(`DELETE FROM otp_challenges WHERE challenge_id = ?`)
      .run(input.challengeId);

    this.broadcast?.({ type: 'identity_updated', self });
    return { verified: true, self };
  }
}
