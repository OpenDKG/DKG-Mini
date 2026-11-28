// SPDX-License-Identifier: GPL-3.0-or-later
//
// Host and Origin policy for the daemon's HTTP and WebSocket API.
//
// Threat model: a drive-by web page in the user's browser (cross-origin fetch, form posts,
// WebSocket) and a DNS-rebinding host that resolves to 127.0.0.1. Both are browser
// contexts, so they always carry a foreign Origin or a foreign Host header.
//
// Policy, always on:
//   * Host allowlist (blocks DNS rebinding): loopback names, the bound address,
//     DAEMON_ALLOWED_HOSTS, plus hosts supplied by the caller (paired devices).
//   * Origin allowlist (blocks drive-by pages): the Tauri webview origins, the Vite
//     dev/preview origins, DAEMON_ALLOWED_ORIGINS, plus origins supplied by the caller
//     (paired devices). A disallowed Origin gets 403 and no CORS headers.
//   * A request without Origin that the browser marks as cross-site is refused too.
//
// This policy does not authenticate anybody: a non-browser client can forge both headers.
// Authentication is the device token (see device-auth.ts).

import type { IncomingMessage } from 'node:http';

/** Origins of the app's own front ends. Everything else must be added explicitly. */
export const BUILTIN_ALLOWED_ORIGINS: readonly string[] = [
  // Tauri v2 webview: macOS and Linux use the custom scheme, Windows (WebView2) uses http(s)://tauri.localhost.
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
  // Vite dev server (`pnpm dev`, the `pnpm dev:tauri` devUrl) and `vite preview`.
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(h)) return true;
  if (/^127(\.\d{1,3}){3}$/.test(h)) return true;
  if (h === '::ffff:127.0.0.1' || h === '[::ffff:127.0.0.1]') return true;
  return false;
}

/** Hostname part of a Host header value. Handles `[::1]:43110`, `host:port` and bare hosts. */
export function hostnameFromHostHeader(hostHeader: string): string {
  const value = hostHeader.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end > 0 ? value.slice(0, end + 1) : value;
  }
  const colon = value.lastIndexOf(':');
  if (colon > -1 && value.indexOf(':') === colon) return value.slice(0, colon);
  return value;
}

