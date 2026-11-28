// SPDX-License-Identifier: GPL-3.0-or-later
// Accounts against the repo's auth worker, run locally. Production auth is never contacted.
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { startLocalAuth, type LocalAuth } from '../../src/fakes/auth-worker.js';
import { Daemon } from '../../src/harness/daemon.js';

let auth: LocalAuth;
let a: Daemon;
let b: Daemon;
beforeAll(async () => {
  auth = await startLocalAuth();
  a = await Daemon.start({ name: 'auth-a', env: { DKG_AUTH_SERVICE_URL: auth.url } });
  b = await Daemon.start({ name: 'auth-b', env: { DKG_AUTH_SERVICE_URL: auth.url } });
});
afterAll(async () => {
  await a?.dispose();
  await b?.dispose();
  await auth?.close();
});

const email = () => `e2e-${crypto.randomBytes(4).toString('hex')}@example.test`;

/** Creates an account straight on the worker, so the daemon's "existing address" path can be tested. */
async function workerAccount(address: string) {
  const asked = (await auth.call('POST', '/v1/otp/request', { email: address, desiredHandle: `@u${crypto.randomBytes(4).toString('hex')}` })).data;
  const verified = await auth.call('POST', '/v1/otp/verify', { email: address, challengeId: asked.challengeId, code: asked.devCode });
  if (verified.status >= 300) throw new Error(`worker account set-up failed: ${verified.status} ${JSON.stringify(verified.data)}`);
}

describe('auth worker: routes', () => {
  row('auth.worker.routes', 'health, handle check and every route\'s input errors', {}, async (r) => {
    const got = [
      (await auth.call('GET', '/health')).status,
      (await auth.call('POST', '/health', {})).status,
      (await auth.call('GET', '/v1/handles/check?handle=%40free-name')).data.available,
      (await auth.call('POST', '/v1/key/challenge', { purpose: 'register', publicKey: 'zz' })).status,
      (await auth.call('POST', '/v1/key/register', {})).status,
      (await auth.call('POST', '/v1/key/login', {})).status,
      (await auth.call('POST', '/v1/otp/request', { email: 'bad' })).status,
      (await auth.call('POST', '/v1/otp/request', '{x')).status,
      (await auth.call('POST', '/v1/otp/verify', {})).status,
      (await auth.call('GET', '/nope')).status,
    ];
    await r.expect('statuses', () => expect(got).toEqual([200, 405, true, 400, 400, 400, 400, 400, 400, 404]));
  });
});

describe('api: accounts', () => {
  row('auth.key.register-and-restore', 'create a key account, restore it on a second install, and refuse duplicates and bad phrases', {}, async (r) => {
    const made = await a.api('POST', '/api/auth/key/register', { handle: '@e2e-key', displayName: 'Key user' });
    expect(made.status, JSON.stringify(made.data)).toBe(201);
    const dup = await b.api('POST', '/api/auth/key/register', { handle: '@e2e-key' });
    const taken = await b.api('GET', '/api/auth/check-handle?handle=%40e2e-key');
    const stored = await a.api('GET', '/api/auth/key/recovery-phrase');
    const restored = await b.api('POST', '/api/auth/key/login', { recoveryPhrase: made.data.recoveryPhrase });
    const reversed = await b.api('POST', '/api/auth/key/login', { recoveryPhrase: made.data.recoveryPhrase.split(' ').reverse().join(' ') });
    const short = await b.api('POST', '/api/auth/key/login', { recoveryPhrase: 'a b c' });
    await r.expect('behaves', () => {
      expect(made.data.recoveryPhrase.split(' ')).toHaveLength(12);
      expect([dup.status, taken.data.available, restored.status, short.status]).toEqual([409, false, 200, 400]);
      expect([200, 401, 403, 404, 410]).toContain(stored.status); // serving it over HTTP at all is #19; #198 scrubs the phrase → 410 Gone
      expect(restored.data.self.actorId).toBe(made.data.self.actorId);
      expect(reversed.status).toBeGreaterThanOrEqual(400);
    });
  });

  for (const [request, verify] of [
    ['/api/auth/otp/request', '/api/auth/otp/verify'],
    ['/api/auth/login/request-otp', '/api/auth/login/verify-otp'],
    ['/api/identity/otp/request', '/api/identity/otp/verify'],
  ] as const) {
    row(`auth.otp.existing${request.replace('/api', '').replace(/\//g, '.')}`, `email code for an existing account via ${request}: wrong 400, right 200, reuse refused`, {}, async (r) => {
      const address = email();
      await workerAccount(address);
      const asked = await b.api('POST', request, { email: address });
      expect(asked.status, JSON.stringify(asked.data)).toBe(200);
      const code = asked.data.devCode as string;
      const body = (value: string) => ({ email: address, challengeId: asked.data.challengeId, code: value });
      const got = [
        (await b.api('POST', verify, body(code === '000000' ? '111111' : '000000'))).status,
        (await b.api('POST', verify, body(code))).status,
        (await b.api('POST', verify, body(code))).status,
      ];
      await r.expect('statuses', () => expect(got).toEqual([400, 200, 400]));
    });
  }

  row('auth.otp.new-email', 'a new email address can request a code and sign up', {}, async (r) => {
    const address = email();
    const asked = await a.api('POST', '/api/auth/otp/request', { email: address, desiredHandle: `@n${crypto.randomBytes(4).toString('hex')}` });
    await r.expect('the request succeeds', () => expect(asked.status, JSON.stringify(asked.data)).toBe(200));
    await r.expect('the code signs up', async () =>
      expect((await a.api('POST', '/api/auth/otp/verify', { email: address, challengeId: asked.data.challengeId, code: asked.data.devCode })).status).toBe(200));
  });

  row('auth.service-down.clear-errors', 'with the auth service down, register and email code fail with a clear 502', {}, async (r) => {
    const offline = await Daemon.start({ name: 'auth-down' });
    try {
      const replies = [
        await offline.api('POST', '/api/auth/key/register', { handle: '@zed' }),
        await offline.api('POST', '/api/auth/otp/request', { email: email() }),
      ];
      await r.expect('502 AUTH_SERVICE_UNREACHABLE', () => expect(replies.map((x) => [x.status, x.data.code])).toEqual(Array(2).fill([502, 'AUTH_SERVICE_UNREACHABLE'])));
    } finally {
      await offline.dispose();
    }
  });

  row('auth.service-down.handle-not-claimed-free', 'with the auth service down, a handle is not reported as available', {}, async (r) => {
    const offline = await Daemon.start({ name: 'auth-down-check' });
    try {
      const reply = await offline.api('GET', '/api/auth/check-handle?handle=%40zed');
      await r.expect('not "available"', () => expect(reply.data.available).not.toBe(true));
    } finally {
      await offline.dispose();
    }
  });
});
