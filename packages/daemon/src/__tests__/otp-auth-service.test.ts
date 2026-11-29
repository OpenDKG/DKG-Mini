// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Contract tests: the daemon's auth client against the real handler of
 * `packages/auth-worker`, running on SQLite. No network and no mail.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonStore } from '../db.js';
import { KeyAuthService } from '../key-auth.js';
import { OtpService } from '../otp.js';
import { LocalSecretVault } from '../vault.js';

// Loaded by URL so that the daemon's TypeScript project does not pull in the worker sources.
const workerSource = (relative: string) =>
  new URL(`../../../auth-worker/src/${relative}`, import.meta.url).href;
const { handleRequest } = await import(workerSource('index.ts'));
const { SqliteD1 } = await import(workerSource('__tests__/helpers/sqlite-d1.ts'));

const AUTH_URL = 'https://auth.dev.test';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function newStore(): DaemonStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-auth-contract-'));
  const store = new DaemonStore(dir);
  cleanups.push(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function realWorker() {
  const db = new SqliteD1();
  const env = { DB: db, DEV_RETURN_OTP: '1' };
  const fetchFn: typeof fetch = async (input, init) => handleRequest(new Request(String(input), init), env);
  return { db, fetchFn };
}

describe('#109 email-code sign-up for a new address', () => {
  it.each([
    ['without a handle or name', {}],
    ['with a handle and name', { desiredHandle: '@newperson', displayName: 'New Person' }],
  ])('completes against the real auth worker %s', async (_name, extra) => {
    const store = newStore();
    const service = new OtpService({ store, authServiceUrl: AUTH_URL, fetchFn: realWorker().fetchFn });

    const challenge = await service.requestOtp({ email: 'new@example.test', ...extra });
    const result = await service.verifyOtp({ challengeId: challenge.challengeId, code: challenge.devCode! });

    expect(result.isNewAccount).toBe(true);
    expect(result.session.authenticated).toBe(true);
    expect(result.self.handle).toBe('desiredHandle' in extra ? '@newperson' : '@new');
    expect(result.self.email).toBe('new@example.test');
  });

  it('accepts the null fields sent by the previously deployed worker', async () => {
    const legacyReply = {
      challengeId: 'ch_legacy',
      email: 'new@example.test',
      desiredHandle: null,
      mode: 'register',
      existingHandle: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      delivery: 'opendkg_auth',
      message: 'Verification code sent to your email address.',
    };
    const service = new OtpService({
      store: newStore(),
      authServiceUrl: AUTH_URL,
      fetchFn: async () => Response.json(legacyReply),
    });

    const challenge = await service.requestOtp({ email: 'new@example.test' });

    expect(challenge.challengeId).toBe('ch_legacy');
    expect(challenge.desiredHandle).toBeUndefined();
    expect(challenge.existingHandle).toBeUndefined();
  });

  it('still rejects a reply that lacks a required field', async () => {
    const service = new OtpService({
      store: newStore(),
      authServiceUrl: AUTH_URL,
      fetchFn: async () => Response.json({ challengeId: null, email: 'new@example.test' }),
    });
    await expect(service.requestOtp({ email: 'new@example.test' })).rejects.toThrow();
  });
});

describe('#36 returning users against a worker that does not reveal accounts', () => {
  it('restores the same account on a fresh device without the request reply naming it', async () => {
    const { fetchFn } = realWorker();
    const first = new OtpService({ store: newStore(), authServiceUrl: AUTH_URL, fetchFn });
    const signUp = await first.requestOtp({ email: 'back@example.test', desiredHandle: '@returning' });
    const created = await first.verifyOtp({ challengeId: signUp.challengeId, code: signUp.devCode! });

    const second = new OtpService({ store: newStore(), authServiceUrl: AUTH_URL, fetchFn });
    const again = await second.requestOtp({ email: 'back@example.test' });
    expect(again.existingHandle).toBeUndefined();
    expect(again.desiredHandle).toBeUndefined();
    const restored = await second.verifyOtp({ challengeId: again.challengeId, code: again.devCode! });

    expect(restored.isNewAccount).toBe(false);
    expect(restored.self.actorId).toBe(created.self.actorId);
    expect(restored.self.handle).toBe('@returning');
  });
});

describe('#37 key account created with an email, end to end', () => {
  it('does not leave the daemon marking that email as verified', async () => {
    const service = new KeyAuthService({
      store: newStore(),
      vault: new LocalSecretVault(':memory:'),
      authServiceUrl: AUTH_URL,
      fetchFn: realWorker().fetchFn,
    });

    const result = await service.registerAccount({ handle: '@alice-official', email: 'alice@example.com' });

    expect(result.registered).toBe(true);
    expect(result.self.emailVerified).not.toBe(true);
    expect(result.self.email).toBeUndefined();
  });
});

describe('#115 handle check when the auth service cannot answer', () => {
  const unanswered: Array<[string, typeof fetch]> = [
    [
      'is unreachable',
      async () => {
        throw new TypeError('fetch failed: ECONNREFUSED');
      },
    ],
    [
      'times out',
      async () => {
        throw new DOMException('The operation timed out', 'TimeoutError');
      },
    ],
    ['returns an error status', async () => Response.json({ error: 'busy' }, { status: 503 })],
    ['returns an unexpected body', async () => new Response('<html>captive portal</html>')],
  ];

  it.each(unanswered)('does not call a handle available when the service %s', async (_name, fetchFn) => {
    const service = new OtpService({ store: newStore(), authServiceUrl: AUTH_URL, fetchFn });

    const result = await service.checkHandle('zed');

    expect(result).toMatchObject({ valid: true, available: false, checked: false, normalizedHandle: '@zed' });
    expect(result.reason).toMatch(/cannot check right now/i);
    expect(result.reason).toMatch(/needs a connection/i);
  });

  it('still reports a handle registered on this device as taken', async () => {
    const store = newStore();
    store.registerUserAccount({ handle: '@here', displayName: 'Here', email: 'h@example.test', emailVerified: true });
    const service = new OtpService({ store, authServiceUrl: AUTH_URL, fetchFn: unanswered[0]![1] });

    const result = await service.checkHandle('@here');

    expect(result).toMatchObject({ valid: true, available: false, reason: 'Handle @here is already registered' });
  });

  it('puts a time limit on the request', async () => {
    let signal: AbortSignal | null | undefined;
    const service = new OtpService({
      store: newStore(),
      authServiceUrl: AUTH_URL,
      fetchFn: async (_input, init) => {
        signal = init?.signal;
        return Response.json({ valid: true, available: true, normalizedHandle: '@zed' });
      },
    });

    expect(await service.checkHandle('zed')).toEqual({ valid: true, available: true, normalizedHandle: '@zed' });
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps answering from the local database when no auth service is configured', async () => {
    const service = new OtpService({ store: newStore(), authServiceUrl: '' });
    expect(await service.checkHandle('zed')).toEqual({ valid: true, available: true, normalizedHandle: '@zed' });
  });
});