export function normalizeOrigin(raw: string): string | null {
  const value = raw.trim();
  if (!value || value === 'null') return null;
  try {
    const u = new URL(value);
    if (u.protocol === 'tauri:') return `tauri://${u.host.toLowerCase()}`;
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export class AccessDeniedError extends Error {
  public readonly status: number;
  public readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AccessDeniedError';
    this.status = status;
    this.code = code;
  }
}

export interface OriginPolicyOptions {
  boundHost: string;
  /** DAEMON_ALLOWED_HOSTS: extra hostnames (for a tunnel or reverse proxy). */
  allowedHosts?: readonly string[];
  /** DAEMON_ALLOWED_ORIGINS: extra browser origins (for a PWA hosted elsewhere). */
  allowedOrigins?: readonly string[];
  /** Extra allowed hostnames, read on every check (paired devices). */
  extraHosts?: () => Iterable<string | null | undefined>;
  /** Extra allowed origins, read on every check (paired devices). */
  extraOrigins?: () => Iterable<string | null | undefined>;
}

export class OriginPolicy {
  private readonly staticHosts = new Set<string>();
  private readonly staticOrigins = new Set<string>(BUILTIN_ALLOWED_ORIGINS);
  private readonly extraHosts: () => Iterable<string | null | undefined>;
  private readonly extraOrigins: () => Iterable<string | null | undefined>;

  constructor(options: OriginPolicyOptions) {
    const bound = options.boundHost.trim().toLowerCase();
    if (bound && bound !== '0.0.0.0' && bound !== '::' && bound !== '[::]') {
      this.staticHosts.add(bound.includes(':') && !bound.startsWith('[') ? `[${bound}]` : bound);
    }
    for (const h of options.allowedHosts ?? []) {
      this.staticHosts.add(hostnameFromHostHeader(h));
    }
    for (const o of options.allowedOrigins ?? []) {
      const n = normalizeOrigin(o);
      if (n) this.staticOrigins.add(n);
    }
    this.extraHosts = options.extraHosts ?? (() => []);
    this.extraOrigins = options.extraOrigins ?? (() => []);
  }

  public isBuiltinOrStaticOrigin(origin: string): boolean {
    const n = normalizeOrigin(origin);
    return n !== null && this.staticOrigins.has(n);
  }

  public isHostAllowed(hostHeader: string | undefined): boolean {
    if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
    const hostname = hostnameFromHostHeader(hostHeader);
    if (isLoopbackHostname(hostname)) return true;
    if (this.staticHosts.has(hostname)) return true;
    for (const h of this.extraHosts()) {
      if (h && h === hostname) return true;
    }
    return false;
  }

  public isOriginAllowed(origin: string): boolean {
    const n = normalizeOrigin(origin);
    if (!n) return false;
    if (this.staticOrigins.has(n)) return true;
    for (const o of this.extraOrigins()) {
      if (o && o === n) return true;
    }
    return false;
  }

  /** Throws 403 unless the Host header names this daemon (anti DNS rebinding). */
  public assertHost(req: IncomingMessage): void {
    if (!this.isHostAllowed(req.headers.host)) {
      throw new AccessDeniedError(403, 'HOST_NOT_ALLOWED', 'Host not allowed');
    }
  }

  /**
   * Browser-context check. Returns the Origin to echo in CORS headers, or null when the
   * request carries no Origin (non-browser client or same-origin navigation).
   * Throws 403 for a disallowed Origin, or for a cross-site request that hides its Origin.
   */
  public assertBrowserContext(req: IncomingMessage): string | null {
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string') {
      if (!this.isOriginAllowed(originHeader)) {
        throw new AccessDeniedError(403, 'ORIGIN_NOT_ALLOWED', 'Origin not allowed');
      }
      return originHeader;
    }
    const site = req.headers['sec-fetch-site'];
    if (site === 'cross-site' || site === 'same-site') {
      throw new AccessDeniedError(403, 'ORIGIN_NOT_ALLOWED', 'Cross-site request without Origin');
    }
    return null;
  }
}

/** True for `application/json` and `application/*+json`, with or without parameters. */
export function isJsonContentType(contentType: string | undefined): boolean {
  if (typeof contentType !== 'string') return false;
  const mime = contentType.split(';')[0]!.trim().toLowerCase();
  return mime === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/.test(mime);
}

/**
 * Service URLs that receive credentials or user content (#21): https anywhere, or plain http
 * only on a loopback host. Plain http to another machine would send tokens in clear text.
 */
export function isHttpsOrLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && isLoopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

/** Minimum estimated entropy of an explicit token for a non-loopback bind (#6). */
export const MIN_BIND_TOKEN_BITS = 100;

/**
 * Why an operator-chosen DEVICE_BEARER_TOKEN is too weak for a non-loopback bind, or null.
 * Length alone let 32 x "a" pass; this also needs an empirical (Shannon) estimate of at least
 * MIN_BIND_TOKEN_BITS, which random base64url or hex of 32+ characters clears and repeated or
 * low-variety strings do not. `openssl rand -base64 32` or `node -e "..randomBytes(32).."` work.
 */
export function bindTokenWeakness(token: string): string | null {
  const t = token.trim();
  if (t.length < 32) return 'at least 32 characters';
  const counts = new Map<string, number>();
  for (const ch of t) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bitsPerChar = 0;
  for (const n of counts.values()) {
    const p = n / t.length;
    bitsPerChar -= p * Math.log2(p);
  }
  if (bitsPerChar * t.length < MIN_BIND_TOKEN_BITS) return `random-looking content (about ${MIN_BIND_TOKEN_BITS} bits or more)`;
  return null;
}
