// SPDX-License-Identifier: GPL-3.0-or-later
// The built UI served the way the Vite dev proxy serves it, plus a Playwright browser for it.
// The proxy adds the device token (as the desktop shell would) and drops Origin, so the journeys
// stay valid if the daemon starts to require a token. Access control is not under test here.
// A stopped daemon drops the connection, as a direct "connection refused" would.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { Daemon } from '../harness/daemon.js';
import { UI_DIST, artifactPath, requireBuilt, sleep } from '../harness/env.js';
import { listenOnFreePort } from '../harness/ports.js';

export interface ViewportProfile {
  name: 'sidecar' | 'phone';
  width: number;
  height: number;
  mobile: boolean;
}

export const VIEWPORTS: Record<ViewportProfile['name'], ViewportProfile> = {
  sidecar: { name: 'sidecar', width: 450, height: 660, mobile: false },
  phone: { name: 'phone', width: 390, height: 844, mobile: true },
};

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

async function startUiServer(daemon: Daemon): Promise<{ url: string; close: () => Promise<void> }> {
  requireBuilt(path.join(UI_DIST, 'index.html'));
  const sockets = new Set<net.Socket>();
  const upstreamHeaders = (headers: http.IncomingHttpHeaders) => {
    const { origin: _origin, ...rest } = headers;
    return { ...rest, host: `127.0.0.1:${daemon.port}`, authorization: `Bearer ${daemon.token}` };
  };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://ui').pathname;
    if (pathname.startsWith('/api') || pathname === '/mcp') {
      const upstream = http.request({ host: '127.0.0.1', port: daemon.port, path: req.url, method: req.method, headers: upstreamHeaders(req.headers) }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      });
      upstream.on('error', () => req.socket.destroy());
      req.pipe(upstream);
      return;
    }
    let file = path.join(UI_DIST, path.normalize(pathname));
    if (!file.startsWith(UI_DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(UI_DIST, 'index.html');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/ws', 'http://ui');
    url.searchParams.set('token', daemon.token);
    const upstream = net.connect(daemon.port, '127.0.0.1', () => {
      const headers = Object.entries(upstreamHeaders(req.headers)).map(([k, v]) => `${k}: ${v}`).join('\r\n');
      upstream.write(`GET ${url.pathname}${url.search} HTTP/1.1\r\n${headers}\r\n\r\n`);
      upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    sockets.add(upstream);
    upstream.on('close', () => socket.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  server.on('connection', (s) => sockets.add(s));
  const port = await listenOnFreePort(server, '127.0.0.1');
  return {
    url: `http://127.0.0.1:${port}/`,
    close: async () => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export class UiSession {
  private step = 0;
  /** Requests the page tried to make off this machine (all are blocked). */
  readonly external: string[] = [];
  readonly pageErrors: string[] = [];

  private constructor(
    readonly profile: ViewportProfile,
    readonly daemon: Daemon,
    readonly url: string,
    private readonly browser: Browser,
    readonly context: BrowserContext,
    private readonly closeServer: () => Promise<void>,
  ) {}

  static async start(profile: ViewportProfile, daemon: Daemon): Promise<UiSession> {
    const server = await startUiServer(daemon);
    const browser = await chromium.launch(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {});
    const context = await browser.newContext({
      viewport: { width: profile.width, height: profile.height },
      isMobile: profile.mobile,
      hasTouch: profile.mobile,
      serviceWorkers: 'block',
      timezoneId: 'UTC',
      locale: 'en-US',
    });
    context.setDefaultTimeout(8_000);
    const session = new UiSession(profile, daemon, server.url, browser, context, server.close);
    await context.route((u) => !['127.0.0.1', 'localhost'].includes(u.hostname), (route) => {
      session.external.push(new URL(route.request().url()).hostname);
      return route.abort();
    });
    context.on('page', (page) => page.on('pageerror', (e) => session.pageErrors.push(e.message)));
    return session;
  }

  /** A fresh page with the app loaded. */
  async open(): Promise<Page> {
    const page = await this.context.newPage();
    await page.goto(this.url, { waitUntil: 'networkidle' });
    await page.locator('textarea').last().waitFor();
    await sleep(500);
    return page;
  }

  async shot(page: Page, name: string): Promise<void> {
    this.step += 1;
    await sleep(350); // let transitions finish
    await page.screenshot({ path: artifactPath('ui', this.profile.name, `${String(this.step).padStart(2, '0')}-${name}.png`) });
  }

  async close(): Promise<void> {
    await this.context.close();
    await this.browser.close();
    await this.closeServer();
  }
}

export type ModeName = 'Note' | 'Sticky' | 'Remind' | 'Plan' | 'Chat' | 'Handoff';

export async function gotoMode(page: Page, mode: ModeName): Promise<void> {
  await page.getByRole('button', { name: new RegExp(`^(\\d+ )?${mode}$`) }).last().click();
  await sleep(500);
}

export async function compose(page: Page, text: string): Promise<void> {
  const box = page.locator('textarea').last();
  await box.fill(text);
  await sleep(250);
  await box.press('Enter');
}

export const bodyText = (page: Page): Promise<string> => page.locator('body').innerText();
