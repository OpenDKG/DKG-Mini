// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import {
  normalizeHandle,
  validateHandle,
  type ActorIdentity,
  type AuthSessionState,
  type DaemonWsEvent,
} from '@dkg-mini/shared';
import { deriveSwmIdentityKeypairsFromSeed } from '@dkg-mini/shared/crypto';
import { z } from 'zod';
import { buildSignedInviteCard, verifyAndStoreRemoteAssertion } from './auth-assertion.js';
import { RECOVERY_BACKUP_PENDING_PREFIX, type DaemonStore } from './db.js';
import type { LocalSecretVault } from './vault.js';

export const WORDLIST_256: readonly string[] = [
  'able', 'acid', 'aged', 'also', 'alto', 'amid', 'arch', 'area', 'army', 'atom', 'aunt', 'auto', 'avid', 'away', 'axis', 'baby',
  'back', 'bake', 'ball', 'band', 'bank', 'bark', 'barn', 'base', 'bath', 'bead', 'beam', 'bean', 'bear', 'beat', 'bell', 'belt',
  'bend', 'best', 'beta', 'bike', 'bird', 'bite', 'blue', 'blur', 'boat', 'body', 'bold', 'bolt', 'bond', 'bone', 'book', 'boom',
  'boot', 'born', 'boss', 'bowl', 'boxy', 'cafe', 'cage', 'cake', 'call', 'calm', 'came', 'camp', 'cane', 'cape', 'card', 'care',
  'cart', 'case', 'cash', 'cast', 'cave', 'cell', 'cent', 'chat', 'chef', 'chin', 'chip', 'city', 'clam', 'clan', 'clap', 'claw',
  'clay', 'clip', 'club', 'clue', 'coal', 'coat', 'code', 'coil', 'coin', 'cold', 'colt', 'comb', 'cone', 'cook', 'cool', 'cope',
  'copy', 'cord', 'core', 'cork', 'corn', 'cost', 'cozy', 'crab', 'crew', 'crop', 'crow', 'cube', 'cuff', 'cult', 'curb', 'cure',
  'curl', 'cute', 'damp', 'dare', 'dark', 'dart', 'dash', 'data', 'date', 'dawn', 'days', 'deal', 'dean', 'dear', 'debt', 'deck',
  'deed', 'deep', 'deer', 'demo', 'dent', 'desk', 'dial', 'dice', 'diet', 'dime', 'dine', 'dirt', 'disc', 'dish', 'disk', 'dive',
  'dock', 'does', 'doll', 'dome', 'done', 'door', 'dose', 'dove', 'down', 'draw', 'drew', 'drop', 'drum', 'dual', 'duck', 'duel',
  'duet', 'duke', 'dull', 'dune', 'dusk', 'dust', 'duty', 'each', 'earl', 'earn', 'ease', 'east', 'easy', 'echo', 'edge', 'edit',
  'else', 'emit', 'epic', 'even', 'ever', 'evil', 'exam', 'exit', 'face', 'fact', 'fade', 'fail', 'fair', 'fake', 'fall', 'fame',
  'fang', 'fare', 'farm', 'fast', 'fate', 'fawn', 'fear', 'feat', 'feed', 'feel', 'feet', 'fell', 'felt', 'fern', 'fest', 'file',
  'fill', 'film', 'find', 'fine', 'fire', 'firm', 'fish', 'fist', 'five', 'flag', 'flap', 'flat', 'flaw', 'fled', 'flew', 'flex',
  'flip', 'flow', 'foam', 'foil', 'fold', 'folk', 'fond', 'font', 'food', 'fool', 'foot', 'ford', 'fore', 'fork', 'form', 'fort',
  'foul', 'four', 'fowl', 'free', 'frog', 'from', 'fuel', 'full', 'fume', 'fund', 'fuse', 'fuzz', 'gain', 'gale', 'game', 'gate',
];

