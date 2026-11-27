import { afterEach, describe, expect, it, vi } from 'vitest';
import workerDefault, {
  handleRequest,
  resolveMailProvider,
  type AuthWorkerEnv,
  type D1AllResult,
  type D1Database,
  type D1PreparedStatement,
  type D1RunResult,
} from '../index.js';

interface AccountRow {
  email_normalized: string;
  email: string;
  actor_id: string;
  handle: string;
  display_name: string;
  email_verified: number;
  created_at: string;
  last_login_at: string;
}

interface OtpChallengeRow {
  challenge_id: string;
  email_normalized: string;
  email: string;
  desired_handle: string | null;
  display_name: string | null;
  code_hash: string;
  attempts: number;
  expires_at: string;
  created_at: string;
}

interface RateLimitRow {
  bucket: string;
  count: number;
  window_start_ms: number;
}

interface KeyAccountRow {
  public_key: string;
  actor_id: string;
  handle: string;
  display_name: string;
  email: string | null;
  created_at: string;
  last_login_at: string;
}

interface AuthChallengeRow {
  challenge_id: string;
  nonce: string;
  purpose: string;
  public_key: string | null;
  expires_at: string;
  created_at: string;
}

/**
 * Minimal in-memory D1 mock implementing the exact queries used by auth-worker.
 */
class MockD1Database implements D1Database {
  accounts = new Map<string, AccountRow>();
  keyAccounts = new Map<string, KeyAccountRow>();
  authChallenges = new Map<string, AuthChallengeRow>();
  otpChallenges = new Map<string, OtpChallengeRow>();
  rateLimits = new Map<string, RateLimitRow>();

  prepare(query: string): D1PreparedStatement {
    return new MockD1PreparedStatement(this, query, []);
  }
}

class MockD1PreparedStatement implements D1PreparedStatement {
  constructor(
    private readonly db: MockD1Database,
    private readonly query: string,
    private readonly params: unknown[]
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new MockD1PreparedStatement(this.db, this.query, values);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const res = await this.all<T>();
    if (res.results.length === 0) return null;
    const row = res.results[0]!;
    if (colName) {
      return ((row as Record<string, unknown>)[colName] ?? null) as T | null;
    }
    return row;
  }

  async all<T = Record<string, unknown>>(): Promise<D1AllResult<T>> {
    const q = this.query.replace(/\s+/g, ' ').trim();

    if (q.startsWith('SELECT email_normalized FROM accounts WHERE handle = ?')) {
      const handle = String(this.params[0]).toLowerCase();
      for (const acc of this.db.accounts.values()) {
        if (acc.handle.toLowerCase() === handle) {
          return { results: [{ email_normalized: acc.email_normalized } as T], success: true };
        }
      }
      return { results: [], success: true };
    }

    if (q.startsWith('SELECT public_key FROM key_accounts WHERE handle = ?')) {
      const handle = String(this.params[0]).toLowerCase();
      for (const acc of this.db.keyAccounts.values()) {
        if (acc.handle.toLowerCase() === handle) {
          return { results: [{ public_key: acc.public_key } as T], success: true };
        }
      }
      return { results: [], success: true };
    }

    if (q.includes('FROM key_accounts WHERE public_key = ?')) {
      const key = String(this.params[0]);
      const acc = this.db.keyAccounts.get(key);
      return { results: acc ? ([{ ...acc }] as T[]) : [], success: true };
    }

    if (q.includes('FROM auth_challenges WHERE challenge_id = ?')) {
      const id = String(this.params[0]);
      const row = this.db.authChallenges.get(id);
      return { results: row ? ([{ ...row }] as T[]) : [], success: true };
    }

    if (q.includes('FROM accounts WHERE email_normalized = ?')) {
      const key = String(this.params[0]);
      const acc = this.db.accounts.get(key);
      return { results: acc ? ([{ ...acc }] as T[]) : [], success: true };
    }

    if (q.includes('FROM rate_limits WHERE bucket = ?')) {
      const bucket = String(this.params[0]);
      const rl = this.db.rateLimits.get(bucket);
      return { results: rl ? ([{ ...rl }] as T[]) : [], success: true };
    }

    if (q.includes('FROM otp_challenges WHERE challenge_id = ?')) {
      const id = String(this.params[0]);
      const row = this.db.otpChallenges.get(id);
      return { results: row ? ([{ ...row }] as T[]) : [], success: true };
    }

    if (q.includes('FROM otp_challenges WHERE email_normalized = ? ORDER BY created_at DESC LIMIT 1')) {
      const email = String(this.params[0]);
      const matches = Array.from(this.db.otpChallenges.values())
        .filter((c) => c.email_normalized === email)
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      return { results: matches.length > 0 ? ([{ ...matches[0]! }] as T[]) : [], success: true };
    }

    throw new Error(`MockD1 unsupported SELECT query: ${q}`);
  }

