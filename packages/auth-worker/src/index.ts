// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * OpenDKG Zero-Telemetry Auth Worker (`auth.opendkg.org`)
 *
 * Lightweight Cloudflare Worker providing 6-digit email OTP verification,
 * permanent `dkgm_u_...` actor IDs + unique `@handle` binding in D1, and
 * multi-provider email delivery (SMTP2GO, Resend, Cloudflare Email Service).
 *
 * Zero runtime npm dependencies: uses only Web Standard APIs + D1/Email interfaces.
 */

export interface D1Meta {
  changes?: number;
  last_row_id?: number;
  duration?: number;
}

export interface D1RunResult {
  success: boolean;
  meta?: D1Meta;
}

export interface D1AllResult<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: D1Meta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1AllResult<T>>;
  run(): Promise<D1RunResult>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
}

export interface EmailSendMessage {
  to: string;
  from: { email: string; name?: string } | string;
  subject: string;
  text?: string;
  html?: string;
}

export interface CloudflareEmailBinding {
  send(message: EmailSendMessage): Promise<unknown>;
}

export interface AuthWorkerEnv {
  DB: D1Database;
  EMAIL?: CloudflareEmailBinding;
  SMTP2GO_API_KEY?: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  CF_MAIL_FROM?: string;
  DEV_RETURN_OTP?: string;
  /**
   * Secret (`wrangler secret put AUTH_PEPPER`), at least 32 characters. Keys the hashes of
   * rate-limit identifiers. Required unless the request resolves to `local_dev`.
   */
  AUTH_PEPPER?: string;
  /** Optional 64-char hex Ed25519 seed used to sign short-lived loginAssertion tokens (#40). */
  AUTH_ASSERTION_SEED?: string;
  /** Maximum real verification emails per 24 hours, across all users. */
  MAIL_DAILY_CAP?: string;
}

export type MailProvider = 'smtp2go' | 'resend' | 'cloudflare' | 'local_dev' | 'unconfigured';

export interface HandleCheckResult {
  valid: boolean;
  available: boolean;
  normalizedHandle: string;
  reason?: string;
}

export interface AccountRecord {
  actorId: string;
  handle: string;
  displayName: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
  lastLoginAt: string;
}

export interface KeyAccountRecord {
  actorId: string;
  handle: string;
  displayName: string;
  publicKey: string;
  /** The key holder proved possession of the key. It says nothing about any email. */
  verified: boolean;
  createdAt: string;
  lastLoginAt: string;
}

interface AccountRow {
  email_normalized: string;
  email: string;
  actor_id: string;
  handle: string;
  display_name: string;
  email_verified: number;
  created_at: string;
  last_login_at: string;
}

interface KeyAccountRow {
  public_key: string;
  actor_id: string;
  handle: string;
  display_name: string;
  created_at: string;
  last_login_at: string;
}

interface AuthChallengeRow {
  challenge_id: string;
  nonce: string;
  purpose: string;
  public_key: string | null;
  expires_at: string;
  created_at: string;
}

interface OtpChallengeRow {
  challenge_id: string;
  email_normalized: string;
  email: string;
  desired_handle: string | null;
  display_name: string | null;
  code_hash: string;
  attempts: number;
  expires_at: string;
  created_at: string;
}

class HttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const SERVICE_NAME = 'opendkg-auth';
const SERVICE_VERSION = '1.2.0';
const PRODUCTION_HOSTNAME = 'auth.opendkg.org';
const DEFAULT_MAIL_FROM = 'DKG Mini <noreply@opendkg.org>';
const DEFAULT_CF_MAIL_FROM = 'noreply@auth.opendkg.org';
const HANDLE_REGEX = /^@[a-z0-9][a-z0-9._-]{1,31}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HEX_REGEX = /^[0-9a-f]+$/i;
// Address-list, display-name and quoting syntax, plus control and invisible format characters.
// A mail provider may read these as a different recipient than the string we rate-limit.
const EMAIL_FORBIDDEN_CHARS = /[<>",;:()[\]\\\p{C}]/u;
// Dot-separated non-empty labels of letters, digits and hyphens (including non-ASCII letters).
const EMAIL_DOMAIN_REGEX = /^[\p{L}\p{M}\p{N}-]+(\.[\p{L}\p{M}\p{N}-]+)+$/u;
const DOTLESS_MAILBOX_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const OTP_TTL_MS = 10 * 60 * 1000;
const KEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_EMAIL_REQUESTS_PER_WINDOW = 5;
const MAX_IP_REQUESTS_PER_WINDOW = 15;
const MAX_KEY_CHALLENGE_IP_REQUESTS_PER_WINDOW = 30;
const MAX_KEY_REGISTRATIONS_PER_IP_PER_DAY = 10;
// Compared with `.`, `_` and `-` removed. Existing accounts keep any of these they hold.
const RESERVED_HANDLES = new Set(
  (
    'abuse admin administrator agent agents all anonymous api auth billing blackbox channel contact ' +
    'dkg dkgmini everyone help helpdesk here hostmaster info legal login mail mailer mod moderator ' +
    'neuroweb noreply null official owner postmaster privacy root security staff status superuser ' +
    'support sysadmin system team trac undefined verified verify webmaster www'
  ).split(' ')
);
// Project and partner names are reserved wherever they appear in a handle.
const RESERVED_BRANDS = ['opendkg', 'origintrail', 'tracelabs', 'umanitek'];
const MAX_OTP_ATTEMPTS = 5;
// Across all codes of one address: past this, verification is locked until the window ends.
const MAX_OTP_GUESSES_PER_EMAIL = 10;
const OTP_GUESS_WINDOW_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_PEPPER_LENGTH = 32;
// Only for `local_dev`, which is refused on the production host. Not a secret.
const LOCAL_DEV_PEPPER = 'opendkg-local-dev-pepper-not-for-production';
const DEFAULT_MAIL_DAILY_CAP = 1000;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function errorResponse(status: number, error: string, code?: string): Response {
  return jsonResponse(code ? { error, code } : { error }, status);
}

function isProductionHost(hostname: string): boolean {
  return hostname.toLowerCase().replace(/\.+$/, '') === PRODUCTION_HOSTNAME;
}

/** `hostname` is the request host; the `local_dev` mode is never available on production. */
export function resolveMailProvider(env: AuthWorkerEnv, hostname = ''): MailProvider {
  if (env.SMTP2GO_API_KEY?.trim()) return 'smtp2go';
  if (env.RESEND_API_KEY?.trim()) return 'resend';
  if (env.EMAIL && typeof env.EMAIL.send === 'function') return 'cloudflare';
  if (env.DEV_RETURN_OTP === '1' && !isProductionHost(hostname)) return 'local_dev';
  return 'unconfigured';
}

function normalizeHandle(raw: string): { valid: boolean; normalizedHandle: string; reason?: string } {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return { valid: false, normalizedHandle: '', reason: 'Handle is required' };
  }
  const normalized = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
  if (!HANDLE_REGEX.test(normalized)) {
    return {
      valid: false,
      normalizedHandle: normalized,
      reason: 'Handle must start with @ followed by 2-32 lowercase characters (a-z, 0-9, ., _, -)',
    };
  }
  return { valid: true, normalizedHandle: normalized };
}

