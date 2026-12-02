// SPDX-License-Identifier: GPL-3.0-or-later
//
// Authentication for the daemon API (#6): every route needs a bearer token.
//
//   * Install token: DEVICE_BEARER_TOKEN if set, else a random secret created on first start
//     in <dataDir>/device-token (mode 0600). The desktop shell reads it from the connection
//     file and hands it to its own webview; the Vite dev proxy and the MCP stdio bridge read
//     the same file. Browsers cannot read it, and neither can other OS users.
//   * Device tokens: a browser PWA (phone, another computer) gets its own token by an explicit
//     pairing step: the owner creates a one-time code (install token only), the device posts
//     the code to /api/pairing/complete. Only a SHA-256 of each device token is stored, and each
//     device can be revoked. The Origin and Host a device paired from are trusted afterwards.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { hostnameFromHostHeader, isLoopbackHostname, normalizeOrigin } from './access-control.js';
import type { DaemonStore } from './db.js';

export const DEVICE_TOKEN_FILE = 'device-token';
export const CONNECTION_FILE = 'connection.json';
const PAIRED_DEVICES_SETTING = 'paired_devices_v1';
const PAIRING_CODE_TTL_MS = 5 * 60_000;
const PAIRING_CODE_MAX_FAILURES = 5;
/** Wrong guesses one untrusted source (Origin + Host) may make before it is refused. */
const PAIRING_UNTRUSTED_MAX_PER_SOURCE = 5;
/** All untrusted sources together; past this the code is burned (bounds a spoofing guesser). */
const PAIRING_UNTRUSTED_MAX_TOTAL = 50;
const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const WS_TICKET_TTL_MS = 30_000;
const WS_TICKET_MAX_OUTSTANDING = 256;

function newSecret(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function restrictFileMode(file: string): void {
  if (process.platform === 'win32') return; // NTFS ACLs: see #20 / #49 for the Windows data dir.
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // best effort
  }
}

/** Atomically write a 0600 file (temp file + rename). */
function writePrivateFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
  restrictFileMode(file);
}

/**
 * The install token: DEVICE_BEARER_TOKEN when configured, else `<dataDir>/device-token`,
 * created on first start and reused afterwards.
 */
export function resolveInstallToken(dataDir: string, configured: string): string {
  if (configured.trim()) return configured.trim();
  if (dataDir === ':memory:') return newSecret();
  const file = path.join(dataDir, DEVICE_TOKEN_FILE);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) {
      restrictFileMode(file);
      return existing;
    }
  } catch {
    // missing: create it
  }
  const token = newSecret();
  writePrivateFile(file, `${token}\n`);
  return token;
}

// -----------------------------------------------------------------------------
// Connection file: {url, token, pid, updatedAt}, written after listen() succeeds.
// -----------------------------------------------------------------------------

export interface ConnectionFileContents {
  url: string;
  token: string;
  pid: number;
  updatedAt: string;
}

/** Where this daemon writes its connection file: DKG_MINI_CONNECTION_FILE, else <dataDir>/connection.json. */
export function connectionFilePathFor(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DKG_MINI_CONNECTION_FILE?.trim();
  return override ? path.resolve(override) : path.join(dataDir, CONNECTION_FILE);
}

/** OS app-local data dir the Tauri shell uses for a given bundle identifier. */
function appLocalDataDir(env: NodeJS.ProcessEnv, id = 'org.opendkg.sidekick'): string {
  if (process.platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), id);
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', id);
  }
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), id);
}

/** Where clients look for a running daemon, in order. */
export function connectionFileCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  if (env.DKG_MINI_CONNECTION_FILE?.trim()) out.push(path.resolve(env.DKG_MINI_CONNECTION_FILE.trim()));
  if (env.DKG_MINI_DATA_DIR?.trim()) out.push(path.join(path.resolve(env.DKG_MINI_DATA_DIR.trim()), CONNECTION_FILE));
  out.push(path.join(os.homedir(), '.dkg-mini', CONNECTION_FILE));
  out.push(path.join(appLocalDataDir(env, 'org.opendkg.sidekick'), CONNECTION_FILE));
  out.push(path.join(appLocalDataDir(env, 'org.origintrail.dkgmini'), CONNECTION_FILE));
  return Array.from(new Set(out));
}

export function writeConnectionFile(file: string, contents: Omit<ConnectionFileContents, 'updatedAt'>): void {
  const full: ConnectionFileContents = { ...contents, updatedAt: new Date().toISOString() };
  writePrivateFile(file, `${JSON.stringify(full, null, 2)}\n`);
}

export function readConnectionFile(file: string): ConnectionFileContents | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ConnectionFileContents>;
    if (typeof parsed.url === 'string' && typeof parsed.token === 'string' && parsed.token) {
      return parsed as ConnectionFileContents;
    }
  } catch {
    // missing or unreadable
  }
  return null;
}