  async run(): Promise<D1RunResult> {
    const q = this.query.replace(/\s+/g, ' ').trim();

    if (q.startsWith('INSERT INTO rate_limits')) {
      const [bucket, count, windowStartMs] = this.params as [string, number, number];
      this.db.rateLimits.set(bucket, { bucket, count, window_start_ms: windowStartMs });
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith('UPDATE rate_limits SET count = ?, window_start_ms = ? WHERE bucket = ?')) {
      const [count, windowStartMs, bucket] = this.params as [number, number, string];
      const existing = this.db.rateLimits.get(bucket);
      if (!existing) return { success: true, meta: { changes: 0 } };
      this.db.rateLimits.set(bucket, { bucket, count, window_start_ms: windowStartMs });
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith('INSERT INTO otp_challenges')) {
      const [challengeId, emailNorm, email, desiredHandle, displayName, codeHash, expiresAt, createdAt] =
        this.params as [string, string, string, string | null, string | null, string, string, string];
      this.db.otpChallenges.set(challengeId, {
        challenge_id: challengeId,
        email_normalized: emailNorm,
        email,
        desired_handle: desiredHandle,
        display_name: displayName,
        code_hash: codeHash,
        attempts: 0,
        expires_at: expiresAt,
        created_at: createdAt,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith('DELETE FROM otp_challenges WHERE challenge_id = ?')) {
      const id = String(this.params[0]);
      const existed = this.db.otpChallenges.delete(id);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }

    if (q.startsWith('DELETE FROM otp_challenges WHERE email_normalized = ?')) {
      const email = String(this.params[0]);
      let changes = 0;
      for (const [id, row] of this.db.otpChallenges.entries()) {
        if (row.email_normalized === email) {
          this.db.otpChallenges.delete(id);
          changes++;
        }
      }
      return { success: true, meta: { changes } };
    }

    if (q.startsWith('UPDATE otp_challenges SET attempts = attempts + 1 WHERE challenge_id = ? AND attempts < ?')) {
      const [id, maxAttempts] = this.params as [string, number];
      const row = this.db.otpChallenges.get(id);
      if (!row || row.attempts >= maxAttempts) {
        return { success: true, meta: { changes: 0 } };
      }
      row.attempts += 1;
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith('INSERT INTO accounts')) {
      const [emailNorm, email, actorId, handle, displayName, createdAt, lastLoginAt] = this.params as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      if (this.db.accounts.has(emailNorm)) {
        throw new Error('UNIQUE constraint failed: accounts.email_normalized');
      }
      for (const acc of this.db.accounts.values()) {
        if (acc.handle.toLowerCase() === handle.toLowerCase()) {
          throw new Error('UNIQUE constraint failed: accounts.handle');
        }
        if (acc.actor_id === actorId) {
          throw new Error('UNIQUE constraint failed: accounts.actor_id');
        }
      }
      this.db.accounts.set(emailNorm, {
        email_normalized: emailNorm,
        email,
        actor_id: actorId,
        handle,
        display_name: displayName,
        email_verified: 1,
        created_at: createdAt,
        last_login_at: lastLoginAt,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith('UPDATE accounts SET last_login_at = ?, display_name = ? WHERE email_normalized = ?')) {
      const [lastLoginAt, displayName, emailNorm] = this.params as [string, string, string];
      const acc = this.db.accounts.get(emailNorm);
      if (!acc) return { success: true, meta: { changes: 0 } };
      acc.last_login_at = lastLoginAt;
      acc.display_name = displayName;
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith('INSERT INTO auth_challenges')) {
      const [challengeId, nonce, purpose, publicKey, expiresAt, createdAt] = this.params as [
        string,
        string,
        string,
        string | null,
        string,
        string,
      ];
      this.db.authChallenges.set(challengeId, {
        challenge_id: challengeId,
        nonce,
        purpose,
        public_key: publicKey,
        expires_at: expiresAt,
        created_at: createdAt,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith('DELETE FROM auth_challenges WHERE challenge_id = ?')) {
      const id = String(this.params[0]);
      const existed = this.db.authChallenges.delete(id);
      return { success: true, meta: { changes: existed ? 1 : 0 } };
    }

    if (q.startsWith('INSERT INTO key_accounts')) {
      const [publicKey, actorId, handle, displayName, email, createdAt, lastLoginAt] = this.params as [
        string,
        string,
        string,
        string,
        string | null,
        string,
        string,
      ];
      if (this.db.keyAccounts.has(publicKey)) {
        throw new Error('UNIQUE constraint failed: key_accounts.public_key');
      }
      for (const acc of this.db.keyAccounts.values()) {
        if (acc.handle.toLowerCase() === handle.toLowerCase()) {
          throw new Error('UNIQUE constraint failed: key_accounts.handle');
        }
        if (acc.actor_id === actorId) {
          throw new Error('UNIQUE constraint failed: key_accounts.actor_id');
        }
      }
      this.db.keyAccounts.set(publicKey, {
        public_key: publicKey,
        actor_id: actorId,
        handle,
        display_name: displayName,
        email,
        created_at: createdAt,
        last_login_at: lastLoginAt,
      });
      return { success: true, meta: { changes: 1 } };
    }

    if (q.startsWith('UPDATE key_accounts SET last_login_at = ? WHERE public_key = ?')) {
      const [lastLoginAt, publicKey] = this.params as [string, string];
      const acc = this.db.keyAccounts.get(publicKey);
      if (!acc) return { success: true, meta: { changes: 0 } };
      acc.last_login_at = lastLoginAt;
      return { success: true, meta: { changes: 1 } };
    }

    throw new Error(`MockD1 unsupported RUN query: ${q}`);
  }
}

function makeRequest(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
): Request {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
  }
  return new Request(`https://auth.opendkg.org${path}`, {
    method: init.method ?? 'GET',
    headers,
    body,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('@dkg-mini/auth-worker', () => {
  it('handles CORS preflight and GET /health with zeroTelemetry and provider detection', async () => {
    const db = new MockD1Database();

    const preflight = await workerDefault.fetch(makeRequest('/v1/otp/request', { method: 'OPTIONS' }), { DB: db });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type, Authorization');

    expect(resolveMailProvider({ DB: db })).toBe('unconfigured');
    expect(resolveMailProvider({ DB: db, DEV_RETURN_OTP: '1' })).toBe('local_dev');
    expect(resolveMailProvider({ DB: db, EMAIL: { send: async () => ({}) } })).toBe('cloudflare');
    expect(resolveMailProvider({ DB: db, RESEND_API_KEY: 're_123' })).toBe('resend');
    expect(resolveMailProvider({ DB: db, SMTP2GO_API_KEY: 'api-123', RESEND_API_KEY: 're_123' })).toBe('smtp2go');

    const healthRes = await handleRequest(makeRequest('/health'), { DB: db, RESEND_API_KEY: 're_123' });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health).toEqual({
      ok: true,
      service: 'opendkg-auth',
      version: '1.2.0',
      authMethods: ['ed25519', 'otp'],
      mailProvider: 'resend',
      zeroTelemetry: true,
    });
  });

  it('validates and checks handle availability case-insensitively', async () => {
    const db = new MockD1Database();
    db.accounts.set('alice@example.com', {
      email_normalized: 'alice@example.com',
      email: 'alice@example.com',
      actor_id: 'dkgm_u_0123456789abcdef',
      handle: '@alice',
      display_name: 'Alice',
      email_verified: 1,
      created_at: '2026-10-01T00:00:00.000Z',
      last_login_at: '2026-10-01T00:00:00.000Z',
    });

    const invalidRes = await handleRequest(makeRequest('/v1/handles/check?handle=@a'), { DB: db });
    expect(invalidRes.status).toBe(200);
    const invalidJson = (await invalidRes.json()) as { valid: boolean; available: boolean; reason?: string };
    expect(invalidJson.valid).toBe(false);
    expect(invalidJson.available).toBe(false);
    expect(invalidJson.reason).toBeTruthy();

    const takenRes = await handleRequest(makeRequest('/v1/handles/check?handle=ALICE'), { DB: db });
    expect(takenRes.status).toBe(200);
    expect(await takenRes.json()).toEqual({
      valid: true,
      available: false,
      normalizedHandle: '@alice',
      reason: 'Handle is already registered',
    });

    const freeRes = await handleRequest(makeRequest('/v1/handles/check?handle=@Bob_42'), { DB: db });
    expect(freeRes.status).toBe(200);
    expect(await freeRes.json()).toEqual({
      valid: true,
      available: true,
      normalizedHandle: '@bob_42',
    });
  });

  it('returns 503 when no mail provider is configured', async () => {
    const db = new MockD1Database();
    const res = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: { email: 'alice@example.com', desiredHandle: '@alice' },
      }),
      { DB: db }
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.error).toContain('Email delivery provider is not configured on auth.opendkg.org yet');
  });

  it('completes full registration and returning login OTP flow in local_dev mode', async () => {
    const db = new MockD1Database();
    const env: AuthWorkerEnv = { DB: db, DEV_RETURN_OTP: '1' };

    const reqRes = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: {
          email: '  Alice@Example.com ',
          desiredHandle: 'Alice_Node',
          displayName: 'Alice Node',
        },
        headers: { 'cf-connecting-ip': '203.0.113.10' },
      }),
      env
    );
    expect(reqRes.status).toBe(200);
    const reqJson = (await reqRes.json()) as {
      challengeId: string;
      email: string;
      desiredHandle: string;
      mode: string;
      existingHandle: string | null;
      delivery: string;
      devCode: string;
    };
    expect(reqJson.mode).toBe('register');
    expect(reqJson.existingHandle).toBeNull();
    expect(reqJson.desiredHandle).toBe('@alice_node');
    expect(reqJson.delivery).toBe('local_dev');
    expect(reqJson.devCode).toMatch(/^\d{6}$/);

    const verifyRes = await handleRequest(
      makeRequest('/v1/otp/verify', {
        method: 'POST',
        body: {
          challengeId: reqJson.challengeId,
          code: reqJson.devCode,
        },
      }),
      env
    );
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      verified: boolean;
      isNewAccount: boolean;
      account: {
        actorId: string;
        handle: string;
        displayName: string;
        email: string;
        emailVerified: boolean;
      };
    };
    expect(verifyJson.verified).toBe(true);
    expect(verifyJson.isNewAccount).toBe(true);
    expect(verifyJson.account.actorId).toMatch(/^dkgm_u_[0-9a-f]{16}$/);
    expect(verifyJson.account.handle).toBe('@alice_node');
    expect(verifyJson.account.displayName).toBe('Alice Node');
    expect(verifyJson.account.emailVerified).toBe(true);
    expect(db.otpChallenges.size).toBe(0);

    // Returning user keeps permanent handle and actorId even if passing a conflicting desiredHandle
    const loginReq = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: { email: 'alice@example.com', desiredHandle: '@something_else' },
        headers: { 'cf-connecting-ip': '203.0.113.10' },
      }),
      env
    );
    expect(loginReq.status).toBe(200);
    const loginReqJson = (await loginReq.json()) as {
      challengeId: string;
      mode: string;
      existingHandle: string;
      desiredHandle: string;
      devCode: string;
    };
    expect(loginReqJson.mode).toBe('login');
    expect(loginReqJson.existingHandle).toBe('@alice_node');
    expect(loginReqJson.desiredHandle).toBe('@alice_node');

