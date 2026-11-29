// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import {
  OtpRequestResponseSchema,
  generateActorId,
  normalizeHandle,
  validateHandle,
  type ActorIdentity,
  type AuthSessionState,
  type DaemonWsEvent,
  type OtpRequestResponse,
} from '@dkg-mini/shared';
import { z } from 'zod';
import { buildSignedInviteCard, verifyAndStoreRemoteAssertion } from './auth-assertion.js';
import { deriveHandleFromEmail, type DaemonStore } from './db.js';

export const RequestOtpSchema = z.object({
  email: z.string().trim().email(),
  desiredHandle: z.string().trim().min(2).max(64).optional(),
  displayName: z.string().trim().min(1).max(64).optional(),
});
export type RequestOtpInput = z.infer<typeof RequestOtpSchema>;

export const VerifyOtpSchema = z.object({
  challengeId: z.string().trim().min(1),
  email: z.string().trim().email().optional(),
  code: z.string().trim().min(4).max(16),
  desiredHandle: z.string().trim().min(2).max(64).optional(),
  displayName: z.string().trim().min(1).max(64).optional(),
});
export type VerifyOtpInput = z.infer<typeof VerifyOtpSchema>;

export interface HandleCheckResult {
  valid: boolean;
  available: boolean;
  normalizedHandle: string;
  reason?: string;
  /** `false` when the auth service gave no answer, so availability is unknown. */
  checked?: boolean;
}

export interface VerifyOtpResult {
  verified: true;
  isNewAccount: boolean;
  session: AuthSessionState;
  self: ActorIdentity;
  inviteCard: string;
}

export class OtpError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'OtpError';
    this.status = status;
    this.code = code;
  }
}

interface RawRow {
  [key: string]: unknown;
}

const RemoteAccountSchema = z.object({
  actorId: z.string().min(1),
  handle: z.string().min(3),
  displayName: z.string().min(1),
  email: z.string().email(),
  emailVerified: z.boolean().optional(),
  createdAt: z.string().optional(),
  lastLoginAt: z.string().optional(),
});

const RemoteVerifyResponseSchema = z.object({
  verified: z.literal(true),
  isNewAccount: z.boolean().default(false),
  account: RemoteAccountSchema,
  loginAssertion: z.string().min(32).max(2048).optional(),
});

const RemoteHandleCheckSchema = z.object({
  valid: z.boolean(),
  available: z.boolean(),
  normalizedHandle: z.string().min(1),
  reason: z.string().optional(),
});

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const HANDLE_CHECK_TIMEOUT_MS = 8_000;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

async function readErrorPayload(
  res: Response,
): Promise<{ message: string; code?: string }> {
  const rawText = await res.text().catch(() => '');
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as { error?: unknown; message?: unknown; code?: unknown };
      const msg =
        typeof parsed.error === 'string' && parsed.error.trim()
          ? parsed.error.trim()
          : typeof parsed.message === 'string' && parsed.message.trim()
            ? parsed.message.trim()
            : rawText.trim();
      const code = typeof parsed.code === 'string' && parsed.code.trim() ? parsed.code.trim() : undefined;
      return { message: msg, ...(code ? { code } : {}) };
    } catch {
      return { message: rawText.trim() };
    }
  }
  return { message: `OpenDKG Auth service returned HTTP ${res.status}` };
}

export interface OtpServiceOptions {
  store: DaemonStore;
  authServiceUrl: string;
  fetchFn?: typeof fetch;
  broadcast?: (event: DaemonWsEvent) => void;
}

export class OtpService {
  private readonly store: DaemonStore;
  private readonly authServiceUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly broadcast?: (event: DaemonWsEvent) => void;

  constructor(options: OtpServiceOptions) {
    this.store = options.store;
    this.authServiceUrl = options.authServiceUrl.trim().replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
    this.broadcast = options.broadcast;
  }

  private normalizeOptionalHandle(rawHandle?: string): string | undefined {
    const trimmed = rawHandle?.trim();
    if (!trimmed) return undefined;
    const normalized = normalizeHandle(trimmed, 'human');
    const check = validateHandle(normalized, 'human');
    if (!check.valid) {
      throw new OtpError(400, check.reason ?? 'Invalid human handle', 'INVALID_HANDLE');
    }
    return normalized;
  }

  private emitSessionEvents(session: AuthSessionState, self: ActorIdentity): void {
    this.broadcast?.({ type: 'identity_updated', self });
    this.broadcast?.({
      type: 'auth_session_changed',
      authenticated: session.authenticated,
      ...(session.activeUser
        ? { userId: session.activeUser.userId, handle: session.activeUser.handle }
        : {}),
    });
  }

