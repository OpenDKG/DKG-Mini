// SPDX-License-Identifier: GPL-3.0-or-later
//
// Serves the built UI (packages/ui/dist) so a phone or another browser reaching the daemon
// through Tailscale Serve or a Cloudflare Tunnel has a PWA to load. The files are public
// static assets with no secrets in them; every API call they make still needs a device token
// obtained by pairing (#6).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

/**
 * DKG_MINI_UI_DIR if set (empty or "off" disables serving), else packages/ui/dist next to
 * this package when it has been built. Returns null when there is nothing to serve.
 */
export function resolveUiDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.DKG_MINI_UI_DIR;
  if (configured !== undefined) {
    const v = configured.trim();
    if (!v || v.toLowerCase() === 'off' || v === '0') return null;
    return fs.existsSync(path.join(v, 'index.html')) ? path.resolve(v) : null;
  }
  const here = path.dirname(fileURLToPath(import.meta.url)); // packages/daemon/{src,dist}
  const candidate = path.resolve(here, '..', '..', 'ui', 'dist');
  return fs.existsSync(path.join(candidate, 'index.html')) ? candidate : null;
}

/** True for paths the static server may answer (never the API, MCP or WebSocket paths). */
export function isStaticUiPath(pathname: string): boolean {
  return !(pathname.startsWith('/api/') || pathname === '/api' || pathname === '/mcp' || pathname === '/ws');
}

/** Serve a GET/HEAD for the UI. Returns false when the request is not a UI file. */
export function serveStaticUi(
  uiDir: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes('\0')) return false;
  const rel = path.posix.normalize(decoded).replace(/^\/+/, '');
  if (rel.split('/').some((seg) => seg.startsWith('.'))) return false;

  let file = path.resolve(uiDir, rel || 'index.html');
  if (file !== uiDir && !file.startsWith(uiDir + path.sep)) return false;

  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = undefined;
  }
  if (stat?.isDirectory()) {
    file = path.join(file, 'index.html');
    try {
      stat = fs.statSync(file);
    } catch {
      stat = undefined;
    }
  }
  if (!stat || !stat.isFile()) {
    // SPA fallback for client-side routes; real missing assets stay 404.
    if (path.extname(rel)) return false;
    file = path.join(uiDir, 'index.html');
    stat = fs.statSync(file);
  }

  const ext = path.extname(file).toLowerCase();
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[ext] ?? 'application/octet-stream');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  const base = path.basename(file);
  res.setHeader(
    'Cache-Control',
    ext === '.html' || base === 'sw.js' || base.startsWith('workbox-') || ext === '.webmanifest'
      ? 'no-cache'
      : 'public, max-age=31536000, immutable',
  );
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  fs.createReadStream(file).pipe(res);
  return true;
}