    const loginVerify = await handleRequest(
      makeRequest('/v1/otp/verify', {
        method: 'POST',
        body: { email: 'alice@example.com', code: loginReqJson.devCode },
      }),
      env
    );
    expect(loginVerify.status).toBe(200);
    const loginVerifyJson = (await loginVerify.json()) as {
      verified: boolean;
      isNewAccount: boolean;
      account: { actorId: string; handle: string };
    };
    expect(loginVerifyJson.verified).toBe(true);
    expect(loginVerifyJson.isNewAccount).toBe(false);
    expect(loginVerifyJson.account.actorId).toBe(verifyJson.account.actorId);
    expect(loginVerifyJson.account.handle).toBe('@alice_node');
  });

  it('derives unique @localpart handle automatically and rejects HANDLE_TAKEN on collision', async () => {
    const db = new MockD1Database();
    const env: AuthWorkerEnv = { DB: db, DEV_RETURN_OTP: '1' };

    // First user registers with email localpart 'alex' -> gets '@alex'
    const r1 = await handleRequest(
      makeRequest('/v1/otp/request', { method: 'POST', body: { email: 'alex@one.org' } }),
      env
    );
    const j1 = (await r1.json()) as { challengeId: string; devCode: string };
    const v1 = await handleRequest(
      makeRequest('/v1/otp/verify', { method: 'POST', body: { challengeId: j1.challengeId, code: j1.devCode } }),
      env
    );
    const vj1 = (await v1.json()) as { account: { handle: string } };
    expect(vj1.account.handle).toBe('@alex');

    // Second user tries to request explicit '@alex' -> 409 HANDLE_TAKEN
    const conflictReq = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: { email: 'alex@two.org', desiredHandle: '@alex' },
      }),
      env
    );
    expect(conflictReq.status).toBe(409);
    expect(await conflictReq.json()).toMatchObject({ code: 'HANDLE_TAKEN' });

    // Second user without desiredHandle gets '@alex2'
    const r2 = await handleRequest(
      makeRequest('/v1/otp/request', { method: 'POST', body: { email: 'alex@two.org' } }),
      env
    );
    const j2 = (await r2.json()) as { challengeId: string; devCode: string };
    const v2 = await handleRequest(
      makeRequest('/v1/otp/verify', { method: 'POST', body: { challengeId: j2.challengeId, code: j2.devCode } }),
      env
    );
    const vj2 = (await v2.json()) as { account: { handle: string; displayName: string } };
    expect(vj2.account.handle).toBe('@alex2');
    expect(vj2.account.displayName).toBe('alex2');
  });

  it('sends OTP via SMTP2GO, Resend, and Cloudflare Email Service without leaking devCode', async () => {
    const db = new MockD1Database();

    // 1. SMTP2GO
    let capturedCode = '';
    const smtpFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.smtp2go.com/v3/email/send');
      const payload = JSON.parse(String(init?.body)) as {
        api_key: string;
        to: string[];
        sender: string;
        subject: string;
        text_body: string;
      };
      expect(payload.api_key).toBe('smtp2go-key');
      expect(payload.to).toEqual(['bob@opendkg.org']);
      expect(payload.sender).toBe('DKG Mini <noreply@opendkg.org>');
      const match = payload.text_body.match(/\b(\d{6})\b/);
      expect(match).not.toBeNull();
      capturedCode = match![1]!;
      return new Response(JSON.stringify({ data: { succeeded: 1 } }), { status: 200 });
    });

    const smtpRes = await handleRequest(
      makeRequest('/v1/otp/request', { method: 'POST', body: { email: 'bob@opendkg.org' } }),
      { DB: db, SMTP2GO_API_KEY: 'smtp2go-key' },
      { fetchFn: smtpFetch as unknown as typeof fetch }
    );
    expect(smtpRes.status).toBe(200);
    const smtpJson = (await smtpRes.json()) as Record<string, unknown>;
    expect(smtpJson.delivery).toBe('opendkg_auth');
    expect(smtpJson.devCode).toBeUndefined();
    expect(smtpFetch).toHaveBeenCalledTimes(1);

    const verifySmtp = await handleRequest(
      makeRequest('/v1/otp/verify', {
        method: 'POST',
        body: { challengeId: smtpJson.challengeId, code: capturedCode },
      }),
      { DB: db, SMTP2GO_API_KEY: 'smtp2go-key' }
    );
    expect(verifySmtp.status).toBe(200);

    // 2. Resend
    const resendFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.resend.com/emails');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer resend-key');
      const payload = JSON.parse(String(init?.body)) as { from: string; to: string[]; text: string };
      expect(payload.from).toBe('Auth <auth@opendkg.org>');
      expect(payload.to).toEqual(['carol@opendkg.org']);
      expect(payload.text).toMatch(/\b\d{6}\b/);
      return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
    });

    const resendRes = await handleRequest(
      makeRequest('/v1/otp/request', { method: 'POST', body: { email: 'carol@opendkg.org' } }),
      { DB: db, RESEND_API_KEY: 'resend-key', MAIL_FROM: 'Auth <auth@opendkg.org>' },
      { fetchFn: resendFetch as unknown as typeof fetch }
    );
    expect(resendRes.status).toBe(200);
    expect(((await resendRes.json()) as Record<string, unknown>).devCode).toBeUndefined();
    expect(resendFetch).toHaveBeenCalledTimes(1);

    // 3. Cloudflare Email Service binding with object->string fallback
    const cfSend = vi
      .fn()
      .mockRejectedValueOnce(new Error('object from unsupported'))
      .mockResolvedValueOnce(undefined);

    const cfRes = await handleRequest(
      makeRequest('/v1/otp/request', { method: 'POST', body: { email: 'dave@opendkg.org' } }),
      { DB: db, EMAIL: { send: cfSend }, CF_MAIL_FROM: 'noreply@auth.opendkg.org' }
    );
    expect(cfRes.status).toBe(200);
    expect(cfSend).toHaveBeenCalledTimes(2);
    expect(cfSend.mock.calls[0]![0].from).toEqual({
      email: 'noreply@auth.opendkg.org',
      name: 'DKG Mini (OpenDKG)',
    });
    expect(cfSend.mock.calls[1]![0].from).toBe('noreply@auth.opendkg.org');
  });

  it('enforces OTP expiry, max 5 attempts, and per-email / per-IP rate limits', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00.000Z'));

    const db = new MockD1Database();
    const env: AuthWorkerEnv = { DB: db, DEV_RETURN_OTP: '1' };

    // Challenge 1: wrong code 5 times -> 6th attempt returns 429
    const r1 = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: { email: 'sec@opendkg.org' },
        headers: { 'cf-connecting-ip': '198.51.100.1' },
      }),
      env
    );
    const j1 = (await r1.json()) as { challengeId: string; devCode: string };
    const wrongCode = j1.devCode === '000000' ? '111111' : '000000';

    for (let i = 0; i < 5; i++) {
      const bad = await handleRequest(
        makeRequest('/v1/otp/verify', {
          method: 'POST',
          body: { challengeId: j1.challengeId, code: wrongCode },
        }),
        env
      );
      expect(bad.status).toBe(400);
    }

    const locked = await handleRequest(
      makeRequest('/v1/otp/verify', {
        method: 'POST',
        body: { challengeId: j1.challengeId, code: j1.devCode },
      }),
      env
    );
    expect(locked.status).toBe(429);

    // Challenge 2: expires after 10 minutes
    const r2 = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: { email: 'exp@opendkg.org' },
        headers: { 'cf-connecting-ip': '198.51.100.2' },
      }),
      env
    );
    const j2 = (await r2.json()) as { challengeId: string; devCode: string };
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    const expiredRes = await handleRequest(
      makeRequest('/v1/otp/verify', {
        method: 'POST',
        body: { challengeId: j2.challengeId, code: j2.devCode },
      }),
      env
    );
    expect(expiredRes.status).toBe(400);
    expect(await expiredRes.json()).toMatchObject({ code: 'OTP_EXPIRED' });

    // Rate limit: max 5 requests per email per 15 minutes
    vi.setSystemTime(new Date('2026-11-27T13:00:00.000Z'));
    for (let i = 0; i < 5; i++) {
      const ok = await handleRequest(
        makeRequest('/v1/otp/request', {
          method: 'POST',
          body: { email: 'flood@opendkg.org' },
          headers: { 'cf-connecting-ip': `198.51.100.${10 + i}` },
        }),
        env
      );
      expect(ok.status).toBe(200);
    }
    const emailLimited = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: { email: 'flood@opendkg.org' },
        headers: { 'cf-connecting-ip': '198.51.100.99' },
      }),
      env
    );
    expect(emailLimited.status).toBe(429);

    // Rate limit: max 15 requests per IP per 15 minutes
    for (let i = 0; i < 15; i++) {
      const ok = await handleRequest(
        makeRequest('/v1/otp/request', {
          method: 'POST',
          body: { email: `user${i}@opendkg.org` },
          headers: { 'cf-connecting-ip': '198.51.100.200' },
        }),
        env
      );
      expect(ok.status).toBe(200);
    }
    const ipLimited = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: { email: 'user15@opendkg.org' },
        headers: { 'cf-connecting-ip': '198.51.100.200' },
      }),
      env
    );
    expect(ipLimited.status).toBe(429);
  });

  it('supports Ed25519 challenge-response registration, login, cross-table handle checks, and replay/signature protection', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T14:00:00.000Z'));

    function bytesToHex(buf: ArrayBuffer): string {
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }

    async function generateEd25519Keypair() {
      const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
      const rawPub = await crypto.subtle.exportKey('raw', kp.publicKey);
      return {
        publicKeyHex: bytesToHex(rawPub),
        privateKey: kp.privateKey,
      };
    }

    async function signText(privateKey: CryptoKey, message: string): Promise<string> {
      const sig = await crypto.subtle.sign('Ed25519', privateKey, new TextEncoder().encode(message));
      return bytesToHex(sig);
    }

    const db = new MockD1Database();
    const env: AuthWorkerEnv = { DB: db, DEV_RETURN_OTP: '1' };

    const aliceKey = await generateEd25519Keypair();
    const bobKey = await generateEd25519Keypair();

    // 1. Challenge + register Alice (201 + deterministic dkgm_u_... actorId)
    const ch1Res = await handleRequest(
      makeRequest('/v1/key/challenge', {
        method: 'POST',
        body: { purpose: 'register', publicKey: aliceKey.publicKeyHex.toUpperCase() },
        headers: { 'cf-connecting-ip': '203.0.113.50' },
      }),
      env
    );
    expect(ch1Res.status).toBe(200);
    const ch1 = (await ch1Res.json()) as { challengeId: string; nonce: string; expiresAt: string };
    expect(ch1.nonce).toMatch(/^[0-9a-f]{64}$/);

    const regMsg = `opendkg-auth:v1:register:${ch1.challengeId}:${ch1.nonce}:@alice_key:${aliceKey.publicKeyHex}`;
    const regSig = await signText(aliceKey.privateKey, regMsg);

    const regRes = await handleRequest(
      makeRequest('/v1/key/register', {
        method: 'POST',
        body: {
          challengeId: ch1.challengeId,
          publicKey: ` ${aliceKey.publicKeyHex.toUpperCase()} `,
          handle: 'Alice_Key',
          displayName: 'Alice Key',
          email: 'alice.key@opendkg.org',
          signature: regSig,
        },
      }),
      env
    );
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as {
      registered: boolean;
      account: {
        actorId: string;
        handle: string;
        displayName: string;
        publicKey: string;
        email?: string;
        verified: boolean;
        createdAt: string;
        lastLoginAt: string;
      };
    };
    expect(regJson.registered).toBe(true);
    expect(regJson.account.actorId).toMatch(/^dkgm_u_[0-9a-f]{16}$/);
    expect(regJson.account.handle).toBe('@alice_key');
    expect(regJson.account.displayName).toBe('Alice Key');
    expect(regJson.account.publicKey).toBe(aliceKey.publicKeyHex);
    expect(regJson.account.email).toBe('alice.key@opendkg.org');
    expect(regJson.account.verified).toBe(true);
    expect(db.authChallenges.size).toBe(0);

    // 2. Replayed challenge must fail with 400
    const replayRes = await handleRequest(
      makeRequest('/v1/key/register', {
        method: 'POST',
        body: {
          challengeId: ch1.challengeId,
          publicKey: aliceKey.publicKeyHex,
          handle: '@alice_key',
          signature: regSig,
        },
      }),
      env
    );
    expect(replayRes.status).toBe(400);

    // 3. Re-registering same publicKey returns 200 registered: false with existing account
    const chReRegRes = await handleRequest(
      makeRequest('/v1/key/challenge', {
        method: 'POST',
        body: { purpose: 'register', publicKey: aliceKey.publicKeyHex },
      }),
      env
    );
    const chReReg = (await chReRegRes.json()) as { challengeId: string; nonce: string };
    const reRegSig = await signText(
      aliceKey.privateKey,
      `opendkg-auth:v1:register:${chReReg.challengeId}:${chReReg.nonce}:@alice_key:${aliceKey.publicKeyHex}`
    );
    const reRegRes = await handleRequest(
      makeRequest('/v1/key/register', {
        method: 'POST',
        body: {
          challengeId: chReReg.challengeId,
          publicKey: aliceKey.publicKeyHex,
          handle: '@alice_key',
          signature: reRegSig,
        },
      }),
      env
    );
    expect(reRegRes.status).toBe(200);
    const reRegJson = (await reRegRes.json()) as { registered: boolean; account: { actorId: string; handle: string } };
    expect(reRegJson.registered).toBe(false);
    expect(reRegJson.account.actorId).toBe(regJson.account.actorId);
    expect(reRegJson.account.handle).toBe('@alice_key');

    // 4. /v1/handles/check sees @alice_key in key_accounts and @otp_user in accounts
    db.accounts.set('otp@example.com', {
      email_normalized: 'otp@example.com',
      email: 'otp@example.com',
      actor_id: 'dkgm_u_fedcba9876543210',
      handle: '@otp_user',
      display_name: 'OTP User',
      email_verified: 1,
      created_at: '2026-11-27T10:00:00.000Z',
      last_login_at: '2026-11-27T10:00:00.000Z',
    });

    const checkKeyHandle = await handleRequest(makeRequest('/v1/handles/check?handle=ALICE_KEY'), env);
    expect(checkKeyHandle.status).toBe(200);
    expect(await checkKeyHandle.json()).toEqual({
      valid: true,
      available: false,
      normalizedHandle: '@alice_key',
      reason: 'Handle is already registered',
    });

    // 5. Duplicate handle collisions (409) across key_accounts and accounts, plus OTP -> key_accounts collision
    const chDup1 = (await (
      await handleRequest(makeRequest('/v1/key/challenge', { method: 'POST', body: { purpose: 'register' } }), env)
    ).json()) as { challengeId: string; nonce: string };
    const dupKeySig = await signText(
      bobKey.privateKey,
      `opendkg-auth:v1:register:${chDup1.challengeId}:${chDup1.nonce}:@alice_key:${bobKey.publicKeyHex}`
    );
    const dupKeyRes = await handleRequest(
      makeRequest('/v1/key/register', {
        method: 'POST',
        body: {
          challengeId: chDup1.challengeId,
          publicKey: bobKey.publicKeyHex,
          handle: '@alice_key',
          signature: dupKeySig,
        },
      }),
      env
    );
    expect(dupKeyRes.status).toBe(409);
    expect(await dupKeyRes.json()).toMatchObject({ code: 'HANDLE_TAKEN' });

    const chDup2 = (await (
      await handleRequest(makeRequest('/v1/key/challenge', { method: 'POST', body: { purpose: 'register' } }), env)
    ).json()) as { challengeId: string; nonce: string };
    const dupOtpSig = await signText(
      bobKey.privateKey,
      `opendkg-auth:v1:register:${chDup2.challengeId}:${chDup2.nonce}:@otp_user:${bobKey.publicKeyHex}`
    );
    const dupOtpRes = await handleRequest(
      makeRequest('/v1/key/register', {
        method: 'POST',
        body: {
          challengeId: chDup2.challengeId,
          publicKey: bobKey.publicKeyHex,
          handle: '@otp_user',
          signature: dupOtpSig,
        },
      }),
      env
    );
    expect(dupOtpRes.status).toBe(409);
    expect(await dupOtpRes.json()).toMatchObject({ code: 'HANDLE_TAKEN' });

    const otpCollisionRes = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: { email: 'newuser@opendkg.org', desiredHandle: '@alice_key' },
      }),
      env
    );
    expect(otpCollisionRes.status).toBe(409);
    expect(await otpCollisionRes.json()).toMatchObject({ code: 'HANDLE_TAKEN' });

    // 6. Invalid signature -> 401 INVALID_SIGNATURE
    const chBadSig = (await (
      await handleRequest(makeRequest('/v1/key/challenge', { method: 'POST', body: { purpose: 'register' } }), env)
    ).json()) as { challengeId: string; nonce: string };
    const wrongSig = await signText(
      aliceKey.privateKey,
      `opendkg-auth:v1:register:${chBadSig.challengeId}:${chBadSig.nonce}:@bob_key:${bobKey.publicKeyHex}`
    );
    const badSigRes = await handleRequest(
      makeRequest('/v1/key/register', {
        method: 'POST',
        body: {
          challengeId: chBadSig.challengeId,
          publicKey: bobKey.publicKeyHex,
          handle: '@bob_key',
          signature: wrongSig,
        },
      }),
      env
    );
    expect(badSigRes.status).toBe(401);
    expect(await badSigRes.json()).toMatchObject({ code: 'INVALID_SIGNATURE' });

    // 7. Challenge + login restores exact actorId & handle (200)
    vi.advanceTimersByTime(60 * 1000);
    const chLogin = (await (
      await handleRequest(
        makeRequest('/v1/key/challenge', {
          method: 'POST',
          body: { purpose: 'login', publicKey: aliceKey.publicKeyHex },
        }),
        env
      )
    ).json()) as { challengeId: string; nonce: string };
    const loginSig = await signText(
      aliceKey.privateKey,
      `opendkg-auth:v1:login:${chLogin.challengeId}:${chLogin.nonce}:${aliceKey.publicKeyHex}`
    );
    const loginRes = await handleRequest(
      makeRequest('/v1/key/login', {
        method: 'POST',
        body: {
          challengeId: chLogin.challengeId,
          publicKey: aliceKey.publicKeyHex,
          signature: loginSig,
        },
      }),
      env
    );
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as {
      verified: boolean;
      account: { actorId: string; handle: string; publicKey: string; lastLoginAt: string };
    };
    expect(loginJson.verified).toBe(true);
    expect(loginJson.account.actorId).toBe(regJson.account.actorId);
    expect(loginJson.account.handle).toBe('@alice_key');
    expect(loginJson.account.publicKey).toBe(aliceKey.publicKeyHex);
    expect(loginJson.account.lastLoginAt).not.toBe(regJson.account.createdAt);

    // 8. Unknown key login -> 404 ACCOUNT_NOT_FOUND
    const chUnknown = (await (
      await handleRequest(
        makeRequest('/v1/key/challenge', {
          method: 'POST',
          body: { purpose: 'login', publicKey: bobKey.publicKeyHex },
        }),
        env
      )
    ).json()) as { challengeId: string; nonce: string };
    const unknownSig = await signText(
      bobKey.privateKey,
      `opendkg-auth:v1:login:${chUnknown.challengeId}:${chUnknown.nonce}:${bobKey.publicKeyHex}`
    );
    const unknownLoginRes = await handleRequest(
      makeRequest('/v1/key/login', {
        method: 'POST',
        body: {
          challengeId: chUnknown.challengeId,
          publicKey: bobKey.publicKeyHex,
          signature: unknownSig,
        },
      }),
      env
    );
    expect(unknownLoginRes.status).toBe(404);
    expect(await unknownLoginRes.json()).toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  });
});
