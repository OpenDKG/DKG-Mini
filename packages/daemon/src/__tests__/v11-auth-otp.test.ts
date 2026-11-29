// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OtpRequestResponseSchema,
  type ActorIdentity,
  type AuthSessionState,
  type DaemonWsEvent,
} from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';
import { LocalSecretVault } from '../vault.js';

const tempDirs: string[] = [];
const activeApps: DaemonApp[] = [];

function createTempDir(prefix = 'dkg-mini-v11-auth-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeApps.length > 0) {
    await activeApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface MockAuthAccount {
  actorId: string;
  handle: string;
  displayName: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
  lastLoginAt: string;
}

interface MockChallenge {
  challengeId: string;
  email: string;
  desiredHandle?: string;
  displayName?: string;
  code: string;
  attempts: number;
}

function createMockOpenDkgAuthServer(options?: {
  rateLimitEmail?: string;
  forceUnreachable?: boolean;
}) {
  const accountsByEmail = new Map<string, MockAuthAccount>();
  const accountsByHandle = new Map<string, MockAuthAccount>();
  const challenges = new Map<string, MockChallenge>();
  const sentOtps: Array<{ email: string; code: string; challengeId: string; mode: string }> = [];
  let seq = 0;

  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (options?.forceUnreachable) {
      throw new Error('ECONNREFUSED auth.opendkg.org');
    }

    if (url.pathname === '/v1/handles/check' && (init?.method ?? 'GET').toUpperCase() === 'GET') {
      const raw = (url.searchParams.get('handle') ?? '').trim().toLowerCase();
      const normalizedHandle = raw.startsWith('@') ? raw : `@${raw}`;
      const valid = /^@[a-z0-9][a-z0-9._-]{1,31}$/.test(normalizedHandle);
      if (!valid) {
        return new Response(
          JSON.stringify({
            valid: false,
            available: false,
            normalizedHandle,
            reason: 'Handle must match ^@[a-z0-9][a-z0-9._-]{1,31}$',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const taken = accountsByHandle.has(normalizedHandle);
      return new Response(
        JSON.stringify({
          valid: true,
          available: !taken,
          normalizedHandle,
          ...(taken ? { reason: 'Handle is already registered' } : {}),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.pathname === '/v1/otp/request' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as {
        email: string;
        desiredHandle?: string;
        displayName?: string;
      };
      const email = body.email.trim().toLowerCase();
      if (options?.rateLimitEmail && email === options.rateLimitEmail) {
        return new Response(
          JSON.stringify({
            error: 'Too many verification code requests. Please wait 15 minutes.',
            code: 'RATE_LIMITED',
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const existing = accountsByEmail.get(email);
      const mode: 'login' | 'register' = existing ? 'login' : 'register';
      const normalizedDesired = body.desiredHandle?.trim().toLowerCase();

      if (!existing && normalizedDesired && accountsByHandle.has(normalizedDesired)) {
        return new Response(
          JSON.stringify({
            error: 'Handle is already registered to another account',
            code: 'HANDLE_TAKEN',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }

      seq += 1;
      const challengeId = `ch_opendkg_${seq}`;
      const code = String(100000 + ((seq * 13579) % 900000));
      challenges.set(challengeId, {
        challengeId,
        email,
        desiredHandle: normalizedDesired,
        displayName: body.displayName?.trim(),
        code,
        attempts: 0,
      });
      sentOtps.push({ email, code, challengeId, mode });

      return new Response(
        JSON.stringify({
          challengeId,
          email,
          desiredHandle: existing?.handle ?? normalizedDesired,
          mode,
          ...(existing ? { existingHandle: existing.handle } : {}),
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          delivery: 'opendkg_auth',
          message: `6-digit verification code sent to ${email}.`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.pathname === '/v1/otp/verify' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as {
        challengeId: string;
        email?: string;
        code: string;
        desiredHandle?: string;
        displayName?: string;
      };
      const ch = challenges.get(body.challengeId);
      if (!ch) {
        return new Response(
          JSON.stringify({ error: 'Verification challenge not found or already used' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (ch.attempts >= 5) {
        return new Response(
          JSON.stringify({ error: 'Maximum verification attempts exceeded', code: 'TOO_MANY_ATTEMPTS' }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        );
      }
      ch.attempts += 1;
      if (body.code.trim() !== ch.code) {
        return new Response(
          JSON.stringify({ error: 'Invalid 6-digit verification code', code: 'INVALID_OTP' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      challenges.delete(ch.challengeId);

      const now = new Date().toISOString();
      const existing = accountsByEmail.get(ch.email);
      if (existing) {
        existing.lastLoginAt = now;
        if (existing.displayName === 'Owner' && body.displayName?.trim()) {
          existing.displayName = body.displayName.trim();
        }
        return new Response(
          JSON.stringify({
            verified: true,
            isNewAccount: false,
            account: existing,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const chosenHandle =
        body.desiredHandle?.trim().toLowerCase() ??
        ch.desiredHandle ??
        `@${ch.email.split('@')[0]}`;
      if (accountsByHandle.has(chosenHandle)) {
        return new Response(
          JSON.stringify({
            error: 'Handle is already registered to another account',
            code: 'HANDLE_TAKEN',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const actorId = `dkgm_u_${crypto.createHash('sha256').update(ch.email).digest('hex').slice(0, 16)}`;
      const account: MockAuthAccount = {
        actorId,
        handle: chosenHandle,
        displayName: body.displayName?.trim() || ch.displayName || ch.email.split('@')[0] || 'User',
        email: ch.email,
        emailVerified: true,
        createdAt: now,
        lastLoginAt: now,
      };
      accountsByEmail.set(ch.email, account);
      accountsByHandle.set(chosenHandle.toLowerCase(), account);

      return new Response(
        JSON.stringify({
          verified: true,
          isNewAccount: true,
          account,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  };

  return { fetchFn, sentOtps, accountsByEmail };
}

describe('v1.1 OpenDKG Auth OTP, permanent dkgm_u_ IDs, LocalSecretVault, and legacy mail removal', () => {
  it('encrypts secrets at rest in LocalSecretVault with the key outside the data dir and :memory: fallback', () => {
    const dir = createTempDir();
    const vault1 = new LocalSecretVault(dir);
    const cipher = vault1.encrypt('super-secret-token-123');
    expect(cipher).toMatch(/^v1:/);
    expect(cipher).not.toContain('super-secret-token-123');

    // #20: no key beside the data (the test config selects the file store in a separate key dir).
    expect(fs.existsSync(path.join(dir, 'local-vault.key'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'key-store.json'))).toBe(true);
    expect(vault1.status.outsideDataDir).toBe(true);

    const vault2 = new LocalSecretVault(dir);
    expect(vault2.decrypt(cipher)).toBe('super-secret-token-123');

    const memVault = new LocalSecretVault(':memory:');
    const memCipher = memVault.encrypt('ephemeral-secret');
    expect(memCipher).not.toContain('ephemeral-secret');
    expect(memVault.decrypt(memCipher)).toBe('ephemeral-secret');
  });

  it('registers permanent dkgm_u_ ID via OpenDKG Auth OTP, rejects duplicate @handle (409), restores exact same permanent ID after Log Off and on fresh DB, and returns 404 on /api/mail/*', async () => {
    const dir1 = createTempDir('dkg-mini-v11-db1-');
    const dir2 = createTempDir('dkg-mini-v11-db2-');
    const authMock = createMockOpenDkgAuthServer({ rateLimitEmail: 'spam@example.com' });

    const app1 = createDaemonApp({
      dataDir: dir1,
      config: loadConfig({
        DKG_MINI_DATA_DIR: dir1,
        DAEMON_PORT: '0',
        DKG_AUTH_SERVICE_URL: 'https://auth.opendkg.org',
      }),
      fetchFn: authMock.fetchFn,
      startSchedulers: false,
    });
    activeApps.push(app1);

    const events: DaemonWsEvent[] = [];
    const origBroadcast = app1.wsHub.broadcast.bind(app1.wsHub);
    app1.wsHub.broadcast = (ev) => {
      events.push(ev);
      origBroadcast(ev);
    };

    const addr1 = await app1.listen();
    const base1 = `http://${addr1.host}:${addr1.port}`;
    const jsonHeaders = { 'Content-Type': 'application/json' };

    // 1. Legacy /api/mail/* endpoints are completely gone (404)
    for (const [method, endpoint] of [
      ['GET', '/api/mail/account'],
      ['GET', '/api/mail/messages'],
      ['POST', '/api/mail/sync'],
      ['POST', '/api/mail/send'],
      ['GET', '/api/mail/oauth/status'],
    ] as const) {
      const mailRes = await fetch(`${base1}${endpoint}`, { method });
      expect(mailRes.status).toBe(404);
    }

    // 2. Check handle availability before registering
    const availRes = await fetch(`${base1}/api/auth/check-handle?handle=marko`);
    expect(availRes.status).toBe(200);
    expect(await availRes.json()).toEqual({
      valid: true,
      available: true,
      normalizedHandle: '@marko',
    });

    const invalidHandleRes = await fetch(`${base1}/api/auth/check-handle?handle=x`);
    expect(invalidHandleRes.status).toBe(200);
    const invalidHandleJson = (await invalidHandleRes.json()) as {
      valid: boolean;
      available: boolean;
      reason?: string;
    };
    expect(invalidHandleJson.valid).toBe(false);
    expect(invalidHandleJson.available).toBe(false);

    // 3. New user OTP request -> mode: 'register', delivery: 'opendkg_auth', no raw code leaked
    const reqRes = await fetch(`${base1}/api/auth/otp/request`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        email: 'marko@example.com',
        desiredHandle: 'marko',
        displayName: 'Marko K',
      }),
    });
    expect(reqRes.status).toBe(200);
    const reqJson = OtpRequestResponseSchema.parse(await reqRes.json());
    expect(reqJson.mode).toBe('register');
    expect(reqJson.delivery).toBe('opendkg_auth');
    expect(reqJson.desiredHandle).toBe('@marko');
    expect(reqJson.authServiceUrl).toBe('https://auth.opendkg.org');
    expect(reqJson.devCode).toBeUndefined();
    expect(authMock.sentOtps).toHaveLength(1);
    const code1 = authMock.sentOtps[0].code;

    // 4. Wrong OTP propagates 400 cleanly
    const wrongRes = await fetch(`${base1}/api/auth/otp/verify`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        challengeId: reqJson.challengeId,
        code: code1 === '000000' ? '111111' : '000000',
      }),
    });
    expect(wrongRes.status).toBe(400);
    const wrongJson = (await wrongRes.json()) as { error: string; code?: string };
    expect(wrongJson.code).toBe('INVALID_OTP');

    // 5. Correct OTP creates permanent dkgm_u_... ID in actors & registered_users
    const verifyRes = await fetch(`${base1}/api/auth/otp/verify`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        challengeId: reqJson.challengeId,
        code: code1,
      }),
    });
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      verified: true;
      isNewAccount: boolean;
      session: AuthSessionState;
      self: ActorIdentity;
      inviteCard: string;
    };
    expect(verifyJson.verified).toBe(true);
    expect(verifyJson.isNewAccount).toBe(true);
    expect(verifyJson.self.actorId).toMatch(/^dkgm_u_[a-f0-9]{16}$/);
    expect(verifyJson.self.handle).toBe('@marko');
    expect(verifyJson.self.displayName).toBe('Marko K');
    expect(verifyJson.self.email).toBe('marko@example.com');
    expect(verifyJson.self.emailVerified).toBe(true);
    expect(verifyJson.session.authenticated).toBe(true);
    expect(verifyJson.session.activeUser?.actorId).toBe(verifyJson.self.actorId);
    expect(verifyJson.inviteCard).toMatch(/^dkgmini:\/\/actor\//);

    const permanentActorId = verifyJson.self.actorId;

    expect(
      events.some(
        (e) =>
          e.type === 'identity_updated' &&
          e.self?.actorId === permanentActorId &&
          e.self?.handle === '@marko',
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'auth_session_changed' &&
          e.authenticated === true &&
          e.handle === '@marko',
      ),
    ).toBe(true);

    // 6. Taken handle check & 409 HANDLE_TAKEN propagation
    const takenCheck = await fetch(`${base1}/api/auth/check-handle?handle=@MARKO`);
    expect(takenCheck.status).toBe(200);
    expect(await takenCheck.json()).toMatchObject({
      valid: true,
      available: false,
      normalizedHandle: '@marko',
    });

    const dupHandleReq = await fetch(`${base1}/api/auth/otp/request`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        email: 'intruder@example.com',
        desiredHandle: '@MARKO',
      }),
    });
    expect(dupHandleReq.status).toBe(409);
    const dupHandleJson = (await dupHandleReq.json()) as { error: string; code?: string };
    expect(dupHandleJson.code).toBe('HANDLE_TAKEN');

    // 7. Rate-limit (429) error propagation
    const rateLimitedReq = await fetch(`${base1}/api/auth/otp/request`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        email: 'spam@example.com',
        desiredHandle: 'spammer',
      }),
    });
    expect(rateLimitedReq.status).toBe(429);
    const rateJson = (await rateLimitedReq.json()) as { error: string; code?: string };
    expect(rateJson.code).toBe('RATE_LIMITED');

    // 8. Log Off, then returning email login (WITHOUT desiredHandle!) restores exact same permanent ID
    await fetch(`${base1}/api/auth/logout`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    const reloginReq = await fetch(`${base1}/api/auth/login/request-otp`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ email: 'marko@example.com' }),
    });
    expect(reloginReq.status).toBe(200);
    const reloginReqJson = OtpRequestResponseSchema.parse(await reloginReq.json());
    expect(reloginReqJson.mode).toBe('login');
    expect(reloginReqJson.existingHandle).toBe('@marko');

    const reloginVerify = await fetch(`${base1}/api/auth/login/verify-otp`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        challengeId: reloginReqJson.challengeId,
        code: authMock.sentOtps[1].code,
      }),
    });
    expect(reloginVerify.status).toBe(200);
    const reloginJson = (await reloginVerify.json()) as {
      isNewAccount: boolean;
      self: ActorIdentity;
    };
    expect(reloginJson.isNewAccount).toBe(false);
    expect(reloginJson.self.actorId).toBe(permanentActorId);
    expect(reloginJson.self.handle).toBe('@marko');

    // 9. Fresh device / completely fresh SQLite DB: signing in with email restores EXACT same permanent dkgm_u_... ID!
    const app2 = createDaemonApp({
      dataDir: dir2,
      config: loadConfig({
        DKG_MINI_DATA_DIR: dir2,
        DAEMON_PORT: '0',
        DKG_AUTH_SERVICE_URL: 'https://auth.opendkg.org',
      }),
      fetchFn: authMock.fetchFn,
      startSchedulers: false,
    });
    activeApps.push(app2);
    const addr2 = await app2.listen();
    const base2 = `http://${addr2.host}:${addr2.port}`;

    const freshReq = await fetch(`${base2}/api/identity/otp/request`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ email: 'marko@example.com' }),
    });
    expect(freshReq.status).toBe(200);
    const freshReqJson = OtpRequestResponseSchema.parse(await freshReq.json());
    expect(freshReqJson.mode).toBe('login');
    expect(freshReqJson.existingHandle).toBe('@marko');

    const freshVerify = await fetch(`${base2}/api/identity/otp/verify`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        challengeId: freshReqJson.challengeId,
        code: authMock.sentOtps[2].code,
      }),
    });
    expect(freshVerify.status).toBe(200);
    const freshVerifyJson = (await freshVerify.json()) as {
      self: ActorIdentity;
      session: AuthSessionState;
    };
    expect(freshVerifyJson.self.actorId).toBe(permanentActorId);
    expect(freshVerifyJson.self.handle).toBe('@marko');
    expect(freshVerifyJson.session.activeUser?.actorId).toBe(permanentActorId);
  });

  it('falls back to local DB for check-handle when auth service is unreachable, and supports local_dev OTP when authServiceUrl is empty', async () => {
    const dir = createTempDir('dkg-mini-v11-local-');
    const unreachableMock = createMockOpenDkgAuthServer({ forceUnreachable: true });

    // Unreachable remote check-handle falls back gracefully to local store
    const appRemote = createDaemonApp({
      dataDir: dir,
      config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
      fetchFn: unreachableMock.fetchFn,
      startSchedulers: false,
    });
    activeApps.push(appRemote);
    appRemote.store.registerUserAccount({
      handle: '@takenlocal',
      displayName: 'Taken Local',
      email: 'taken@example.com',
      emailVerified: true,
    });
    const addrRemote = await appRemote.listen();
    const fallbackCheck = await fetch(
      `http://${addrRemote.host}:${addrRemote.port}/api/auth/check-handle?handle=@takenlocal`,
    );
    expect(fallbackCheck.status).toBe(200);
    expect(await fallbackCheck.json()).toMatchObject({
      valid: true,
      available: false,
      normalizedHandle: '@takenlocal',
    });
    await appRemote.close();
    activeApps.pop();

    // Local dev mode when authServiceUrl is explicitly disabled ('')
    const devDir = createTempDir('dkg-mini-v11-dev-');
    const appDev = createDaemonApp({
      dataDir: devDir,
      config: {
        ...loadConfig({ DKG_MINI_DATA_DIR: devDir, DAEMON_PORT: '0' }),
        authServiceUrl: '',
      },
      startSchedulers: false,
    });
    activeApps.push(appDev);
    const addrDev = await appDev.listen();
    const baseDev = `http://${addrDev.host}:${addrDev.port}`;

    const devReq = await fetch(`${baseDev}/api/auth/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'devuser@example.com',
        desiredHandle: 'devuser',
        displayName: 'Dev User',
      }),
    });
    expect(devReq.status).toBe(200);
    const devReqJson = OtpRequestResponseSchema.parse(await devReq.json());
    expect(devReqJson.delivery).toBe('local_dev');
    expect(devReqJson.devCode).toMatch(/^\d{6}$/);

    const devVerify = await fetch(`${baseDev}/api/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: devReqJson.challengeId,
        code: devReqJson.devCode!,
      }),
    });
    expect(devVerify.status).toBe(200);
    const devVerifyJson = (await devVerify.json()) as {
      verified: boolean;
      isNewAccount: boolean;
      self: ActorIdentity;
    };
    expect(devVerifyJson.verified).toBe(true);
    expect(devVerifyJson.isNewAccount).toBe(true);
    expect(devVerifyJson.self.handle).toBe('@devuser');
    expect(devVerifyJson.self.emailVerified).toBe(true);

    // Ensure syncVerifiedRemoteAccount preserves local items across verification
    const storeCheck = new DaemonStore(devDir);
    try {
      expect(storeCheck.getSelfIdentity().handle).toBe('@devuser');
    } finally {
      storeCheck.close();
    }
  });
});
