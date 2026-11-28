import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleRequest, type AuthWorkerEnv } from '../index.js';
import { SqliteD1 } from './helpers/sqlite-d1.js';

afterEach(() => {
  vi.useRealTimers();
});

const BASE_URL = 'https://auth.opendkg.org';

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
  const env: AuthWorkerEnv = { DB: db, RESEND_API_KEY: 're_test', ...extra };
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
