import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { handleRequest, type AuthWorkerEnv } from '../index.js';
import { SqliteD1, readWorkerSql } from './helpers/sqlite-d1.js';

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
