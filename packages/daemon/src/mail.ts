import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EmailAccountStatusSchema,
  EmailMessageSchema,
  EmailProviderPresetSchema,
  type AuthSessionState,
  type DaemonWsEvent,
  type EmailAccountStatus,
  type EmailMessage,
  type EmailProviderPreset,
  type OAuthCapabilities,
  type OAuthIntent,
} from '@dkg-mini/shared';
import { z } from 'zod';
import { spawn } from 'node:child_process';
import type { DaemonConfig } from './config.js';
import { AccountConflictError, type DaemonStore } from './db.js';

export const EMAIL_PROVIDER_PRESETS: Record<
  Exclude<EmailProviderPreset, 'custom'>,
  { imapHost: string; imapPort: number; smtpHost: string; smtpPort: number }
> = {
  gmail: {
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
  },
  outlook: {
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
  },
  icloud: {
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
  },
};

export const ConnectEmailAccountSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
  provider: EmailProviderPresetSchema.default('custom'),
  imapHost: z.string().trim().min(1).optional(),
  imapPort: z.number().int().min(1).max(65535).optional(),
  smtpHost: z.string().trim().min(1).optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
});
export type ConnectEmailAccountInput = z.infer<typeof ConnectEmailAccountSchema>;

export const SendEmailSchema = z.object({
  to: z.string().trim().min(3),
  subject: z.string().trim().min(1).max(500),
  text: z.string().min(1),
  html: z.string().optional(),
});
export type SendEmailInput = z.infer<typeof SendEmailSchema>;

export interface ImapAddressLike {
  name?: string;
  address?: string;
}

export interface ImapFetchedMessageLike {
  uid?: number;
  flags?: Set<string> | string[];
  envelope?: {
    subject?: string;
    date?: Date | string;
    from?: ImapAddressLike[];
    to?: ImapAddressLike[];
  };
  source?: Buffer | string;
  body?: string;
  from?: string;
  to?: string;
  subject?: string;
  date?: Date | string;
}

export interface ImapMailboxLockLike {
  release: () => void;
}

export interface ImapClientLike {
  mailbox?: { exists?: number } | boolean;
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  connect: () => Promise<void>;
  getMailboxLock: (mailbox: string) => Promise<ImapMailboxLockLike>;
  fetch: (
    range: string,
    query: { uid?: boolean; envelope?: boolean; flags?: boolean; source?: boolean },
  ) => AsyncIterable<ImapFetchedMessageLike>;
  logout: () => Promise<void>;
}

export interface ImapConnectConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string } | { user: string; accessToken: string };
  logger?: boolean;
}

export type ImapFactory = (config: ImapConnectConfig) => ImapClientLike | Promise<ImapClientLike>;

export interface SmtpTransportLike {
  verify: () => Promise<unknown>;
  sendMail: (mail: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html?: string;
  }) => Promise<{ messageId?: string } | unknown>;
  close?: () => void;
}

export interface SmtpConnectConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string } | { type: 'OAuth2'; user: string; accessToken: string };
}

export type SmtpFactory = (
  config: SmtpConnectConfig,
) => SmtpTransportLike | Promise<SmtpTransportLike>;

export class MailError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface RawRow {
  [key: string]: unknown;
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeSnippet(body: string, maxLen = 180): string {
  const collapsed = body.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function formatAddressList(list?: ImapAddressLike[]): string {
  if (!Array.isArray(list) || list.length === 0) return '';
  return list
    .map((entry) => {
      const addr = entry.address?.trim() ?? '';
      const name = entry.name?.trim() ?? '';
      if (name && addr) return `${name} <${addr}>`;
      return addr || name;
    })
    .filter(Boolean)
    .join(', ');
}

function decodeQuotedPrintable(input: string): string {
  const softJoined = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < softJoined.length; i += 1) {
    if (
      softJoined[i] === '=' &&
      i + 2 < softJoined.length &&
      /^[0-9A-Fa-f]{2}$/.test(softJoined.slice(i + 1, i + 3))
    ) {
      bytes.push(Number.parseInt(softJoined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const encoded = Buffer.from(softJoined[i], 'utf8');
      for (const b of encoded) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseHeadersAndBody(raw: string): { headers: Record<string, string>; body: string } {
  const crlfIdx = raw.indexOf('\r\n\r\n');
  const lfIdx = raw.indexOf('\n\n');
  let splitIdx = -1;
  let sepLen = 0;

  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    splitIdx = crlfIdx;
    sepLen = 4;
  } else if (lfIdx !== -1) {
    splitIdx = lfIdx;
    sepLen = 2;
  }

  if (splitIdx === -1) {
    return { headers: {}, body: raw };
  }

  const headerBlock = raw.slice(0, splitIdx);
  const body = raw.slice(splitIdx + sepLen);
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const headers: Record<string, string> = {};

  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!headers[key]) {
      headers[key] = val;
    }
  }
  return { headers, body };
}

function decodeTransferEncoding(body: string, encoding?: string): string {
  const enc = (encoding ?? '').trim().toLowerCase();
  if (enc === 'base64') {
    const cleaned = body.replace(/\s+/g, '');
    return Buffer.from(cleaned, 'base64').toString('utf8');
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintable(body);
  }
  return body;
}

function extractBodyFromMime(raw: string): {
  text: string;
  headers: Record<string, string>;
} {
  const { headers, body } = parseHeadersAndBody(raw);
  const contentType = headers['content-type'] ?? 'text/plain';
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);

  if (boundaryMatch) {
    const boundary = boundaryMatch[1] ?? boundaryMatch[2];
    const parts = body.split(`--${boundary}`);
    let htmlFallback = '';

    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed || trimmed === '--') continue;
      const cleanedPart = part.replace(/^\r?\n/, '');
      const parsedPart = extractBodyFromMime(cleanedPart);
      const partType = (parsedPart.headers['content-type'] ?? 'text/plain').toLowerCase();
      if (partType.includes('text/plain') && parsedPart.text.trim()) {
        return { text: parsedPart.text.trim(), headers };
      }
      if (partType.includes('multipart/') && parsedPart.text.trim()) {
        return { text: parsedPart.text.trim(), headers };
      }
      if (partType.includes('text/html') && parsedPart.text.trim() && !htmlFallback) {
        htmlFallback = stripHtmlTags(parsedPart.text);
      }
    }
    return { text: htmlFallback, headers };
  }