const WORDLIST_SET = new Set<string>(WORDLIST_256);
const PBKDF2_SALT = 'opendkg-ed25519-v1';
const PBKDF2_ITERATIONS = 100_000;
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export const KeyRegisterSchema = z.object({
  handle: z.string().trim().min(1).max(64),
  displayName: z.string().trim().min(1).max(64).optional(),
  email: z.string().trim().email().or(z.literal('')).optional(),
});
export type KeyRegisterInput = z.infer<typeof KeyRegisterSchema>;

export const KeyLoginSchema = z.object({
  recoveryPhrase: z.string().trim().min(1),
});
export type KeyLoginInput = z.infer<typeof KeyLoginSchema>;

export interface KeyRegisterResult {
  registered: boolean;
  session: AuthSessionState;
  self: ActorIdentity;
  inviteCard: string;
  recoveryPhrase: string;
  publicKey: string;
  /** Mandatory backup step (#219): re-enter these words to confirm the backup. */
  backupChallenge: RecoveryBackupChallenge;
}

export interface KeyLoginResult {
  verified: true;
  session: AuthSessionState;
  self: ActorIdentity;
  inviteCard: string;
  publicKey: string;
}

/**
 * #19 / #219: the 12-word phrase is the account's Ed25519 key. It is shown once, as a mandatory
 * backup step: account creation returns it with a confirmation challenge (re-enter three of
 * its words) and the account stays "backup pending" until the user passes it. The daemon
 * never stores a new phrase. Builds before #19 stored it in `keypair_enc:<actorId>`; such an
 * account gets the same one-time backup step (the desktop app may read the stored copy once
 * for it) and the stored phrase is erased when the user confirms (scrub migration).
 */
export const RECOVERY_PHRASE_NOT_SHOWN_MESSAGE =
  'DKG Mini shows the recovery phrase only once, when the account is created, and does not store it.';
export const RECOVERY_PHRASE_LEGACY_COPY_MESSAGE =
  "An older DKG Mini version saved this account's recovery phrase in its local database. Back it up now so DKG Mini can remove that copy.";
export const RECOVERY_BACKUP_PENDING_MESSAGE =
  'The backup of this recovery phrase was not confirmed. Confirm it by entering the 12 words you wrote down.';
const RECOVERY_CLEANUP_PENDING_MESSAGE =
  'The backup was verified, but local database cleanup is still pending. Retry confirmation or restart DKG Mini.';
const BACKUP_CHALLENGE_WORDS = 3;

export interface RecoveryBackupChallenge {
  /** 1-based positions of the words the user must re-enter. */
  indices: number[];
}

export interface RecoveryPhraseStatus {
  actorId: string | null;
  /** Always true: the phrase is returned only at creation (or once from a legacy copy). */
  shownOnlyAtCreation: true;
  /** An older build left this account's phrase in the local database (never returned here). */
  legacyCopyOnDevice: boolean;
  /** The one-time backup has not been confirmed yet (new account or legacy copy). */
  backupPending: boolean;
  /** Word positions to confirm, while this daemon still knows the words; else null. */
  challenge: RecoveryBackupChallenge | null;
  message: string;
}

/**
 * Register signature text (auth worker #208 / #45). v2 covers every field sent:
 * `opendkg-auth:v2:register:` + JSON.stringify({challengeId, nonce, publicKey, handle,
 * displayName, email}) in that key order, with `null` for a field that is not sent.
 */
export function registerSignatureMessage(
  version: 1 | 2,
  f: { challengeId: string; nonce: string; publicKey: string; handle: string; displayName: string | null; email: string | null },
): string {
  if (version === 1) return `opendkg-auth:v1:register:${f.challengeId}:${f.nonce}:${f.handle}:${f.publicKey}`;
  return `opendkg-auth:v2:register:${JSON.stringify({
    challengeId: f.challengeId,
    nonce: f.nonce,
    publicKey: f.publicKey,
    handle: f.handle,
    displayName: f.displayName,
    email: f.email,
  })}`;
}

export class KeyAuthError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'KeyAuthError';
    this.status = status;
    this.code = code;
  }
}

