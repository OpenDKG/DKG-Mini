// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { handleRequest, type AuthWorkerEnv } from '../index.js';
import { SqliteD1, migrationFiles, readWorkerSql } from './helpers/sqlite-d1.js';

afterEach(() => {
  vi.useRealTimers();
});

const BASE_URL = 'https://auth.dev.test';
const TEST_PEPPER = 'test-only-pepper-0123456789abcdef0123456789';

function post(path: string, body: unknown, ip = '203.0.113.5', headers: Record<string, string> = {}): Request {
  return new Request(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip, ...headers },
    body: JSON.stringify(body),
  });
}

/** Env with a real (fake-transport) mail provider, plus a record of every mail sent. */
function mailEnv(db: SqliteD1, extra: Partial<AuthWorkerEnv> = {}) {
  const sent: Array<{ to: string; code: string; text: string }> = [];
  const fetchFn = (async (_input: unknown, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as { to: string[]; text: string };
    sent.push({ to: payload.to[0]!, code: /\b\d{6}\b/.exec(payload.text)![0], text: payload.text });
    return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
  }) as unknown as typeof fetch;
  const env: AuthWorkerEnv = { DB: db, RESEND_API_KEY: 're_test', AUTH_PEPPER: TEST_PEPPER, ...extra };
  const call = (request: Request) => handleRequest(request, env, { fetchFn });
  return { env, sent, call };
}

function tally(statuses: number[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const status of statuses) out[status] = (out[status] ?? 0) + 1;
  return out;
}

describe('#31 rate limiter is atomic', () => {
  it('admits exactly 5 of 50 concurrent OTP requests for one email, including the first-ever bucket', async () => {
    const db = new SqliteD1();
    db.latencyMs = 3;
    const { sent, call } = mailEnv(db);

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => call(post('/v1/otp/request', { email: 'victim@example.com' })))
    );

    expect(tally(responses.map((r) => r.status))).toEqual({ 200: 5, 429: 45 });
    expect(sent).toHaveLength(5);
    const counts = db.rows<{ count: number }>('SELECT count FROM rate_limits').map((r) => r.count);
    expect(Math.max(...counts)).toBeLessThanOrEqual(15);
  });

  it('admits only the 4 remaining of 50 concurrent requests when the buckets already exist', async () => {
    const db = new SqliteD1();
    const { sent, call } = mailEnv(db);
    expect((await call(post('/v1/otp/request', { email: 'victim@example.com' }))).status).toBe(200);
    db.latencyMs = 3;

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => call(post('/v1/otp/request', { email: 'victim@example.com' })))
    );

    expect(tally(responses.map((r) => r.status))).toEqual({ 200: 4, 429: 46 });
    expect(sent).toHaveLength(5);
  });

  it('admits exactly 15 of 50 concurrent requests from one IP for different emails', async () => {
    const db = new SqliteD1();
    db.latencyMs = 3;
    const { sent, call } = mailEnv(db);

    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, i) => call(post('/v1/otp/request', { email: `user${i}@example.com` })))
    );

    expect(tally(responses.map((r) => r.status))).toEqual({ 200: 15, 429: 35 });
    expect(sent).toHaveLength(15);
  });

  it('admits exactly 30 of 80 concurrent key challenges from one IP', async () => {
    const db = new SqliteD1();
    db.latencyMs = 3;
    const { call } = mailEnv(db);

    const responses = await Promise.all(
      Array.from({ length: 80 }, () => call(post('/v1/key/challenge', { purpose: 'login' })))
    );

    expect(tally(responses.map((r) => r.status))).toEqual({ 200: 30, 429: 50 });
  });

  it('does not let an IP that is already blocked use up the email budget of other addresses', async () => {
    const db = new SqliteD1();
    const { call } = mailEnv(db);
    for (let i = 0; i < 15; i++) {
      expect((await call(post('/v1/otp/request', { email: `spray${i}@example.com` }, '198.51.100.7'))).status).toBe(200);
    }
    for (let i = 0; i < 6; i++) {
      expect((await call(post('/v1/otp/request', { email: 'bystander@example.com' }, '198.51.100.7'))).status).toBe(429);
    }
    expect((await call(post('/v1/otp/request', { email: 'bystander@example.com' }, '198.51.100.8'))).status).toBe(200);
  });

  it('opens a new window after 15 minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
    const db = new SqliteD1();
    const { call } = mailEnv(db);
    for (let i = 0; i < 5; i++) {
      expect((await call(post('/v1/otp/request', { email: 'w@example.com' }))).status).toBe(200);
    }
    expect((await call(post('/v1/otp/request', { email: 'w@example.com' }))).status).toBe(429);
    vi.advanceTimersByTime(15 * 60 * 1000);
    expect((await call(post('/v1/otp/request', { email: 'w@example.com' }))).status).toBe(200);
  });

  it('stops sending real mail at the global daily cap', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
    const db = new SqliteD1();
    db.latencyMs = 0;
    const { sent, call } = mailEnv(db, { MAIL_DAILY_CAP: '3' });

    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        call(post('/v1/otp/request', { email: `cap${i}@example.com` }, `203.0.113.${i + 1}`))
      )
    );
    expect(tally(responses.map((r) => r.status))).toEqual({ 200: 3, 429: 7 });
    expect(sent).toHaveLength(3);
    const blocked = responses.find((r) => r.status === 429)!;
    expect(await blocked.json()).toMatchObject({ code: 'MAIL_DAILY_CAP' });

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect((await call(post('/v1/otp/request', { email: 'next-day@example.com' }))).status).toBe(200);
  });
});