function isReservedHandle(normalizedHandle: string): boolean {
  const compact = normalizedHandle.replace(/[@._-]/g, '');
  return RESERVED_HANDLES.has(compact) || RESERVED_BRANDS.some((brand) => compact.includes(brand));
}

function handleReservedError(): HttpError {
  return new HttpError(409, 'Handle is reserved', 'HANDLE_RESERVED');
}

function normalizeAndValidateEmail(raw: unknown): { valid: boolean; email: string; emailNormalized: string } {
  if (typeof raw !== 'string') {
    return { valid: false, email: '', emailNormalized: '' };
  }
  const email = raw.trim();
  const emailNormalized = email.toLowerCase();
  if (
    !email ||
    email.length > 254 ||
    !EMAIL_REGEX.test(emailNormalized) ||
    EMAIL_FORBIDDEN_CHARS.test(email) ||
    !EMAIL_DOMAIN_REGEX.test(emailNormalized.slice(emailNormalized.indexOf('@') + 1))
  ) {
    return { valid: false, email, emailNormalized };
  }
  return { valid: true, email, emailNormalized };
}

/**
 * The mailbox an address most likely reaches, used only as a rate-limit key (never as
 * account identity): `+tag` removed, Gmail dots removed, domain in its IDNA form.
 */
function mailboxRateLimitKey(emailNormalized: string): string {
  const at = emailNormalized.indexOf('@');
  let local = emailNormalized.slice(0, at).normalize('NFKC').toLowerCase();
  let domain = emailNormalized.slice(at + 1);
  try {
    domain = new URL(`http://${domain}`).hostname.replace(/\.+$/, '');
  } catch {
    // Not a resolvable host name: keep the validated spelling.
  }
  local = local.split('+')[0] || local;
  if (DOTLESS_MAILBOX_DOMAINS.has(domain)) {
    local = local.replace(/\./g, '') || local;
    domain = 'gmail.com';
  }
  return `${local}@${domain}`;
}

/** One IPv6 subscriber normally holds a whole /64, so that prefix is the client. */
function ipRateLimitKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  let canonical: string;
  try {
    // The URL parser validates, lowercases, strips leading zeros and turns a dotted tail into hex.
    canonical = new URL(`http://[${ip.split('%')[0]}]/`).hostname.slice(1, -1);
  } catch {
    return ip;
  }
  const [head = '', tail] = canonical.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : 8 - headGroups.length - tailGroups.length;
  const groups = [...headGroups, ...Array<string>(zeros).fill('0'), ...tailGroups];
  if (groups.slice(0, 5).every((g) => g === '0') && groups[5] === 'ffff') {
    const high = parseInt(groups[6]!, 16);
    const low = parseInt(groups[7]!, 16);
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

function randomHex(length: number): string {
  const byteCount = Math.ceil(length / 2);
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex.slice(0, length);
}

function generateSixDigitCode(): string {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0]! % 900000));
}

async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message))));
}

function requirePepper(env: AuthWorkerEnv, hostname: string): string {
  const pepper = env.AUTH_PEPPER?.trim() ?? '';
  if (pepper.length >= MIN_PEPPER_LENGTH) return pepper;
  if (!pepper && resolveMailProvider(env, hostname) === 'local_dev') return LOCAL_DEV_PEPPER;
  throw new HttpError(503, 'The authentication service is not fully configured yet', 'AUTH_UNCONFIGURED');
}

/** Keyed with the pepper, so a database copy alone cannot be searched for the 6-digit code. */
function otpCodeHash(pepper: string, challengeId: string, code: string): Promise<string> {
  return hmacSha256Hex(pepper, `otp:v2:${challengeId}:${code}`);
}

/** Rate-limit keys never contain the email or IP address itself. */
async function rateLimitBucket(
  pepper: string,
  kind: 'ip' | 'email' | 'key_ip' | 'otp_fail' | 'reg_ip',
  value: string
): Promise<string> {
  return `v2:${kind}:${await hmacSha256Hex(pepper, `rate-limit:${kind}:${value}`)}`;
}

/**
 * Deletes expired email codes and key challenges, and rate-limit counters older than the
 * longest window. Runs from the cron trigger in wrangler.jsonc.
 */
export async function purgeExpiredData(db: D1Database, nowMs: number): Promise<void> {
  const nowIso = new Date(nowMs).toISOString();
  await db.prepare('DELETE FROM otp_challenges WHERE expires_at <= ?').bind(nowIso).run();
  await db.prepare('DELETE FROM auth_challenges WHERE expires_at <= ?').bind(nowIso).run();
  await db.prepare('DELETE FROM rate_limits WHERE window_start_ms <= ?').bind(nowMs - DAY_MS).run();
}

