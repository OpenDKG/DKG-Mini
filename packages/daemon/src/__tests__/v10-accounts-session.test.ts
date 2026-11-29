// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthSessionStateSchema,
  DaemonWsEventSchema,
  DkgWikiStatusSchema,
  HarnessesReportSchema,
  MODE_THEMES,
  OtpRequestResponseSchema,
  RegisteredUserAccountSchema,
  UpdateStatusSchema,
  type DaemonWsEvent,
} from '@dkg-mini/shared';
import { AccountConflictError, DaemonStore } from '../db.js';
import { OtpError, OtpService } from '../otp.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v10-accounts-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v1.0/v1.1 shared protocol schemas', () => {
  it('validates RegisteredUserAccount, AuthSessionState, OtpRequestResponse, Harnesses, UpdateStatus, WikiStatus, MODE_THEMES.message, and WS events', () => {
    expect(MODE_THEMES.message.label).toBe('DKG Chat');
    expect(MODE_THEMES.message.shortLabel).toBe('Chat');
    expect(MODE_THEMES.message.eyebrow).toBe('ENCRYPTED SWM CHAT');

    const account = RegisteredUserAccountSchema.parse({
      userId: 'user_abc123',
      actorId: 'dkgm_u_0123456789abcdef',
      handle: '@alice',
      displayName: 'Alice',
      email: 'alice@example.com',
      emailVerified: true,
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
      OtpRequestResponseSchema.parse({
        challengeId: 'ch_123',
        email: 'alice@example.com',
        desiredHandle: '@alice',
        mode: 'register',
        expiresAt: '2026-11-27T10:10:00.000Z',
        delivery: 'opendkg_auth',
        message: '6-digit code sent',
        authServiceUrl: 'https://auth.opendkg.org',
      }).delivery,
    ).toBe('opendkg_auth');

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

    const authChangedEvent = DaemonWsEventSchema.parse({
      type: 'auth_session_changed',
      authenticated: false,
    });
    expect(authChangedEvent.type).toBe('auth_session_changed');
    expect(authChangedEvent.type === 'auth_session_changed' && authChangedEvent.authenticated).toBe(false);
  });
});

describe('v1.0 persistent user accounts, Log Off, Switch User, syncVerifiedRemoteAccount, and restart survival', () => {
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
      expect(store1.listContacts()).toHaveLength(0);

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

      const sBob = store1.registerUserAccount({
        handle: '@bob',
        displayName: 'Bob Builder',
        email: 'bob@example.com',
      });
      expect(sBob.activeUser?.handle).toBe('@bob');
      expect(sBob.savedAccounts).toHaveLength(3);

      expect(() => store1.updateSelfIdentity({ handle: '@alice' })).toThrow(AccountConflictError);
      expect(() => store1.updateSelfIdentity({ email: 'alice@example.com' })).toThrow(
        AccountConflictError,
      );

      const switched = store1.switchUserAccount(aliceUserId);
      expect(switched.activeUser?.handle).toBe('@alice');
      expect(store1.getSelfIdentity().handle).toBe('@alice');
      expect(store1.findRegisteredUserByEmail('ALICE@example.com')?.userId).toBe(aliceUserId);
      expect(store1.findRegisteredUserByHandle('alice')?.userId).toBe(aliceUserId);
    } finally {
      store1.close();
    }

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

  it('supports Log Off staying logged out across restart, local_dev OTP fallback, and syncVerifiedRemoteAccount', async () => {
    const dir = createTempDir();
    const events: DaemonWsEvent[] = [];

    const store1 = new DaemonStore(dir);
    const bobEmail = 'bob@example.com';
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

    const store2 = new DaemonStore(dir);
    try {
      const afterRestart = store2.getSessionState();
      expect(afterRestart.authenticated).toBe(false);
      expect(afterRestart.activeUser).toBeUndefined();

      const otpService = new OtpService({
        store: store2,
        authServiceUrl: '',
        broadcast: (ev) => events.push(ev),
      });

      const req = await otpService.requestOtp({ email: bobEmail });
      expect(req.delivery).toBe('local_dev');
      expect(req.mode).toBe('login');
      expect(req.desiredHandle).toBe('@bob');
      expect(req.devCode).toMatch(/^\d{6}$/);

      await expect(
        otpService.verifyOtp({ challengeId: req.challengeId, code: '000000' }),
      ).rejects.toBeInstanceOf(OtpError);

      const verified = await otpService.verifyOtp({
        challengeId: req.challengeId,
        code: req.devCode!,
      });
      expect(verified.verified).toBe(true);
      expect(verified.isNewAccount).toBe(false);
      expect(verified.session.authenticated).toBe(true);
      expect(verified.session.activeUser?.handle).toBe('@bob');
      expect(verified.self.handle).toBe('@bob');
      expect(
        events.some(
          (e) => e.type === 'auth_session_changed' && e.authenticated === true && e.handle === '@bob',
        ),
      ).toBe(true);

      // syncVerifiedRemoteAccount persists permanent remote dkgm_u_ ID atomically
      const synced = store2.syncVerifiedRemoteAccount({
        actorId: 'dkgm_u_remote1122334455',
        handle: '@carol',
        displayName: 'Carol Remote',
        email: 'carol@example.com',
      });
      expect(synced.authenticated).toBe(true);
      expect(synced.activeUser?.actorId).toBe('dkgm_u_remote1122334455');
      expect(synced.activeUser?.handle).toBe('@carol');
      expect(synced.activeUser?.emailVerified).toBe(true);
      expect(store2.getSelfIdentity().actorId).toBe('dkgm_u_remote1122334455');
    } finally {
      store2.close();
    }
  });
});