  private requestLocalDevOtp(opts: {
    email: string;
    desiredHandle?: string;
    displayName?: string;
  }): OtpRequestResponse {
    const existing = this.store.findRegisteredUserByEmail(opts.email);
    const mode: 'login' | 'register' = existing ? 'login' : 'register';
    const existingHandle = existing?.handle;

    if (!existing && opts.desiredHandle && this.store.findRegisteredUserByHandle(opts.desiredHandle)) {
      throw new OtpError(409, `Handle ${opts.desiredHandle} is already registered`, 'HANDLE_TAKEN');
    }

    const resolvedHandle = existingHandle ?? opts.desiredHandle;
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
        resolvedHandle ?? null,
        opts.displayName?.trim() || null,
        codeHash,
        expiresAt,
        createdAt,
      );

    return OtpRequestResponseSchema.parse({
      challengeId,
      email: opts.email,
      ...(resolvedHandle ? { desiredHandle: resolvedHandle } : {}),
      mode,
      ...(existingHandle ? { existingHandle } : {}),
      expiresAt,
      delivery: 'local_dev',
      message: `Local dev 6-digit verification code ready for ${opts.email}.`,
      devCode: code,
    });
  }

  private verifyLocalDevOtp(opts: {
    challengeId: string;
    email?: string;
    code: string;
    desiredHandle?: string;
    displayName?: string;
  }): VerifyOtpResult {
    const normalizedEmail = opts.email?.trim().toLowerCase();
    const row = this.store.db
      .prepare(`SELECT * FROM otp_challenges WHERE challenge_id = ?`)
      .get(opts.challengeId) as RawRow | undefined;

    if (!row) {
      throw new OtpError(404, 'Verification challenge not found or already used');
    }
    if (normalizedEmail && String(row.email).toLowerCase() !== normalizedEmail) {
      throw new OtpError(404, 'Verification challenge not found for this email');
    }

    const expiresAtMs = Date.parse(String(row.expires_at));
    if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) {
      this.store.db
        .prepare(`DELETE FROM otp_challenges WHERE challenge_id = ?`)
        .run(opts.challengeId);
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
      .run(opts.challengeId);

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
      .run(opts.challengeId);

    const email = String(row.email).toLowerCase();
    const existing = this.store.findRegisteredUserByEmail(email);
    const isNewAccount = !existing;
    const rawChallengeHandle =
      typeof row.desired_handle === 'string' && row.desired_handle.trim()
        ? row.desired_handle.trim()
        : undefined;
    const rawChallengeName =
      typeof row.display_name === 'string' && row.display_name.trim()
        ? row.display_name.trim()
        : undefined;

    let resolvedHandle = existing?.handle ?? opts.desiredHandle ?? rawChallengeHandle;
    if (!resolvedHandle) {
      const base = deriveHandleFromEmail(email);
      resolvedHandle = base;
      const stem = base.slice(1, 24);
      let idx = 2;
      while (this.store.findRegisteredUserByHandle(resolvedHandle) && idx <= 50) {
        resolvedHandle = `@${stem}-${idx}`;
        idx += 1;
      }
    } else if (!existing && this.store.findRegisteredUserByHandle(resolvedHandle)) {
      throw new OtpError(409, `Handle ${resolvedHandle} is already registered`, 'HANDLE_TAKEN');
    }

    const displayName =
      opts.displayName?.trim() ||
      existing?.displayName ||
      rawChallengeName ||
      email.split('@')[0] ||
      'User';
    const actorId = existing?.actorId ?? generateActorId('human');
    const now = new Date().toISOString();
    const session = this.store.syncVerifiedRemoteAccount({
      actorId,
      handle: resolvedHandle,
      displayName,
      email,
      createdAt: existing?.createdAt ?? now,
      lastLoginAt: now,
    });
    const self = this.store.getSelfIdentity();
    this.emitSessionEvents(session, self);

    return {
      verified: true,
      isNewAccount,
      session,
      self,
      inviteCard: buildSignedInviteCard(this.store, self, { loginAssertion: '' }),
    };
  }

  public async requestOtp(rawInput: RequestOtpInput): Promise<OtpRequestResponse> {
    const input = RequestOtpSchema.parse(rawInput);
    const email = input.email.toLowerCase();
    const desiredHandle = this.normalizeOptionalHandle(input.desiredHandle);

    if (!this.authServiceUrl) {
      return this.requestLocalDevOtp({
        email,
        desiredHandle,
        displayName: input.displayName,
      });
    }

    let res: Response;
    try {
      res = await this.fetchFn(`${this.authServiceUrl}/v1/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          ...(desiredHandle ? { desiredHandle } : {}),
          ...(input.displayName ? { displayName: input.displayName } : {}),
        }),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new OtpError(
        502,
        `Failed to reach OpenDKG Auth service (${this.authServiceUrl}): ${detail}`,
        'AUTH_SERVICE_UNREACHABLE',
      );
    }

    if (!res.ok) {
      const errInfo = await readErrorPayload(res);
      throw new OtpError(res.status, errInfo.message, errInfo.code);
    }

    // Auth workers up to 1.2.0 send `null` for absent fields; the schema expects them omitted.
    const rawJson = Object.fromEntries(
      Object.entries((await res.json()) as Record<string, unknown>).filter(([, value]) => value !== null),
    );
    return OtpRequestResponseSchema.parse({
      ...rawJson,
      authServiceUrl:
        typeof rawJson.authServiceUrl === 'string' && rawJson.authServiceUrl
          ? rawJson.authServiceUrl
          : this.authServiceUrl,
    });
  }

  public async verifyOtp(rawInput: VerifyOtpInput): Promise<VerifyOtpResult> {
    const input = VerifyOtpSchema.parse(rawInput);
    const desiredHandle = this.normalizeOptionalHandle(input.desiredHandle);
    const email = input.email?.toLowerCase();

    if (!this.authServiceUrl) {
      return this.verifyLocalDevOtp({
        challengeId: input.challengeId,
        email,
        code: input.code,
        desiredHandle,
        displayName: input.displayName,
      });
    }

    let res: Response;
    try {
      res = await this.fetchFn(`${this.authServiceUrl}/v1/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: input.challengeId,
          ...(email ? { email } : {}),
          code: input.code,
          ...(desiredHandle ? { desiredHandle } : {}),
          ...(input.displayName ? { displayName: input.displayName } : {}),
        }),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new OtpError(
        502,
        `Failed to reach OpenDKG Auth service (${this.authServiceUrl}): ${detail}`,
        'AUTH_SERVICE_UNREACHABLE',
      );
    }

    if (!res.ok) {
      const errInfo = await readErrorPayload(res);
      throw new OtpError(res.status, errInfo.message, errInfo.code);
    }

    const payload = await res.json().catch(() => null);
    const parsed = RemoteVerifyResponseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new OtpError(
        502,
        'OpenDKG Auth service returned an invalid verification payload',
        'INVALID_AUTH_RESPONSE',
      );
    }

    const assertionCheck = await verifyAndStoreRemoteAssertion({
      store: this.store,
      authServiceUrl: this.authServiceUrl,
      fetchFn: this.fetchFn,
      loginAssertion: parsed.data.loginAssertion,
      expectedActorId: parsed.data.account.actorId,
      expectedHandle: parsed.data.account.handle,
    });
    if (!assertionCheck.ok) {
      throw new OtpError(502, assertionCheck.message, assertionCheck.code);
    }

    const session = this.store.syncVerifiedRemoteAccount(parsed.data.account);
    const self = this.store.getSelfIdentity();
    this.emitSessionEvents(session, self);

    return {
      verified: true,
      isNewAccount: parsed.data.isNewAccount,
      session,
      self,
      inviteCard: buildSignedInviteCard(this.store, self, {
        loginAssertion: parsed.data.loginAssertion ?? '',
      }),
    };
  }

  public async checkHandle(rawHandle: string): Promise<HandleCheckResult> {
    const trimmed = rawHandle.trim();
    if (!trimmed) {
      return {
        valid: false,
        available: false,
        normalizedHandle: '@',
        reason: 'Handle is required',
      };
    }

    const normalizedHandle = normalizeHandle(trimmed, 'human');
    const validation = validateHandle(normalizedHandle, 'human');
    if (!validation.valid) {
      return {
        valid: false,
        available: false,
        normalizedHandle,
        reason: validation.reason ?? 'Invalid human handle',
      };
    }

    let unanswered: string | undefined;
    if (this.authServiceUrl) {
      try {
        const res = await this.fetchFn(
          `${this.authServiceUrl}/v1/handles/check?handle=${encodeURIComponent(normalizedHandle)}`,
          { method: 'GET', signal: AbortSignal.timeout(HANDLE_CHECK_TIMEOUT_MS) },
        );
        if (res.ok) {
          const payload = await res.json().catch(() => null);
          const parsed = RemoteHandleCheckSchema.safeParse(payload);
          if (parsed.success) {
            return parsed.data;
          }
          unanswered = 'sent an unexpected reply';
        } else {
          unanswered = `returned HTTP ${res.status}`;
        }
      } catch {
        unanswered = 'could not be reached';
      }
    }

    const taken = Boolean(this.store.findRegisteredUserByHandle(normalizedHandle));
    if (!taken && unanswered) {
      // The local database cannot show that a handle is free. `available` stays boolean and
      // false, so no client can read "unknown" as "available".
      return {
        valid: true,
        available: false,
        checked: false,
        normalizedHandle,
        reason: `Cannot check right now: the OpenDKG Auth service ${unanswered}. Creating an account needs a connection.`,
      };
    }
    return {
      valid: true,
      available: !taken,
      normalizedHandle,
      ...(taken ? { reason: `Handle ${normalizedHandle} is already registered` } : {}),
    };
  }
}