function hexToBytes(hex: string, expectedBytes: number): Uint8Array<ArrayBuffer> | null {
  if (hex.length !== expectedBytes * 2 || !HEX_REGEX.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(new ArrayBuffer(expectedBytes));
  for (let i = 0; i < expectedBytes; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function normalizePublicKeyHex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return hexToBytes(normalized, 32) ? normalized : null;
}

function normalizeSignatureHex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return hexToBytes(normalized, 64) ? normalized : null;
}

async function verifyEd25519Signature(
  publicKeyHex: string,
  signatureHex: string,
  message: string
): Promise<boolean> {
  const pubBytes = hexToBytes(publicKeyHex, 32);
  const sigBytes = hexToBytes(signatureHex, 64);
  if (!pubBytes || !sigBytes) {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey('raw', pubBytes, { name: 'Ed25519' }, false, ['verify']);
    const msgBytes = new TextEncoder().encode(message);
    return await crypto.subtle.verify('Ed25519', key, sigBytes, msgBytes);
  } catch {
    return false;
  }
}

const ED25519_PKCS8_PREFIX_HEX = '302e020100300506032b657004220420';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(encoded: string): Uint8Array {
  const padded = encoded
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(encoded.length / 4) * 4, '=');
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function importEd25519AssertionKey(
  seedHex: string,
): Promise<{ signingKey: CryptoKey; publicKeyHex: string; publicKeyBase64Url: string } | null> {
  const seed: Uint8Array | null = hexToBytes(seedHex.trim().toLowerCase(), 32);
  const prefix: Uint8Array | null = hexToBytes(ED25519_PKCS8_PREFIX_HEX, 16);
  if (!seed || seed.length !== 32 || !prefix || prefix.length !== 16) return null;

  const pkcs8 = new Uint8Array(prefix.length + seed.length);
  pkcs8.set(prefix, 0);
  pkcs8.set(seed, prefix.length);

  let signingKey: CryptoKey;
  try {
    signingKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
  } catch {
    return null;
  }

  const jwk = (await crypto.subtle.exportKey('jwk', signingKey)) as JsonWebKey;
  if (!jwk.x) return null;
  const publicKeyHex = bytesToHex(fromBase64Url(jwk.x));
  return { signingKey, publicKeyHex, publicKeyBase64Url: jwk.x };
}

async function issueLoginAssertion(
  env: AuthWorkerEnv,
  claims: { sub: string; handle: string; publicKey?: string; emailVerified?: boolean; ttlSeconds?: number },
): Promise<string | undefined> {
  if (!env.AUTH_ASSERTION_SEED?.trim()) return undefined;
  const imported = await importEd25519AssertionKey(env.AUTH_ASSERTION_SEED);
  if (!imported) return undefined;

  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = claims.ttlSeconds ?? 900;
  const payload = {
    v: 1,
    iss: 'auth.opendkg.org',
    sub: claims.sub,
    handle: claims.handle,
    ...(claims.publicKey ? { publicKey: claims.publicKey } : {}),
    ...(claims.emailVerified !== undefined ? { emailVerified: claims.emailVerified } : {}),
    iat: nowSec,
    exp: nowSec + ttl,
    jti: randomHex(12),
  };

  const encoder = new TextEncoder();
  const payloadPart = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sigBuf = await crypto.subtle.sign('Ed25519', imported.signingKey, encoder.encode(payloadPart));
  const sigPart = toBase64Url(new Uint8Array(sigBuf));
  return `${payloadPart}.${sigPart}`;
}

async function handleGetAuthPublicKey(env: AuthWorkerEnv): Promise<Response> {
  if (!env.AUTH_ASSERTION_SEED?.trim()) {
    return errorResponse(503, 'Auth assertion signing key is not configured', 'SIGNING_KEY_NOT_CONFIGURED');
  }
  const imported = await importEd25519AssertionKey(env.AUTH_ASSERTION_SEED);
  if (!imported) {
    return errorResponse(503, 'Auth assertion signing key is not configured', 'SIGNING_KEY_NOT_CONFIGURED');
  }
  return jsonResponse(
    {
      algorithm: 'Ed25519',
      issuer: 'auth.opendkg.org',
      publicKey: imported.publicKeyHex,
      publicKeyBase64Url: imported.publicKeyBase64Url,
    },
    200,
  );
}

/** Only `cf-connecting-ip` is set by Cloudflare itself; other forwarding headers are client input. */
function getClientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
}

function timingSafeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildOtpEmailContent(params: {
  code: string;
  mode: 'login' | 'register';
  handleHint: string | null;
}): { subject: string; text: string; html: string } {
  const { code, mode, handleHint } = params;
  const actionLabel = mode === 'login' ? 'sign in to your OpenDKG account' : 'verify your email and create your OpenDKG account';
  const handleLine = handleHint ? `Handle: ${handleHint}\n` : '';
  const subject = `Your OpenDKG verification code: ${code}`;

  const text = [
    `Use this 6-digit code to ${actionLabel}:`,
    '',
    `  ${code}`,
    '',
    handleLine ? handleLine.trimEnd() : '',
    'This code expires in 10 minutes and can be used once.',
    'Security notice: Never share this code with anyone. OpenDKG support will never ask for your verification code.',
    'If you did not request this code, you can safely ignore this email.',
  ]
    .filter((line, idx, arr) => !(line === '' && (idx === 0 || arr[idx - 1] === '')))
    .join('\n');

  const safeCode = escapeHtml(code);
  const safeHandle = handleHint ? `<p style="margin:0 0 12px;color:#475569;font-size:14px;">Handle: <strong>${escapeHtml(handleHint)}</strong></p>` : '';
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#0f172a;">',
    '<h2 style="margin:0 0 12px;font-size:18px;">OpenDKG Verification Code</h2>',
    `<p style="margin:0 0 16px;font-size:14px;line-height:1.5;">Use this 6-digit code to ${escapeHtml(actionLabel)}:</p>`,
    `<div style="margin:0 0 16px;padding:14px 18px;background:#f1f5f9;border-radius:8px;font-size:28px;font-weight:700;letter-spacing:6px;text-align:center;font-family:monospace;">${safeCode}</div>`,
    safeHandle,
    '<p style="margin:0 0 8px;color:#475569;font-size:13px;">This code expires in 10 minutes and can only be used once.</p>',
    '<p style="margin:0;color:#64748b;font-size:12px;">Security notice: Never share this code with anyone. If you did not request it, you can safely ignore this email.</p>',
    '</div>',
  ].join('');

  return { subject, text, html };
}

async function sendOtpEmail(
  env: AuthWorkerEnv,
  provider: MailProvider,
  to: string,
  content: { subject: string; text: string; html: string },
  fetchFn: typeof fetch
): Promise<void> {
  if (provider === 'unconfigured') {
    throw new HttpError(503, 'Email delivery provider is not configured on auth.opendkg.org yet', 'MAIL_UNCONFIGURED');
  }
  if (provider === 'local_dev') {
    return;
  }

  const mailFrom = env.MAIL_FROM?.trim() || DEFAULT_MAIL_FROM;

  if (provider === 'smtp2go') {
    const res = await fetchFn('https://api.smtp2go.com/v3/email/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: env.SMTP2GO_API_KEY!.trim(),
        to: [to],
        sender: mailFrom,
        subject: content.subject,
        text_body: content.text,
        html_body: content.html,
      }),
    });
    if (!res.ok) {
      throw new HttpError(502, `SMTP2GO email delivery failed (HTTP ${res.status})`, 'MAIL_DELIVERY_FAILED');
    }
    return;
  }

  if (provider === 'resend') {
    const res = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.RESEND_API_KEY!.trim()}`,
      },
      body: JSON.stringify({
        from: mailFrom,
        to: [to],
        subject: content.subject,
        text: content.text,
        html: content.html,
      }),
    });
    if (!res.ok) {
      throw new HttpError(502, `Resend email delivery failed (HTTP ${res.status})`, 'MAIL_DELIVERY_FAILED');
    }
    return;
  }

  // Cloudflare Email Service binding
  const cfFrom = env.CF_MAIL_FROM?.trim() || DEFAULT_CF_MAIL_FROM;
  try {
    await env.EMAIL!.send({
      to,
      from: { email: cfFrom, name: 'DKG Mini (OpenDKG)' },
      subject: content.subject,
      text: content.text,
      html: content.html,
    });
  } catch {
    try {
      await env.EMAIL!.send({
        to,
        from: cfFrom,
        subject: content.subject,
        text: content.text,
        html: content.html,
      });
    } catch {
      throw new HttpError(502, 'Cloudflare Email Service delivery failed', 'MAIL_DELIVERY_FAILED');
    }
  }
}

/**
 * Counts one hit against a fixed-window bucket in a single SQL statement, so concurrent
 * requests cannot read the same count. Returns false, without counting, when the bucket
 * is already full: the `WHERE` then skips the update and `RETURNING` yields no row.
 */
async function consumeRateLimit(
  db: D1Database,
  bucket: string,
  limit: number,
  windowMs: number,
  nowMs: number
): Promise<boolean> {
  if (limit < 1) return false;
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket, count, window_start_ms) VALUES (?, 1, ?)
       ON CONFLICT(bucket) DO UPDATE SET
         count = CASE WHEN excluded.window_start_ms - rate_limits.window_start_ms >= ? THEN 1 ELSE rate_limits.count + 1 END,
         window_start_ms = CASE WHEN excluded.window_start_ms - rate_limits.window_start_ms >= ? THEN excluded.window_start_ms ELSE rate_limits.window_start_ms END
       WHERE excluded.window_start_ms - rate_limits.window_start_ms >= ? OR rate_limits.count < ?
       RETURNING count`
    )
    .bind(bucket, nowMs, windowMs, windowMs, windowMs, limit)
    .first<{ count: number }>();
  return row !== null;
}

