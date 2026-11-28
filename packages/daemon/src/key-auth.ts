import crypto from 'node:crypto';
import {
  encodeInviteCard,
  normalizeHandle,
  validateHandle,
  type ActorIdentity,
  type AuthSessionState,
  type DaemonWsEvent,
} from '@dkg-mini/shared';
import { z } from 'zod';
import type { DaemonStore } from './db.js';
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
}

export interface KeyLoginResult {
  verified: true;
  session: AuthSessionState;
  self: ActorIdentity;
  inviteCard: string;
  publicKey: string;
}

/**
 * #19: the 12-word phrase is the account's Ed25519 key. This build returns it once, in the
 * response to registration, and never stores or serves it. Builds before #19 stored it in
 * `keypair_enc:<actorId>`; such a copy stays on disk until the founder decides how legacy
 * phrases are removed, so the text must not claim it is gone.
 */
export const RECOVERY_PHRASE_NOT_SHOWN_MESSAGE =
  'This version of DKG Mini shows the recovery phrase only once, when the account is created, and does not show it again.';
export const RECOVERY_PHRASE_LEGACY_COPY_MESSAGE =
  'An older DKG Mini version saved a copy of this account\'s phrase on this device. The copy is still there, but this version does not show it.';

export interface RecoveryPhraseStatus {
  actorId: string | null;
  /** Always true in this build: the phrase is only in the registration response. */
  shownOnlyAtCreation: true;
  /** An older build left this account's phrase in the local database (never returned). */
  legacyCopyOnDevice: boolean;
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
});

const RemoteKeyLoginResponseSchema = z.object({
  verified: z.literal(true),
  account: RemoteKeyAccountSchema,
});

/** Generate a 12-word recovery phrase with 96 bits of uniform entropy. */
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

  private persistKeySession(
    account: z.infer<typeof RemoteKeyAccountSchema>,
    publicKeyHex: string,
  ): { session: AuthSessionState; self: ActorIdentity; inviteCard: string } {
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
    // Only the public key is kept; the phrase (= private key) never touches disk (#19).
    this.store.setSetting(
      `keypair_enc:${account.actorId}`,
      this.vault.encrypt(JSON.stringify({ publicKeyHex: resolvedPublicKey })),
    );
    const self = this.store.getSelfIdentity();
    this.emitSessionEvents(session, self);
    return {
      session,
      self,
      inviteCard: encodeInviteCard(self),
    };
  }

  /** Whether a pre-#19 copy of the active account's phrase is still on disk; never returns it. */
  public recoveryPhraseStatus(): RecoveryPhraseStatus {
    const actorId = this.store.getSessionState().activeUser?.actorId ?? this.store.getSelfIdentity().actorId ?? null;
    let legacyCopyOnDevice = false;
    const encrypted = actorId ? this.store.getSetting(`keypair_enc:${actorId}`) : undefined;
    if (encrypted) {
      try {
        const parsed = JSON.parse(this.vault.decrypt(encrypted)) as { recoveryPhrase?: unknown };
        legacyCopyOnDevice = typeof parsed.recoveryPhrase === 'string' && parsed.recoveryPhrase.trim().length > 0;
      } catch {
        legacyCopyOnDevice = false;
      }
    }
    return {
      actorId,
      shownOnlyAtCreation: true,
      legacyCopyOnDevice,
      message: legacyCopyOnDevice
        ? `${RECOVERY_PHRASE_NOT_SHOWN_MESSAGE} ${RECOVERY_PHRASE_LEGACY_COPY_MESSAGE}`
        : RECOVERY_PHRASE_NOT_SHOWN_MESSAGE,
    };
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

    const { session, self, inviteCard } = this.persistKeySession(regResult.account, publicKeyHex);

    return {
      registered: Boolean(regResult.registered),
      session,
      self,
      inviteCard,
      recoveryPhrase,
      publicKey: publicKeyHex,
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

    const { session, self, inviteCard } = this.persistKeySession(loginResult.account, publicKeyHex);

    return {
      verified: true,
      session,
      self,
      inviteCard,
      publicKey: publicKeyHex,
    };
  }
}