const RemoteChallengeResponseSchema = z.object({
  challengeId: z.string().min(1),
  nonce: z.string().min(1),
  expiresAt: z.string().optional(),
});

const RemoteKeyAccountSchema = z.object({
  actorId: z.string().min(1),
  handle: z.string().min(3),
  displayName: z.string().min(1),
  publicKey: z.string().min(64).optional(),
  email: z.string().email().nullable().optional(),
  verified: z.boolean().optional(),
  createdAt: z.string().optional(),
  lastLoginAt: z.string().optional(),
});

const RemoteKeyRegisterResponseSchema = z.object({
  registered: z.boolean().default(true),
  account: RemoteKeyAccountSchema,
  loginAssertion: z.string().min(32).max(2048).optional(),
});

const RemoteKeyLoginResponseSchema = z.object({
  verified: z.literal(true),
  account: RemoteKeyAccountSchema,
  loginAssertion: z.string().min(32).max(2048).optional(),
});

/** Generate a 12-word recovery phrase with 96 bits of uniform entropy. */
function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function generateRecoveryPhrase(): string {
  const bytes = crypto.randomBytes(12);
  const words: string[] = [];
  for (let i = 0; i < 12; i++) {
    words.push(WORDLIST_256[bytes[i]!]!);
  }
  return words.join(' ');
}

/** Normalize whitespace/casing and validate a 12-word recovery phrase. */
export function normalizeRecoveryPhrase(phrase: string): string {
  const words = phrase.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length < 12) {
    throw new KeyAuthError(
      400,
      'Recovery phrase must contain 12 words',
      'INVALID_RECOVERY_PHRASE',
    );
  }
  if (words.length !== 12) {
    throw new KeyAuthError(
      400,
      'Recovery phrase must contain exactly 12 words',
      'INVALID_RECOVERY_PHRASE',
    );
  }
  for (const word of words) {
    if (!WORDLIST_SET.has(word)) {
      throw new KeyAuthError(
        400,
        `Recovery phrase contains invalid word: ${word}`,
        'INVALID_RECOVERY_PHRASE',
      );
    }
  }
  return words.join(' ');
}

/** Deterministically derive an Ed25519 keypair from a normalized 12-word phrase. */
export function deriveEd25519KeypairFromPhrase(phrase: string): {
  normalizedPhrase: string;
  privateKey: crypto.KeyObject;
  publicKeyHex: string;
} {
  const normalizedPhrase = normalizeRecoveryPhrase(phrase);
  const seed = crypto.pbkdf2Sync(normalizedPhrase, PBKDF2_SALT, PBKDF2_ITERATIONS, 32, 'sha256');
  const pkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = crypto.createPrivateKey({
    key: pkcs8Der,
    format: 'der',
    type: 'pkcs8',
  });
  const spkiDer = crypto.createPublicKey(privateKey).export({
    format: 'der',
    type: 'spki',
  });
  const publicKeyHex = spkiDer.subarray(spkiDer.length - 32).toString('hex').toLowerCase();
  return { normalizedPhrase, privateKey, publicKeyHex };
}

/**
 * Deterministically derive the SWM v2 signing and encryption keypairs from a normalized
 * 12-word recovery phrase. Restoring the same phrase on a new device must reproduce the
 * exact same SWM identity so peer key pinning and sealed team-key grants keep working.
 */
export function deriveSwmKeysFromPhrase(phrase: string) {
  const normalizedPhrase = normalizeRecoveryPhrase(phrase);
  const seed = crypto.pbkdf2Sync(normalizedPhrase, PBKDF2_SALT, PBKDF2_ITERATIONS, 32, 'sha256');
  return deriveSwmIdentityKeypairsFromSeed(seed);
}

/** Sign a UTF-8 message with an Ed25519 private key and return a 128-char hex signature. */
export function signEd25519Hex(privateKey: crypto.KeyObject, message: string): string {
  return crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex');
}

