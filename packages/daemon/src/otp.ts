import crypto from 'node:crypto';
import {
  OtpRequestResponseSchema,
  normalizeHandle,
  validateHandle,
  type ActorIdentity,
  type AuthSessionState,
  type DaemonWsEvent,
  type OtpRequestResponse,
} from '@dkg-mini/shared';
import { z } from 'zod';
import { deriveHandleFromEmail, type DaemonStore } from './db.js';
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

export const RequestLoginOtpSchema = z.object({
  email: z.string().trim().email(),
  preferredHandle: z.string().trim().min(2).max(64).optional(),
  displayName: z.string().trim().min(1).max(64).optional(),
});
export type RequestLoginOtpInput = z.infer<typeof RequestLoginOtpSchema>;

export const VerifyLoginOtpSchema = z
  .object({
    challengeId: z.string().trim().min(1).optional(),
    email: z.string().trim().email().optional(),
    code: z.string().trim().min(4).max(16),
    preferredHandle: z.string().trim().min(2).max(64).optional(),
    displayName: z.string().trim().min(1).max(64).optional(),
  })
  .refine((value) => Boolean(value.challengeId || value.email), {
    message: 'Either challengeId or email is required',
  });
export type VerifyLoginOtpInput = z.infer<typeof VerifyLoginOtpSchema>;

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

  private async createAndSendChallenge(opts: {
    email: string;
    desiredHandle: string;
    displayName?: string;
    subjectPrefix: string;
    bodyPurpose: string;
  }): Promise<OtpRequestResponse> {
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
        opts.email,
        opts.desiredHandle,
        opts.displayName?.trim() || null,
        codeHash,
        expiresAt,
        createdAt,
      );

    const mailStatus = this.emailService.getAccountStatus();
    if (!mailStatus.connected) {
      return OtpRequestResponseSchema.parse({
        challengeId,
        email: opts.email,
        desiredHandle: opts.desiredHandle,
        expiresAt,
        delivery: 'smtp_required',
        message:
          'Connect an email account (IMAP/SMTP) in the Mail tab first to send your 6-digit verification code.',
      });
    }

    await this.emailService.sendEmail({
      to: opts.email,
      subject: `${opts.subjectPrefix}: ${code}`,
      text: [
        `${opts.bodyPurpose}: ${code}`,
        '',
        `Handle: ${opts.desiredHandle}`,
        `Expires in 10 minutes (${expiresAt}).`,
        '',
        'If you did not request this code, you can safely ignore this email.',
      ].join('\n'),
    });

    return OtpRequestResponseSchema.parse({
      challengeId,
      email: opts.email,
      desiredHandle: opts.desiredHandle,
      expiresAt,
      delivery: 'smtp',
      message: `6-digit verification code sent to ${opts.email}.`,
    });
  }

  private verifyAndConsumeChallenge(opts: {
    challengeId?: string;
    email?: string;
    code: string;
  }): { email: string; desiredHandle: string; displayName?: string } {
    const normalizedEmail = opts.email?.trim().toLowerCase();
    const row = opts.challengeId
      ? (this.store.db
          .prepare(`SELECT * FROM otp_challenges WHERE challenge_id = ?`)
          .get(opts.challengeId) as RawRow | undefined)
      : normalizedEmail
        ? (this.store.db
            .prepare(
              `SELECT * FROM otp_challenges WHERE LOWER(email) = LOWER(?) ORDER BY created_at DESC, rowid DESC LIMIT 1`,
            )
            .get(normalizedEmail) as RawRow | undefined)
        : undefined;

    if (!row) {
      throw new OtpError(404, 'Verification challenge not found or already used');
    }
    if (normalizedEmail && String(row.email).toLowerCase() !== normalizedEmail) {
      throw new OtpError(404, 'Verification challenge not found for this email');
    }

    const challengeId = String(row.challenge_id);
    const expiresAtMs = Date.parse(String(row.expires_at));
    if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) {
      this.store.db
        .prepare(`DELETE FROM otp_challenges WHERE challenge_id = ?`)
        .run(challengeId);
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
      .run(challengeId);

    const candidateBuf = Buffer.from(sha256Hex(opts.code.trim()), 'hex');
    const expectedBuf = Buffer.from(String(row.code_hash), 'hex');
    const matched =
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf);

    if (!matched) {
      throw new OtpError(400, 'Invalid 6-digit verification code');
    }

    this.store.db
      .prepare(`DELETE FROM otp_challenges WHERE challenge_id = ?`)
      .run(challengeId);

    return {
      email: String(row.email).toLowerCase(),
      desiredHandle: String(row.desired_handle),
      ...(typeof row.display_name === 'string' && row.display_name.trim()
        ? { displayName: row.display_name.trim() }
        : {}),
    };
  }

  public async requestOtp(rawInput: RequestOtpInput): Promise<OtpRequestResponse> {
    const input = RequestOtpSchema.parse(rawInput);
    const email = input.email.toLowerCase();
    const normalizedHandle = normalizeHandle(input.desiredHandle, 'human');
    const handleCheck = validateHandle(normalizedHandle, 'human');
    if (!handleCheck.valid) {
      throw new OtpError(400, handleCheck.reason ?? 'Invalid desired human handle');
    }

    return this.createAndSendChallenge({
      email,
      desiredHandle: normalizedHandle,
      displayName: input.displayName,
      subjectPrefix: 'DKG Mini verification code',
      bodyPurpose: 'Your DKG Mini 6-digit verification code is',
    });
  }

  public verifyOtp(rawInput: VerifyOtpInput): { verified: true; self: ActorIdentity } {
    const input = VerifyOtpSchema.parse(rawInput);
    const verified = this.verifyAndConsumeChallenge({
      challengeId: input.challengeId,
      code: input.code,
    });

    const self = this.store.updateSelfIdentity({
      handle: verified.desiredHandle,
      ...(verified.displayName ? { displayName: verified.displayName } : {}),
      email: verified.email,
      emailVerified: true,
    });

    this.broadcast?.({ type: 'identity_updated', self });
    const session = this.store.getSessionState();
    this.broadcast?.({
      type: 'auth_session_changed',
      authenticated: session.authenticated,
      ...(session.activeUser ? { userId: session.activeUser.userId, handle: session.activeUser.handle } : {}),
    });
    return { verified: true, self };
  }

  public async requestLoginOtp(rawInput: RequestLoginOtpInput): Promise<OtpRequestResponse> {
    const input = RequestLoginOtpSchema.parse(rawInput);
    const email = input.email.toLowerCase();
    const existing = this.store.findRegisteredUserByEmail(email);

    let desiredHandle: string;
    if (existing) {
      desiredHandle = existing.handle;
    } else if (input.preferredHandle) {
      const normalized = normalizeHandle(input.preferredHandle, 'human');
      const check = validateHandle(normalized, 'human');
      if (!check.valid) {
        throw new OtpError(400, check.reason ?? 'Invalid preferred human handle');
      }
      if (this.store.findRegisteredUserByHandle(normalized)) {
        throw new OtpError(409, `Handle ${normalized} is already taken`);
      }
      desiredHandle = normalized;
    } else {
      desiredHandle = deriveHandleFromEmail(email);
    }

    return this.createAndSendChallenge({
      email,
      desiredHandle,
      displayName: input.displayName ?? existing?.displayName,
      subjectPrefix: 'DKG Mini login code',
      bodyPurpose: 'Your DKG Mini 6-digit login code is',
    });
  }

  public verifyLoginOtp(
    rawInput: VerifyLoginOtpInput,
  ): { verified: true; session: AuthSessionState; self: ActorIdentity } {
    const input = VerifyLoginOtpSchema.parse(rawInput);
    const verified = this.verifyAndConsumeChallenge({
      challengeId: input.challengeId,
      email: input.email,
      code: input.code,
    });

    const session = this.store.loginUserByVerifiedEmail(
      verified.email,
      input.preferredHandle ?? verified.desiredHandle,
      input.displayName ?? verified.displayName,
    );
    const self = this.store.getSelfIdentity();
    this.broadcast?.({ type: 'identity_updated', self });
    this.broadcast?.({
      type: 'auth_session_changed',
      authenticated: session.authenticated,
      ...(session.activeUser ? { userId: session.activeUser.userId, handle: session.activeUser.handle } : {}),
    });
    return { verified: true, session, self };
  }
}