/**
 * Buckets are consumed in order and the first full one stops the request. List the
 * client's own bucket (IP) first, so a blocked client cannot fill other people's buckets.
 */
async function enforceRateLimits(
  db: D1Database,
  buckets: Array<{ bucket: string; limit: number }>,
  nowMs: number
): Promise<void> {
  for (const { bucket, limit } of buckets) {
    if (!(await consumeRateLimit(db, bucket, limit, RATE_LIMIT_WINDOW_MS, nowMs))) {
      throw new HttpError(
        429,
        'Too many verification code requests. Please wait before trying again.',
        'RATE_LIMITED'
      );
    }
  }
}

function resolveMailDailyCap(env: AuthWorkerEnv): number {
  const raw = env.MAIL_DAILY_CAP?.trim() ?? '';
  return /^\d+$/.test(raw) ? Number(raw) : DEFAULT_MAIL_DAILY_CAP;
}

function handleTakenError(): HttpError {
  return new HttpError(409, 'Handle is already registered to another account', 'HANDLE_TAKEN');
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

/** SQLite and D1 name the violated column, for example `accounts.handle`. */
function isHandleViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed: \w+\.handle\b/i.test(err.message);
}

function rowToAccount(row: AccountRow): AccountRecord {
  return {
    actorId: row.actor_id,
    handle: row.handle,
    displayName: row.display_name,
    email: row.email,
    emailVerified: row.email_verified === 1,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

function rowToKeyAccount(row: KeyAccountRow, lastLoginAtOverride?: string): KeyAccountRecord {
  return {
    actorId: row.actor_id,
    handle: row.handle,
    displayName: row.display_name,
    publicKey: row.public_key,
    verified: true,
    createdAt: row.created_at,
    lastLoginAt: lastLoginAtOverride ?? row.last_login_at,
  };
}

/**
 * A friendly early answer only. Uniqueness is enforced by the `handles` table, which both
 * account tables claim through triggers (migration 0004).
 */
async function isHandleRegisteredElsewhere(db: D1Database, normalizedHandle: string): Promise<boolean> {
  const emailOwner = await db
    .prepare('SELECT email_normalized FROM accounts WHERE handle = ?')
    .bind(normalizedHandle)
    .first<{ email_normalized: string }>();
  if (emailOwner) {
    return true;
  }
  const keyOwner = await db
    .prepare('SELECT public_key FROM key_accounts WHERE handle = ?')
    .bind(normalizedHandle)
    .first<{ public_key: string }>();
  return Boolean(keyOwner);
}

function sanitizeHandleBaseFromEmail(emailNormalized: string): string {
  const localPart = emailNormalized.split('@')[0] ?? 'user';
  let base = localPart
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[._-]+$/, '');
  if (!base) base = 'user';
  if (base.length === 1) base = `${base}0`;
  return base.slice(0, 32);
}

async function resolveUniqueDerivedHandle(db: D1Database, emailNormalized: string): Promise<string> {
  let base = sanitizeHandleBaseFromEmail(emailNormalized);
  if (isReservedHandle(`@${base}`)) base = `user-${randomHex(8)}`;
  for (let suffixNum = 1; suffixNum <= 1000; suffixNum++) {
    const suffix = suffixNum === 1 ? '' : String(suffixNum);
    const maxBaseLen = 32 - suffix.length;
    let stem = base.slice(0, maxBaseLen);
    if (stem.length === 0) stem = 'u';
    if (stem.length + suffix.length < 2) stem = `${stem}0`;
    const candidate = `@${stem}${suffix}`;
    if (!isReservedHandle(candidate) && !(await isHandleRegisteredElsewhere(db, candidate))) {
      return candidate;
    }
  }
  return `@u_${randomHex(8)}`;
}

function isDefaultDisplayName(current: string, handle: string, email: string): boolean {
  const local = email.split('@')[0] ?? '';
  return current === handle.slice(1) || current === handle || current === local;
}

async function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
  // The service is called by the local daemon, never by web pages. Browsers add `Origin` to
  // cross-origin POSTs, and can only send a JSON content type after a preflight we never approve.
  if (request.headers.has('origin')) {
    throw new HttpError(403, 'Browser requests are not accepted', 'BROWSER_ORIGIN_NOT_ALLOWED');
  }
  const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json', 'UNSUPPORTED_MEDIA_TYPE');
  }
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new HttpError(400, 'Invalid JSON request body', 'INVALID_JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object', 'INVALID_JSON');
  }
  return parsed as Record<string, unknown>;
}

async function handleCheckHandle(url: URL, env: AuthWorkerEnv): Promise<Response> {
  const raw = url.searchParams.get('handle') ?? '';
  const check = normalizeHandle(raw);
  if (!check.valid) {
    const result: HandleCheckResult = {
      valid: false,
      available: false,
      normalizedHandle: check.normalizedHandle,
      reason: check.reason,
    };
    return jsonResponse(result, 200);
  }

  const unavailable = isReservedHandle(check.normalizedHandle)
    ? 'Handle is reserved'
    : (await isHandleRegisteredElsewhere(env.DB, check.normalizedHandle))
      ? 'Handle is already registered'
      : null;

  const result: HandleCheckResult = unavailable
    ? {
        valid: true,
        available: false,
        normalizedHandle: check.normalizedHandle,
        reason: unavailable,
      }
    : {
        valid: true,
        available: true,
        normalizedHandle: check.normalizedHandle,
      };
  return jsonResponse(result, 200);
}

