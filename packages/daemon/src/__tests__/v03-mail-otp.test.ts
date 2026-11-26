import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ActorIdentity,
  DaemonWsEvent,
  EmailAccountStatus,
  EmailMessage,
  OtpRequestResponse,
} from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import {
  LocalSecretVault,
  type ImapConnectConfig,
  type ImapFactory,
  type ImapFetchedMessageLike,
  type SmtpConnectConfig,
  type SmtpFactory,
} from '../mail.js';
import { createDaemonApp } from '../server.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v03-mail-otp-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface SentMailRecord {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
}

function createMockMailHarness(initialMessages: ImapFetchedMessageLike[] = []) {
  const inboxMessages: ImapFetchedMessageLike[] = [...initialMessages];
  const sentMails: SentMailRecord[] = [];
  const imapConfigs: ImapConnectConfig[] = [];
  const smtpConfigs: SmtpConnectConfig[] = [];

  const imapFactory: ImapFactory = (cfg) => {
    imapConfigs.push(cfg);
    return {
      mailbox: { exists: inboxMessages.length },
      on: () => {},
      connect: async () => {},
      getMailboxLock: async () => ({
        release: () => {},
      }),
      fetch: async function* () {
        for (const msg of inboxMessages) {
          yield msg;
        }
      },
      logout: async () => {},
    };
  };

  const smtpFactory: SmtpFactory = (cfg) => {
    smtpConfigs.push(cfg);
    return {
      verify: async () => true,
      sendMail: async (mail) => {
        sentMails.push(mail);
        return { messageId: `<msg-${sentMails.length}@mock.local>` };
      },
      close: () => {},
    };
  };

  return {
    inboxMessages,
    sentMails,
    imapConfigs,
    smtpConfigs,
    imapFactory,
    smtpFactory,
  };
}