async function readErrorPayload(
  res: Response,
): Promise<{ message: string; code?: string }> {
  const rawText = await res.text().catch(() => '');
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as { error?: unknown; message?: unknown; code?: unknown };
      const msg =
        typeof parsed.error === 'string' && parsed.error.trim()
          ? parsed.error.trim()
          : typeof parsed.message === 'string' && parsed.message.trim()
            ? parsed.message.trim()
            : rawText.trim();
      const code =
        typeof parsed.code === 'string' && parsed.code.trim() ? parsed.code.trim() : undefined;
      return { message: msg, ...(code ? { code } : {}) };
    } catch {
      return { message: rawText.trim() };
    }
  }
  return { message: `OpenDKG Auth service returned HTTP ${res.status}` };
}

export interface KeyAuthServiceOptions {
  store: DaemonStore;
  vault: LocalSecretVault;
  authServiceUrl: string;
  fetchFn?: typeof fetch;
  broadcast?: (event: DaemonWsEvent) => void;
}

export class KeyAuthService {
  private readonly store: DaemonStore;
  private readonly vault: LocalSecretVault;
  private readonly authServiceUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly broadcast?: (event: DaemonWsEvent) => void;

  constructor(options: KeyAuthServiceOptions) {
    this.store = options.store;
    this.vault = options.vault;
    this.authServiceUrl = options.authServiceUrl.trim().replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
    this.broadcast = options.broadcast;
  }

  private emitSessionEvents(session: AuthSessionState, self: ActorIdentity): void {
    this.broadcast?.({ type: 'identity_updated', self });
    this.broadcast?.({
      type: 'auth_session_changed',
      authenticated: session.authenticated,
      ...(session.activeUser
        ? { userId: session.activeUser.userId, handle: session.activeUser.handle }
        : {}),
    });
  }

