// SPDX-License-Identifier: GPL-3.0-or-later
//
// Since #6 every API call needs a bearer token. Tests that exercise features (not auth)
// import `createDaemonApp`, `fetch` and `WebSocket` from here instead of the globals:
//   * createDaemonApp: the real one, but listen() remembers `http://<host>:<port>` -> app.authToken.
//   * fetch / WebSocket: add `Authorization: Bearer <that token>` for remembered daemons when the
//     test did not set an Authorization header itself. Other URLs pass through untouched.
// Tests about authentication keep using the global fetch so nothing is added behind their back.
//
// Moving an existing HTTP test over (a test that now fails with 401 after #6):
//
//   import { createDaemonApp, fetch, WebSocket } from './helpers/authed-daemon.js';
//   const app = createDaemonApp({ config, dataDir, startSchedulers: false, uiDir: null });
//   const { port } = await app.listen();            // remembers this origin's token
//   await fetch(`http://127.0.0.1:${port}/api/items`); // Authorization added for you
//
// JSON bodies need `Content-Type: application/json` (#4: other types get 415 from readJsonBody).
// Binary routes must not go through readJsonBody; they read the stream themselves, and the
// helper adds only the header, so a binary body works unchanged:
//
//   await fetch(`${base}/api/captures/uploads/${id}?offset=0`, {
//     method: 'PUT',
//     headers: { 'Content-Type': 'application/octet-stream' },
//     body: new Uint8Array(chunk),
//   });
//
// To call as someone else (a paired device, an MCP agent, nobody), set `Authorization`
// yourself; the helper never overrides it. WebSocket: `new WebSocket(url)` from here sends the
// header on the upgrade.

import { createDaemonApp as realCreateDaemonApp, type CreateDaemonAppOptions, type DaemonApp } from '../../server.js';

const tokensByOrigin = new Map<string, string>();

export function createDaemonApp(options?: CreateDaemonAppOptions): DaemonApp {
  const app = realCreateDaemonApp(options);
  const listen = app.listen;
  app.listen = async () => {
    const addr = await listen();
    const host = addr.host.includes(':') ? `[${addr.host}]` : addr.host;
    tokensByOrigin.set(`http://${host}:${addr.port}`, app.authToken);
    tokensByOrigin.set(`http://localhost:${addr.port}`, app.authToken);
    return addr;
  };
  return app;
}

function tokenFor(url: string): string | undefined {
  try {
    const u = new URL(url);
    return tokensByOrigin.get(`${u.protocol.replace(/^ws/, 'http')}//${u.host}`);
  } catch {
    return undefined;
  }
}

export const fetch: typeof globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const token = tokenFor(url);
  if (!token) return globalThis.fetch(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
  return globalThis.fetch(input, { ...init, headers });
};

export class WebSocket extends globalThis.WebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    const token = tokenFor(String(url));
    if (token) {
      super(url, { protocols, headers: { Authorization: `Bearer ${token}` } } as unknown as string[]);
    } else {
      super(url, protocols);
    }
  }
}