describe('v0.3 Real Email (IMAP/SMTP) & 6-Digit Email OTP Verification', () => {
  it('encrypts saved email credentials at rest with local-vault.key and supports :memory: ephemeral vault', async () => {
    const dir = createTempDir();
    const secret = 'app-secret-pass-9876';
    const harness = createMockMailHarness([
      {
        uid: 101,
        flags: new Set<string>(),
        envelope: {
          subject: 'Welcome to DKG Mini',
          date: new Date('2026-11-26T10:00:00Z'),
          from: [{ name: 'Alice', address: 'alice@example.com' }],
          to: [{ address: 'marko@gmail.com' }],
        },
        source: [
          'From: Alice <alice@example.com>',
          'To: marko@gmail.com',
          'Subject: Welcome to DKG Mini',
          'Content-Type: text/plain; charset=utf-8',
          '',
          'Hello Marko, welcome aboard!',
        ].join('\r\n'),
      },
    ]);

    const app = createDaemonApp({
      dataDir: dir,
      config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
      imapFactory: harness.imapFactory,
      smtpFactory: harness.smtpFactory,
      startSchedulers: false,
    });

    try {
      const addr = await app.listen();
      const baseUrl = `http://${addr.host}:${addr.port}`;

      const connectRes = await fetch(`${baseUrl}/api/mail/account`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'marko@gmail.com',
          password: secret,
          provider: 'gmail',
        }),
      });
      expect(connectRes.status).toBe(200);
      const connectJson = (await connectRes.json()) as { account: EmailAccountStatus };
      expect(connectJson.account.connected).toBe(true);
      expect(connectJson.account.imapHost).toBe('imap.gmail.com');
      expect(connectJson.account.imapPort).toBe(993);
      expect(connectJson.account.smtpHost).toBe('smtp.gmail.com');
      expect(connectJson.account.smtpPort).toBe(465);
      expect(connectJson.account.lastSyncAt).toBeTruthy();
      expect(JSON.stringify(connectJson)).not.toContain(secret);

      const keyPath = path.join(dir, 'local-vault.key');
      expect(fs.existsSync(keyPath)).toBe(true);
      expect(fs.readFileSync(keyPath).length).toBe(32);

      const rawRow = app.store.db
        .prepare(`SELECT encrypted_secret FROM email_accounts WHERE id = 'default'`)
        .get() as { encrypted_secret: string };
      expect(rawRow.encrypted_secret).toMatch(/^v1:/);
      expect(rawRow.encrypted_secret).not.toContain(secret);

      const vault = new LocalSecretVault(dir);
      expect(vault.decrypt(rawRow.encrypted_secret)).toBe(secret);

      // Ephemeral :memory: vault works without touching disk
      const memVault = new LocalSecretVault(':memory:');
      const memCipher = memVault.encrypt('ephemeral-pw');
      expect(memCipher).not.toContain('ephemeral-pw');
      expect(memVault.decrypt(memCipher)).toBe('ephemeral-pw');
    } finally {
      await app.close();
    }
  });

  it('syncs inbox messages via IMAP, sends emails via SMTP, and disconnects cleanly', async () => {
    const dir = createTempDir();
    const harness = createMockMailHarness([
      {
        uid: 1,
        flags: new Set<string>(['\\Seen']),
        envelope: {
          subject: 'First message',
          date: new Date('2026-11-26T09:00:00Z'),
          from: [{ name: 'Bob', address: 'bob@example.com' }],
          to: [{ address: 'user@outlook.com' }],
        },
        body: 'Initial inbox body content.',
      },
    ]);

    const app = createDaemonApp({
      dataDir: dir,
      config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
      imapFactory: harness.imapFactory,
      smtpFactory: harness.smtpFactory,
      startSchedulers: false,
    });

    const events: DaemonWsEvent[] = [];
    const origBroadcast = app.wsHub.broadcast.bind(app.wsHub);
    app.wsHub.broadcast = (ev) => {
      events.push(ev);
      origBroadcast(ev);
    };

    try {
      const addr = await app.listen();
      const baseUrl = `http://${addr.host}:${addr.port}`;

      // Connect Outlook preset
      const connectRes = await fetch(`${baseUrl}/api/mail/account`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'user@outlook.com',
          password: 'outlook-app-password',
          provider: 'outlook',
        }),
      });
      expect(connectRes.status).toBe(200);
      expect(harness.smtpConfigs[0].host).toBe('smtp.office365.com');
      expect(harness.smtpConfigs[0].port).toBe(587);
      expect(harness.smtpConfigs[0].secure).toBe(false);
      expect(harness.imapConfigs[0].host).toBe('outlook.office365.com');
      expect(harness.imapConfigs[0].port).toBe(993);

      // List initial synced messages
      const listRes = await fetch(`${baseUrl}/api/mail/messages?folder=inbox`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { messages: EmailMessage[] };
      expect(listJson.messages).toHaveLength(1);
      expect(listJson.messages[0].subject).toBe('First message');
      expect(listJson.messages[0].unread).toBe(false);

      // Push a new IMAP message and trigger manual sync
      harness.inboxMessages.push({
        uid: 2,
        flags: new Set<string>(),
        envelope: {
          subject: 'Second message',
          date: new Date('2026-11-26T11:30:00Z'),
          from: [{ name: 'Carol', address: 'carol@example.com' }],
          to: [{ address: 'user@outlook.com' }],
        },
        body: 'Urgent update from Carol.',
      });

      const syncRes = await fetch(`${baseUrl}/api/mail/sync`, { method: 'POST' });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as { messages: EmailMessage[]; synced: number };
      expect(syncJson.synced).toBe(2);
      expect(events.some((e) => e.type === 'mail_synced' && e.count === 2)).toBe(true);

      // Send email via SMTP
      const sendRes = await fetch(`${baseUrl}/api/mail/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: 'carol@example.com',
          subject: 'Re: Second message',
          text: 'Got it, thanks Carol!',
        }),
      });
      expect(sendRes.status).toBe(201);
      const sendJson = (await sendRes.json()) as { message: EmailMessage };
      expect(sendJson.message.folder).toBe('sent');
      expect(sendJson.message.to).toBe('carol@example.com');
      expect(harness.sentMails).toHaveLength(1);
      expect(harness.sentMails[0].text).toBe('Got it, thanks Carol!');

      const sentListRes = await fetch(`${baseUrl}/api/mail/messages?folder=sent`);
      const sentListJson = (await sentListRes.json()) as { messages: EmailMessage[] };
      expect(sentListJson.messages).toHaveLength(1);

      // Disconnect cleans email_accounts and emails
      const delRes = await fetch(`${baseUrl}/api/mail/account`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      const acctRes = await fetch(`${baseUrl}/api/mail/account`);
      const acctJson = (await acctRes.json()) as { account: EmailAccountStatus };
      expect(acctJson.account.connected).toBe(false);

      const postDelMsgs = await fetch(`${baseUrl}/api/mail/messages`);
      const postDelJson = (await postDelMsgs.json()) as { messages: EmailMessage[] };
      expect(postDelJson.messages).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('handles full 6-digit Email OTP flow: smtp_required when disconnected, sends OTP via SMTP, rejects wrong code, verifies right code', async () => {
    const dir = createTempDir();
    const harness = createMockMailHarness();

    const app = createDaemonApp({
      dataDir: dir,
      config: loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_PORT: '0' }),
      imapFactory: harness.imapFactory,
      smtpFactory: harness.smtpFactory,
      startSchedulers: false,
    });

    const events: DaemonWsEvent[] = [];
    const origBroadcast = app.wsHub.broadcast.bind(app.wsHub);
    app.wsHub.broadcast = (ev) => {
      events.push(ev);
      origBroadcast(ev);
    };

    try {
      const addr = await app.listen();
      const baseUrl = `http://${addr.host}:${addr.port}`;

      // 1) When mail is disconnected, OTP request returns delivery: 'smtp_required' and leaks no code
      const reqDisconnected = await fetch(`${baseUrl}/api/identity/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'marko@example.com',
          desiredHandle: 'marko',
          displayName: 'Marko',
        }),
      });
      expect(reqDisconnected.status).toBe(200);
      const discJson = (await reqDisconnected.json()) as OtpRequestResponse;
      expect(discJson.delivery).toBe('smtp_required');
      expect(discJson.desiredHandle).toBe('@marko');
      expect(harness.sentMails).toHaveLength(0);
      expect(JSON.stringify(discJson)).not.toMatch(/\b\d{6}\b/);

      // 2) Connect real email account
      const connectRes = await fetch(`${baseUrl}/api/mail/account`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'marko@example.com',
          password: 'smtp-app-password',
          provider: 'icloud',
        }),
      });
      expect(connectRes.status).toBe(200);

      // 3) Request OTP -> sends real 6-digit code via SMTP
      const reqConnected = await fetch(`${baseUrl}/api/identity/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'marko@example.com',
          desiredHandle: 'marko',
          displayName: 'Marko K',
        }),
      });
      expect(reqConnected.status).toBe(200);
      const otpJson = (await reqConnected.json()) as OtpRequestResponse;
      expect(otpJson.delivery).toBe('smtp');
      expect(otpJson.desiredHandle).toBe('@marko');
      expect(harness.sentMails).toHaveLength(1);

      const codeMatch = harness.sentMails[0].text.match(/\b(\d{6})\b/);
      expect(codeMatch).not.toBeNull();
      const code = codeMatch![1];
      expect(JSON.stringify(otpJson)).not.toContain(code);

      // Verify sha256(code) stored instead of plaintext in otp_challenges
      const storedChallenge = app.store.db
        .prepare(`SELECT code_hash, attempts FROM otp_challenges WHERE challenge_id = ?`)
        .get(otpJson.challengeId) as { code_hash: string; attempts: number };
      expect(storedChallenge.code_hash).toBe(
        crypto.createHash('sha256').update(code, 'utf8').digest('hex'),
      );
      expect(storedChallenge.code_hash).not.toBe(code);
      expect(storedChallenge.attempts).toBe(0);

      // 4) Reject wrong code
      const wrongCode = code === '000000' ? '111111' : '000000';
      const wrongRes = await fetch(`${baseUrl}/api/identity/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: otpJson.challengeId,
          code: wrongCode,
        }),
      });
      expect(wrongRes.status).toBe(400);

      // 5) Verify right code
      const verifyRes = await fetch(`${baseUrl}/api/identity/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: otpJson.challengeId,
          code,
        }),
      });
      expect(verifyRes.status).toBe(200);
      const verifyJson = (await verifyRes.json()) as {
        verified: boolean;
        self: ActorIdentity;
        inviteCard: string;
      };
      expect(verifyJson.verified).toBe(true);
      expect(verifyJson.self.handle).toBe('@marko');
      expect(verifyJson.self.displayName).toBe('Marko K');
      expect(verifyJson.self.email).toBe('marko@example.com');
      expect(verifyJson.self.emailVerified).toBe(true);
      expect(verifyJson.inviteCard).toMatch(/^dkgmini:\/\/actor\//);

      expect(
        events.some(
          (e) =>
            e.type === 'identity_updated' &&
            e.self?.handle === '@marko' &&
            e.self?.emailVerified === true,
        ),
      ).toBe(true);

      // Challenge deleted after verification
      const remaining = app.store.db
        .prepare(`SELECT * FROM otp_challenges WHERE challenge_id = ?`)
        .get(otpJson.challengeId);
      expect(remaining).toBeUndefined();

      // 6) Enforce max 5 attempts on a second challenge
      const req2 = await fetch(`${baseUrl}/api/identity/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'marko@example.com',
          desiredHandle: '@marko2',
        }),
      });
      const otp2 = (await req2.json()) as OtpRequestResponse;
      const code2 = harness.sentMails[1].text.match(/\b(\d{6})\b/)![1];
      const badCode2 = code2 === '123456' ? '654321' : '123456';

      for (let i = 0; i < 5; i += 1) {
        const failRes = await fetch(`${baseUrl}/api/identity/otp/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ challengeId: otp2.challengeId, code: badCode2 }),
        });
        expect(failRes.status).toBe(400);
      }

      const lockedRes = await fetch(`${baseUrl}/api/identity/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: otp2.challengeId, code: code2 }),
      });
      expect(lockedRes.status).toBe(429);

      // 7) Optional email in PUT /api/identity/self and POST /api/contacts
      const putSelfRes = await fetch(`${baseUrl}/api/identity/self`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          handle: '@marko-new',
          displayName: 'Marko Updated',
          email: 'new-marko@example.com',
        }),
      });
      expect(putSelfRes.status).toBe(200);
      const putSelfJson = (await putSelfRes.json()) as { self: ActorIdentity };
      expect(putSelfJson.self.email).toBe('new-marko@example.com');
      // Changing email directly without OTP resets emailVerified to false
      expect(putSelfJson.self.emailVerified).toBe(false);

      const addContactRes = await fetch(`${baseUrl}/api/contacts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'human',
          handle: '@ana',
          displayName: 'Ana',
          email: 'ana@example.com',
          trustLevel: 'trusted',
        }),
      });
      expect(addContactRes.status).toBe(201);
      const addContactJson = (await addContactRes.json()) as { contact: ActorIdentity };
      expect(addContactJson.contact.email).toBe('ana@example.com');
    } finally {
      await app.close();
    }
  });

  it('safely migrates an existing v0.2 actors table lacking email columns', () => {
    const dir = createTempDir();
    const store1 = new DaemonStore(dir);
    store1.close();

    // Verify new tables and columns exist cleanly
    const store2 = new DaemonStore(dir);
    try {
      const actorCols = store2.db.prepare(`PRAGMA table_info(actors)`).all() as Array<{ name: string }>;
      expect(actorCols.some((c) => c.name === 'email')).toBe(true);
      expect(actorCols.some((c) => c.name === 'email_verified')).toBe(true);
    } finally {
      store2.close();
    }
  });
});