  private async postAuthJson<T>(
    endpoint: string,
    payload: Record<string, unknown>,
    schema: z.ZodType<T>,
  ): Promise<T> {
    if (!this.authServiceUrl) {
      throw new KeyAuthError(
        503,
        'OpenDKG Auth service URL is not configured',
        'AUTH_SERVICE_UNCONFIGURED',
      );
    }

    let res: Response;
    try {
      res = await this.fetchFn(`${this.authServiceUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new KeyAuthError(
        502,
        `Failed to reach OpenDKG Auth service (${this.authServiceUrl}): ${detail}`,
        'AUTH_SERVICE_UNREACHABLE',
      );
    }

    if (!res.ok) {
      const errInfo = await readErrorPayload(res);
      throw new KeyAuthError(res.status, errInfo.message, errInfo.code);
    }

    const raw = await res.json().catch(() => null);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new KeyAuthError(
        502,
        `OpenDKG Auth service returned an invalid payload from ${endpoint}`,
        'INVALID_AUTH_RESPONSE',
      );
    }
    return parsed.data;
  }

  private async verifyAndPersistKeySession(
    account: z.infer<typeof RemoteKeyAccountSchema>,
    publicKeyHex: string,
    loginAssertion?: string,
    swmKeys?: ReturnType<typeof deriveSwmKeysFromPhrase>,
  ): Promise<{ session: AuthSessionState; self: ActorIdentity; inviteCard: string }> {
    if (account.publicKey && account.publicKey.toLowerCase() !== publicKeyHex.toLowerCase()) {
      throw new KeyAuthError(
        502,
        'Auth service returned a mismatched account public key',
        'AUTH_KEY_MISMATCH',
      );
    }

    const assertionCheck = await verifyAndStoreRemoteAssertion({
      store: this.store,
      authServiceUrl: this.authServiceUrl,
      fetchFn: this.fetchFn,
      loginAssertion,
      expectedActorId: account.actorId,
      expectedHandle: account.handle,
      expectedPublicKeyHex: publicKeyHex,
    });
    if (!assertionCheck.ok) {
      throw new KeyAuthError(502, assertionCheck.message, assertionCheck.code);
    }

    const resolvedPublicKey = (account.publicKey ?? publicKeyHex).toLowerCase();
    const resolvedEmail =
      typeof account.email === 'string' && account.email ? account.email : undefined;
    const session = this.store.syncVerifiedRemoteAccount({
      actorId: account.actorId,
      handle: account.handle,
      displayName: account.displayName,
      ...(resolvedEmail ? { email: resolvedEmail } : {}),
      publicKey: resolvedPublicKey,
      authMethod: 'ed25519',
      verified: account.verified ?? true,
      createdAt: account.createdAt,
      lastLoginAt: account.lastLoginAt,
    });
    if (swmKeys) {
      this.store.seedActorSwmKeys(account.actorId, swmKeys, { overwrite: true });
    }
    // Keep a legacy copy until the user verifies their backup, even on a fresh login.
    if (!this.legacyPhrase(account.actorId)) {
      this.store.setSetting(
        `keypair_enc:${account.actorId}`,
        this.vault.encrypt(JSON.stringify({ publicKeyHex: resolvedPublicKey })),
      );
    }
    const self = this.store.getSelfIdentity();
    this.emitSessionEvents(session, self);
    return {
      session,
      self,
      inviteCard: buildSignedInviteCard(this.store, self, { loginAssertion }),
    };
  }

  /**
   * In-memory backup challenges: actorId -> the positions and SHA-256 of the words to
   * re-enter. Only three words, only in memory, only until confirmed or restart.
   */
  private readonly backupChallenges = new Map<string, { indices: number[]; wordHashes: string[]; salt: string }>();

  private activeActorId(): string | null {
    return this.store.getSessionState().activeUser?.actorId ?? this.store.getSelfIdentity().actorId ?? null;
  }

  private readKeypairRecord(actorId: string): { recoveryPhrase?: string; publicKeyHex?: string } | null {
    const encrypted = this.store.getSetting(`keypair_enc:${actorId}`);
    if (!encrypted) return null;
    try {
      return JSON.parse(this.vault.decrypt(encrypted)) as { recoveryPhrase?: string; publicKeyHex?: string };
    } catch {
      return null;
    }
  }

  private legacyPhrase(actorId: string | null): string | null {
    if (!actorId) return null;
    const p = this.readKeypairRecord(actorId)?.recoveryPhrase;
    return typeof p === 'string' && p.trim() ? p.trim() : null;
  }

  private newChallenge(actorId: string, phrase: string): RecoveryBackupChallenge {
    const words = phrase.trim().toLowerCase().split(/\s+/);
    const picks = new Set<number>();
    while (picks.size < BACKUP_CHALLENGE_WORDS) picks.add(crypto.randomInt(0, words.length));
    const indices = [...picks].sort((a, b) => a - b);
    const salt = crypto.randomBytes(16).toString('hex');
    const wordHashes = indices.map((i) => sha256(`${salt}:${words[i]}`));
    this.backupChallenges.set(actorId, { indices: indices.map((i) => i + 1), wordHashes, salt });
    return { indices: indices.map((i) => i + 1) };
  }

  /** Backup state of the active account; never returns a phrase. */
  public recoveryPhraseStatus(): RecoveryPhraseStatus {
    const actorId = this.activeActorId();
    const legacyCopyOnDevice = this.legacyPhrase(actorId) !== null;
    const pendingFlag = actorId ? this.store.getSetting(`${RECOVERY_BACKUP_PENDING_PREFIX}${actorId}`) === '1' : false;
    const cleanupPending = actorId ? this.store.hasPendingRecoveryCleanup(actorId) : false;
    const backupPending = legacyCopyOnDevice || pendingFlag || cleanupPending;
    const challenge = actorId ? this.backupChallenges.get(actorId) : undefined;
    return {
      actorId,
      shownOnlyAtCreation: true,
      legacyCopyOnDevice,
      backupPending,
      challenge: challenge ? { indices: challenge.indices } : null,
      message: legacyCopyOnDevice
        ? RECOVERY_PHRASE_LEGACY_COPY_MESSAGE
        : cleanupPending
          ? RECOVERY_CLEANUP_PENDING_MESSAGE
          : backupPending
            ? RECOVERY_BACKUP_PENDING_MESSAGE
            : RECOVERY_PHRASE_NOT_SHOWN_MESSAGE,
    };
  }

  /**
   * Scrub migration, step 1 (desktop app only): the one time a phrase stored by an older build
   * is read, so the user can back it up. Erased by confirmRecoveryBackup().
   */
  public revealLegacyPhraseForBackup(): { actorId: string; recoveryPhrase: string; challenge: RecoveryBackupChallenge } {
    const actorId = this.activeActorId();
    const phrase = this.legacyPhrase(actorId);
    if (!actorId || !phrase) {
      throw new KeyAuthError(410, RECOVERY_PHRASE_NOT_SHOWN_MESSAGE, 'RECOVERY_PHRASE_NOT_SHOWN');
    }
    return { actorId, recoveryPhrase: phrase, challenge: this.newChallenge(actorId, phrase) };
  }

  /**
   * Confirm the backup with the challenge words, or with the full phrase (checked against the
   * account's public key). Clears the pending state and erases a legacy stored phrase.
   */
  public confirmRecoveryBackup(input: { words?: Record<string, string>; recoveryPhrase?: string }): {
    confirmed: true;
    legacyCopyErased: boolean;
  } {
    const actorId = this.activeActorId();
    if (!actorId) throw new KeyAuthError(404, 'No account to confirm', 'NO_ACCOUNT');
    const record = this.readKeypairRecord(actorId);
    const legacy = this.legacyPhrase(actorId);
    let ok = false;
    if (input.recoveryPhrase) {
      const { publicKeyHex } = deriveEd25519KeypairFromPhrase(input.recoveryPhrase);
      const expected = (record?.publicKeyHex ?? this.store.getSessionState().activeUser?.publicKey ?? '').toLowerCase();
      ok = Boolean(expected) && publicKeyHex.toLowerCase() === expected;
    } else if (input.words) {
      const challenge = this.backupChallenges.get(actorId);
      if (challenge) {
        ok = challenge.indices.every((pos, k) => {
          const given = (input.words?.[String(pos)] ?? '').trim().toLowerCase();
          return Boolean(given) && timingSafeEqualHex(sha256(`${challenge.salt}:${given}`), challenge.wordHashes[k]!);
        });
      }
    }
    if (!ok) {
      throw new KeyAuthError(400, 'Those words do not match the recovery phrase', 'BACKUP_WORDS_MISMATCH');
    }
    const publicKeyHex = record?.publicKeyHex;
    try {
      const replacement = legacy ? (publicKeyHex ? this.vault.encrypt(JSON.stringify({ publicKeyHex })) : null) : undefined;
      const legacyCopyErased = this.store.confirmRecoveryBackup(actorId, replacement);
      this.backupChallenges.delete(actorId);
      return { confirmed: true, legacyCopyErased };
    } catch {
      throw new KeyAuthError(503, 'Could not finish local recovery backup cleanup. Retry confirmation.', 'RECOVERY_CLEANUP_INCOMPLETE');
    }
  }

  public async registerAccount(input: {
    handle: string;
    displayName?: string;
    email?: string;
  }): Promise<KeyRegisterResult> {
    const rawHandle = input.handle?.trim() ?? '';
    if (!rawHandle) {
      throw new KeyAuthError(400, 'Handle is required', 'INVALID_HANDLE');
    }
    const normalizedHandle = normalizeHandle(rawHandle, 'human');
    const handleCheck = validateHandle(normalizedHandle, 'human');
    if (!handleCheck.valid) {
      throw new KeyAuthError(400, handleCheck.reason ?? 'Invalid human handle', 'INVALID_HANDLE');
    }

    const rawEmail = input.email?.trim();
    let normalizedEmail: string | undefined;
    if (rawEmail) {
      const emailCheck = z.string().email().safeParse(rawEmail.toLowerCase());
      if (!emailCheck.success) {
        throw new KeyAuthError(400, 'Invalid email address', 'INVALID_EMAIL');
      }
      normalizedEmail = emailCheck.data;
    }

    const displayName = input.displayName?.trim() || undefined;
    const recoveryPhrase = generateRecoveryPhrase();
    const { privateKey, publicKeyHex } = deriveEd25519KeypairFromPhrase(recoveryPhrase);

    const body = {
      publicKey: publicKeyHex,
      handle: normalizedHandle,
      ...(displayName ? { displayName } : {}),
      ...(normalizedEmail ? { email: normalizedEmail } : {}),
    };
    const registerWith = async (version: 1 | 2) => {
      const challenge = await this.postAuthJson(
        '/v1/key/challenge',
        { purpose: 'register', publicKey: publicKeyHex },
        RemoteChallengeResponseSchema,
      );
      const message = registerSignatureMessage(version, {
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        publicKey: publicKeyHex,
        handle: normalizedHandle,
        displayName: displayName ?? null,
        email: normalizedEmail ?? null,
      });
      return this.postAuthJson(
        '/v1/key/register',
        {
          challengeId: challenge.challengeId,
          ...body,
          signature: signEd25519Hex(privateKey, message),
          ...(version === 2 ? { signatureVersion: 2 } : {}),
        },
        RemoteKeyRegisterResponseSchema,
      );
    };

    // #45: sign v2 (covers displayName and email). An auth service without #208 ignores the
    // version marker and checks v1, so it answers INVALID_SIGNATURE; then sign v1 on a fresh
    // challenge. Drop the fallback once every deployed service accepts v2.
    let regResult: Awaited<ReturnType<typeof registerWith>>;
    try {
      regResult = await registerWith(2);
    } catch (err) {
      if (!(err instanceof KeyAuthError) || err.code !== 'INVALID_SIGNATURE') throw err;
      regResult = await registerWith(1);
    }

    const { session, self, inviteCard } = await this.verifyAndPersistKeySession(
      regResult.account,
      publicKeyHex,
      regResult.loginAssertion,
      deriveSwmKeysFromPhrase(recoveryPhrase),
    );

    // Mandatory one-time backup (#219): pending until the user re-enters the challenge words.
    this.store.setSetting(`${RECOVERY_BACKUP_PENDING_PREFIX}${regResult.account.actorId}`, '1');
    const backupChallenge = this.newChallenge(regResult.account.actorId, recoveryPhrase);

    return {
      registered: Boolean(regResult.registered),
      session,
      self,
      inviteCard,
      recoveryPhrase,
      publicKey: publicKeyHex,
      backupChallenge,
    };
  }

  public async loginWithRecoveryPhrase(input: {
    recoveryPhrase: string;
  }): Promise<KeyLoginResult> {
    const { privateKey, publicKeyHex } = deriveEd25519KeypairFromPhrase(input.recoveryPhrase);

    const challenge = await this.postAuthJson(
      '/v1/key/challenge',
      { purpose: 'login', publicKey: publicKeyHex },
      RemoteChallengeResponseSchema,
    );

    const message = `opendkg-auth:v1:login:${challenge.challengeId}:${challenge.nonce}:${publicKeyHex}`;
    const signature = signEd25519Hex(privateKey, message);

    const loginResult = await this.postAuthJson(
      '/v1/key/login',
      {
        challengeId: challenge.challengeId,
        publicKey: publicKeyHex,
        signature,
      },
      RemoteKeyLoginResponseSchema,
    );

    const { session, self, inviteCard } = await this.verifyAndPersistKeySession(
      loginResult.account,
      publicKeyHex,
      loginResult.loginAssertion,
      deriveSwmKeysFromPhrase(input.recoveryPhrase),
    );

    return {
      verified: true,
      session,
      self,
      inviteCard,
      publicKey: publicKeyHex,
    };
  }
}
