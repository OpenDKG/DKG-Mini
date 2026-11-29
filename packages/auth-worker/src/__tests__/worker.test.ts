// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import workerDefault, {
  handleRequest,
  resolveMailProvider,
  type AuthWorkerEnv,
} from '../index.js';
import { SqliteD1 } from './helpers/sqlite-d1.js';

const TEST_PEPPER = 'test-only-pepper-0123456789abcdef0123456789';

function insertAccount(db: SqliteD1, email: string, actorId: string, handle: string, displayName: string, at: string) {
  db.sqlite
    .prepare(
      'INSERT INTO accounts (email_normalized, email, actor_id, handle, display_name, email_verified, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)'
    )
    .run(email, email, actorId, handle, displayName, at, at);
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
  // Not the production host: local_dev mail mode is refused there (#33).
  return new Request(`https://auth.dev.test${path}`, {
    method: init.method ?? 'GET',
    headers,
    body,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('@dkg-mini/auth-worker', () => {
  it('grants no CORS access and serves GET /health with zeroTelemetry and provider detection', async () => {
    const db = new SqliteD1();

    const preflight = await workerDefault.fetch(makeRequest('/v1/otp/request', { method: 'OPTIONS' }), { DB: db });
    expect(preflight.status).toBe(405);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBeNull();
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBeNull();

    expect(resolveMailProvider({ DB: db })).toBe('unconfigured');
    expect(resolveMailProvider({ DB: db, DEV_RETURN_OTP: '1' })).toBe('local_dev');
    expect(resolveMailProvider({ DB: db, EMAIL: { send: async () => ({}) } })).toBe('cloudflare');
    expect(resolveMailProvider({ DB: db, RESEND_API_KEY: 're_123' })).toBe('resend');
    expect(resolveMailProvider({ DB: db, SMTP2GO_API_KEY: 'api-123', RESEND_API_KEY: 're_123' })).toBe('smtp2go');

    const healthRes = await handleRequest(makeRequest('/health'), { DB: db, RESEND_API_KEY: 're_123' });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('Access-Control-Allow-Origin')).toBeNull();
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
    const db = new SqliteD1();
    insertAccount(db, 'alice@example.com', 'dkgm_u_0123456789abcdef', '@alice', 'Alice', '2026-10-01T00:00:00.000Z');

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
    const db = new SqliteD1();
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
    const db = new SqliteD1();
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
      delivery: string;
      devCode: string;
    };
    expect(reqJson).not.toHaveProperty('mode');
    expect(reqJson).not.toHaveProperty('existingHandle');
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
    expect(db.count('otp_challenges')).toBe(0);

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
      desiredHandle: string;
      devCode: string;
    };
    expect(loginReqJson).not.toHaveProperty('mode');
    expect(loginReqJson).not.toHaveProperty('existingHandle');
    expect(loginReqJson.desiredHandle).toBe('@something_else');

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
    const db = new SqliteD1();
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

    // Second user asks for explicit '@alex' -> 409 HANDLE_TAKEN once the email is proven
    const conflictCode = (await (
      await handleRequest(
        makeRequest('/v1/otp/request', {
          method: 'POST',
          body: { email: 'alex@two.org', desiredHandle: '@alex' },
        }),
        env
      )
    ).json()) as { challengeId: string; devCode: string };
    const conflictReq = await handleRequest(
      makeRequest('/v1/otp/verify', {
        method: 'POST',
        body: { challengeId: conflictCode.challengeId, code: conflictCode.devCode },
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
    const db = new SqliteD1();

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
      { DB: db, AUTH_PEPPER: TEST_PEPPER, SMTP2GO_API_KEY: 'smtp2go-key' },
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
      { DB: db, AUTH_PEPPER: TEST_PEPPER, SMTP2GO_API_KEY: 'smtp2go-key' }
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
      { DB: db, AUTH_PEPPER: TEST_PEPPER, RESEND_API_KEY: 'resend-key', MAIL_FROM: 'Auth <auth@opendkg.org>' },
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
      { DB: db, AUTH_PEPPER: TEST_PEPPER, EMAIL: { send: cfSend }, CF_MAIL_FROM: 'noreply@auth.opendkg.org' }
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

    const db = new SqliteD1();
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

    const db = new SqliteD1();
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
    // #37: an unproven email is neither stored nor returned.
    expect(regJson.account.email).toBeUndefined();
    expect(regJson.account.verified).toBe(true);
    expect(db.count('auth_challenges')).toBe(0);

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
    insertAccount(db, 'otp@example.com', 'dkgm_u_fedcba9876543210', '@otp_user', 'OTP User', '2026-11-27T10:00:00.000Z');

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

    const otpCollisionCode = (await (
      await handleRequest(
        makeRequest('/v1/otp/request', {
          method: 'POST',
          body: { email: 'newuser@opendkg.org', desiredHandle: '@alice_key' },
        }),
        env
      )
    ).json()) as { challengeId: string; devCode: string };
    const otpCollisionRes = await handleRequest(
      makeRequest('/v1/otp/verify', {
        method: 'POST',
        body: { challengeId: otpCollisionCode.challengeId, code: otpCollisionCode.devCode },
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

  it('publishes Ed25519 verification key and attaches signed loginAssertion when AUTH_ASSERTION_SEED is set (#40)', async () => {
    const db = new SqliteD1();
    const assertionSeed = '11'.repeat(32);

    const unconfiguredRes = await handleRequest(makeRequest('/.well-known/auth-public-key'), { DB: db });
    expect(unconfiguredRes.status).toBe(503);

    const env: AuthWorkerEnv = {
      DB: db,
      DEV_RETURN_OTP: '1',
      AUTH_ASSERTION_SEED: assertionSeed,
    };

    const keyInfoRes = await handleRequest(makeRequest('/.well-known/auth-public-key'), env);
    expect(keyInfoRes.status).toBe(200);
    const keyInfo = (await keyInfoRes.json()) as {
      algorithm: string;
      issuer: string;
      publicKey: string;
      publicKeyBase64Url: string;
    };
    expect(keyInfo.algorithm).toBe('Ed25519');
    expect(keyInfo.issuer).toBe('auth.opendkg.org');
    expect(keyInfo.publicKey).toMatch(/^[0-9a-f]{64}$/);

    const reqRes = await handleRequest(
      makeRequest('/v1/otp/request', {
        method: 'POST',
        body: { email: 'signed@opendkg.org', desiredHandle: '@signed_otp' },
      }),
      env,
    );
    const reqJson = (await reqRes.json()) as { challengeId: string; devCode: string };
    const verifyRes = await handleRequest(
      makeRequest('/v1/otp/verify', {
        method: 'POST',
        body: { challengeId: reqJson.challengeId, code: reqJson.devCode },
      }),
      env,
    );
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      verified: boolean;
      account: { actorId: string; handle: string; emailVerified: boolean };
      loginAssertion?: string;
    };
    expect(verifyJson.loginAssertion).toBeTruthy();

    const verifyPayloadSignature = async (token: string, rawPubHex: string) => {
      const [payloadPart, sigPart] = token.split('.');
      expect(payloadPart).toBeTruthy();
      expect(sigPart).toBeTruthy();
      const pubBytes = Uint8Array.from(rawPubHex.match(/../g)!.map((h) => parseInt(h, 16)));
      const b64 = sigPart!.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(sigPart!.length / 4) * 4, '=');
      const sigBytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const importedKey = await crypto.subtle.importKey('raw', pubBytes, { name: 'Ed25519' }, false, ['verify']);
      const valid = await crypto.subtle.verify(
        'Ed25519',
        importedKey,
        sigBytes,
        new TextEncoder().encode(payloadPart!),
      );
      expect(valid).toBe(true);
      const payloadJson = b64urlDecodeJson(payloadPart!);
      return payloadJson;
    };
    const b64urlDecodeJson = (part: string) => {
      const padded = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
      return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)))) as Record<
        string,
        unknown
      >;
    };

    const otpClaims = await verifyPayloadSignature(verifyJson.loginAssertion!, keyInfo.publicKey);
    expect(otpClaims.iss).toBe('auth.opendkg.org');
    expect(otpClaims.sub).toBe(verifyJson.account.actorId);
    expect(otpClaims.handle).toBe('@signed_otp');
    expect(otpClaims.emailVerified).toBe(true);
    expect(Number(otpClaims.exp)).toBeGreaterThan(Number(otpClaims.iat));

    const kp = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const pubHex = Array.from(rawPub, (b) => b.toString(16).padStart(2, '0')).join('');
    const ch = (await (
      await handleRequest(
        makeRequest('/v1/key/challenge', { method: 'POST', body: { purpose: 'register', publicKey: pubHex } }),
        env,
      )
    ).json()) as { challengeId: string; nonce: string };
    const regMsg = `opendkg-auth:v1:register:${ch.challengeId}:${ch.nonce}:@key_asserted:${pubHex}`;
    const sigBuf = await crypto.subtle.sign('Ed25519', kp.privateKey, new TextEncoder().encode(regMsg));
    const sigHex = Array.from(new Uint8Array(sigBuf), (b) => b.toString(16).padStart(2, '0')).join('');
    const regRes = await handleRequest(
      makeRequest('/v1/key/register', {
        method: 'POST',
        body: { challengeId: ch.challengeId, publicKey: pubHex, handle: '@key_asserted', signature: sigHex },
      }),
      env,
    );
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as { account: { actorId: string }; loginAssertion?: string };
    expect(regJson.loginAssertion).toBeTruthy();
    const keyClaims = await verifyPayloadSignature(regJson.loginAssertion!, keyInfo.publicKey);
    expect(keyClaims.sub).toBe(regJson.account.actorId);
    expect(keyClaims.handle).toBe('@key_asserted');
    expect(keyClaims.publicKey).toBe(pubHex);
  });
});