async function handleOtpRequest(
  request: Request,
  env: AuthWorkerEnv,
  fetchFn: typeof fetch
): Promise<Response> {
  const body = await parseJsonBody(request);
  const { valid, email, emailNormalized } = normalizeAndValidateEmail(body.email);
  if (!valid) {
    throw new HttpError(400, 'Valid email address is required', 'INVALID_EMAIL');
  }

  const mailProvider = resolveMailProvider(env, new URL(request.url).hostname);
  if (mailProvider === 'unconfigured') {
    throw new HttpError(
      503,
      'Email delivery provider is not configured on auth.opendkg.org yet',
      'MAIL_UNCONFIGURED'
    );
  }

  const pepper = requirePepper(env, new URL(request.url).hostname);

  const nowMs = Date.now();
  await enforceRateLimits(
    env.DB,
    [
      {
        bucket: await rateLimitBucket(pepper, 'ip', ipRateLimitKey(getClientIp(request))),
        limit: MAX_IP_REQUESTS_PER_WINDOW,
      },
      {
        bucket: await rateLimitBucket(pepper, 'email', mailboxRateLimitKey(emailNormalized)),
        limit: MAX_EMAIL_REQUESTS_PER_WINDOW,
      },
    ],
    nowMs
  );

  // Checked for every request alike. Whether the handle is free is only decided at verify,
  // after the caller has proved control of the mailbox: an earlier answer that depended on
  // the account would reveal whether this email is registered, and under which handle.
  let desiredHandle: string | null = null;
  if (typeof body.desiredHandle === 'string' && body.desiredHandle.trim() !== '') {
    const check = normalizeHandle(body.desiredHandle);
    if (!check.valid) {
      throw new HttpError(400, check.reason ?? 'Invalid handle', 'INVALID_HANDLE');
    }
    desiredHandle = check.normalizedHandle;
  }

  // Used only for the wording of the email, which reaches nobody but the mailbox owner.
  const existingAccount = await env.DB.prepare('SELECT handle FROM accounts WHERE email_normalized = ?')
    .bind(emailNormalized)
    .first<{ handle: string }>();

  const displayName =
    typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim().slice(0, 80) : null;

  if (
    mailProvider !== 'local_dev' &&
    !(await consumeRateLimit(env.DB, 'v2:mail_global', resolveMailDailyCap(env), DAY_MS, nowMs))
  ) {
    throw new HttpError(
      429,
      'The daily verification email limit has been reached. Please try again later.',
      'MAIL_DAILY_CAP'
    );
  }

  const code = generateSixDigitCode();
  const challengeId = crypto.randomUUID();
  const codeHash = await otpCodeHash(pepper, challengeId, code);
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + OTP_TTL_MS).toISOString();

  // One live code per address: a new code replaces the previous one in a single statement.
  await env.DB.prepare(
    `INSERT INTO otp_challenges (challenge_id, email_normalized, email, desired_handle, display_name, code_hash, attempts, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(email_normalized) DO UPDATE SET
       challenge_id = excluded.challenge_id, email = excluded.email, desired_handle = excluded.desired_handle,
       display_name = excluded.display_name, code_hash = excluded.code_hash, attempts = 0,
       expires_at = excluded.expires_at, created_at = excluded.created_at`
  )
    .bind(
      challengeId,
      emailNormalized,
      email,
      desiredHandle,
      displayName,
      codeHash,
      expiresAt,
      createdAt
    )
    .run();

  const emailContent = buildOtpEmailContent({
    code,
    mode: existingAccount ? 'login' : 'register',
    handleHint: existingAccount?.handle ?? desiredHandle,
  });

  try {
    await sendOtpEmail(env, mailProvider, email, emailContent, fetchFn);
  } catch (err) {
    await env.DB.prepare('DELETE FROM otp_challenges WHERE challenge_id = ?').bind(challengeId).run();
    throw err;
  }

  const delivery = mailProvider === 'local_dev' ? 'local_dev' : 'opendkg_auth';
  const message =
    delivery === 'local_dev'
      ? 'Verification code generated in local_dev mode.'
      : 'Verification code sent to your email address.';

  return jsonResponse(
    {
      challengeId,
      email,
      // Only echoes the request. Absent values are omitted: clients accept a missing field, not null.
      ...(desiredHandle ? { desiredHandle } : {}),
      expiresAt,
      delivery,
      message,
      ...(mailProvider === 'local_dev' ? { devCode: code } : {}),
    },
    200
  );
}

