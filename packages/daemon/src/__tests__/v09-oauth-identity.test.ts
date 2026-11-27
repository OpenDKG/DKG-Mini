import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActorIdentity, EmailAccountStatus } from '@dkg-mini/shared';
import { parseRawDkgActorId } from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import {
  computeS256Challenge,
  generatePkceVerifier,
  type ImapConnectConfig,
  type ImapFactory,
  type SmtpConnectConfig,
  type SmtpFactory,
} from '../mail.js';
import { createDaemonApp } from '../server.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v09-oauth-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeJwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
}

interface TokenCall {
  url: string;
  form: URLSearchParams;
}

function createHarness(email: string, provider: 'google' | 'microsoft') {
  const tokenCalls: TokenCall[] = [];
  const imapConfigs: ImapConnectConfig[] = [];
  const smtpConfigs: SmtpConnectConfig[] = [];
  let issued = 0;
  const mk = (kind: string) => ['mock', 'oauth', kind, String(++issued), provider].join('-');

  const fetchFn = (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    if (/oauth2\.googleapis\.com\/token|login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/token/.test(url)) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      tokenCalls.push({ url, form });
      const isRefresh = form.get('grant_type') === 'refresh_token';
      const body: Record<string, unknown> = {
        access_token: mk('access'),
        expires_in: 3600,
      };
      if (!isRefresh) {
        body.refresh_token = mk('refresh');
        body.id_token = makeJwt({ email });
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;

  const imapFactory: ImapFactory = (cfg) => {
    imapConfigs.push(cfg);
    return {
      mailbox: { exists: 0 },
      on: () => {},
      connect: async () => {},
      getMailboxLock: async () => ({ release: () => {} }),
      fetch: async function* () {},
      logout: async () => {},
    };
  };
  const smtpFactory: SmtpFactory = (cfg) => {
    smtpConfigs.push(cfg);
    return {
      verify: async () => true,
      sendMail: async () => ({ messageId: '<m@mock.local>' }),
      close: () => {},
    };
  };
  return { tokenCalls, imapConfigs, smtpConfigs, fetchFn, imapFactory, smtpFactory };
}

function makeApp(dir: string, h: ReturnType<typeof createHarness>) {
  return createDaemonApp({
    dataDir: dir,
    config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
    imapFactory: h.imapFactory,
    smtpFactory: h.smtpFactory,
    fetchFn: h.fetchFn,
    startSchedulers: false,
  });
}

const json = { 'Content-Type': 'application/json' };

describe('v0.9 OAuth 2.0 PKCE + XOAUTH2 email', () => {
  it('PKCE helpers produce a valid S256 challenge', () => {
    const v = generatePkceVerifier();
    expect(v.length).toBeGreaterThanOrEqual(43);
    expect(computeS256Challenge(v)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  for (const provider of ['google', 'microsoft'] as const) {
    it(`${provider}: start -> callback -> encrypted tokens -> XOAUTH2 sync/send -> refresh -> disconnect`, async () => {
      const dir = createTempDir();
      const email = `${provider}.user@example.com`;
      const h = createHarness(email, provider);
      const app = makeApp(dir, h);
      try {
        const addr = await app.listen();
        const base = `http://${addr.host}:${addr.port}`;

        const status0 = (await (await fetch(`${base}/api/mail/oauth/status`)).json()) as {
          providers: Record<string, { configured: boolean; redirectUri: string }>;
        };
        expect(status0.providers[provider].configured).toBe(false);
        expect(status0.providers[provider].redirectUri).toBe(`${base}/api/mail/oauth/callback`);

        const noId = await fetch(`${base}/api/mail/oauth/start`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ provider, openBrowser: false }),
        });
        expect(noId.status).toBe(400);

        const startRes = await fetch(`${base}/api/mail/oauth/start`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({
            provider,
            clientId: 'mock-client-id-1234',
            clientSecret: ['mock', 'client', 'secret'].join('-'),
            openBrowser: false,
          }),
        });
        expect(startRes.status).toBe(200);
        const started = (await startRes.json()) as { state: string; authUrl: string; redirectUri: string };
        const authUrl = new URL(started.authUrl);
        expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
        expect(authUrl.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(authUrl.searchParams.get('state')).toBe(started.state);
        expect(authUrl.searchParams.get('client_id')).toBe('mock-client-id-1234');
        expect(authUrl.searchParams.get('redirect_uri')).toBe(started.redirectUri);
        expect(authUrl.origin).toBe(
          provider === 'google' ? 'https://accounts.google.com' : 'https://login.microsoftonline.com',
        );
        // client secret is persisted encrypted
        const secretRow = app.store.getSetting(
          provider === 'google' ? 'googleOAuthClientSecretEnc' : 'microsoftOAuthClientSecretEnc',
        );
        expect(secretRow).toMatch(/^v1:/);

        const cb = await fetch(`${base}/api/mail/oauth/callback?code=mock-auth-code&state=${started.state}`);
        expect(cb.status).toBe(200);
        expect(cb.headers.get('content-type')).toContain('text/html');
        expect(await cb.text()).toContain('Email connected to DKG Mini!');

        // PKCE verifier was sent and matches challenge
        const exchange = h.tokenCalls[0];
        expect(exchange.form.get('grant_type')).toBe('authorization_code');
        expect(computeS256Challenge(exchange.form.get('code_verifier')!)).toBe(
          authUrl.searchParams.get('code_challenge'),
        );

        // tokens encrypted at rest
        const row = app.store.db
          .prepare(`SELECT * FROM email_accounts WHERE id = 'default'`)
          .get() as Record<string, string>;
        expect(row.auth_method).toBe('oauth2');
        expect(row.oauth_provider).toBe(provider);
        expect(row.encrypted_access_token).toMatch(/^v1:/);
        expect(row.encrypted_refresh_token).toMatch(/^v1:/);
        expect(JSON.stringify(row)).not.toContain('mock-oauth-access');
        expect(JSON.stringify(row)).not.toContain('mock-oauth-refresh');

        const acct = (await (await fetch(`${base}/api/mail/account`)).json()) as {
          account: EmailAccountStatus;
        };
        expect(acct.account.connected).toBe(true);
        expect(acct.account.email).toBe(email);
        expect(acct.account.authMethod).toBe('oauth2');
        expect(acct.account.oauthProvider).toBe(provider);

        // XOAUTH2 IMAP (callback-initiated sync) + SMTP
        const firstImap = h.imapConfigs[0];
        expect('accessToken' in firstImap.auth).toBe(true);
        const sendRes = await fetch(`${base}/api/mail/send`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ to: 'bob@example.com', subject: 'Hi', text: 'Hello' }),
        });
        expect(sendRes.status).toBe(201);
        const smtpAuth = h.smtpConfigs[h.smtpConfigs.length - 1].auth;
        expect(smtpAuth).toMatchObject({ type: 'OAuth2', user: email });
        expect('accessToken' in smtpAuth).toBe(true);

        // Expire token -> automatic refresh before sync
        app.store.db
          .prepare(`UPDATE email_accounts SET token_expires_at = ? WHERE id = 'default'`)
          .run(new Date(Date.now() - 5000).toISOString());
        const syncRes = await fetch(`${base}/api/mail/sync`, { method: 'POST' });
        expect(syncRes.status).toBe(200);
        const refresh = h.tokenCalls.find((c) => c.form.get('grant_type') === 'refresh_token');
        expect(refresh).toBeTruthy();
        const lastImap = h.imapConfigs[h.imapConfigs.length - 1];
        expect((lastImap.auth as { accessToken: string }).accessToken).toMatch(/^mock-oauth-access-/);

        // Disconnect wipes tokens
        const del = await fetch(`${base}/api/mail/account`, { method: 'DELETE' });
        expect(del.status).toBe(200);
        const gone = app.store.db.prepare(`SELECT COUNT(*) AS n FROM email_accounts`).get() as { n: number };
        expect(gone.n).toBe(0);
      } finally {
        await app.close();
      }
    });
  }

  it('rejects invalid and replayed OAuth state with 400', async () => {
    const dir = createTempDir();
    const h = createHarness('x@example.com', 'google');
    const app = makeApp(dir, h);
    try {
      const addr = await app.listen();
      const base = `http://${addr.host}:${addr.port}`;
      const bad = await fetch(`${base}/api/mail/oauth/callback?code=abc&state=nope`);
      expect(bad.status).toBe(400);

      const started = (await (
        await fetch(`${base}/api/mail/oauth/start`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ provider: 'google', clientId: 'mock-client-id-1234', openBrowser: false }),
        })
      ).json()) as { state: string };
      const ok = await fetch(`${base}/api/mail/oauth/callback?code=abc&state=${started.state}`);
      expect(ok.status).toBe(200);
      const replay = await fetch(`${base}/api/mail/oauth/callback?code=abc&state=${started.state}`);
      expect(replay.status).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('v0.9 raw DKG ID contact import', () => {
  it('parseRawDkgActorId infers kind', () => {
    expect(parseRawDkgActorId(' dkgm_u_abcdef12 ')).toEqual({
      valid: true,
      actorId: 'dkgm_u_abcdef12',
      kind: 'human',
    });
    expect(parseRawDkgActorId('dkgm_a_abcdef12')).toMatchObject({ valid: true, kind: 'agent' });
    expect(parseRawDkgActorId('dkgm_x_abcdef12')).toEqual({ valid: false });
  });

  it('imports raw dkgm_u_/dkgm_a_ IDs, preserves actorId/kind, rejects own self ID', async () => {
    const dir = createTempDir();
    const h = createHarness('x@example.com', 'google');
    const app = makeApp(dir, h);
    try {
      const addr = await app.listen();
      const base = `http://${addr.host}:${addr.port}`;

      const put = await fetch(`${base}/api/identity/self`, {
        method: 'PUT',
        headers: json,
        body: JSON.stringify({ displayName: 'Direct Marko' }),
      });
      expect(put.status).toBe(200);

      const human = await fetch(`${base}/api/contacts/import-card`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ uri: 'dkgm_u_0123456789abcdef' }),
      });
      expect(human.status).toBe(201);
      const h1 = ((await human.json()) as { contact: ActorIdentity }).contact;
      expect(h1.actorId).toBe('dkgm_u_0123456789abcdef');
      expect(h1.kind).toBe('human');
      expect(h1.handle).toMatch(/^@dkg-/);

      const agent = await fetch(`${base}/api/contacts/import-card`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ uri: 'dkgm_a_fedcba9876543210', displayName: 'Reviewer Bot' }),
      });
      expect(agent.status).toBe(201);
      const a1 = ((await agent.json()) as { contact: ActorIdentity }).contact;
      expect(a1.actorId).toBe('dkgm_a_fedcba9876543210');
      expect(a1.kind).toBe('agent');
      expect(a1.handle).toMatch(/^@agent:/);
      expect(a1.displayName).toBe('Reviewer Bot');

      const self = app.store.getSelfIdentity();
      const own = await fetch(`${base}/api/contacts/import-card`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ uri: self.actorId }),
      });
      expect(own.status).toBe(400);

      const junk = await fetch(`${base}/api/contacts/import-card`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ uri: 'not-an-id' }),
      });
      expect(junk.status).toBe(400);
    } finally {
      await app.close();
    }
  });
});
