// SPDX-License-Identifier: GPL-3.0-or-later
// Real OriginTrail DKG V10 node(s). Each node sits behind a local pass-through that records what the
// daemons send (never headers), so wire assertions work the same as on the stand-in.
import fs from 'node:fs';
import http from 'node:http';
import { dkgNodeUrls } from '../harness/env.js';
import { listenOnFreePort } from '../harness/ports.js';
import type { Transport, WireEntry } from './types.js';

export function dkgTokens(): string[] {
  const inline = process.env.DKG_NODE_TOKENS || process.env.DKG_NODE_TOKEN;
  if (inline) return inline.split(',').map((s) => s.trim());
  const files = (process.env.DKG_NODE_TOKEN_FILE || '').split(',').filter(Boolean);
  return files.map((f) => fs.readFileSync(f.trim(), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim() ?? '');
}

export async function nodeCall(index: number, method: string, route: string, body?: unknown): Promise<{ status: number; data: any }> {
  const urls = dkgNodeUrls();
  const token = dkgTokens()[index % Math.max(1, dkgTokens().length)];
  const res = await fetch(`${urls[index % urls.length]}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, data };
}

export async function startDkgTransport(contextGraphId: string): Promise<Transport> {
  const urls = dkgNodeUrls();
  const tokens = dkgTokens();
  const wire: WireEntry[] = [];
  const servers: http.Server[] = [];
  const proxies: string[] = [];
  for (let i = 0; i < urls.length; i++) {
    // Documented set-up step for a node: the team context graph exists, local only, nothing on chain.
    const created = await nodeCall(i, 'POST', '/api/context-graph/create', { id: contextGraphId, name: contextGraphId, register: false });
    if (created.status !== 200 && created.status !== 409) {
      throw new Error(`DKG node ${i} refused to create context graph: ${created.status} ${JSON.stringify(created.data).slice(0, 300)}`);
    }
    const target = new URL(urls[i]!);
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const payload = Buffer.concat(chunks);
      let body: any = payload.toString('utf8');
      try {
        body = body ? JSON.parse(body) : undefined;
      } catch {
        // keep raw
      }
      const upstream = http.request(
        { hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } },
        (answer) => {
          wire.push({ at: Date.now(), method: req.method ?? 'GET', path: req.url ?? '/', status: answer.statusCode ?? 0, body });
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      upstream.on('error', () => res.destroy());
      upstream.end(payload);
    });
    const port = await listenOnFreePort(server, '::1');
    servers.push(server);
    proxies.push(`http://[::1]:${port}`);
  }
  return {
    mode: 'dkg',
    label: `REAL DKG node(s): ${urls.length}`,
    contextGraphId,
    endpoint: (index) => ({
      url: proxies[index % proxies.length]!,
      token: tokens.length ? tokens[index % tokens.length] : undefined,
    }),
    wire,
    close: async () => {
      for (const s of servers) {
        s.closeAllConnections();
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    },
  };
}
