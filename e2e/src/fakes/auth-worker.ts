// SPDX-License-Identifier: GPL-3.0-or-later
// The repo's real auth-worker handler, run locally on a node:sqlite stand-in for Cloudflare D1 with
// DEV_RETURN_OTP=1. It never contacts auth.opendkg.org and sends no mail.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { AUTH_WORKER_DIR, requireBuilt } from '../harness/env.js';
import { listenOnFreePort } from '../harness/ports.js';

export interface LocalAuth {
  url: string;
  call(method: string, route: string, body?: unknown): Promise<{ status: number; data: any }>;
  close(): Promise<void>;
}

export async function startLocalAuth(): Promise<LocalAuth> {
  const entry = path.join(AUTH_WORKER_DIR, 'dist/index.js');
  requireBuilt(entry);
  const worker: any = await import(pathToFileURL(entry).href);
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(path.join(AUTH_WORKER_DIR, 'schema.sql'), 'utf8'));
  const statement = (sql: string, params: any[] = []): any => ({
    bind: (...values: any[]) => statement(sql, values),
    async first(column?: string) {
      const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
      return row ? (column ? row[column] : { ...row }) : null;
    },
    async all() {
      return { success: true, results: db.prepare(sql).all(...params).map((r) => ({ ...(r as object) })) };
    },
    async run() {
      return { success: true, meta: { changes: Number(db.prepare(sql).run(...params).changes) } };
    },
  });
  const env = { DB: { prepare: (sql: string) => statement(sql) }, DEV_RETURN_OTP: '1' };
  let url = '';
  let client = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const request = new Request(`${url}${req.url}`, {
      method: req.method,
      // A different client address per request keeps the worker's per-IP limits out of the way.
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': `203.0.113.${(client++ % 250) + 1}` },
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
    });
    const response: Response = await worker.handleRequest(request, env);
    res.writeHead(response.status, { 'content-type': 'application/json' });
    res.end(await response.text());
  });
  url = `http://127.0.0.1:${await listenOnFreePort(server, '127.0.0.1')}`;
  return {
    url,
    async call(method, route, body) {
      const res = await fetch(`${url}${route}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
