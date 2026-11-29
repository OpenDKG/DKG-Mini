// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActorIdentity, AuthSessionState, DaemonWsEvent } from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import {
  KeyAuthError,
  WORDLIST_256,
  deriveEd25519KeypairFromPhrase,
  deriveSwmKeysFromPhrase,
  generateRecoveryPhrase,
  normalizeRecoveryPhrase,
  signEd25519Hex,
} from '../key-auth.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';
import { LocalSecretVault } from '../vault.js';

const tempDirs: string[] = [];
const activeApps: DaemonApp[] = [];

function createTempDir(prefix = 'dkg-mini-v12-key-'): string {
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

interface MockKeyAccount {
  actorId: string;
  handle: string;
  displayName: string;
  publicKey: string;
  email?: string;
  verified: boolean;
  createdAt: string;
  lastLoginAt: string;
}

interface MockKeyChallenge {
  challengeId: string;
  nonce: string;
  purpose: 'register' | 'login';
  publicKey?: string;
}

function verifyEd25519Hex(publicKeyHex: string, message: string, signatureHex: string): boolean {
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const spkiDer = Buffer.concat([spkiPrefix, Buffer.from(publicKeyHex, 'hex')]);
  const key = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  return crypto.verify(
    null,
    Buffer.from(message, 'utf8'),
    key,
    Buffer.from(signatureHex, 'hex'),
  );
}

// --- Wave 2: deterministic SWM v2 identity keys + X25519 team-key grants -----------------
// SubjectPublicKeyInfo header for a raw 32-byte X25519 public key (RFC 8410).
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const TEAM_KEY_GRANT_INFO = Buffer.from('dkg-mini-swm-team-key-grant-v1', 'utf8');

interface SealedTeamKeyGrant {
  /** Ephemeral X25519 public key of the sender (raw 32 bytes). */
  ephemeralPublicKey: Buffer;
  iv: Buffer;
  /** AES-256-GCM ciphertext with the 16-byte auth tag appended. */
  ciphertext: Buffer;
}

function x25519PublicKeyFromBase64Url(publicKeyB64: string): crypto.KeyObject {
  const raw = Buffer.from(publicKeyB64, 'base64url');
  if (raw.length !== 32) {
    throw new Error(`Expected a 32-byte X25519 public key, got ${raw.length} bytes`);
  }
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

function teamKeyGrantWrapKey(sharedSecret: Buffer): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, Buffer.alloc(0), TEAM_KEY_GRANT_INFO, 32),
  );
}

/** Seal a 32-byte team key to a recipient's SWM X25519 encryption public key (base64url). */
function sealTeamKeyToIdentity(
  teamKey: Uint8Array,
  recipientEncPublicKeyB64: string,
): SealedTeamKeyGrant {
  const recipientPublicKey = x25519PublicKeyFromBase64Url(recipientEncPublicKeyB64);
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const spki = ephemeral.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const sharedSecret = crypto.diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: recipientPublicKey,
  });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', teamKeyGrantWrapKey(sharedSecret), iv);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(teamKey)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return { ephemeralPublicKey: spki.subarray(spki.length - 32), iv, ciphertext };
}

/** Unseal a team-key grant with the recipient's PKCS#8 X25519 private key (base64). */
function unsealTeamKeyFromIdentity(
  grant: SealedTeamKeyGrant,
  recipientPrivateKeyPkcs8B64: string,
): Buffer {
  const privateKey = crypto.createPrivateKey({
    key: Buffer.from(recipientPrivateKeyPkcs8B64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const ephemeralPublicKey = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, grant.ephemeralPublicKey]),
    format: 'der',
    type: 'spki',
  });
  const sharedSecret = crypto.diffieHellman({ privateKey, publicKey: ephemeralPublicKey });
  const decipher = crypto.createDecipheriv('aes-256-gcm', teamKeyGrantWrapKey(sharedSecret), grant.iv);
  decipher.setAuthTag(grant.ciphertext.subarray(grant.ciphertext.length - 16));
  return Buffer.concat([
    decipher.update(grant.ciphertext.subarray(0, grant.ciphertext.length - 16)),
    decipher.final(),
  ]);
}

