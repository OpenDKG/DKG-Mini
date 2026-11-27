import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthSessionStateSchema,
  DaemonWsEventSchema,
  DkgWikiStatusSchema,
  HarnessesReportSchema,
  OAuthIntentSchema,
  OAuthStartRequestSchema,
  RegisteredUserAccountSchema,
  UpdateStatusSchema,
  type DaemonWsEvent,
} from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { AccountConflictError, DaemonStore } from '../db.js';
import {
  EmailService,
  MailError,
  renderOAuthResultPage,
  type ImapFactory,
  type SmtpFactory,
} from '../mail.js';
import { OtpError, OtpService } from '../otp.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v10-accounts-'));
  tempDirs.push(dir);
  return dir;
}

const savedEnvKeys = [
  'GOOGLE_OAUTH_CLIENT_ID',
  'DKG_MINI_GOOGLE_OAUTH_CLIENT_ID',
  'MICROSOFT_OAUTH_CLIENT_ID',
  'DKG_MINI_MICROSOFT_OAUTH_CLIENT_ID',
] as const;

afterEach(() => {
  for (const key of savedEnvKeys) {
    delete process.env[key];
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface SentMail {
  from: string;
  to: string;
  subject: string;
  text: string;
}

function createMockMailDeps(options?: {
  email?: string;
  name?: string;
  includeNameInIdToken?: boolean;
}) {
  const sentMails: SentMail[] = [];
  let seq = 0;
  const mkToken = (kind: string) => ['mock', 'v10', kind, String(++seq)].join('-');
  const makeJwt = (payload: Record<string, unknown>) => {
    const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
  };

  const imapFactory: ImapFactory = () => ({
    mailbox: { exists: 0 },
    on: () => {},
    connect: async () => {},
    getMailboxLock: async () => ({ release: () => {} }),
    fetch: async function* () {},
    logout: async () => {},
  });

  const smtpFactory: SmtpFactory = () => ({
    verify: async () => true,
    sendMail: async (mail) => {
      sentMails.push(mail);
      return { messageId: `<v10-${sentMails.length}@mock.local>` };
    },
    close: () => {},
  });

  const fetchFn = (async (input: unknown) => {
    const url = String(input);
    if (
      url.includes('oauth2.googleapis.com/token') ||
      url.includes('login.microsoftonline.com/common/oauth2/v2.0/token')
    ) {
      const idPayload: Record<string, unknown> = {
        email: options?.email ?? 'alice@example.com',
      };
      if (options?.includeNameInIdToken && options.name) {
        idPayload.name = options.name;
      }
      return new Response(
        JSON.stringify({
          access_token: mkToken('access'),
          refresh_token: mkToken('refresh'),
          expires_in: 3600,
          id_token: makeJwt(idPayload),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (
      url.includes('googleapis.com/oauth2/v3/userinfo') ||
      url.includes('graph.microsoft.com/oidc/userinfo')
    ) {
      return new Response(
        JSON.stringify({
          email: options?.email ?? 'alice@example.com',
          name: options?.name ?? 'Alice Vance',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;

  return { sentMails, imapFactory, smtpFactory, fetchFn };
}

describe('v1.0 shared protocol schemas', () => {
  it('validates OAuthIntent, RegisteredUserAccount, AuthSessionState, Harnesses, UpdateStatus, WikiStatus, and WS events', () => {
    expect(OAuthIntentSchema.parse('auth_and_mail')).toBe('auth_and_mail');
    expect(
      OAuthStartRequestSchema.parse({
        provider: 'google',
        intent: 'auth_and_mail',
        preferredHandle: '@alice',
      }),
    ).toMatchObject({ provider: 'google', intent: 'auth_and_mail', preferredHandle: '@alice' });

    const account = RegisteredUserAccountSchema.parse({
      userId: 'user_abc123',
      actorId: 'dkgm_u_0123456789abcdef',
      handle: '@alice',
      displayName: 'Alice',
      email: 'alice@example.com',
      emailVerified: true,
      oauthProvider: 'google',
      createdAt: '2026-11-27T10:00:00.000Z',
      lastLoginAt: '2026-11-27T10:00:00.000Z',
    });
    const session = AuthSessionStateSchema.parse({
      authenticated: true,
      activeUser: account,
      savedAccounts: [account],
      sessionPersistent: true,
    });
    expect(session.sessionPersistent).toBe(true);

    expect(
      HarnessesReportSchema.parse({
        checkedAt: '2026-11-27T10:00:00.000Z',
        mcpHttpUrl: 'http://127.0.0.1:43110/mcp',
        mcpStdioCommand: 'dkg-mini-mcp',
        harnesses: [
          {
            id: 'opencode',
            name: 'OpenCode',
            detected: true,
            running: false,
            detectionSource: ['config'],
            configPath: '~/.config/opencode/opencode.json',
            mcpSupported: true,
            mcpTransport: 'http',
            mcpSnippet: '{}',
            notes: 'Paste into config',
          },
        ],
        apiKeyProviders: [
          {
            id: 'openrouter',
            name: 'OpenRouter',
            envVar: 'OPENROUTER_API_KEY',
            configured: false,
            requiresApiKey: true,
            docsUrl: 'https://openrouter.ai/keys',
          },
        ],
      }).harnesses,
    ).toHaveLength(1);

    expect(
      UpdateStatusSchema.parse({
        currentVersion: '1.0.0',
        latestVersion: '1.0.1',
        updateAvailable: true,
        checkForUpdates: true,
        lastCheckSucceeded: true,
      }).updateAvailable,
    ).toBe(true);

    expect(
      DkgWikiStatusSchema.parse({
        url: 'http://127.0.0.1:3929',
        reachable: false,
        repoUrl: 'https://github.com/OpenDKG/DKG-Wiki',
        hasToken: false,
      }).repoUrl,
    ).toBe('https://github.com/OpenDKG/DKG-Wiki');

    expect(
      DaemonWsEventSchema.parse({
        type: 'oauth_completed',
        provider: 'microsoft',
        email: 'bob@outlook.com',
        intent: 'auth_and_mail',
        userId: 'user_bob',
        handle: '@bob',
        displayName: 'Bob',
      }).type,
    ).toBe('oauth_completed');

    const authChangedEvent = DaemonWsEventSchema.parse({
      type: 'auth_session_changed',
      authenticated: false,
    });
    expect(authChangedEvent.type).toBe('auth_session_changed');
    expect(authChangedEvent.type === 'auth_session_changed' && authChangedEvent.authenticated).toBe(false);
  });
});

describe('v1.0 persistent user accounts, Log Off, Switch User, and restart survival', () => {
  it('migrates default @owner on first boot, reserves unique handles/emails (409), and persists across restarts', () => {
    const dir = createTempDir();
    const store1 = new DaemonStore(dir);
    let aliceUserId = '';
    try {
      const initial = store1.getSessionState();
      expect(initial.authenticated).toBe(true);
      expect(initial.sessionPersistent).toBe(true);
      expect(initial.activeUser?.handle).toBe('@owner');
      expect(initial.savedAccounts).toHaveLength(1);

      const sAlice = store1.registerUserAccount({
        handle: '@alice',
        displayName: 'Alice Vance',
        email: 'Alice@Example.com',
        emailVerified: true,
      });
      expect(sAlice.authenticated).toBe(true);
      expect(sAlice.activeUser?.handle).toBe('@alice');
      expect(sAlice.activeUser?.email).toBe('alice@example.com');
      expect(sAlice.activeUser?.emailVerified).toBe(true);
      expect(sAlice.savedAccounts).toHaveLength(2);
      aliceUserId = sAlice.activeUser!.userId;

      expect(store1.getSelfIdentity().handle).toBe('@alice');
      // Local accounts must not pollute external contacts
      expect(store1.listContacts()).toHaveLength(0);

      // Duplicate handle throws 409 AccountConflictError (case-insensitive)
      let handleErr: unknown;
      try {
        store1.registerUserAccount({
          handle: '@ALICE',
          displayName: 'Fake Alice',
          email: 'other@example.com',
        });
      } catch (err) {
        handleErr = err;
      }
      expect(handleErr).toBeInstanceOf(AccountConflictError);
      expect((handleErr as AccountConflictError).status).toBe(409);
      expect((handleErr as AccountConflictError).code).toBe('HANDLE_TAKEN');

      // Duplicate email throws 409 AccountConflictError (case-insensitive)
      let emailErr: unknown;
      try {
        store1.registerUserAccount({
          handle: '@alice2',
          displayName: 'Alice Two',
          email: 'ALICE@example.com',
        });
      } catch (err) {
        emailErr = err;
      }
      expect(emailErr).toBeInstanceOf(AccountConflictError);
      expect((emailErr as AccountConflictError).status).toBe(409);
      expect((emailErr as AccountConflictError).code).toBe('EMAIL_TAKEN');

      // Register second user @bob
      const sBob = store1.registerUserAccount({
        handle: '@bob',
        displayName: 'Bob Builder',
        email: 'bob@example.com',
      });
      expect(sBob.activeUser?.handle).toBe('@bob');
      expect(sBob.savedAccounts).toHaveLength(3);

      // updateSelfIdentity guards against taking @alice's handle or email
      expect(() => store1.updateSelfIdentity({ handle: '@alice' })).toThrow(AccountConflictError);
      expect(() => store1.updateSelfIdentity({ email: 'alice@example.com' })).toThrow(
        AccountConflictError,
      );

      // Switch back to @alice by userId
      const switched = store1.switchUserAccount(aliceUserId);
      expect(switched.activeUser?.handle).toBe('@alice');
      expect(store1.getSelfIdentity().handle).toBe('@alice');
      expect(store1.findRegisteredUserByEmail('ALICE@example.com')?.userId).toBe(aliceUserId);
      expect(store1.findRegisteredUserByHandle('alice')?.userId).toBe(aliceUserId);
    } finally {
      store1.close();
    }

    // Reopen store (simulates daemon / PC restart) -> active session survives
    const store2 = new DaemonStore(dir);
    try {
      const restored = store2.getSessionState();
      expect(restored.authenticated).toBe(true);
      expect(restored.activeUser?.userId).toBe(aliceUserId);
      expect(restored.activeUser?.handle).toBe('@alice');
      expect(restored.savedAccounts.map((a) => a.handle)).toContain('@bob');
      expect(store2.getSelfIdentity().handle).toBe('@alice');
    } finally {
      store2.close();
    }
  });

  it('supports Log Off staying logged out across restart and Switch User / OTP login back in', async () => {
    const dir = createTempDir();
    const deps = createMockMailDeps();
    const events: DaemonWsEvent[] = [];

    const store1 = new DaemonStore(dir);
    let bobEmail = 'bob@example.com';
    try {
      store1.registerUserAccount({
        handle: '@alice',
        displayName: 'Alice',
        email: 'alice@example.com',
        emailVerified: true,
      });
      store1.registerUserAccount({
        handle: '@bob',
        displayName: 'Bob',
        email: bobEmail,
        emailVerified: true,
      });

      const loggedOut = store1.logoutSession();
      expect(loggedOut.authenticated).toBe(false);
      expect(loggedOut.activeUser).toBeUndefined();
      expect(loggedOut.savedAccounts.length).toBeGreaterThanOrEqual(3);
    } finally {
      store1.close();
    }

    // Restart while logged out MUST remain logged out (does not auto-login @owner)
    const store2 = new DaemonStore(dir);
    try {
      const afterRestart = store2.getSessionState();
      expect(afterRestart.authenticated).toBe(false);
      expect(afterRestart.activeUser).toBeUndefined();

      const emailService = new EmailService({
        store: store2,
        dataDir: dir,
        imapFactory: deps.imapFactory,
        smtpFactory: deps.smtpFactory,
        fetchFn: deps.fetchFn,
        config: loadConfig({ DKG_MINI_DATA_DIR: dir }),
      });
      await emailService.connectAndVerify({
        email: 'mailer@example.com',
        password: 'mock-smtp-password',
        provider: 'custom',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
      });

      const otpService = new OtpService({
        store: store2,
        emailService,
        broadcast: (ev) => events.push(ev),
      });

      // Request login OTP for @bob's email
      const req = await otpService.requestLoginOtp({ email: bobEmail });
      expect(req.delivery).toBe('smtp');
      expect(req.desiredHandle).toBe('@bob');
      const code = deps.sentMails[0].text.match(/\b(\d{6})\b/)![1];

      // Wrong code fails with 400
      expect(() => otpService.verifyLoginOtp({ email: bobEmail, code: '000000' })).toThrow(OtpError);

      // Correct code signs back in by email without challengeId
      const verified = otpService.verifyLoginOtp({ email: bobEmail, code });
      expect(verified.verified).toBe(true);
      expect(verified.session.authenticated).toBe(true);
      expect(verified.session.activeUser?.handle).toBe('@bob');
      expect(verified.self.handle).toBe('@bob');
      expect(
        events.some(
          (e) => e.type === 'auth_session_changed' && e.authenticated === true && e.handle === '@bob',
        ),
      ).toBe(true);

      // Verify login OTP can also register a brand-new email user
      const reqNew = await otpService.requestLoginOtp({
        email: 'carol@example.com',
        preferredHandle: '@carol',
        displayName: 'Carol Sync',
      });
      const codeNew = deps.sentMails[1].text.match(/\b(\d{6})\b/)![1];
      const verifiedNew = otpService.verifyLoginOtp({ challengeId: reqNew.challengeId, code: codeNew });
      expect(verifiedNew.session.activeUser?.handle).toBe('@carol');
      expect(verifiedNew.session.activeUser?.email).toBe('carol@example.com');
      expect(verifiedNew.session.activeUser?.emailVerified).toBe(true);
    } finally {
      store2.close();
    }
  });
});

describe('v1.0 unified Google & Microsoft OAuth (Mail + Account login)', () => {
  for (const provider of ['google', 'microsoft'] as const) {
    it(`${provider}: env var client ID, profile scope, unified auth_and_mail registration/login, and restart persistence`, async () => {
      const dir = createTempDir();
      const email = provider === 'google' ? 'elena.g@gmail.com' : 'elena.m@outlook.com';
      const displayName = provider === 'google' ? 'Elena Google' : 'Elena Microsoft';
      const deps = createMockMailDeps({ email, name: displayName, includeNameInIdToken: false });
      const events: DaemonWsEvent[] = [];

      if (provider === 'google') {
        process.env.DKG_MINI_GOOGLE_OAUTH_CLIENT_ID = 'env-google-client-id';
      } else {
        process.env.DKG_MINI_MICROSOFT_OAUTH_CLIENT_ID = 'env-ms-client-id';
      }

      const store1 = new DaemonStore(dir);
      let userId = '';
      try {
        const emailService = new EmailService({
          store: store1,
          dataDir: dir,
          imapFactory: deps.imapFactory,
          smtpFactory: deps.smtpFactory,
          fetchFn: deps.fetchFn,
          broadcast: (ev) => events.push(ev),
          config: loadConfig({ DKG_MINI_DATA_DIR: dir }),
        });

        const caps = emailService.getOAuthCapabilities('http://127.0.0.1:43110');
        expect(caps[provider].configured).toBe(true);

        const started = await emailService.startOAuthFlow({
          provider,
          baseUrl: 'http://127.0.0.1:43110',
          preferredHandle: '@elena',
          openBrowser: false,
        });
        expect(started.intent).toBe('auth_and_mail');
        const authUrl = new URL(started.authUrl);
        const scopes = (authUrl.searchParams.get('scope') ?? '').split(/\s+/);
        expect(scopes).toContain('openid');
        expect(scopes).toContain('email');
        expect(scopes).toContain('profile');
        if (provider === 'google') {
          expect(scopes).toContain('https://mail.google.com/');
        } else {
          expect(scopes).toContain('https://outlook.office.com/IMAP.AccessAsUser.All');
        }

        const cb = await emailService.completeOAuthCallback({
          code: 'mock-oauth-code',
          state: started.state,
        });
        expect(cb.intent).toBe('auth_and_mail');
        expect(cb.account.connected).toBe(true);
        expect(cb.account.email).toBe(email);
        expect(cb.account.authMethod).toBe('oauth2');
        expect(cb.account.oauthProvider).toBe(provider);
        expect(cb.session?.authenticated).toBe(true);
        expect(cb.session?.activeUser?.handle).toBe('@elena');
        expect(cb.session?.activeUser?.displayName).toBe(displayName);
        expect(cb.session?.activeUser?.email).toBe(email);
        expect(cb.session?.activeUser?.emailVerified).toBe(true);
        expect(cb.session?.activeUser?.oauthProvider).toBe(provider);
        userId = cb.session!.activeUser!.userId;

        expect(
          events.some(
            (e) =>
              e.type === 'oauth_completed' &&
              e.provider === provider &&
              e.email === email &&
              e.intent === 'auth_and_mail' &&
              e.userId === userId &&
              e.handle === '@elena',
          ),
        ).toBe(true);
        expect(
          events.some(
            (e) =>
              e.type === 'auth_session_changed' &&
              e.authenticated === true &&
              e.userId === userId &&
              e.handle === '@elena',
          ),
        ).toBe(true);

        // Log Off, then re-login via OAuth with same email -> reuses same userId
        store1.logoutSession();
        expect(store1.getSessionState().authenticated).toBe(false);

        const reloginStart = await emailService.startOAuthFlow({
          provider,
          baseUrl: 'http://127.0.0.1:43110',
          intent: 'auth',
          openBrowser: false,
        });
        const reloginUrl = new URL(reloginStart.authUrl);
        expect(reloginUrl.searchParams.get('scope')).not.toContain('mail.google.com');
        expect(reloginUrl.searchParams.get('scope')).not.toContain('IMAP.AccessAsUser.All');

        const reloginCb = await emailService.completeOAuthCallback({
          code: 'mock-relogin-code',
          state: reloginStart.state,
        });
        expect(reloginCb.session?.authenticated).toBe(true);
        expect(reloginCb.session?.activeUser?.userId).toBe(userId);
        expect(reloginCb.session?.activeUser?.handle).toBe('@elena');
      } finally {
        store1.close();
      }

      // Survives restart
      const store2 = new DaemonStore(dir);
      try {
        expect(store2.getSessionState().activeUser?.userId).toBe(userId);
        expect(store2.getSelfIdentity().handle).toBe('@elena');
      } finally {
        store2.close();
      }
    });
  }

  it('respects mail-only and auth-only OAuth intents and maps handle conflicts cleanly', async () => {
    const dir = createTempDir();
    const deps = createMockMailDeps({ email: 'mailonly@example.com', name: 'Mail Only' });
    const store = new DaemonStore(dir);
    try {
      store.registerUserAccount({
        handle: '@existing',
        displayName: 'Existing User',
        email: 'existing@example.com',
        emailVerified: true,
      });

      const emailService = new EmailService({
        store,
        dataDir: dir,
        imapFactory: deps.imapFactory,
        smtpFactory: deps.smtpFactory,
        fetchFn: deps.fetchFn,
        config: loadConfig({ DKG_MINI_DATA_DIR: dir }),
      });

      // mail-only intent connects email_accounts without switching activeUser
      const mailStart = await emailService.startOAuthFlow({
        provider: 'google',
        baseUrl: 'http://127.0.0.1:43110',
        intent: 'mail',
        clientId: 'mock-client-id-123',
        openBrowser: false,
      });
      const mailCb = await emailService.completeOAuthCallback({
        code: 'code-mail-only',
        state: mailStart.state,
      });
      expect(mailCb.account.connected).toBe(true);
      expect(mailCb.account.email).toBe('mailonly@example.com');
      expect(mailCb.session).toBeUndefined();
      expect(store.getSessionState().activeUser?.handle).toBe('@existing');

      // auth-only intent with taken preferredHandle throws 409 MailError
      const conflictDeps = createMockMailDeps({ email: 'newperson@example.com', name: 'New Person' });
      const conflictService = new EmailService({
        store,
        dataDir: dir,
        imapFactory: conflictDeps.imapFactory,
        smtpFactory: conflictDeps.smtpFactory,
        fetchFn: conflictDeps.fetchFn,
        config: loadConfig({ DKG_MINI_DATA_DIR: dir }),
      });
      const conflictStart = await conflictService.startOAuthFlow({
        provider: 'google',
        baseUrl: 'http://127.0.0.1:43110',
        intent: 'auth',
        preferredHandle: '@existing',
        openBrowser: false,
      });
      await expect(
        conflictService.completeOAuthCallback({
          code: 'code-conflict',
          state: conflictStart.state,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HANDLE_TAKEN' } satisfies Partial<MailError>);

      const html = renderOAuthResultPage(true, 'Email connected to DKG Mini!');
      expect(html).toContain('Email connected to DKG Mini!');
      expect(html).toContain('#090b10');
    } finally {
      store.close();
    }
  });
});