describe('#33 DEV_RETURN_OTP never leaks a code', () => {
  async function requestCode(env: AuthWorkerEnv, url: string, fetchFn?: typeof fetch) {
    const response = await handleRequest(
      new Request(`${url}/v1/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.5' },
        body: JSON.stringify({ email: 'target@example.com' }),
      }),
      env,
      { fetchFn }
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it.each([
    ['SMTP2GO', { SMTP2GO_API_KEY: 'k' }],
    ['Resend', { RESEND_API_KEY: 'k' }],
    ['Cloudflare Email', { EMAIL: { send: async () => ({}) } }],
  ])('omits devCode when %s is configured', async (_name, provider) => {
    const fetchFn = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    const { status, body } = await requestCode(
      { DB: new SqliteD1(), DEV_RETURN_OTP: '1', AUTH_PEPPER: TEST_PEPPER, ...provider },
      BASE_URL,
      fetchFn
    );
    expect(status).toBe(200);
    expect(body.delivery).toBe('opendkg_auth');
    expect(body).not.toHaveProperty('devCode');
  });

  it.each(['https://auth.opendkg.org', 'https://AUTH.OpenDKG.org', 'https://auth.opendkg.org.'])(
    'refuses local_dev mode on the production host %s',
    async (url) => {
      const db = new SqliteD1();
      const env: AuthWorkerEnv = { DB: db, DEV_RETURN_OTP: '1' };
      const { status, body } = await requestCode(env, url);
      expect(status).toBe(503);
      expect(body).toMatchObject({ code: 'MAIL_UNCONFIGURED' });
      expect(body).not.toHaveProperty('devCode');
      expect(db.count('otp_challenges')).toBe(0);
      const health = await handleRequest(new Request(`${url}/health`), env);
      expect(await health.json()).toMatchObject({ mailProvider: 'unconfigured' });
    }
  );

  it('still returns devCode in local_dev mode on a development host', async () => {
    const { status, body } = await requestCode({ DB: new SqliteD1(), DEV_RETURN_OTP: '1' }, 'http://127.0.0.1:8787');
    expect(status).toBe(200);
    expect(body.devCode).toMatch(/^\d{6}$/);
  });
});

describe('#42 bucket rotation', () => {
  it.each([
    'xN<victim@gmail.com>',
    '<victim@gmail.com>',
    '"v"@example.com',
    'a,victim@example.com',
    'victim;x@example.com',
    'mailto:victim@example.com',
    'victim(x)@example.com',
    'victim@[203.0.113.1]',
    'vic\\tim@example.com',
    'vic\u200btim@example.com',
    'victim@example.com.',
    'victim@.example.com',
    'victim@exa%6dple.com',
    'victim@example.com/x.yz',
  ])('rejects the address form %j', async (email) => {
    const { sent, call } = mailEnv(new SqliteD1());
    const response = await call(post('/v1/otp/request', { email }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_EMAIL' });
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['plus-tags', (i: number) => `victim+${i}@example.com`],
    ['Gmail dots, tags and googlemail', (i: number) =>
      ['victim@gmail.com', 'v.ictim@gmail.com', 'vi.c.tim+a@gmail.com', 'VICTIM@googlemail.com', 'v.i.c.t.i.m@googlemail.com', 'victim+z@GMail.com'][i % 6]!],
    ['full-width domain spellings', (i: number) =>
      i % 2 === 0 ? 'victim@example.com' : 'victim@\uff45xample.com'],
  ])('counts %s against one mailbox bucket', async (_name, emailFor) => {
    const { sent, call } = mailEnv(new SqliteD1());
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await call(post('/v1/otp/request', { email: emailFor(i) }, `203.0.113.${i + 1}`))).status);
    }
    expect(tally(statuses)).toEqual({ 200: 5, 429: 7 });
    expect(sent).toHaveLength(5);
  });

  it('keeps dots significant outside Gmail', async () => {
    const { call } = mailEnv(new SqliteD1());
    for (let i = 0; i < 5; i++) {
      expect((await call(post('/v1/otp/request', { email: 'first.last@example.com' }))).status).toBe(200);
    }
    expect((await call(post('/v1/otp/request', { email: 'firstlast@example.com' }))).status).toBe(200);
  });

  it('counts a whole IPv6 /64 as one client, and a different /64 separately', async () => {
    const { call } = mailEnv(new SqliteD1());
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++) {
      const ip = i % 2 === 0 ? `2001:db8:1:2::${(i + 1).toString(16)}` : `2001:0DB8:0001:0002:aaaa:bbbb:cccc:${(i + 1).toString(16)}`;
      statuses.push((await call(post('/v1/otp/request', { email: `u${i}@example.com` }, ip))).status);
    }
    expect(tally(statuses)).toEqual({ 200: 15, 429: 5 });
    expect((await call(post('/v1/otp/request', { email: 'other@example.com' }, '2001:db8:1:3::1'))).status).toBe(200);
  });

  it('treats an IPv4-mapped IPv6 address as that IPv4 address, not as part of one shared /64', async () => {
    const { call } = mailEnv(new SqliteD1());
    for (let i = 0; i < 15; i++) {
      expect((await call(post('/v1/otp/request', { email: `m${i}@example.com` }, '198.51.100.1'))).status).toBe(200);
    }
    expect((await call(post('/v1/otp/request', { email: 'm15@example.com' }, '::ffff:198.51.100.1'))).status).toBe(429);
    expect((await call(post('/v1/otp/request', { email: 'm16@example.com' }, '::ffff:198.51.100.2'))).status).toBe(200);
  });
});

describe('#46 client IP and browser access', () => {
  it('ignores x-forwarded-for, so spoofed values cannot create new buckets', async () => {
    const db = new SqliteD1();
    const { call } = mailEnv(db);
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++) {
      const response = await call(
        new Request(`${BASE_URL}/v1/otp/request`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `198.51.100.${i}` },
          body: JSON.stringify({ email: `x${i}@example.com` }),
        })
      );
      statuses.push(response.status);
    }
    expect(tally(statuses)).toEqual({ 200: 15, 429: 5 });
  });

  it('sends no CORS headers, on preflights or on responses', async () => {
    const { call } = mailEnv(new SqliteD1());
    for (const request of [
      new Request(`${BASE_URL}/v1/otp/request`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
      }),
      new Request(`${BASE_URL}/health`, { headers: { Origin: 'https://evil.example' } }),
    ]) {
      const response = await call(request);
      expect([...response.headers.keys()].filter((name) => name.startsWith('access-control-'))).toEqual([]);
    }
  });

  it.each(['/v1/otp/request', '/v1/otp/verify', '/v1/key/challenge', '/v1/key/register', '/v1/key/login'])(
    'refuses a browser cross-origin POST to %s without doing any work',
    async (path) => {
      const db = new SqliteD1();
      const { sent, call } = mailEnv(db);
      const response = await call(
        post(path, { email: 'victim@example.com', purpose: 'login' }, '203.0.113.5', {
          Origin: 'https://evil.example',
        })
      );
      expect(response.status).toBe(403);
      expect(sent).toHaveLength(0);
      expect(db.count('rate_limits')).toBe(0);
    }
  );

  it.each(['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain;application/json'])(
    'refuses a %s body, which a web page can send without a preflight',
    async (contentType) => {
      const { sent, call } = mailEnv(new SqliteD1());
      const response = await call(
        post('/v1/otp/request', { email: 'victim@example.com' }, '203.0.113.5', { 'Content-Type': contentType })
      );
      expect(response.status).toBe(415);
      expect(sent).toHaveLength(0);
    }
  );

  it('accepts application/json with parameters', async () => {
    const { call } = mailEnv(new SqliteD1());
    const response = await call(
      post('/v1/otp/request', { email: 'ok@example.com' }, '203.0.113.5', {
        'Content-Type': 'Application/JSON; charset=utf-8',
      })
    );
    expect(response.status).toBe(200);
  });
});

describe('#41 retention', () => {
  const HOUR = 60 * 60 * 1000;

  it('stores no raw email or IP address in rate-limit keys', async () => {
    const db = new SqliteD1();
    const { call } = mailEnv(db);
    await call(post('/v1/otp/request', { email: 'private.person+tag@gmail.com' }, '203.0.113.77'));
    await call(post('/v1/key/challenge', { purpose: 'login' }, '2001:db8:aa:bb::1'));
    const buckets = db.rows<{ bucket: string }>('SELECT bucket FROM rate_limits').map((r) => r.bucket);
    expect(buckets.length).toBeGreaterThanOrEqual(4);
    const all = buckets.join('\n');
    for (const secret of ['private', 'person', 'gmail', '203.0.113.77', '2001:db8', '@']) {
      expect(all).not.toContain(secret);
    }
  });

  it('keys the hashes with the pepper, so another pepper gives other keys', async () => {
    const keys = async (pepper: string) => {
      const db = new SqliteD1();
      await mailEnv(db, { AUTH_PEPPER: pepper }).call(post('/v1/key/challenge', { purpose: 'login' }));
      return db.rows<{ bucket: string }>('SELECT bucket FROM rate_limits')[0]!.bucket;
    };
    expect(await keys(TEST_PEPPER)).toBe(await keys(TEST_PEPPER));
    expect(await keys(TEST_PEPPER)).not.toBe(await keys(`${TEST_PEPPER}-other`));
  });

  it.each([
    ['missing', undefined],
    ['shorter than 32 characters', 'too-short'],
  ])('fails closed when AUTH_PEPPER is %s outside local_dev', async (_name, pepper) => {
    const db = new SqliteD1();
    const { sent, call } = mailEnv(db, { AUTH_PEPPER: pepper });
    for (const request of [
      post('/v1/otp/request', { email: 'a@example.com' }),
      post('/v1/key/challenge', { purpose: 'login' }),
    ]) {
      const response = await call(request);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'AUTH_UNCONFIGURED' });
    }
    expect(sent).toHaveLength(0);
    expect(db.count('rate_limits') + db.count('otp_challenges') + db.count('auth_challenges')).toBe(0);
  });

  it('purges expired codes, unused key challenges and stale buckets on the cron trigger', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
    const db = new SqliteD1();
    const { env, call } = mailEnv(db);
    await call(post('/v1/otp/request', { email: 'never-signed-up@example.com', displayName: 'Nobody' }));
    await call(post('/v1/key/challenge', { purpose: 'register' }));

    await worker.scheduled({}, env);
    expect(db.count('otp_challenges')).toBe(1);
    expect(db.count('auth_challenges')).toBe(1);
    expect(db.count('rate_limits')).toBeGreaterThan(0);

    vi.advanceTimersByTime(HOUR);
    await call(post('/v1/otp/request', { email: 'fresh@example.com' }, '203.0.113.200'));
    await worker.scheduled({}, env);
    expect(db.rows('SELECT email FROM otp_challenges')).toEqual([{ email: 'fresh@example.com' }]);
    expect(db.count('auth_challenges')).toBe(0);

    vi.advanceTimersByTime(25 * HOUR);
    await worker.scheduled({}, env);
    expect(db.count('otp_challenges') + db.count('auth_challenges') + db.count('rate_limits')).toBe(0);
  });

  it('declares the cron trigger in wrangler.jsonc', () => {
    const config = JSON.parse(readWorkerSql('wrangler.jsonc')) as { triggers?: { crons?: string[] } };
    expect(config.triggers?.crons?.length).toBeGreaterThan(0);
  });

  it('migration 0002 removes the raw email and IP keys of an existing database', () => {
    const db = new SqliteD1(['migrations/0001_baseline.sql']);
    for (const bucket of ['email:old@example.com', 'ip:203.0.113.9', 'key_ip:203.0.113.9', 'v2:ip:abc']) {
      db.sqlite.prepare('INSERT INTO rate_limits (bucket, count, window_start_ms) VALUES (?, 1, 0)').run(bucket);
    }
    db.sqlite.exec(readWorkerSql('migrations/0002_purge_raw_rate_limit_keys.sql'));
    expect(db.rows('SELECT bucket FROM rate_limits')).toEqual([{ bucket: 'v2:ip:abc' }]);
  });
});

describe('#44 stored OTP codes cannot be recovered from the database', () => {
  async function sha256(text: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const storedHash = (db: SqliteD1) =>
    db.rows<{ code_hash: string }>('SELECT code_hash FROM otp_challenges')[0]!.code_hash;

  it('does not store the unsalted SHA-256 of the code, and the code still verifies', async () => {
    const db = new SqliteD1();
    const { sent, call } = mailEnv(db);
    const requested = (await (await call(post('/v1/otp/request', { email: 'h@example.com' }))).json()) as {
      challengeId: string;
    };
    const stored = storedHash(db);
    expect(stored).not.toBe(await sha256(sent[0]!.code));
    // Bound to the challenge: the same code under another challenge hashes differently.
    expect(stored).not.toBe(await sha256(`${requested.challengeId}:${sent[0]!.code}`));
    const verified = await call(
      post('/v1/otp/verify', { challengeId: requested.challengeId, code: sent[0]!.code })
    );
    expect(verified.status).toBe(200);
  });

  it('cannot verify a stored code under a different pepper', async () => {
    const db = new SqliteD1();
    const first = mailEnv(db);
    const requested = (await (await first.call(post('/v1/otp/request', { email: 'h@example.com' }))).json()) as {
      challengeId: string;
    };
    const other = mailEnv(db, { AUTH_PEPPER: `${TEST_PEPPER}-other` });
    const response = await other.call(
      post('/v1/otp/verify', { challengeId: requested.challengeId, code: first.sent[0]!.code })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_OTP' });
  });
});

async function requestOtp(
  harness: ReturnType<typeof mailEnv>,
  email: string,
  extra: Record<string, unknown> = {},
  ip = '203.0.113.5'
): Promise<{ challengeId: string; code: string }> {
  const response = await harness.call(post('/v1/otp/request', { email, ...extra }, ip));
  expect(response.status).toBe(200);
  const { challengeId } = (await response.json()) as { challengeId: string };
  return { challengeId, code: harness.sent.at(-1)!.code };
}

async function verifyOtp(
  harness: ReturnType<typeof mailEnv>,
  body: Record<string, unknown>
): Promise<{ status: number; body: any }> {
  const response = await harness.call(post('/v1/otp/verify', body));
  return { status: response.status, body: await response.json() };
}

const wrong = (code: string) => (code === '123456' ? '654321' : '123456');

describe('#32 one live code per address and a failed-attempt budget', () => {
  it('cancels the older code when a new one is issued', async () => {
    const db = new SqliteD1();
    const h = mailEnv(db);
    const first = await requestOtp(h, 'c@example.com');
    const second = await requestOtp(h, 'c@example.com');
    expect(db.count('otp_challenges')).toBe(1);

    const byId = await verifyOtp(h, { challengeId: first.challengeId, code: first.code });
    expect(byId).toMatchObject({ status: 400, body: { code: 'CHALLENGE_NOT_FOUND' } });
    if (first.code !== second.code) {
      expect((await verifyOtp(h, { email: 'c@example.com', code: first.code })).status).toBe(400);
    }
    expect((await verifyOtp(h, { challengeId: second.challengeId, code: second.code })).status).toBe(200);
  });

  it('keeps a single live code when requests for one address arrive together', async () => {
    const db = new SqliteD1();
    db.latencyMs = 3;
    const h = mailEnv(db);
    await Promise.all(Array.from({ length: 5 }, () => h.call(post('/v1/otp/request', { email: 'c@example.com' }))));
    expect(db.count('otp_challenges')).toBe(1);
  });

  it('locks the address for an hour after 10 wrong guesses spread over several codes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
    const h = mailEnv(new SqliteD1());
    for (let round = 0; round < 2; round++) {
      const issued = await requestOtp(h, 'c@example.com');
      for (let i = 0; i < 5; i++) {
        const guess = await verifyOtp(h, { challengeId: issued.challengeId, code: wrong(issued.code) });
        expect(guess.body.code).toBe('INVALID_OTP');
      }
    }
    const third = await requestOtp(h, 'c@example.com');
    const locked = await verifyOtp(h, { challengeId: third.challengeId, code: third.code });
    expect(locked).toMatchObject({ status: 429, body: { code: 'OTP_ATTEMPTS_EXCEEDED' } });

    // another address is unaffected
    const other = await requestOtp(h, 'd@example.com');
    expect((await verifyOtp(h, { challengeId: other.challengeId, code: other.code })).status).toBe(200);

    vi.advanceTimersByTime(60 * 60 * 1000);
    const later = await requestOtp(h, 'c@example.com');
    expect((await verifyOtp(h, { challengeId: later.challengeId, code: later.code })).status).toBe(200);
  });

  it('clears the budget after a correct code', async () => {
    const db = new SqliteD1();
    const h = mailEnv(db);
    for (let round = 0; round < 3; round++) {
      const issued = await requestOtp(h, 'c@example.com');
      for (let i = 0; i < 4; i++) {
        await verifyOtp(h, { challengeId: issued.challengeId, code: wrong(issued.code) });
      }
      expect((await verifyOtp(h, { challengeId: issued.challengeId, code: issued.code })).status).toBe(200);
    }
    expect(db.rows("SELECT bucket FROM rate_limits WHERE bucket LIKE 'v2:otp_fail:%'")).toEqual([]);
  });

  it('migration 0003 keeps only the newest code per address in an existing database', () => {
    const db = new SqliteD1(['migrations/0001_baseline.sql']);
    const insert = db.sqlite.prepare(
      "INSERT INTO otp_challenges (challenge_id, email_normalized, email, code_hash, expires_at, created_at) VALUES (?, ?, 'x', 'h', 'z', ?)"
    );
    insert.run('newest', 'a@x.test', '2026-11-28T10:00:02.000Z');
    insert.run('oldest', 'a@x.test', '2026-11-28T10:00:01.000Z');
    insert.run('only', 'b@x.test', '2026-11-28T09:00:00.000Z');
    db.sqlite.exec(readWorkerSql('migrations/0003_one_live_otp.sql'));
    expect(db.rows('SELECT challenge_id FROM otp_challenges ORDER BY challenge_id')).toEqual([
      { challenge_id: 'newest' },
      { challenge_id: 'only' },
    ]);
    expect(() => insert.run('again', 'b@x.test', 'now')).toThrow(/UNIQUE/);
  });
});

const toHex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

async function newKey() {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  return {
    publicKey: toHex(await crypto.subtle.exportKey('raw', pair.publicKey)),
    sign: async (message: string) =>
      toHex(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(message))),
  };
}

/** Fetches a challenge and returns a signed v1 register body, as the current daemon sends it. */
async function signedRegistration(
  harness: ReturnType<typeof mailEnv>,
  handle: string,
  options: { key?: Awaited<ReturnType<typeof newKey>>; ip?: string; extra?: Record<string, unknown> } = {}
) {
  const key = options.key ?? (await newKey());
  const challenge = (await (
    await harness.call(post('/v1/key/challenge', { purpose: 'register', publicKey: key.publicKey }, options.ip))
  ).json()) as { challengeId: string; nonce: string };
  const signature = await key.sign(
    `opendkg-auth:v1:register:${challenge.challengeId}:${challenge.nonce}:${handle}:${key.publicKey}`
  );
  const body = { challengeId: challenge.challengeId, publicKey: key.publicKey, handle, signature, ...options.extra };
  return async () => {
    const response = await harness.call(post('/v1/key/register', body, options.ip));
    return { status: response.status, body: (await response.json()) as any };
  };
}

describe('#43 a code is consumed exactly once and conflicts are reported correctly', () => {
  it.each(['new account', 'returning account'])(
    'lets only one of three concurrent verifications of a correct code succeed (%s)',
    async (kind) => {
      const db = new SqliteD1();
      const h = mailEnv(db);
      if (kind === 'returning account') {
        const first = await requestOtp(h, 'r@example.com');
        await verifyOtp(h, { challengeId: first.challengeId, code: first.code });
      }
      const issued = await requestOtp(h, 'r@example.com');
      db.latencyMs = 3;
      const results = await Promise.all(
        Array.from({ length: 3 }, () => verifyOtp(h, { challengeId: issued.challengeId, code: issued.code }))
      );
      expect(tally(results.map((r) => r.status))).toEqual({ 200: 1, 400: 2 });
      for (const loser of results.filter((r) => r.status === 400)) {
        expect(loser.body.code).toBe('CHALLENGE_NOT_FOUND');
      }
      expect(db.count('accounts')).toBe(1);
    }
  );

  it('keeps the code usable when the chosen handle is taken', async () => {
    const h = mailEnv(new SqliteD1());
    const owner = await requestOtp(h, 'owner@example.com');
    await verifyOtp(h, { challengeId: owner.challengeId, code: owner.code, desiredHandle: '@wanted' });
    const issued = await requestOtp(h, 'late@example.com');
    const taken = await verifyOtp(h, { challengeId: issued.challengeId, code: issued.code, desiredHandle: '@wanted' });
    expect(taken).toMatchObject({ status: 409, body: { code: 'HANDLE_TAKEN' } });
    const retry = await verifyOtp(h, { challengeId: issued.challengeId, code: issued.code, desiredHandle: '@second' });
    expect(retry).toMatchObject({ status: 200, body: { account: { handle: '@second' } } });
  });

  it('keeps the loser\'s code usable when two sign-ups race for one handle', async () => {
    const db = new SqliteD1();
    const h = mailEnv(db);
    const a = await requestOtp(h, 'a@example.com');
    const b = await requestOtp(h, 'b@example.com');
    db.holdUntil(/^\s*INSERT INTO accounts /, 2);
    const results = await Promise.all(
      [a, b].map((c) => verifyOtp(h, { challengeId: c.challengeId, code: c.code, desiredHandle: '@race' }))
    );
    expect(db.barrierArrivals).toBe(2);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const index = results.findIndex((r) => r.status === 409);
    expect(results[index]!.body.code).toBe('HANDLE_TAKEN');
    const loser = [a, b][index]!;
    const retry = await verifyOtp(h, { challengeId: loser.challengeId, code: loser.code, desiredHandle: '@race2' });
    expect(retry.status).toBe(200);
  });

  it('signs in, instead of reporting HANDLE_TAKEN, when the account for the email appeared meanwhile', async () => {
    const db = new SqliteD1();
    const h = mailEnv(db);
    const issued = await requestOtp(h, 'twice@example.com');
    db.beforeStatement = (query) => {
      if (!query.startsWith('INSERT INTO accounts')) return;
      db.beforeStatement = undefined;
      db.sqlite.exec(
        "INSERT INTO accounts VALUES ('twice@example.com', 'twice@example.com', 'dkgm_u_aaaaaaaaaaaaaaaa', '@first', 'First', 1, 't', 't')"
      );
    };
    const result = await verifyOtp(h, { challengeId: issued.challengeId, code: issued.code });
    expect(result).toMatchObject({
      status: 200,
      body: { isNewAccount: false, account: { actorId: 'dkgm_u_aaaaaaaaaaaaaaaa', handle: '@first' } },
    });
  });

  it('does not report an unrelated database failure that mentions a handle as HANDLE_TAKEN', async () => {
    const db = new SqliteD1();
    const h = mailEnv(db);
    const issued = await requestOtp(h, 'err@example.com');
    db.beforeStatement = (query) => {
      if (query.startsWith('INSERT INTO accounts')) throw new Error('D1_ERROR: storage failure near handle');
    };
    const result = await verifyOtp(h, { challengeId: issued.challengeId, code: issued.code, desiredHandle: '@x1' });
    expect(result).toMatchObject({ status: 500, body: { code: 'INTERNAL_ERROR' } });
  });

  it('answers two concurrent registrations of one key with the same account, not HANDLE_TAKEN', async () => {
    const db = new SqliteD1();
    const h = mailEnv(db);
    const key = await newKey();
    const one = await signedRegistration(h, '@samekey', { key });
    const two = await signedRegistration(h, '@samekey', { key });
    db.holdUntil(/^\s*INSERT INTO key_accounts /, 2);
    const results = await Promise.all([one(), two()]);
    expect(db.barrierArrivals).toBe(2);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(results[0]!.body.account.actorId).toBe(results[1]!.body.account.actorId);
    expect(db.count('key_accounts')).toBe(1);
  });
});

describe('#109 the OTP request reply has no null fields', () => {
  it('omits absent values, which the daemon schema only accepts as missing', async () => {
    const { call } = mailEnv(new SqliteD1());
    const response = await call(post('/v1/otp/request', { email: 'new@example.com' }));
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.entries(body).filter(([, value]) => value === null)).toEqual([]);
  });
});

describe('#36 the OTP request does not reveal whether an email is registered', () => {
  async function setup() {
    const h = mailEnv(new SqliteD1());
    for (const [email, handle] of [['member@example.com', '@member'], ['third@example.com', '@third']] as const) {
      const issued = await requestOtp(h, email);
      const verified = await verifyOtp(h, { challengeId: issued.challengeId, code: issued.code, desiredHandle: handle });
      expect(verified.status).toBe(200);
    }
    h.env.DB.prepare('DELETE FROM rate_limits').run();
    return h;
  }

  async function observe(h: ReturnType<typeof mailEnv>, email: string, extra: Record<string, unknown>) {
    const response = await h.call(post('/v1/otp/request', { email, ...extra }));
    const body = (await response.json()) as Record<string, unknown>;
    // challengeId and expiresAt differ between any two requests; email echoes the input.
    const { challengeId, expiresAt, email: _email, ...rest } = body;
    return { status: response.status, keys: Object.keys(body).sort(), rest };
  }

  it.each([
    ['no handle', {}],
    ['a free handle', { desiredHandle: '@unused' }],
    ["the member's own handle", { desiredHandle: '@member' }],
    ["a third person's handle", { desiredHandle: '@third' }],
    ['an invalid handle', { desiredHandle: '!!' }],
  ])('answers a registered and an unregistered email alike when sending %s', async (_name, extra) => {
    const h = await setup();
    const registered = await observe(h, 'member@example.com', extra);
    const unregistered = await observe(h, 'stranger@example.com', extra);
    expect(registered).toEqual(unregistered);
    expect(registered.keys).not.toContain('mode');
    expect(registered.keys).not.toContain('existingHandle');
  });

  it('tells only the mailbox owner their handle, in the email', async () => {
    const h = await setup();
    await h.call(post('/v1/otp/request', { email: 'member@example.com' }));
    expect(h.sent.at(-1)!.text).toContain('@member');
    expect(h.sent.at(-1)!.text).toContain('sign in');
  });
});

describe('#37 key registration never vouches for an email', () => {
  it('neither stores nor returns an email sent with a key registration', async () => {
    const db = new SqliteD1();
    const h = mailEnv(db);
    const key = await newKey();
    const register = await signedRegistration(h, '@alice-official', { key, extra: { email: 'alice@example.com' } });
    const result = await register();
    expect(result.status).toBe(201);
    expect(result.body.account).not.toHaveProperty('email');
    expect(db.rows('SELECT email FROM key_accounts')).toEqual([{ email: null }]);
  });

  it('does not return an unconfirmed email stored by the previous version', async () => {
    const db = new SqliteD1();
    const h = mailEnv(db);
    const key = await newKey();
    db.sqlite
      .prepare("INSERT INTO key_accounts VALUES (?, 'dkgm_u_bbbbbbbbbbbbbbbb', '@old', 'Old', 'someone-else@example.com', 't', 't')")
      .run(key.publicKey);

    const again = await (await signedRegistration(h, '@old', { key }))();
    expect(again.status).toBe(200);
    expect(again.body.account).not.toHaveProperty('email');

    const challenge = (await (
      await h.call(post('/v1/key/challenge', { purpose: 'login', publicKey: key.publicKey }))
    ).json()) as { challengeId: string; nonce: string };
    const signature = await key.sign(`opendkg-auth:v1:login:${challenge.challengeId}:${challenge.nonce}:${key.publicKey}`);
    const login = await h.call(
      post('/v1/key/login', { challengeId: challenge.challengeId, publicKey: key.publicKey, signature })
    );
    expect(login.status).toBe(200);
    expect(((await login.json()) as any).account).not.toHaveProperty('email');
  });
});

describe('#38 one handle namespace for email and key accounts', () => {
  it.each(['email first', 'key first'])(
    'lets only one of a concurrent email sign-up and key registration take a handle (%s)',
    async (order) => {
      const db = new SqliteD1();
      const h = mailEnv(db);
      const issued = await requestOtp(h, 'dup@example.com');
      const register = await signedRegistration(h, '@dup');
      // Both requests have passed every availability check before either one inserts.
      db.holdUntil(/^\s*INSERT INTO (accounts|key_accounts) /, 2);
      const email = () => verifyOtp(h, { challengeId: issued.challengeId, code: issued.code, desiredHandle: '@dup' });
      const tasks = order === 'email first' ? [email(), register()] : [register(), email()];
      const results = await Promise.all(tasks);

      expect(db.barrierArrivals).toBe(2);
      expect(results.filter((r) => r.status < 300)).toHaveLength(1);
      expect(results.find((r) => r.status >= 300)).toMatchObject({ status: 409, body: { code: 'HANDLE_TAKEN' } });
      expect(db.count('accounts') + db.count('key_accounts')).toBe(1);
    }
  );

  const insertEmail = (db: SqliteD1, handle: string, id: string, at = 't') =>
    db.sqlite.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, 1, ?, ?)').run(`${id}@x.test`, `${id}@x.test`, id, handle, 'n', at, at);
  const insertKey = (db: SqliteD1, handle: string, id: string, at = 't') =>
    db.sqlite.prepare('INSERT INTO key_accounts VALUES (?, ?, ?, ?, NULL, ?, ?)').run(`pk-${id}`, id, handle, 'n', at, at);

  it('is enforced by the database itself, case-insensitively, in both directions', () => {
    const db = new SqliteD1();
    insertEmail(db, '@one', 'id1');
    expect(() => insertKey(db, '@ONE', 'id2')).toThrow(/UNIQUE constraint failed: handles\.handle/);
    insertKey(db, '@two', 'id3');
    expect(() => insertEmail(db, '@Two', 'id4')).toThrow(/UNIQUE constraint failed: handles\.handle/);
    expect(db.count('accounts') + db.count('key_accounts')).toBe(2);
  });

  it('releases or moves the claim when an operator deletes or renames an account', () => {
    const db = new SqliteD1();
    insertEmail(db, '@gone', 'id1');
    db.sqlite.exec("DELETE FROM accounts WHERE actor_id = 'id1'");
    insertKey(db, '@gone', 'id2');
    db.sqlite.exec("UPDATE key_accounts SET handle = '@renamed' WHERE actor_id = 'id2'");
    insertEmail(db, '@gone', 'id3');
    expect(() => insertEmail(db, '@renamed', 'id4')).toThrow(/UNIQUE/);
  });

  it('migrates an existing database that already holds a duplicate, keeping both accounts', () => {
    const db = new SqliteD1(['migrations/0001_baseline.sql']);
    insertKey(db, '@twin', 'later', '2026-11-02T00:00:00.000Z');
    insertEmail(db, '@twin', 'earlier', '2026-11-01T00:00:00.000Z');
    insertKey(db, '@solo', 'solo', '2026-11-03T00:00:00.000Z');
    for (const file of migrationFiles().slice(1)) db.sqlite.exec(readWorkerSql(file));

    expect(db.count('accounts') + db.count('key_accounts')).toBe(3);
    expect(db.rows('SELECT handle, owner_kind, owner_id FROM handles ORDER BY handle')).toEqual([
      { handle: '@solo', owner_kind: 'key', owner_id: 'solo' },
      { handle: '@twin', owner_kind: 'email', owner_id: 'earlier' },
    ]);
    expect(() => insertEmail(db, '@solo', 'new')).toThrow(/UNIQUE/);
  });

  it('gives the same schema from schema.sql as from the migrations, and schema.sql can run again', () => {
    const shape = (db: SqliteD1) =>
      db
        .rows<{ type: string; name: string; sql: string | null }>('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
        .map((o) => ({ ...o, sql: o.sql?.replace(/\s+/g, ' ') ?? null }));
    const fresh = new SqliteD1(['schema.sql']);
    const migrated = new SqliteD1(migrationFiles());
    expect(shape(fresh)).toEqual(shape(migrated));

    insertEmail(fresh, '@keep', 'id1');
    expect(() => fresh.sqlite.exec(readWorkerSql('schema.sql'))).not.toThrow();
    expect(fresh.count('accounts')).toBe(1);
    expect(fresh.count('handles')).toBe(1);
  });
});

describe('#39 reserved handles and a registration limit', () => {
  it.each(['@admin', '@opendkg', '@support', '@security', '@Open.DKG', '@a-d_m.in', '@opendkg-support', '@real.origintrail', '@umanitek1', '@owner'])(
    'does not offer or register %s',
    async (handle) => {
      const db = new SqliteD1();
      const h = mailEnv(db);
      const check = await h.call(new Request(`${BASE_URL}/v1/handles/check?handle=${encodeURIComponent(handle)}`));
      expect(await check.json()).toMatchObject({ valid: true, available: false, reason: 'Handle is reserved' });

      const result = await (await signedRegistration(h, handle.toLowerCase()))();
      expect(result).toMatchObject({ status: 409, body: { code: 'HANDLE_RESERVED' } });

      const issued = await requestOtp(h, 'someone@example.com');
      const verified = await verifyOtp(h, { challengeId: issued.challengeId, code: issued.code, desiredHandle: handle });
      expect(verified).toMatchObject({ status: 409, body: { code: 'HANDLE_RESERVED' } });
      expect(db.count('accounts') + db.count('key_accounts')).toBe(0);
    }
  );

  it('leaves ordinary handles that merely contain a generic word available', async () => {
    const h = mailEnv(new SqliteD1());
    for (const handle of ['@badminton', '@helpful', '@teammate', '@alice']) {
      expect((await (await signedRegistration(h, handle))()).status).toBe(201);
    }
  });

  it.each(['admin', 'support', 'opendkg.fan'])(
    'does not derive a reserved handle from the address %s@',
    async (localPart) => {
      const h = mailEnv(new SqliteD1());
      const issued = await requestOtp(h, `${localPart}@example.com`);
      const verified = await verifyOtp(h, { challengeId: issued.challengeId, code: issued.code });
      expect(verified.status).toBe(200);
      expect(verified.body.account.handle).toMatch(/^@user-[0-9a-f]{8}$/);
    }
  );

  it('keeps existing owners of a now-reserved handle signed in', async () => {
    const h = mailEnv(new SqliteD1());
    const db = h.env.DB as SqliteD1;
    db.sqlite.exec("INSERT INTO accounts VALUES ('boss@example.com', 'boss@example.com', 'dkgm_u_cccccccccccccccc', '@admin', 'Boss', 1, 't', 't')");
    const key = await newKey();
    db.sqlite
      .prepare("INSERT INTO key_accounts VALUES (?, 'dkgm_u_dddddddddddddddd', '@support', 'S', NULL, 't', 't')")
      .run(key.publicKey);

    const issued = await requestOtp(h, 'boss@example.com', { desiredHandle: '@admin' });
    const verified = await verifyOtp(h, { challengeId: issued.challengeId, code: issued.code, desiredHandle: '@admin' });
    expect(verified).toMatchObject({ status: 200, body: { account: { handle: '@admin' } } });
    expect(await (await signedRegistration(h, '@support', { key }))()).toMatchObject({
      status: 200,
      body: { registered: false, account: { handle: '@support' } },
    });
  });

  it('allows 10 new key accounts per client per day, also when requested concurrently across an IPv6 /64', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T10:00:00.000Z'));
    const db = new SqliteD1();
    const h = mailEnv(db);
    const registrations = [];
    for (let i = 0; i < 20; i++) {
      registrations.push(await signedRegistration(h, `@bulk${i}`, { ip: `2001:db8:5:6::${i + 1}` }));
    }
    db.latencyMs = 3;
    const results = await Promise.all(registrations.map((register) => register()));
    db.latencyMs = 0;
    expect(tally(results.map((r) => r.status))).toEqual({ 201: 10, 429: 10 });
    expect(results.find((r) => r.status === 429)!.body.code).toBe('REGISTRATION_LIMIT');
    expect(db.count('key_accounts')).toBe(10);

    expect((await (await signedRegistration(h, '@elsewhere', { ip: '203.0.113.99' }))()).status).toBe(201);
    vi.setSystemTime(new Date('2026-11-29T10:00:00.000Z'));
    expect((await (await signedRegistration(h, '@tomorrow', { ip: '2001:db8:5:6::1' }))()).status).toBe(201);
  });

  it('does not spend the registration limit on taken handles or on an existing key', async () => {
    const h = mailEnv(new SqliteD1());
    const key = await newKey();
    expect((await (await signedRegistration(h, '@first', { key }))()).status).toBe(201);
    for (let i = 0; i < 6; i++) {
      expect((await (await signedRegistration(h, '@first'))()).status).toBe(409);
      expect((await (await signedRegistration(h, '@first', { key }))()).status).toBe(200);
    }
    expect((await (await signedRegistration(h, '@second'))()).status).toBe(201);
  });
});

describe('#45 the version 2 register signature covers every registered field', () => {
  type Fields = Record<string, unknown>;

  async function registerV2(tamper: (body: Fields) => Fields, signed: Fields = { displayName: 'Real Name', email: 'a@example.com' }) {
    const db = new SqliteD1();
    const h = mailEnv(db);
    const key = await newKey();
    const challenge = (await (
      await h.call(post('/v1/key/challenge', { purpose: 'register', publicKey: key.publicKey }))
    ).json()) as { challengeId: string; nonce: string };
    // The exact bytes a client must sign: this key order, null for an unsent field.
    const signature = await key.sign(
      'opendkg-auth:v2:register:' +
        JSON.stringify({
          challengeId: challenge.challengeId,
          nonce: challenge.nonce,
          publicKey: key.publicKey,
          handle: '@signed',
          displayName: signed.displayName ?? null,
          email: signed.email ?? null,
        })
    );
    const body = tamper({
      challengeId: challenge.challengeId,
      publicKey: key.publicKey,
      handle: '@signed',
      ...signed,
      signature,
      signatureVersion: 2,
    });
    const response = await h.call(post('/v1/key/register', body));
    return { status: response.status, body: (await response.json()) as any, db };
  }

  it.each([
    ['with a display name and email', { displayName: '  Real Name ', email: 'a@example.com' }],
    ['with neither', {}],
  ])('accepts a correctly signed registration %s', async (_name, signed) => {
    const result = await registerV2((body) => body, signed);
    expect(result.status).toBe(201);
    expect(result.body.account.displayName).toBe('displayName' in signed ? 'Real Name' : 'signed');
  });

  it.each<[string, (body: Fields) => Fields]>([
    ['the display name is changed', (b) => ({ ...b, displayName: 'Mallory' })],
    ['the display name is removed', ({ displayName: _drop, ...b }) => b],
    ['the email is changed', (b) => ({ ...b, email: 'mallory@example.com' })],
    ['the email is removed', ({ email: _drop, ...b }) => b],
    ['the handle is changed', (b) => ({ ...b, handle: '@other' })],
    ['the version marker is stripped to downgrade it', ({ signatureVersion: _drop, ...b }) => b],
  ])('rejects a version 2 registration when %s', async (_name, tamper) => {
    const result = await registerV2(tamper);
    expect(result).toMatchObject({ status: 401, body: { code: 'INVALID_SIGNATURE' } });
    expect(result.db.count('key_accounts')).toBe(0);
  });

  it('rejects an unknown signature version', async () => {
    const result = await registerV2((b) => ({ ...b, signatureVersion: 3 }));
    expect(result).toMatchObject({ status: 400, body: { code: 'INVALID_SIGNATURE' } });
  });
});