function createMockKeyAuthServer() {
  const accountsByPubKey = new Map<string, MockKeyAccount>();
  const accountsByHandle = new Map<string, MockKeyAccount>();
  const challenges = new Map<string, MockKeyChallenge>();
  let seq = 0;

  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.pathname === '/v1/key/challenge' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        purpose?: 'register' | 'login';
        publicKey?: string;
      };
      seq += 1;
      const challengeId = `kch_${seq}_${crypto.randomBytes(6).toString('hex')}`;
      const nonce = crypto.randomBytes(32).toString('hex');
      challenges.set(challengeId, {
        challengeId,
        nonce,
        purpose: body.purpose ?? 'register',
        publicKey: body.publicKey?.toLowerCase(),
      });
      return new Response(
        JSON.stringify({
          challengeId,
          nonce,
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.pathname === '/v1/key/register' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        challengeId: string;
        publicKey: string;
        handle: string;
        displayName?: string;
        email?: string;
        signature: string;
      };
      const ch = challenges.get(body.challengeId);
      challenges.delete(body.challengeId);
      if (!ch || ch.purpose !== 'register') {
        return new Response(
          JSON.stringify({ error: 'Invalid or expired challenge', code: 'INVALID_CHALLENGE' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const publicKey = body.publicKey.trim().toLowerCase();
      const handle = body.handle.trim().toLowerCase();
      const expectedMessage = `opendkg-auth:v1:register:${body.challengeId}:${ch.nonce}:${handle}:${publicKey}`;
      if (!verifyEd25519Hex(publicKey, expectedMessage, body.signature)) {
        return new Response(
          JSON.stringify({ error: 'Invalid Ed25519 signature', code: 'INVALID_SIGNATURE' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const existingByKey = accountsByPubKey.get(publicKey);
      if (existingByKey) {
        existingByKey.lastLoginAt = new Date().toISOString();
        return new Response(
          JSON.stringify({ registered: false, account: existingByKey }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (accountsByHandle.has(handle)) {
        return new Response(
          JSON.stringify({
            error: 'Handle is already registered to another account',
            code: 'HANDLE_TAKEN',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const now = new Date().toISOString();
      const actorId = `dkgm_u_${crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16)}`;
      const account: MockKeyAccount = {
        actorId,
        handle,
        displayName: body.displayName?.trim() || handle.slice(1),
        publicKey,
        ...(body.email ? { email: body.email.trim().toLowerCase() } : {}),
        verified: true,
        createdAt: now,
        lastLoginAt: now,
      };
      accountsByPubKey.set(publicKey, account);
      accountsByHandle.set(handle, account);

      return new Response(
        JSON.stringify({ registered: true, account }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.pathname === '/v1/key/login' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        challengeId: string;
        publicKey: string;
        signature: string;
      };
      const ch = challenges.get(body.challengeId);
      challenges.delete(body.challengeId);
      if (!ch || ch.purpose !== 'login') {
        return new Response(
          JSON.stringify({ error: 'Invalid or expired challenge', code: 'INVALID_CHALLENGE' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const publicKey = body.publicKey.trim().toLowerCase();
      const expectedMessage = `opendkg-auth:v1:login:${body.challengeId}:${ch.nonce}:${publicKey}`;
      if (!verifyEd25519Hex(publicKey, expectedMessage, body.signature)) {
        return new Response(
          JSON.stringify({ error: 'Invalid Ed25519 signature', code: 'INVALID_SIGNATURE' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const account = accountsByPubKey.get(publicKey);
      if (!account) {
        return new Response(
          JSON.stringify({ error: 'Account not found for recovery key', code: 'ACCOUNT_NOT_FOUND' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        );
      }

      account.lastLoginAt = new Date().toISOString();
      return new Response(
        JSON.stringify({ verified: true, account }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  };

  return { fetchFn, accountsByPubKey, accountsByHandle };
}

describe('v1.2 Ed25519 12-word recovery phrase auth', () => {
  it('has 256 unique lowercase words, deterministic keypair derivation, and strict phrase validation', () => {
    expect(WORDLIST_256).toHaveLength(256);
    expect(new Set(WORDLIST_256).size).toBe(256);
    for (const word of WORDLIST_256) {
      expect(word).toMatch(/^[a-z]+$/);
    }

    const phrase = generateRecoveryPhrase();
    const words = phrase.split(' ');
    expect(words).toHaveLength(12);
    for (const word of words) {
      expect(WORDLIST_256).toContain(word);
    }

    const messy = `  ${words.slice(0, 6).join('   ').toUpperCase()}\n\t${words.slice(6).join('  ')}  `;
    expect(normalizeRecoveryPhrase(messy)).toBe(phrase);

    const kp1 = deriveEd25519KeypairFromPhrase(phrase);
    const kp2 = deriveEd25519KeypairFromPhrase(messy);
    expect(kp1.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(kp2.publicKeyHex).toBe(kp1.publicKeyHex);

    const sig = signEd25519Hex(kp1.privateKey, 'opendkg-test-message');
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyEd25519Hex(kp1.publicKeyHex, 'opendkg-test-message', sig)).toBe(true);

    expect(() => normalizeRecoveryPhrase(words.slice(0, 11).join(' '))).toThrow(KeyAuthError);
    expect(() =>
      normalizeRecoveryPhrase(`${words.slice(0, 11).join(' ')} notinwordlist`),
    ).toThrow(KeyAuthError);
    try {
      normalizeRecoveryPhrase('able acid aged');
    } catch (err) {
      expect(err).toBeInstanceOf(KeyAuthError);
      expect((err as KeyAuthError).status).toBe(400);
    }
  });

  it('migrates legacy registered_users SQLite schema and handles optional email in syncVerifiedRemoteAccount', () => {
    const dir = createTempDir('dkg-mini-v12-migrate-');
    const dbPath = path.join(dir, 'dkg-mini.sqlite');
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE registered_users (
        user_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL UNIQUE,
        handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL,
        email TEXT UNIQUE COLLATE NOCASE,
        email_verified INTEGER NOT NULL DEFAULT 0,
        oauth_provider TEXT,
        created_at TEXT NOT NULL,
        last_login_at TEXT NOT NULL
      );
    `);
    legacyDb.close();

    const store = new DaemonStore(dir);
    try {
      const cols = store.db.prepare(`PRAGMA table_info(registered_users)`).all() as Array<{
        name: string;
      }>;
      expect(cols.some((c) => c.name === 'public_key')).toBe(true);
      expect(cols.some((c) => c.name === 'auth_method')).toBe(true);

      const sessionNoEmail = store.syncVerifiedRemoteAccount({
        actorId: 'dkgm_u_keynoemail1234',
        handle: '@nokeymail',
        displayName: 'Key User',
        publicKey: 'ab'.repeat(32),
        authMethod: 'ed25519',
        verified: true,
      });
      expect(sessionNoEmail.activeUser?.email).toBeUndefined();
      expect(sessionNoEmail.activeUser?.emailVerified).toBe(false);
      expect(sessionNoEmail.activeUser?.authMethod).toBe('ed25519');
      expect(sessionNoEmail.activeUser?.publicKey).toBe('ab'.repeat(32));
      expect(store.getSelfIdentity().emailVerified).toBe(false);
    } finally {
      store.close();
    }
  });

  it('registers with 12-word phrase, enforces 409 duplicate handle, logs out, restores permanent ID on a fresh DB, and never stores or serves the phrase (#19)', async () => {
    const dir1 = createTempDir('dkg-mini-v12-db1-');
    const dir2 = createTempDir('dkg-mini-v12-db2-');
    const mockAuth = createMockKeyAuthServer();

    const app1 = createDaemonApp({
      dataDir: dir1,
      config: loadConfig({
        DKG_MINI_DATA_DIR: dir1,
        DAEMON_PORT: '0',
        DKG_AUTH_SERVICE_URL: 'https://auth.opendkg.org',
      }),
      fetchFn: mockAuth.fetchFn,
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

    // 1. Register permanent Ed25519 identity without email
    const regRes = await fetch(`${base1}/api/auth/key/register`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        handle: 'alice',
        displayName: 'Alice Key',
      }),
    });
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as {
      registered: boolean;
      session: AuthSessionState;
      self: ActorIdentity;
      inviteCard: string;
      recoveryPhrase: string;
      publicKey: string;
    };

    expect(regJson.registered).toBe(true);
    expect(regJson.recoveryPhrase.split(' ')).toHaveLength(12);
    expect(regJson.publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(regJson.self.actorId).toMatch(/^dkgm_u_[a-f0-9]{16}$/);
    expect(regJson.self.handle).toBe('@alice');
    expect(regJson.self.displayName).toBe('Alice Key');
    expect(regJson.self.email).toBeUndefined();
    expect(regJson.self.emailVerified).toBe(false);
    expect(regJson.session.authenticated).toBe(true);
    expect(regJson.session.activeUser?.actorId).toBe(regJson.self.actorId);
    expect(regJson.session.activeUser?.publicKey).toBe(regJson.publicKey);
    expect(regJson.session.activeUser?.authMethod).toBe('ed25519');
    expect(regJson.inviteCard).toMatch(/^dkgmini:\/\/actor\//);

    const permanentActorId = regJson.self.actorId;
    const selfDb1 = app1.store.getSelfIdentity();
    // Wave 2: the SWM v2 signing/encryption identity keys are derived from the 12 words
    // (not a random CSPRNG), so they exist as soon as the account is created on DB #1.
    expect(selfDb1.swmPublicKey).toBeTruthy();
    expect(selfDb1.swmEncPublicKey).toBeTruthy();
    const savedEncrypted = app1.store.getSetting(`keypair_enc:${permanentActorId}`);
    expect(savedEncrypted).toMatch(/^v1:/);
    expect(savedEncrypted).not.toContain(regJson.recoveryPhrase);

    expect(
      events.some(
        (e) =>
          e.type === 'identity_updated' &&
          e.self?.actorId === permanentActorId &&
          e.self?.handle === '@alice',
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === 'auth_session_changed' &&
          e.authenticated === true &&
          e.handle === '@alice',
      ),
    ).toBe(true);

    // 2. The phrase was returned once above; it is neither stored nor served again (#19)
    expect(JSON.parse(new LocalSecretVault(dir1).decrypt(savedEncrypted!))).toEqual({
      publicKeyHex: regJson.publicKey,
    });
    const phraseRes = await fetch(`${base1}/api/auth/key/recovery-phrase`);
    expect(phraseRes.status).toBe(410);
    expect(await phraseRes.text()).not.toContain(regJson.recoveryPhrase);

    // 3. Duplicate handle fails with 409 HANDLE_TAKEN
    const dupRes = await fetch(`${base1}/api/auth/key/register`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        handle: '@ALICE',
        displayName: 'Impostor',
      }),
    });
    expect(dupRes.status).toBe(409);
    const dupJson = (await dupRes.json()) as { error: string; code?: string };
    expect(dupJson.code).toBe('HANDLE_TAKEN');

    // 4. Logout works; the phrase route stays gone (#19)
    const logoutRes = await fetch(`${base1}/api/auth/logout`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    });
    expect(logoutRes.status).toBe(200);
    const afterLogoutPhrase = await fetch(`${base1}/api/auth/key/recovery-phrase`);
    expect(afterLogoutPhrase.status).toBe(410);

    // 5. Fresh DaemonStore on new directory logs in with the exact same 12 words
    const app2 = createDaemonApp({
      dataDir: dir2,
      config: loadConfig({
        DKG_MINI_DATA_DIR: dir2,
        DAEMON_PORT: '0',
        DKG_AUTH_SERVICE_URL: 'https://auth.opendkg.org',
      }),
      fetchFn: mockAuth.fetchFn,
      startSchedulers: false,
    });
    activeApps.push(app2);

    const addr2 = await app2.listen();
    const base2 = `http://${addr2.host}:${addr2.port}`;

    // Invalid short phrase returns 400
    const badPhraseRes = await fetch(`${base2}/api/auth/key/login`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ recoveryPhrase: 'able acid aged' }),
    });
    expect(badPhraseRes.status).toBe(400);

    // Login with exact same 12 words (mixed whitespace & uppercase)
    const messyPhrase = `  ${regJson.recoveryPhrase.toUpperCase().replace(/ /g, '   ')}  `;
    const loginRes = await fetch(`${base2}/api/auth/key/login`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ recoveryPhrase: messyPhrase }),
    });
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as {
      verified: true;
      session: AuthSessionState;
      self: ActorIdentity;
      inviteCard: string;
      publicKey: string;
    };

    expect(loginJson.verified).toBe(true);
    expect(loginJson.publicKey).toBe(regJson.publicKey);
    expect(loginJson.self.actorId).toBe(permanentActorId);
    expect(loginJson.self.handle).toBe('@alice');
    expect(loginJson.session.authenticated).toBe(true);
    expect(loginJson.session.activeUser?.actorId).toBe(permanentActorId);
    expect(loginJson.session.activeUser?.authMethod).toBe('ed25519');
    expect(loginJson.session.activeUser?.publicKey).toBe(regJson.publicKey);

    // Logging in with the phrase does not store it either (#19)
    const saved2 = app2.store.getSetting(`keypair_enc:${permanentActorId}`);
    expect(JSON.parse(new LocalSecretVault(dir2).decrypt(saved2!))).toEqual({
      publicKeyHex: regJson.publicKey,
    });
    const phraseRes2 = await fetch(`${base2}/api/auth/key/recovery-phrase`);
    expect(phraseRes2.status).toBe(410);

    // 6. Wave 2: the same 12 words restore identical SWM v2 identity keys on a fresh
    //    DaemonStore + KeyAuthService (app2) — required for peer key pinning and grants.
    const selfDb2 = app2.store.getSelfIdentity();
    expect(selfDb2.actorId).toBe(permanentActorId);
    expect(selfDb1.swmPublicKey).toMatch(/^[A-Za-z0-9_-]{43}=?$/);
    expect(selfDb1.swmEncPublicKey).toMatch(/^[A-Za-z0-9_-]{43}=?$/);
    expect(selfDb2.swmPublicKey).toBe(selfDb1.swmPublicKey);
    expect(selfDb2.swmEncPublicKey).toBe(selfDb1.swmEncPublicKey);
    expect(Buffer.from(selfDb1.swmPublicKey!, 'base64url')).toHaveLength(32);
    expect(Buffer.from(selfDb1.swmEncPublicKey!, 'base64url')).toHaveLength(32);

    // The persisted keys are exactly the ones the recovery phrase derives (no random keys).
    const keysFromPhrase = deriveSwmKeysFromPhrase(regJson.recoveryPhrase);
    expect(keysFromPhrase.signing.publicKeyB64).toBe(selfDb1.swmPublicKey);
    expect(keysFromPhrase.encryption.publicKeyB64).toBe(selfDb1.swmEncPublicKey);
    // Normalization is irrelevant: the messy/uppercase variant restores the same keys.
    const messyKeysFromPhrase = deriveSwmKeysFromPhrase(messyPhrase);
    expect(messyKeysFromPhrase.signing.publicKeyB64).toBe(selfDb1.swmPublicKey);
    expect(messyKeysFromPhrase.encryption.publicKeyB64).toBe(selfDb1.swmEncPublicKey);

    // 7. Cross-device X25519 team-key grant: seal a team key to DB #1's SWM encryption
    //    public key, then unseal it on DB #2 with the material the 12 words restored.
    const teamKey = crypto.randomBytes(32);
    const sealedGrant = sealTeamKeyToIdentity(teamKey, selfDb1.swmEncPublicKey!);
    const db2Encryption = messyKeysFromPhrase.encryption;
    expect(
      unsealTeamKeyFromIdentity(sealedGrant, db2Encryption.privateKeyPkcs8B64).equals(teamKey),
    ).toBe(true);
    // DB #1 unseals the very same grant with its own phrase-derived private key.
    expect(
      unsealTeamKeyFromIdentity(sealedGrant, keysFromPhrase.encryption.privateKeyPkcs8B64).equals(
        teamKey,
      ),
    ).toBe(true);
  });
});