  const decoded = decodeTransferEncoding(body, headers['content-transfer-encoding']);
  if (contentType.toLowerCase().includes('text/html')) {
    return { text: stripHtmlTags(decoded), headers };
  }
  return { text: decoded.trim(), headers };
}

async function defaultImapFactory(config: ImapConnectConfig): Promise<ImapClientLike> {
  const modName = 'imapflow';
  const mod = (await import(modName)) as {
    ImapFlow?: new (opts: ImapConnectConfig) => ImapClientLike;
  };
  if (!mod.ImapFlow) {
    throw new MailError(500, 'imapflow package is unavailable');
  }
  return new mod.ImapFlow(config);
}

async function defaultSmtpFactory(config: SmtpConnectConfig): Promise<SmtpTransportLike> {
  const modName = 'nodemailer';
  const mod = (await import(modName)) as {
    default?: { createTransport?: (opts: SmtpConnectConfig) => SmtpTransportLike };
    createTransport?: (opts: SmtpConnectConfig) => SmtpTransportLike;
  };
  const createTransport = mod.default?.createTransport ?? mod.createTransport;
  if (!createTransport) {
    throw new MailError(500, 'nodemailer package is unavailable');
  }
  return createTransport(config);
}

export class LocalSecretVault {
  private readonly key: Buffer;

  constructor(dataDir: string) {
    if (dataDir === ':memory:') {
      this.key = crypto.randomBytes(32);
      return;
    }

    fs.mkdirSync(dataDir, { recursive: true });
    const keyPath = path.join(dataDir, 'local-vault.key');
    if (fs.existsSync(keyPath)) {
      const raw = fs.readFileSync(keyPath);
      if (raw.length === 32) {
        this.key = raw;
      } else {
        const asHex = raw.toString('utf8').trim();
        if (/^[0-9a-fA-F]{64}$/.test(asHex)) {
          this.key = Buffer.from(asHex, 'hex');
        } else {
          throw new Error(`Invalid local-vault.key length at ${keyPath}`);
        }
      }
    } else {
      this.key = crypto.randomBytes(32);
      fs.writeFileSync(keyPath, this.key, { mode: 0o600 });
      try {
        fs.chmodSync(keyPath, 0o600);
      } catch {
        // Best-effort permission setting on non-POSIX filesystems
      }
    }
  }

  public encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  public decrypt(encoded: string): string {
    const parts = encoded.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new Error('Invalid encrypted secret envelope');
    }
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
}

export interface EmailServiceOptions {
  store: DaemonStore;
  dataDir: string;
  broadcast?: (event: DaemonWsEvent) => void;
  imapFactory?: ImapFactory;
  smtpFactory?: SmtpFactory;
  fetchFn?: typeof fetch;
  config?: DaemonConfig;
  openExternalUrlFn?: (url: string) => Promise<void>;
}

export function generatePkceVerifier(): string {
  return crypto.randomBytes(48).toString('base64url');
}

export function computeS256Challenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

type OAuthProviderKey = 'google' | 'microsoft';

const OAUTH_ENDPOINTS: Record<
  OAuthProviderKey,
  {
    authorize: string;
    token: string;
    userinfo: string;
    scope: string;
    authScope: string;
    label: string;
  }
> = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    userinfo: 'https://www.googleapis.com/oauth2/v3/userinfo',
    scope: 'openid email profile https://mail.google.com/',
    authScope: 'openid email profile',
    label: 'Google',
  },
  microsoft: {
    authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    userinfo: 'https://graph.microsoft.com/oidc/userinfo',
    scope:
      'openid email profile offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send',
    authScope: 'openid email profile offline_access',
    label: 'Microsoft',
  },
};

interface PendingOAuthSession {
  provider: OAuthProviderKey;
  intent: OAuthIntent;
  preferredHandle?: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  expiresAt: number;
}

const OAUTH_SESSION_TTL_MS = 10 * 60 * 1000;