async function handleOtpVerify(request: Request, env: AuthWorkerEnv): Promise<Response> {
  const body = await parseJsonBody(request);
  const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
  if (!rawCode) {
    throw new HttpError(400, 'Verification code is required', 'INVALID_OTP');
  }

  const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
  const emailInput = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

  if (!challengeId && !emailInput) {
    throw new HttpError(400, 'challengeId or email is required', 'MISSING_CHALLENGE');
  }

  const challenge = challengeId
    ? await env.DB.prepare(
        'SELECT challenge_id, email_normalized, email, desired_handle, display_name, code_hash, attempts, expires_at, created_at FROM otp_challenges WHERE challenge_id = ?'
      )
        .bind(challengeId)
        .first<OtpChallengeRow>()
    : await env.DB.prepare(
        'SELECT challenge_id, email_normalized, email, desired_handle, display_name, code_hash, attempts, expires_at, created_at FROM otp_challenges WHERE email_normalized = ? ORDER BY created_at DESC LIMIT 1'
      )
        .bind(emailInput)
        .first<OtpChallengeRow>();

  if (!challenge) {
    throw new HttpError(400, 'Verification challenge not found or expired', 'CHALLENGE_NOT_FOUND');
  }

  if (emailInput && emailInput !== challenge.email_normalized) {
    throw new HttpError(400, 'Verification challenge does not match email address', 'CHALLENGE_EMAIL_MISMATCH');
  }

  const pepper = requirePepper(env, new URL(request.url).hostname);
  const nowMs = Date.now();
  if (Date.parse(challenge.expires_at) <= nowMs) {
    await env.DB.prepare('DELETE FROM otp_challenges WHERE challenge_id = ?')
      .bind(challenge.challenge_id)
      .run();
    throw new HttpError(400, 'Verification code has expired. Please request a new code.', 'OTP_EXPIRED');
  }

  if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
    throw new HttpError(
      429,
      'Too many failed verification attempts. Please request a new code.',
      'OTP_ATTEMPTS_EXCEEDED'
    );
  }

  const attemptUpdate = await env.DB.prepare(
    'UPDATE otp_challenges SET attempts = attempts + 1 WHERE challenge_id = ? AND attempts < ?'
  )
    .bind(challenge.challenge_id, MAX_OTP_ATTEMPTS)
    .run();

  if (attemptUpdate.meta && typeof attemptUpdate.meta.changes === 'number' && attemptUpdate.meta.changes === 0) {
    throw new HttpError(
      429,
      'Too many failed verification attempts. Please request a new code.',
      'OTP_ATTEMPTS_EXCEEDED'
    );
  }

  // Counted before the comparison, so parallel guesses cannot slip past the budget.
  const guessBucket = await rateLimitBucket(pepper, 'otp_fail', challenge.email_normalized);
  if (!(await consumeRateLimit(env.DB, guessBucket, MAX_OTP_GUESSES_PER_EMAIL, OTP_GUESS_WINDOW_MS, nowMs))) {
    throw new HttpError(
      429,
      'Too many failed verification attempts for this address. Please try again in an hour.',
      'OTP_ATTEMPTS_EXCEEDED'
    );
  }

  const candidateHash = await otpCodeHash(pepper, challenge.challenge_id, rawCode);
  if (!timingSafeEqual(candidateHash, challenge.code_hash)) {
    throw new HttpError(400, 'Invalid 6-digit verification code', 'INVALID_OTP');
  }
  // Only failures count: a correct code clears the budget.
  await env.DB.prepare('DELETE FROM rate_limits WHERE bucket = ?').bind(guessBucket).run();

  const nowIso = new Date(nowMs).toISOString();
  const explicitDisplayName =
    (typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim().slice(0, 80) : null) ??
    challenge.display_name;

  const findAccount = () =>
    env.DB.prepare(
      'SELECT email_normalized, email, actor_id, handle, display_name, email_verified, created_at, last_login_at FROM accounts WHERE email_normalized = ?'
    )
      .bind(challenge.email_normalized)
      .first<AccountRow>();

  const signIn = async (existing: AccountRow): Promise<Response> => {
    const nextDisplayName =
      explicitDisplayName && isDefaultDisplayName(existing.display_name, existing.handle, existing.email)
        ? explicitDisplayName
        : existing.display_name;

    await env.DB.prepare('UPDATE accounts SET last_login_at = ?, display_name = ? WHERE email_normalized = ?')
      .bind(nowIso, nextDisplayName, existing.email_normalized)
      .run();

    const loginAssertion = await issueLoginAssertion(env, {
      sub: existing.actor_id,
      handle: existing.handle,
      emailVerified: existing.email_verified === 1,
    });

    return jsonResponse(
      {
        verified: true,
        isNewAccount: false,
        account: {
          ...rowToAccount(existing),
          displayName: nextDisplayName,
          lastLoginAt: nowIso,
        },
        ...(loginAssertion ? { loginAssertion } : {}),
      },
      200
    );
  };

  const existing = await findAccount();

  // Reject a bad handle before the code is used up, so the same code works with another one.
  let explicitHandle: string | null = null;
  if (!existing) {
    const explicitHandleRaw =
      typeof body.desiredHandle === 'string' && body.desiredHandle.trim()
        ? body.desiredHandle.trim()
        : challenge.desired_handle;
    if (explicitHandleRaw) {
      const check = normalizeHandle(explicitHandleRaw);
      if (!check.valid) {
        throw new HttpError(400, check.reason ?? 'Invalid handle', 'INVALID_HANDLE');
      }
      if (isReservedHandle(check.normalizedHandle)) {
        throw handleReservedError();
      }
      if (await isHandleRegisteredElsewhere(env.DB, check.normalizedHandle)) {
        throw handleTakenError();
      }
      explicitHandle = check.normalizedHandle;
    }
  }

  // The success gate: of any number of concurrent requests, exactly one deletes the row.
  const consumed = await env.DB.prepare(
    'DELETE FROM otp_challenges WHERE challenge_id = ? AND code_hash = ? RETURNING challenge_id, attempts'
  )
    .bind(challenge.challenge_id, challenge.code_hash)
    .first<{ challenge_id: string; attempts: number }>();
  if (!consumed) {
    throw new HttpError(400, 'Verification challenge not found or expired', 'CHALLENGE_NOT_FOUND');
  }

  if (existing) {
    return signIn(existing);
  }

  let finalHandle = explicitHandle ?? (await resolveUniqueDerivedHandle(env.DB, challenge.email_normalized));
  const actorId = `dkgm_u_${randomHex(16)}`;

  for (let attempt = 1; ; attempt++) {
    try {
      await env.DB.prepare(
        'INSERT INTO accounts (email_normalized, email, actor_id, handle, display_name, email_verified, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)'
      )
        .bind(
          challenge.email_normalized,
          challenge.email,
          actorId,
          finalHandle,
          explicitDisplayName ?? finalHandle.slice(1),
          nowIso,
          nowIso
        )
        .run();
      break;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // The address has an account after all: its owner just proved control of it.
      const created = await findAccount();
      if (created) return signIn(created);
      if (!isHandleViolation(err)) throw err;
      if (!explicitHandle && attempt < 3) {
        finalHandle = await resolveUniqueDerivedHandle(env.DB, challenge.email_normalized);
        continue;
      }
      // Lost the race for the handle: give the code back so it works with another handle.
      await env.DB.prepare(
        `INSERT INTO otp_challenges (challenge_id, email_normalized, email, desired_handle, display_name, code_hash, attempts, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
      )
        .bind(
          challenge.challenge_id,
          challenge.email_normalized,
          challenge.email,
          challenge.desired_handle,
          challenge.display_name,
          challenge.code_hash,
          consumed.attempts,
          challenge.expires_at,
          challenge.created_at
        )
        .run();
      throw handleTakenError();
    }
  }

  const account: AccountRecord = {
    actorId,
    handle: finalHandle,
    displayName: explicitDisplayName ?? finalHandle.slice(1),
    email: challenge.email,
    emailVerified: true,
    createdAt: nowIso,
    lastLoginAt: nowIso,
  };

  const loginAssertion = await issueLoginAssertion(env, {
    sub: account.actorId,
    handle: account.handle,
    emailVerified: true,
  });

  return jsonResponse(
    {
      verified: true,
      isNewAccount: true,
      account,
      ...(loginAssertion ? { loginAssertion } : {}),
    },
    200
  );
}

/**
 * The text a key holder signs to register.
 *
 * Version 2 covers every field sent with the request:
 *   `opendkg-auth:v2:register:` + JSON.stringify({ challengeId, nonce, publicKey, handle, displayName, email })
 * with exactly that key order; `publicKey` in lowercase hex; `handle` normalized (`@name`);
 * `displayName` and `email` exactly as sent in the body, or `null` when not sent. The body
 * carries `signatureVersion: 2`.
 *
 * Version 1 does not cover `displayName` or `email`. It remains only for daemons that do not
 * sign version 2 yet. A version 2 request cannot be downgraded: its signature does not
 * verify as version 1.
 */
function registerSignatureMessage(
  version: 1 | 2,
  fields: { challengeId: string; nonce: string; publicKey: string; handle: string },
  body: Record<string, unknown>
): string {
  const { challengeId, nonce, publicKey, handle } = fields;
  if (version === 1) {
    return `opendkg-auth:v1:register:${challengeId}:${nonce}:${handle}:${publicKey}`;
  }
  const asSent = (value: unknown) => (typeof value === 'string' ? value : null);
  return `opendkg-auth:v2:register:${JSON.stringify({
    challengeId,
    nonce,
    publicKey,
    handle,
    displayName: asSent(body.displayName),
    email: asSent(body.email),
  })}`;
}

async function consumeKeyChallenge(
  db: D1Database,
  challengeId: string,
  expectedPurpose: 'register' | 'login',
  publicKey: string,
  nowMs: number
): Promise<AuthChallengeRow> {
  const challenge = await db
    .prepare(
      'SELECT challenge_id, nonce, purpose, public_key, expires_at, created_at FROM auth_challenges WHERE challenge_id = ?'
    )
    .bind(challengeId)
    .first<AuthChallengeRow>();

  if (!challenge) {
    throw new HttpError(400, 'Auth challenge not found or expired', 'CHALLENGE_NOT_FOUND');
  }

  const deleted = await db
    .prepare('DELETE FROM auth_challenges WHERE challenge_id = ?')
    .bind(challengeId)
    .run();

  if (deleted.meta && typeof deleted.meta.changes === 'number' && deleted.meta.changes === 0) {
    throw new HttpError(400, 'Auth challenge not found or expired', 'CHALLENGE_NOT_FOUND');
  }

  if (challenge.purpose !== expectedPurpose) {
    throw new HttpError(400, 'Auth challenge purpose mismatch', 'INVALID_CHALLENGE_PURPOSE');
  }

  if (challenge.public_key && challenge.public_key !== publicKey) {
    throw new HttpError(400, 'Auth challenge public key mismatch', 'CHALLENGE_KEY_MISMATCH');
  }

  if (Date.parse(challenge.expires_at) <= nowMs) {
    throw new HttpError(400, 'Auth challenge has expired. Please request a new challenge.', 'CHALLENGE_EXPIRED');
  }

  return challenge;
}

async function handleKeyChallenge(request: Request, env: AuthWorkerEnv): Promise<Response> {
  const body = await parseJsonBody(request);
  if (body.purpose !== 'register' && body.purpose !== 'login') {
    throw new HttpError(400, "purpose must be 'register' or 'login'", 'INVALID_PURPOSE');
  }

  let normalizedPublicKey: string | null = null;
  if (body.publicKey !== undefined && body.publicKey !== null && body.publicKey !== '') {
    normalizedPublicKey = normalizePublicKeyHex(body.publicKey);
    if (!normalizedPublicKey) {
      throw new HttpError(400, 'Valid 32-byte hex publicKey is required when provided', 'INVALID_PUBLIC_KEY');
    }
  }

  const pepper = requirePepper(env, new URL(request.url).hostname);
  const nowMs = Date.now();
  await enforceRateLimits(
    env.DB,
    [
      {
        bucket: await rateLimitBucket(pepper, 'key_ip', ipRateLimitKey(getClientIp(request))),
        limit: MAX_KEY_CHALLENGE_IP_REQUESTS_PER_WINDOW,
      },
    ],
    nowMs
  );

  const challengeId = crypto.randomUUID();
  const nonce = randomHex(64);
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + KEY_CHALLENGE_TTL_MS).toISOString();

  await env.DB.prepare(
    'INSERT INTO auth_challenges (challenge_id, nonce, purpose, public_key, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(challengeId, nonce, body.purpose, normalizedPublicKey, expiresAt, createdAt)
    .run();

  return jsonResponse({ challengeId, nonce, expiresAt }, 200);
}

async function handleKeyRegister(request: Request, env: AuthWorkerEnv): Promise<Response> {
  const body = await parseJsonBody(request);
  const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
  if (!challengeId) {
    throw new HttpError(400, 'challengeId is required', 'MISSING_CHALLENGE');
  }

  const publicKey = normalizePublicKeyHex(body.publicKey);
  if (!publicKey) {
    throw new HttpError(400, 'Valid 32-byte hex publicKey is required', 'INVALID_PUBLIC_KEY');
  }

  const signature = normalizeSignatureHex(body.signature);
  if (!signature) {
    throw new HttpError(400, 'Valid 64-byte hex signature is required', 'INVALID_SIGNATURE');
  }

  const signatureVersion = body.signatureVersion ?? 1;
  if (signatureVersion !== 1 && signatureVersion !== 2) {
    throw new HttpError(400, 'Unsupported signatureVersion', 'INVALID_SIGNATURE');
  }

  const rawHandle = typeof body.handle === 'string' ? body.handle : '';
  const check = normalizeHandle(rawHandle);
  if (!check.valid) {
    throw new HttpError(400, check.reason ?? 'Invalid handle', 'INVALID_HANDLE');
  }

  // An `email` field, which older clients may send, is ignored: nothing here proves who owns
  // that mailbox. Only the OTP flow records an address.

  const pepper = requirePepper(env, new URL(request.url).hostname);
  const nowMs = Date.now();
  const challenge = await consumeKeyChallenge(env.DB, challengeId, 'register', publicKey, nowMs);

  const message = registerSignatureMessage(
    signatureVersion,
    { challengeId, nonce: challenge.nonce, publicKey, handle: check.normalizedHandle },
    body
  );
  const validSig = await verifyEd25519Signature(publicKey, signature, message);
  if (!validSig) {
    throw new HttpError(401, 'Invalid Ed25519 signature', 'INVALID_SIGNATURE');
  }

  const nowIso = new Date(nowMs).toISOString();
  const findKeyAccount = () =>
    env.DB.prepare(
      'SELECT public_key, actor_id, handle, display_name, created_at, last_login_at FROM key_accounts WHERE public_key = ?'
    )
      .bind(publicKey)
      .first<KeyAccountRow>();

  const alreadyRegistered = async (existing: KeyAccountRow): Promise<Response> => {
    await env.DB.prepare('UPDATE key_accounts SET last_login_at = ? WHERE public_key = ?')
      .bind(nowIso, publicKey)
      .run();
    const loginAssertion = await issueLoginAssertion(env, {
      sub: existing.actor_id,
      handle: existing.handle,
      publicKey: existing.public_key,
    });
    return jsonResponse(
      {
        registered: false,
        account: rowToKeyAccount(existing, nowIso),
        ...(loginAssertion ? { loginAssertion } : {}),
      },
      200
    );
  };

  const existing = await findKeyAccount();
  if (existing) {
    return alreadyRegistered(existing);
  }

  if (isReservedHandle(check.normalizedHandle)) {
    throw handleReservedError();
  }
  if (await isHandleRegisteredElsewhere(env.DB, check.normalizedHandle)) {
    // A concurrent request for this same key may have just taken the handle.
    const concurrent = await findKeyAccount();
    if (concurrent) return alreadyRegistered(concurrent);
    throw handleTakenError();
  }

  const displayName =
    typeof body.displayName === 'string' && body.displayName.trim()
      ? body.displayName.trim().slice(0, 80)
      : check.normalizedHandle.slice(1);
  const actorId = `dkgm_u_${(await sha256Hex(publicKey)).slice(0, 16)}`;

  // Spent only when an account is about to be created.
  const registrationBucket = await rateLimitBucket(pepper, 'reg_ip', ipRateLimitKey(getClientIp(request)));
  if (
    !(await consumeRateLimit(env.DB, registrationBucket, MAX_KEY_REGISTRATIONS_PER_IP_PER_DAY, DAY_MS, nowMs))
  ) {
    // A concurrent request for this same key may have used the last slot.
    const concurrent = await findKeyAccount();
    if (concurrent) return alreadyRegistered(concurrent);
    throw new HttpError(429, 'Too many new accounts from this network today. Please try again tomorrow.', 'REGISTRATION_LIMIT');
  }

  try {
    await env.DB.prepare(
      'INSERT INTO key_accounts (public_key, actor_id, handle, display_name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(publicKey, actorId, check.normalizedHandle, displayName, nowIso, nowIso)
      .run();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const concurrent = await findKeyAccount();
    if (concurrent) return alreadyRegistered(concurrent);
    if (isHandleViolation(err)) throw handleTakenError();
    throw err;
  }

  const account: KeyAccountRecord = {
    actorId,
    handle: check.normalizedHandle,
    displayName,
    publicKey,
    verified: true,
    createdAt: nowIso,
    lastLoginAt: nowIso,
  };

  const loginAssertion = await issueLoginAssertion(env, {
    sub: account.actorId,
    handle: account.handle,
    publicKey: account.publicKey,
  });

  return jsonResponse(
    {
      registered: true,
      account,
      ...(loginAssertion ? { loginAssertion } : {}),
    },
    201,
  );
}

async function handleKeyLogin(request: Request, env: AuthWorkerEnv): Promise<Response> {
  const body = await parseJsonBody(request);
  const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
  if (!challengeId) {
    throw new HttpError(400, 'challengeId is required', 'MISSING_CHALLENGE');
  }

  const publicKey = normalizePublicKeyHex(body.publicKey);
  if (!publicKey) {
    throw new HttpError(400, 'Valid 32-byte hex publicKey is required', 'INVALID_PUBLIC_KEY');
  }

  const signature = normalizeSignatureHex(body.signature);
  if (!signature) {
    throw new HttpError(400, 'Valid 64-byte hex signature is required', 'INVALID_SIGNATURE');
  }

  const nowMs = Date.now();
  const challenge = await consumeKeyChallenge(env.DB, challengeId, 'login', publicKey, nowMs);

  const message = `opendkg-auth:v1:login:${challengeId}:${challenge.nonce}:${publicKey}`;
  const validSig = await verifyEd25519Signature(publicKey, signature, message);
  if (!validSig) {
    throw new HttpError(401, 'Invalid Ed25519 signature', 'INVALID_SIGNATURE');
  }

  const existing = await env.DB.prepare(
    'SELECT public_key, actor_id, handle, display_name, created_at, last_login_at FROM key_accounts WHERE public_key = ?'
  )
    .bind(publicKey)
    .first<KeyAccountRow>();

  if (!existing) {
    throw new HttpError(404, 'Account not found for public key', 'ACCOUNT_NOT_FOUND');
  }

  const nowIso = new Date(nowMs).toISOString();
  await env.DB.prepare('UPDATE key_accounts SET last_login_at = ? WHERE public_key = ?')
    .bind(nowIso, publicKey)
    .run();

  const loginAssertion = await issueLoginAssertion(env, {
    sub: existing.actor_id,
    handle: existing.handle,
    publicKey: existing.public_key,
  });

  return jsonResponse(
    {
      verified: true,
      account: rowToKeyAccount(existing, nowIso),
      ...(loginAssertion ? { loginAssertion } : {}),
    },
    200
  );
}

export async function handleRequest(
  request: Request,
  env: AuthWorkerEnv,
  opts?: { fetchFn?: typeof fetch }
): Promise<Response> {
  const fetchFn = opts?.fetchFn ?? globalThis.fetch.bind(globalThis);
  const url = new URL(request.url);
  const path = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;

  try {
    if (path === '/health') {
      if (request.method !== 'GET') {
        return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      }
      return jsonResponse(
        {
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          authMethods: ['ed25519', 'otp'],
          mailProvider: resolveMailProvider(env, url.hostname),
          zeroTelemetry: true,
        },
        200
      );
    }

    if (path === '/v1/handles/check') {
      if (request.method !== 'GET') {
        return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      }
      return await handleCheckHandle(url, env);
    }

    if (path === '/.well-known/auth-public-key' || path === '/v1/auth-key') {
      if (request.method !== 'GET') {
        return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      }
      return await handleGetAuthPublicKey(env);
    }

    if (path === '/v1/key/challenge') {
      if (request.method !== 'POST') {
        return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      }
      return await handleKeyChallenge(request, env);
    }

    if (path === '/v1/key/register') {
      if (request.method !== 'POST') {
        return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      }
      return await handleKeyRegister(request, env);
    }

    if (path === '/v1/key/login') {
      if (request.method !== 'POST') {
        return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      }
      return await handleKeyLogin(request, env);
    }

    if (path === '/v1/otp/request') {
      if (request.method !== 'POST') {
        return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      }
      return await handleOtpRequest(request, env, fetchFn);
    }

    if (path === '/v1/otp/verify') {
      if (request.method !== 'POST') {
        return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      }
      return await handleOtpVerify(request, env);
    }

    return errorResponse(404, 'Not found', 'NOT_FOUND');
  } catch (err) {
    if (err instanceof HttpError) {
      return errorResponse(err.status, err.message, err.code);
    }
    return errorResponse(500, 'Internal authentication service error', 'INTERNAL_ERROR');
  }
}

export default {
  async fetch(request: Request, env: AuthWorkerEnv): Promise<Response> {
    return handleRequest(request, env);
  },
  async scheduled(_controller: unknown, env: AuthWorkerEnv): Promise<void> {
    await purgeExpiredData(env.DB, Date.now());
  },
};
