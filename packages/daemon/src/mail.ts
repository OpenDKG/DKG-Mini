import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EmailAccountStatusSchema,
  EmailMessageSchema,
  EmailProviderPresetSchema,
  type DaemonWsEvent,
  type EmailAccountStatus,
  type EmailMessage,
  type EmailProviderPreset,
} from '@dkg-mini/shared';
import { z } from 'zod';
import type { DaemonStore } from './db.js';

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
  auth: {
    user: string;
    pass: string;
  };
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
  auth: {
    user: string;
    pass: string;
  };
}

export type SmtpFactory = (
  config: SmtpConnectConfig,
) => SmtpTransportLike | Promise<SmtpTransportLike>;

export class MailError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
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
}

export class EmailService {
  private readonly store: DaemonStore;
  private readonly vault: LocalSecretVault;
  private readonly broadcast?: (event: DaemonWsEvent) => void;
  private readonly imapFactory: ImapFactory;
  private readonly smtpFactory: SmtpFactory;

  constructor(options: EmailServiceOptions) {
    this.store = options.store;
    this.vault = new LocalSecretVault(options.dataDir);
    this.broadcast = options.broadcast;
    this.imapFactory = options.imapFactory ?? defaultImapFactory;
    this.smtpFactory = options.smtpFactory ?? defaultSmtpFactory;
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

    await this.syncInbox();
    return this.getAccountStatus();
  }

  public async syncInbox(): Promise<EmailMessage[]> {
    const account = this.getStoredAccount();
    const password = this.vault.decrypt(account.encryptedSecret);

    const imap = await this.imapFactory({
      host: account.imapHost,
      port: account.imapPort,
      secure: account.imapPort === 993,
      auth: { user: account.email, pass: password },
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
    const password = this.vault.decrypt(account.encryptedSecret);

    const transporter = await this.smtpFactory({
      host: account.smtpHost,
      port: account.smtpPort,
      secure: account.smtpPort === 465,
      auth: { user: account.email, pass: password },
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