async function defaultOpenExternalUrl(url: string): Promise<void> {
  if (!/^https:\/\//i.test(url)) {
    throw new Error('Refusing to open non-https URL');
  }
  const [cmd, args]: [string, string[]] =
    process.platform === 'win32'
      ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true, shell: false });
  child.on('error', () => {});
  child.unref();
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | undefined {
  const parts = jwt.split('.');
  if (parts.length < 2) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderOAuthResultPage(ok: boolean, message: string): string {
  const title = ok ? 'DKG Mini Connected' : 'Connection Failed';
  const badge = ok ? 'MAIL + ACCOUNT READY' : 'AUTH ERROR';
  const accent = ok ? '#34d399' : '#f87171';
  const accentBg = ok ? 'rgba(52, 211, 153, 0.14)' : 'rgba(248, 113, 113, 0.14)';
  const subtitle = ok
    ? 'Mail (IMAP/SMTP) & DKG Mini account access are active. You may return to the app.'
    : 'No changes were saved. Please return to DKG Mini and try again.';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:Inter,system-ui,-apple-system,sans-serif;background:#090b10;color:#e6edf3;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px"><div style="background:#12161f;border:1px solid #252c3b;border-radius:16px;padding:32px 28px;max-width:440px;width:100%;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.55)"><div style="display:inline-block;padding:5px 12px;border-radius:999px;background:${accentBg};color:${accent};font-size:11px;font-weight:700;letter-spacing:0.08em;margin-bottom:16px">${badge}</div><h2 style="margin:0 0 10px;font-size:22px;font-weight:700;color:#f8fafc">${title}</h2><p style="margin:0 0 10px;font-size:15px;line-height:1.5;color:#cbd5e1">${escapeHtml(message)}</p><p style="margin:0;font-size:13px;line-height:1.45;color:#64748b">${subtitle}</p></div></body></html>`;
}

export class EmailService {
  private readonly store: DaemonStore;
  private readonly vault: LocalSecretVault;
  private readonly broadcast?: (event: DaemonWsEvent) => void;
  private readonly imapFactory: ImapFactory;
  private readonly smtpFactory: SmtpFactory;
  private readonly fetchFn: typeof fetch;
  private readonly config?: DaemonConfig;
  private readonly openExternalUrlFn: (url: string) => Promise<void>;
  private readonly pendingOAuthSessions = new Map<string, PendingOAuthSession>();

  constructor(options: EmailServiceOptions) {
    this.store = options.store;
    this.vault = new LocalSecretVault(options.dataDir);
    this.broadcast = options.broadcast;
    this.imapFactory = options.imapFactory ?? defaultImapFactory;
    this.smtpFactory = options.smtpFactory ?? defaultSmtpFactory;
    this.fetchFn = options.fetchFn ?? ((...a) => fetch(...a));
    this.config = options.config;
    this.openExternalUrlFn = options.openExternalUrlFn ?? defaultOpenExternalUrl;
  }

  private resolveOAuthClientId(provider: OAuthProviderKey): string {
    const key = provider === 'google' ? 'googleOAuthClientId' : 'microsoftOAuthClientId';
    const fromStore = this.store.getSetting(key)?.trim();
    if (fromStore) return fromStore;
    const fromConfig =
      (provider === 'google' ? this.config?.googleOAuthClientId : this.config?.microsoftOAuthClientId)?.trim() ??
      '';
    if (fromConfig) return fromConfig;
    const fromEnv =
      provider === 'google'
        ? process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() || process.env.DKG_MINI_GOOGLE_OAUTH_CLIENT_ID?.trim() || ''
        : process.env.MICROSOFT_OAUTH_CLIENT_ID?.trim() ||
          process.env.DKG_MINI_MICROSOFT_OAUTH_CLIENT_ID?.trim() ||
          '';
    return fromEnv;
  }

  private resolveOAuthClientSecret(provider: OAuthProviderKey): string {
    const key = provider === 'google' ? 'googleOAuthClientSecretEnc' : 'microsoftOAuthClientSecretEnc';
    const enc = this.store.getSetting(key);
    if (enc) {
      try {
        return this.vault.decrypt(enc);
      } catch {
        // fall through to config
      }
    }
    const fromConfig =
      (provider === 'google'
        ? this.config?.googleOAuthClientSecret
        : this.config?.microsoftOAuthClientSecret
      )?.trim() ?? '';
    if (fromConfig) return fromConfig;
    return provider === 'google'
      ? process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() ||
          process.env.DKG_MINI_GOOGLE_OAUTH_CLIENT_SECRET?.trim() ||
          ''
      : process.env.MICROSOFT_OAUTH_CLIENT_SECRET?.trim() ||
          process.env.DKG_MINI_MICROSOFT_OAUTH_CLIENT_SECRET?.trim() ||
          '';
  }

  public getOAuthCapabilities(baseUrl: string): OAuthCapabilities {
    const redirectUri = `${baseUrl.replace(/\/+$/, '')}/api/mail/oauth/callback`;
    const build = (provider: OAuthProviderKey): OAuthCapabilities['google'] => {
      const has = Boolean(this.resolveOAuthClientId(provider));
      const envName = provider === 'google' ? 'GOOGLE_OAUTH_CLIENT_ID' : 'MICROSOFT_OAUTH_CLIENT_ID';
      return {
        configured: has,
        clientIdConfigured: has,
        redirectUri,
        setupHint: has
          ? `${OAUTH_ENDPOINTS[provider].label} OAuth client ready.`
          : `Paste a ${OAUTH_ENDPOINTS[provider].label} Desktop OAuth Client ID (redirect ${redirectUri}) or set ${envName}.`,
      };
    };
    return { google: build('google'), microsoft: build('microsoft') };
  }

  public async startOAuthFlow(input: {
    provider: OAuthProviderKey;
    baseUrl: string;
    intent?: OAuthIntent;
    preferredHandle?: string;
    clientId?: string;
    clientSecret?: string;
    openBrowser?: boolean;
  }): Promise<{
    state: string;
    authUrl: string;
    redirectUri: string;
    provider: OAuthProviderKey;
    intent: OAuthIntent;
  }> {
    const provider = input.provider;
    if (provider !== 'google' && provider !== 'microsoft') {
      throw new MailError(400, 'Unsupported OAuth provider');
    }
    const intent: OAuthIntent = input.intent ?? 'auth_and_mail';
    const preferredHandle = input.preferredHandle?.trim() || undefined;
    const idKey = provider === 'google' ? 'googleOAuthClientId' : 'microsoftOAuthClientId';
    const secretKey = provider === 'google' ? 'googleOAuthClientSecretEnc' : 'microsoftOAuthClientSecretEnc';
    if (input.clientId?.trim()) {
      this.store.setSetting(idKey, input.clientId.trim());
    }
    if (input.clientSecret?.trim()) {
      this.store.setSetting(secretKey, this.vault.encrypt(input.clientSecret.trim()));
    }
    const clientId = this.resolveOAuthClientId(provider);
    if (!clientId) {
      const envName = provider === 'google' ? 'GOOGLE_OAUTH_CLIENT_ID' : 'MICROSOFT_OAUTH_CLIENT_ID';
      throw new MailError(
        400,
        `No ${OAUTH_ENDPOINTS[provider].label} OAuth Client ID configured. Paste a Desktop OAuth Client ID or set ${envName}.`,
      );
    }

    const nowMs = Date.now();
    for (const [key, session] of this.pendingOAuthSessions) {
      if (session.expiresAt <= nowMs) this.pendingOAuthSessions.delete(key);
    }

    const redirectUri = `${input.baseUrl.replace(/\/+$/, '')}/api/mail/oauth/callback`;
    const codeVerifier = generatePkceVerifier();
    const codeChallenge = computeS256Challenge(codeVerifier);
    const state = crypto.randomBytes(24).toString('hex');
    this.pendingOAuthSessions.set(state, {
      provider,
      intent,
      ...(preferredHandle ? { preferredHandle } : {}),
      codeVerifier,
      redirectUri,
      clientId,
      expiresAt: nowMs + OAUTH_SESSION_TTL_MS,
    });

    const endpoints = OAUTH_ENDPOINTS[provider];
    const scope = intent === 'auth' ? endpoints.authScope : endpoints.scope;
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope,
    });
    if (provider === 'google') {
      params.set('access_type', 'offline');
      params.set('prompt', 'consent');
    }
    params.set('code_challenge', codeChallenge);
    params.set('code_challenge_method', 'S256');
    params.set('state', state);
    const authUrl = `${endpoints.authorize}?${params.toString()}`;

    if (input.openBrowser !== false && !process.env.VITEST) {
      try {
        await this.openExternalUrlFn(authUrl);
      } catch {
        // Non-fatal: the UI can still open authUrl itself.
      }
    }
    return { state, authUrl, redirectUri, provider, intent };
  }

  private async postTokenRequest(
    provider: OAuthProviderKey,
    body: Record<string, string>,
  ): Promise<{ access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string }> {
    const clientSecret = this.resolveOAuthClientSecret(provider);
    const form = new URLSearchParams(body);
    if (clientSecret) form.set('client_secret', clientSecret);
    const res = await this.fetchFn(OAUTH_ENDPOINTS[provider].token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // keep empty
    }
    if (!res.ok || typeof json.access_token !== 'string') {
      const detail = typeof json.error_description === 'string' ? json.error_description : typeof json.error === 'string' ? json.error : `HTTP ${res.status}`;
      throw new Error(detail);
    }
    return json as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string };
  }

  public async completeOAuthCallback(params: {
    code?: string;
    state?: string;
    error?: string;
    errorDescription?: string;
  }): Promise<{
    account: EmailAccountStatus;
    email: string;
    intent: OAuthIntent;
    session?: AuthSessionState;
    displayName?: string;
  }> {
    const session = params.state ? this.pendingOAuthSessions.get(params.state) : undefined;
    if (params.state) this.pendingOAuthSessions.delete(params.state);
    if (!session || session.expiresAt <= Date.now()) {
      throw new MailError(400, 'Invalid or expired OAuth state — please start the connection again');
    }
    if (params.error) {
      throw new MailError(400, `OAuth sign-in was not completed: ${params.errorDescription || params.error}`);
    }
    if (!params.code) {
      throw new MailError(400, 'OAuth callback is missing the authorization code');
    }

    const provider = session.provider;
    let tokens: Awaited<ReturnType<EmailService['postTokenRequest']>>;
    try {
      tokens = await this.postTokenRequest(provider, {
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: session.redirectUri,
        client_id: session.clientId,
        code_verifier: session.codeVerifier,
      });
    } catch (err) {
      throw new MailError(400, `OAuth token exchange failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const accessToken = tokens.access_token as string;

    let email = '';
    let displayName = '';
    if (tokens.id_token) {
      const payload = decodeJwtPayload(tokens.id_token);
      const candidate = [payload?.email, payload?.preferred_username, payload?.upn].find(
        (v): v is string => typeof v === 'string' && v.includes('@'),
      );
      if (candidate) email = candidate;
      const nameCandidate = [payload?.name, payload?.given_name].find(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      );
      if (nameCandidate) displayName = nameCandidate.trim();
    }
    if (!email || !displayName) {
      try {
        const res = await this.fetchFn(OAUTH_ENDPOINTS[provider].userinfo, {
          headers: { authorization: `Bearer ${accessToken}` },
        });
        if (res.ok) {
          const info = (await res.json()) as Record<string, unknown>;
          if (!email) {
            const candidate = [info.email, info.preferred_username].find(
              (v): v is string => typeof v === 'string' && v.includes('@'),
            );
            if (candidate) email = candidate;
          }
          if (!displayName) {
            const nameCandidate = [info.name, info.given_name].find(
              (v): v is string => typeof v === 'string' && v.trim().length > 0,
            );
            if (nameCandidate) displayName = nameCandidate.trim();
          }
        }
      } catch {
        // handled below if email is still empty
      }
    }
    if (!email) {
      throw new MailError(400, 'Could not determine the email address of the signed-in account');
    }
    email = email.trim().toLowerCase();

    if (session.intent !== 'auth') {
      const preset = EMAIL_PROVIDER_PRESETS[provider === 'google' ? 'gmail' : 'outlook'];
      const now = nowIso();
      const expiresAt = new Date(Date.now() + (Number(tokens.expires_in) || 3600) * 1000).toISOString();
      const encAccess = this.vault.encrypt(accessToken);
      const encRefresh = tokens.refresh_token ? this.vault.encrypt(tokens.refresh_token) : null;

      this.store.db
        .prepare(
          `INSERT INTO email_accounts (
            id, email, provider, imap_host, imap_port, smtp_host, smtp_port,
            encrypted_secret, last_sync_at, last_error, created_at, updated_at,
            auth_method, oauth_provider, encrypted_access_token, encrypted_refresh_token, token_expires_at
          ) VALUES ('default', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 'oauth2', ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            email = excluded.email,
            provider = excluded.provider,
            imap_host = excluded.imap_host,
            imap_port = excluded.imap_port,
            smtp_host = excluded.smtp_host,
            smtp_port = excluded.smtp_port,
            encrypted_secret = NULL,
            last_sync_at = NULL,
            last_error = NULL,
            updated_at = excluded.updated_at,
            auth_method = 'oauth2',
            oauth_provider = excluded.oauth_provider,
            encrypted_access_token = excluded.encrypted_access_token,
            encrypted_refresh_token = COALESCE(excluded.encrypted_refresh_token, email_accounts.encrypted_refresh_token),
            token_expires_at = excluded.token_expires_at`,
        )
        .run(
          email,
          provider === 'google' ? 'gmail' : 'outlook',
          preset.imapHost,
          preset.imapPort,
          preset.smtpHost,
          preset.smtpPort,
          now,
          now,
          provider,
          encAccess,
          encRefresh,
          expiresAt,
        );

      try {
        await this.syncInbox();
      } catch {
        // Non-fatal: syncInbox records last_error; the account stays connected.
      }
    }

    let authSession: AuthSessionState | undefined;
    if (session.intent !== 'mail') {
      try {
        authSession = this.store.loginOrBindOAuthUser({
          email,
          ...(displayName ? { displayName } : {}),
          provider,
          ...(session.preferredHandle ? { preferredHandle: session.preferredHandle } : {}),
        });
      } catch (err) {
        if (err instanceof AccountConflictError) {
          throw new MailError(err.status, err.message, err.code);
        }
        throw err;
      }
    }

    const activeUser = authSession?.activeUser;
    this.broadcast?.({
      type: 'oauth_completed',
      provider,
      email,
      intent: session.intent,
      ...(activeUser
        ? { userId: activeUser.userId, handle: activeUser.handle, displayName: activeUser.displayName }
        : displayName
          ? { displayName }
          : {}),
    });

    if (activeUser) {
      this.broadcast?.({ type: 'identity_updated', self: this.store.getSelfIdentity() });
      this.broadcast?.({
        type: 'auth_session_changed',
        authenticated: authSession!.authenticated,
        userId: activeUser.userId,
        handle: activeUser.handle,
      });
    }

    return {
      account: this.getAccountStatus(),
      email,
      intent: session.intent,
      ...(authSession ? { session: authSession } : {}),
      ...(displayName ? { displayName } : {}),
    };
  }

  public async refreshOAuthAccessToken(row: {
    oauthProvider: OAuthProviderKey;
    encryptedAccessToken: string;
    encryptedRefreshToken: string;
    tokenExpiresAt: string;
  }): Promise<string> {
    const expiresMs = Date.parse(row.tokenExpiresAt);
    if (row.encryptedAccessToken && Number.isFinite(expiresMs) && expiresMs - 60_000 > Date.now()) {
      return this.vault.decrypt(row.encryptedAccessToken);
    }
    const expired = new MailError(
      401,
      `OAuth session expired — please reconnect via ${OAUTH_ENDPOINTS[row.oauthProvider]?.label ?? 'Google/Microsoft'}`,
    );
    if (!row.encryptedRefreshToken) throw expired;
    try {
      const refreshToken = this.vault.decrypt(row.encryptedRefreshToken);
      const tokens = await this.postTokenRequest(row.oauthProvider, {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: this.resolveOAuthClientId(row.oauthProvider),
      });
      const accessToken = tokens.access_token as string;
      const expiresAt = new Date(Date.now() + (Number(tokens.expires_in) || 3600) * 1000).toISOString();
      this.store.db
        .prepare(
          `UPDATE email_accounts SET encrypted_access_token = ?,
             encrypted_refresh_token = COALESCE(?, encrypted_refresh_token),
             token_expires_at = ?, updated_at = ? WHERE id = 'default'`,
        )
        .run(
          this.vault.encrypt(accessToken),
          tokens.refresh_token ? this.vault.encrypt(tokens.refresh_token) : null,
          expiresAt,
          nowIso(),
        );
      return accessToken;
    } catch {
      throw expired;
    }
  }

  private async resolveAccountAuth(
    account: ReturnType<EmailService['getStoredAccount']>,
  ): Promise<{ kind: 'password'; pass: string } | { kind: 'oauth2'; accessToken: string }> {
    if (account.authMethod === 'oauth2' && account.oauthProvider) {
      const accessToken = await this.refreshOAuthAccessToken({
        oauthProvider: account.oauthProvider,
        encryptedAccessToken: account.encryptedAccessToken,
        encryptedRefreshToken: account.encryptedRefreshToken,
        tokenExpiresAt: account.tokenExpiresAt,
      });
      return { kind: 'oauth2', accessToken };
    }
    return { kind: 'password', pass: this.vault.decrypt(account.encryptedSecret) };
  }

  public getAccountStatus(): EmailAccountStatus {
    const row = this.store.db
      .prepare(`SELECT * FROM email_accounts WHERE id = 'default' LIMIT 1`)
      .get() as RawRow | undefined;

    if (!row) {
      return EmailAccountStatusSchema.parse({ connected: false });
    }

    return EmailAccountStatusSchema.parse({
      connected: true,
      email: String(row.email),
      provider: String(row.provider) as EmailProviderPreset,
      imapHost: String(row.imap_host),
      imapPort: Number(row.imap_port),
      smtpHost: String(row.smtp_host),
      smtpPort: Number(row.smtp_port),
      authMethod: row.auth_method === 'oauth2' ? 'oauth2' : 'password',
      ...(row.oauth_provider === 'google' || row.oauth_provider === 'microsoft'
        ? { oauthProvider: row.oauth_provider }
        : {}),
      ...(typeof row.last_sync_at === 'string' && row.last_sync_at
        ? { lastSyncAt: row.last_sync_at }
        : {}),
      ...(typeof row.last_error === 'string' && row.last_error
        ? { lastError: row.last_error }
        : {}),
    });
  }

  public async connectAndVerify(rawInput: ConnectEmailAccountInput): Promise<EmailAccountStatus> {
    const input = ConnectEmailAccountSchema.parse(rawInput);
    const email = input.email.toLowerCase();
    const preset = input.provider !== 'custom' ? EMAIL_PROVIDER_PRESETS[input.provider] : undefined;

    const imapHost = input.imapHost ?? preset?.imapHost;
    const imapPort = input.imapPort ?? preset?.imapPort ?? 993;
    const smtpHost = input.smtpHost ?? preset?.smtpHost;
    const smtpPort = input.smtpPort ?? preset?.smtpPort ?? 587;

    if (!imapHost || !smtpHost) {
      throw new MailError(400, 'Custom email provider requires imapHost and smtpHost');
    }

    const transporter = await this.smtpFactory({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: { user: email, pass: input.password },
    });
    try {
      await transporter.verify();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MailError(400, `SMTP verification failed: ${msg}`);
    } finally {
      transporter.close?.();
    }

    const imap = await this.imapFactory({
      host: imapHost,
      port: imapPort,
      secure: imapPort === 993,
      auth: { user: email, pass: input.password },
      logger: false,
    });
    if (typeof imap.on === 'function') {
      imap.on('error', () => {});
    }
    try {
      await imap.connect();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MailError(400, `IMAP verification failed: ${msg}`);
    } finally {
      try {
        await imap.logout();
      } catch {
        // Ignore logout errors during cleanup
      }
    }

    const encryptedSecret = this.vault.encrypt(input.password);
    const now = nowIso();

    this.store.db
      .prepare(
        `INSERT INTO email_accounts (
          id, email, provider, imap_host, imap_port, smtp_host, smtp_port,
          encrypted_secret, last_sync_at, last_error, created_at, updated_at
        ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          email = excluded.email,
          provider = excluded.provider,
          imap_host = excluded.imap_host,
          imap_port = excluded.imap_port,
          smtp_host = excluded.smtp_host,
          smtp_port = excluded.smtp_port,
          encrypted_secret = excluded.encrypted_secret,
          last_error = NULL,
          updated_at = excluded.updated_at`,
      )
      .run(email, input.provider, imapHost, imapPort, smtpHost, smtpPort, encryptedSecret, now, now);
    this.store.db
      .prepare(
        `UPDATE email_accounts SET auth_method = 'password', oauth_provider = NULL,
           encrypted_access_token = NULL, encrypted_refresh_token = NULL, token_expires_at = NULL
         WHERE id = 'default'`,
      )
      .run();

    await this.syncInbox();
    return this.getAccountStatus();
  }

  public async syncInbox(): Promise<EmailMessage[]> {
    const account = this.getStoredAccount();
    const authResolved = await this.resolveAccountAuth(account);

    const imap = await this.imapFactory({
      host: account.imapHost,
      port: account.imapPort,
      secure: account.imapPort === 993,
      auth:
        authResolved.kind === 'oauth2'
          ? { user: account.email, accessToken: authResolved.accessToken }
          : { user: account.email, pass: authResolved.pass },
      logger: false,
    });
    if (typeof imap.on === 'function') {
      imap.on('error', () => {});
    }

    const syncedMessages: EmailMessage[] = [];
    try {
      await imap.connect();
      const lock = await imap.getMailboxLock('INBOX');
      try {
        const mailboxObj =
          imap.mailbox && typeof imap.mailbox === 'object' ? imap.mailbox : undefined;
        const total = typeof mailboxObj?.exists === 'number' ? mailboxObj.exists : undefined;
        const range = total !== undefined ? `${Math.max(1, total - 24)}:*` : '1:*';

        if (total !== 0) {
          const collected: EmailMessage[] = [];
          for await (const rawMsg of imap.fetch(range, {
            uid: true,
            envelope: true,
            flags: true,
            source: true,
          })) {
            collected.push(this.normalizeFetchedMessage(rawMsg, account.email));
          }
          const latest = collected.slice(-25).reverse();
          syncedMessages.push(...latest);
        }
      } finally {
        lock.release();
      }

      const now = nowIso();
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        const upsertStmt = this.store.db.prepare(
          `INSERT INTO emails (
            id, uid, folder, from_addr, to_addr, subject, snippet, body, date, unread, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            uid = excluded.uid,
            from_addr = excluded.from_addr,
            to_addr = excluded.to_addr,
            subject = excluded.subject,
            snippet = excluded.snippet,
            body = excluded.body,
            date = excluded.date,
            unread = excluded.unread`,
        );

        for (const msg of syncedMessages) {
          upsertStmt.run(
            msg.id,
            msg.uid ?? null,
            msg.folder,
            msg.from,
            msg.to,
            msg.subject,
            msg.snippet,
            msg.body,
            msg.date,
            msg.unread ? 1 : 0,
            now,
          );
        }

        this.store.db
          .prepare(
            `UPDATE email_accounts SET last_sync_at = ?, last_error = NULL, updated_at = ? WHERE id = 'default'`,
          )
          .run(now, now);
        this.store.db.exec('COMMIT');
      } catch (err) {
        this.store.db.exec('ROLLBACK');
        throw err;
      }

      this.broadcast?.({ type: 'mail_synced', count: syncedMessages.length });
      return syncedMessages;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.db
        .prepare(`UPDATE email_accounts SET last_error = ?, updated_at = ? WHERE id = 'default'`)
        .run(message, nowIso());
      if (err instanceof MailError) throw err;
      throw new MailError(502, `IMAP sync failed: ${message}`);
    } finally {
      try {
        await imap.logout();
      } catch {
        // Ignore logout errors during cleanup
      }
    }
  }

  public listMessages(options: { folder?: 'inbox' | 'sent'; limit?: number } = {}): EmailMessage[] {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = options.folder
      ? (this.store.db
          .prepare(
            `SELECT * FROM emails WHERE folder = ? ORDER BY date DESC, created_at DESC LIMIT ?`,
          )
          .all(options.folder, limit) as RawRow[])
      : (this.store.db
          .prepare(`SELECT * FROM emails ORDER BY date DESC, created_at DESC LIMIT ?`)
          .all(limit) as RawRow[]);

    return rows.map((row) =>
      EmailMessageSchema.parse({
        id: String(row.id),
        ...(typeof row.uid === 'number' ? { uid: row.uid } : {}),
        folder: String(row.folder) as 'inbox' | 'sent',
        from: String(row.from_addr ?? ''),
        to: String(row.to_addr ?? ''),
        subject: String(row.subject ?? '(no subject)'),
        snippet: String(row.snippet ?? ''),
        body: String(row.body ?? ''),
        date: String(row.date ?? row.created_at),
        unread: Number(row.unread ?? 0) === 1,
      }),
    );
  }

  public async sendEmail(rawInput: SendEmailInput): Promise<EmailMessage> {
    const input = SendEmailSchema.parse(rawInput);
    const account = this.getStoredAccount();
    const authResolved = await this.resolveAccountAuth(account);

    const transporter = await this.smtpFactory({
      host: account.smtpHost,
      port: account.smtpPort,
      secure: account.smtpPort === 465,
      auth:
        authResolved.kind === 'oauth2'
          ? { type: 'OAuth2', user: account.email, accessToken: authResolved.accessToken }
          : { user: account.email, pass: authResolved.pass },
    });

    try {
      await transporter.sendMail({
        from: account.email,
        to: input.to,
        subject: input.subject,
        text: input.text,
        ...(input.html ? { html: input.html } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MailError(502, `SMTP send failed: ${msg}`);
    } finally {
      transporter.close?.();
    }

    const now = nowIso();
    const message = EmailMessageSchema.parse({
      id: `mail_sent_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
      folder: 'sent',
      from: account.email,
      to: input.to,
      subject: input.subject,
      snippet: makeSnippet(input.text),
      body: input.text,
      date: now,
      unread: false,
    });

    this.store.db
      .prepare(
        `INSERT INTO emails (
          id, uid, folder, from_addr, to_addr, subject, snippet, body, date, unread, created_at
        ) VALUES (?, NULL, 'sent', ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        message.id,
        message.from,
        message.to,
        message.subject,
        message.snippet,
        message.body,
        message.date,
        now,
      );

    return message;
  }

  public disconnect(): void {
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.db.prepare(`DELETE FROM emails`).run();
      this.store.db.prepare(`DELETE FROM email_accounts`).run();
      this.store.db.exec('COMMIT');
    } catch (err) {
      this.store.db.exec('ROLLBACK');
      throw err;
    }
  }

  private getStoredAccount(): {
    email: string;
    imapHost: string;
    imapPort: number;
    smtpHost: string;
    smtpPort: number;
    encryptedSecret: string;
    authMethod: 'password' | 'oauth2';
    oauthProvider?: OAuthProviderKey;
    encryptedAccessToken: string;
    encryptedRefreshToken: string;
    tokenExpiresAt: string;
  } {
    const row = this.store.db
      .prepare(`SELECT * FROM email_accounts WHERE id = 'default' LIMIT 1`)
      .get() as RawRow | undefined;

    if (!row) {
      throw new MailError(400, 'No email account connected. Connect IMAP/SMTP in the Mail tab first.');
    }

    return {
      email: String(row.email),
      imapHost: String(row.imap_host),
      imapPort: Number(row.imap_port),
      smtpHost: String(row.smtp_host),
      smtpPort: Number(row.smtp_port),
      encryptedSecret: String(row.encrypted_secret),
      authMethod: row.auth_method === 'oauth2' ? 'oauth2' : 'password',
      ...(row.oauth_provider === 'google' || row.oauth_provider === 'microsoft'
        ? { oauthProvider: row.oauth_provider as OAuthProviderKey }
        : {}),
      encryptedAccessToken: typeof row.encrypted_access_token === 'string' ? row.encrypted_access_token : '',
      encryptedRefreshToken: typeof row.encrypted_refresh_token === 'string' ? row.encrypted_refresh_token : '',
      tokenExpiresAt: typeof row.token_expires_at === 'string' ? row.token_expires_at : '',
    };
  }

  private normalizeFetchedMessage(
    raw: ImapFetchedMessageLike,
    fallbackAccountEmail: string,
  ): EmailMessage {
    let extractedText = raw.body?.trim() ?? '';
    let parsedHeaders: Record<string, string> = {};

    if (raw.source !== undefined) {
      const sourceText = Buffer.isBuffer(raw.source)
        ? raw.source.toString('utf8')
        : String(raw.source);
      const parsed = extractBodyFromMime(sourceText);
      parsedHeaders = parsed.headers;
      if (!extractedText) {
        extractedText = parsed.text;
      }
    }

    const from =
      formatAddressList(raw.envelope?.from) ||
      raw.from?.trim() ||
      parsedHeaders['from'] ||
      'unknown';
    const to =
      formatAddressList(raw.envelope?.to) ||
      raw.to?.trim() ||
      parsedHeaders['to'] ||
      fallbackAccountEmail;
    const subject =
      raw.envelope?.subject?.trim() ||
      raw.subject?.trim() ||
      parsedHeaders['subject'] ||
      '(no subject)';

    const rawDate = raw.envelope?.date ?? raw.date ?? parsedHeaders['date'];
    let dateIso = nowIso();
    if (rawDate instanceof Date && !Number.isNaN(rawDate.getTime())) {
      dateIso = rawDate.toISOString();
    } else if (typeof rawDate === 'string' && rawDate.trim()) {
      const ms = Date.parse(rawDate);
      if (Number.isFinite(ms)) {
        dateIso = new Date(ms).toISOString();
      }
    }

    const flagsList = raw.flags
      ? Array.isArray(raw.flags)
        ? raw.flags
        : Array.from(raw.flags)
      : [];
    const unread = !flagsList.some((flag) => flag.toLowerCase() === '\\seen');
    const uid = typeof raw.uid === 'number' && Number.isInteger(raw.uid) ? raw.uid : undefined;
    const id =
      uid !== undefined
        ? `imap_inbox_${uid}`
        : `imap_inbox_${crypto
            .createHash('sha256')
            .update(`${from}|${subject}|${dateIso}`)
            .digest('hex')
            .slice(0, 16)}`;

    return EmailMessageSchema.parse({
      id,
      ...(uid !== undefined ? { uid } : {}),
      folder: 'inbox',
      from,
      to,
      subject,
      snippet: makeSnippet(extractedText),
      body: extractedText,
      date: dateIso,
      unread,
    });
  }
}