/**
 * Whether `pid` is a running process of this user that looks like the daemon. A connection
 * file left by a crash names a dead pid; trusting it would send the token to whatever process
 * now holds that port. EPERM means another user's process, which is not our daemon either. On
 * Linux the command line must also look like the daemon (a `dkg-mini*` binary or an `index.js`/
 * `index.ts` entry argument).
 */
export function isDaemonProcessAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const [exe = '', ...args] = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      const looksLikeDaemon =
        /^dkg-mini/i.test(path.basename(exe)) || args.some((a) => /(^|[\\/])index\.(js|ts|mjs)$/.test(a));
      if (exe && !looksLikeDaemon) return false;
    } catch {
      // /proc not readable: the signal check above is all we have
    }
  }
  return true;
}

/** First connection file among the candidates whose daemon process is still running. */
export function findConnection(env: NodeJS.ProcessEnv = process.env): ConnectionFileContents | null {
  for (const file of connectionFileCandidates(env)) {
    const c = readConnectionFile(file);
    if (c && isDaemonProcessAlive(c.pid)) return c;
  }
  return null;
}

/** Remove the connection file if it still belongs to this process. */
export function removeConnectionFile(file: string, pid = process.pid): void {
  const c = readConnectionFile(file);
  if (c && c.pid === pid) {
    try {
      fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

// -----------------------------------------------------------------------------
// Principals, paired devices and pairing codes
// -----------------------------------------------------------------------------

export type AuthPrincipal = { kind: 'install' } | { kind: 'device'; deviceId: string };

export interface PairedDevice {
  id: string;
  name: string;
  tokenHash: string;
  origin: string | null;
  host: string | null;
  createdAt: string;
}

export type PublicPairedDevice = Omit<PairedDevice, 'tokenHash'>;

export class PairingError extends Error {
  public readonly status: number;
  public readonly code: string;
  constructor(rateLimited = false) {
    super(rateLimited ? 'Too many wrong pairing codes from here; ask for a new code' : 'Pairing code is invalid or expired');
    this.name = 'PairingError';
    this.status = rateLimited ? 429 : 401;
    this.code = rateLimited ? 'PAIRING_RATE_LIMITED' : 'PAIRING_CODE_INVALID';
  }
}

export interface DeviceAuthOptions {
  store: DaemonStore;
  installToken: string;
  now?: () => number;
}

export class DeviceAuth {
  private readonly store: DaemonStore;
  private readonly installToken: string;
  private readonly now: () => number;
  private pairing: {
    code: string;
    expiresAt: number;
    /** Wrong guesses from trusted contexts (the app, loopback): five burn the code. */
    failures: number;
    /** Wrong guesses per untrusted source; they never burn the code on their own. */
    untrusted: Map<string, number>;
    untrustedTotal: number;
  } | null = null;
  private readonly wsTickets = new Map<string, { expiresAt: number; principal: AuthPrincipal }>();

  constructor(options: DeviceAuthOptions) {
    this.store = options.store;
    this.installToken = options.installToken;
    this.now = options.now ?? Date.now;
  }

  public authenticateToken(token: string | null | undefined): AuthPrincipal | null {
    const value = token?.trim();
    if (!value) return null;
    if (timingSafeEqualStr(value, this.installToken)) return { kind: 'install' };
    const hash = sha256Hex(value);
    for (const d of this.devices()) {
      if (timingSafeEqualStr(hash, d.tokenHash)) return { kind: 'device', deviceId: d.id };
    }
    return null;
  }

  /** `Authorization: Bearer <token>` only; tokens are never read from the URL. */
  public authenticateRequest(req: IncomingMessage): AuthPrincipal | null {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    return this.authenticateToken(header.slice('Bearer '.length));
  }

  /**
   * WebSocket tickets (#24): browsers cannot send headers on a WebSocket, so instead of a
   * long-lived token in the URL they POST (with the bearer token) for a one-time ticket that
   * is valid for 30 seconds and put that in `?ticket=`.
   */
  public issueWsTicket(principal: AuthPrincipal): { ticket: string; expiresAt: string } {
    const t = this.now();
    for (const [k, v] of this.wsTickets) if (v.expiresAt < t) this.wsTickets.delete(k);
    while (this.wsTickets.size >= WS_TICKET_MAX_OUTSTANDING) {
      const oldest = this.wsTickets.keys().next().value as string;
      this.wsTickets.delete(oldest);
    }
    const ticket = newSecret(24);
    const expiresAt = t + WS_TICKET_TTL_MS;
    this.wsTickets.set(ticket, { expiresAt, principal });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Single use: the ticket is deleted on the first attempt, valid or not. */
  public redeemWsTicket(ticket: string | null | undefined): AuthPrincipal | null {
    if (!ticket) return null;
    const entry = this.wsTickets.get(ticket);
    if (!entry) return null;
    this.wsTickets.delete(ticket);
    if (entry.expiresAt < this.now()) return null;
    if (entry.principal.kind === 'device' && !this.isDeviceActive(entry.principal.deviceId)) return null;
    return entry.principal;
  }

  public isDeviceActive(deviceId: string): boolean {
    return this.devices().some((d) => d.id === deviceId);
  }

  /** Hosts and origins that paired devices connected from (fed into OriginPolicy). */
  public pairedHosts(): string[] {
    return this.devices().map((d) => d.host).filter((h): h is string => Boolean(h));
  }

  public pairedOrigins(): string[] {
    return this.devices().map((d) => d.origin).filter((o): o is string => Boolean(o));
  }

  /** Create a one-time pairing code (replaces any previous one). */
  public startPairing(): { code: string; expiresAt: string } {
    const bytes = crypto.randomBytes(10);
    let raw = '';
    for (let i = 0; i < 10; i++) raw += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length];
    const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
    const expiresAt = this.now() + PAIRING_CODE_TTL_MS;
    this.pairing = { code, expiresAt, failures: 0, untrusted: new Map(), untrustedTotal: 0 };
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  public cancelPairing(): void {
    this.pairing = null;
  }

  /**
   * Exchange a pairing code for a device token. The code is single use and expires after five
   * minutes. Five wrong guesses from a trusted context (one that passes the Host and Origin
   * checks) burn it. Guesses from an untrusted context (any web page, a tunnel) are counted per
   * source: five wrong ones refuse that source (429) but leave the owner's code usable, so a
   * drive-by page cannot deny pairing; fifty from all such sources together burn the code.
   */
  public completePairing(input: {
    code: string;
    deviceName?: string;
    origin?: string;
    hostHeader?: string;
    /** Whether the request passed the Host and Origin checks; default true (direct callers). */
    trusted?: boolean;
    /** Key of an untrusted source, e.g. `${origin}|${host}`. */
    sourceKey?: string;
  }): { token: string; device: PublicPairedDevice } {
    const active = this.pairing;
    if (!active || active.expiresAt < this.now()) {
      this.pairing = null;
      throw new PairingError();
    }
    const trusted = input.trusted ?? true;
    const sourceKey = input.sourceKey ?? 'unknown';
    if (!trusted && (active.untrusted.get(sourceKey) ?? 0) >= PAIRING_UNTRUSTED_MAX_PER_SOURCE) {
      throw new PairingError(true);
    }
    const provided = input.code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!timingSafeEqualStr(provided, active.code.replace('-', ''))) {
      if (trusted) {
        active.failures += 1;
        if (active.failures >= PAIRING_CODE_MAX_FAILURES) this.pairing = null;
      } else {
        active.untrusted.set(sourceKey, (active.untrusted.get(sourceKey) ?? 0) + 1);
        active.untrustedTotal += 1;
        if (active.untrustedTotal >= PAIRING_UNTRUSTED_MAX_TOTAL) this.pairing = null;
      }
      throw new PairingError();
    }
    this.pairing = null;

    const token = newSecret();
    const origin = input.origin ? normalizeOrigin(input.origin) : null;
    const hostname = input.hostHeader ? hostnameFromHostHeader(input.hostHeader) : '';
    const device: PairedDevice = {
      id: `dev_${crypto.randomBytes(6).toString('hex')}`,
      name: (input.deviceName ?? '').trim().slice(0, 64) || 'Paired device',
      tokenHash: sha256Hex(token),
      origin,
      host: hostname && !isLoopbackHostname(hostname) ? hostname : null,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.save([...this.devices(), device]);
    return { token, device: toPublic(device) };
  }

  public listDevices(): PublicPairedDevice[] {
    return this.devices().map(toPublic);
  }

  public revokeDevice(id: string): boolean {
    const all = this.devices();
    const next = all.filter((d) => d.id !== id);
    if (next.length === all.length) return false;
    this.save(next);
    for (const [k, v] of this.wsTickets) {
      if (v.principal.kind === 'device' && v.principal.deviceId === id) this.wsTickets.delete(k);
    }
    return true;
  }

  private devices(): PairedDevice[] {
    const raw = this.store.getSetting(PAIRED_DEVICES_SETTING);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as PairedDevice[]) : [];
    } catch {
      return [];
    }
  }

  private save(devices: PairedDevice[]): void {
    this.store.setSetting(PAIRED_DEVICES_SETTING, JSON.stringify(devices));
  }
}

function toPublic(d: PairedDevice): PublicPairedDevice {
  const { tokenHash: _hash, ...rest } = d;
  return rest;
}
