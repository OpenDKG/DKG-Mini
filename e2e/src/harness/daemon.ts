// SPDX-License-Identifier: GPL-3.0-or-later
// One real daemon process with its own data dir, HOME and device token.
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DAEMON_ENTRY, E2E_DIR, artifactPath, requireBuilt, sleep } from './env.js';
import { freePort } from './ports.js';

/** An address nothing listens on. [::1] also stops the daemon's localhost port rediscovery (#87). */
export const CLOSED_URL = 'http://[::1]:1';

export interface ApiReply<T = any> {
  status: number;
  data: T;
}

export interface WsEvent {
  type: string;
  receivedAt: number;
  [key: string]: any;
}

export interface WsTap {
  events: WsEvent[];
  waitFor(match: (e: WsEvent) => boolean, timeoutMs?: number): Promise<WsEvent | undefined>;
  close(): void;
}

export interface DaemonOptions {
  name: string;
  env?: Record<string, string>;
  /**
   * Default: behave like a new install and use the token the daemon writes to its connection file
   * (#198). A build that writes none gets a random DEVICE_BEARER_TOKEN instead.
   * 'none': set nothing and send nothing unless the daemon wrote a token (see freshInstallToken).
   */
  token?: 'none';
  dataDir?: string;
}

/**
 * A WebSocket with request headers (Node's client accepts them). Both the current build and #198
 * take the token this way; #198 no longer accepts it in the URL.
 */
export function openSocket(url: string, headers: Record<string, string> = {}): WebSocket {
  return new WebSocket(url, { headers } as unknown as string[]);
}

const running = new Set<Daemon>();
process.on('exit', () => {
  for (const d of running) d.proc?.kill('SIGKILL');
});

export class Daemon {
  readonly name: string;
  readonly root: string;
  readonly dataDir: string;
  readonly home: string;
  readonly netLog: string;
  readonly logFile: string;
  /** The token the harness sends. */
  token = '';
  /** DEVICE_BEARER_TOKEN given to the process; empty on a build that creates its own. */
  private configuredToken = '';
  private readonly tokenMode: DaemonOptions['token'];
  /** True when the token came from the daemon's connection file. */
  usesConnectionFile = false;
  env: Record<string, string>;
  port = 0;
  proc: ChildProcess | undefined;
  /** Set when the process ended without the suite asking: a crash, or another process killing it. */
  unexpectedExit: string | undefined;
  private stopping = false;
  private taps = new Set<WsTap>();

  private constructor(options: DaemonOptions) {
    this.name = options.name;
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), `dkgm-e2e-${options.name}-`));
    this.dataDir = options.dataDir ?? path.join(this.root, 'data');
    this.home = path.join(this.root, 'home');
    fs.mkdirSync(this.home, { recursive: true });
    this.netLog = path.join(this.root, 'outbound.log');
    this.logFile = artifactPath('daemon-logs', `${options.name}-${process.pid}-${path.basename(this.root).slice(-6)}.log`);
    this.tokenMode = options.token;
    this.env = options.env ?? {};
  }

  static async start(options: DaemonOptions): Promise<Daemon> {
    const daemon = new Daemon(options);
    await daemon.boot();
    return daemon;
  }

  get base(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get alive(): boolean {
    return Boolean(this.proc && this.proc.exitCode === null && this.proc.signalCode === null);
  }

  private childEnv(): NodeJS.ProcessEnv {
    // A deliberately empty environment: no .env, no keys, no developer settings leak into the run.
    return {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: this.home,
      USERPROFILE: this.home,
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: String(this.port),
      DKG_MINI_DATA_DIR: this.dataDir,
      ...(this.configuredToken ? { DEVICE_BEARER_TOKEN: this.configuredToken } : {}),
      DKG_API_URL: CLOSED_URL,
      DKG_AUTH_SERVICE_URL: CLOSED_URL,
      OPENCODE_URL: CLOSED_URL,
      OPENCODE_BIN: 'none',
      OLLAMA_HOST: CLOSED_URL,
      E2E_NET_LOG: this.netLog,
      E2E_PARENT_PID: String(process.pid),
      ...this.env,
    };
  }

  /** Spawns the process. Returns false if it exits before answering /api/health. */
  async tryBoot(timeoutMs = 20_000): Promise<boolean> {
    requireBuilt(DAEMON_ENTRY);
    if (!this.port) this.port = await freePort();
    const log = fs.openSync(this.logFile, 'a');
    const logStart = fs.fstatSync(log).size;
    const preload = pathToFileURL(path.join(E2E_DIR, 'src/harness/netguard.mjs')).href;
    this.unexpectedExit = undefined;
    this.stopping = false;
    this.proc = spawn(process.execPath, ['--import', preload, DAEMON_ENTRY], {
      env: this.childEnv(),
      cwd: this.home,
      stdio: ['ignore', log, log],
      windowsHide: true,
    });
    this.proc.once('exit', (code, signal) => {
      if (this.stopping) return;
      this.unexpectedExit = `daemon ${this.name} (port ${this.port}) ended without the suite stopping it: ${signal ? `signal ${signal}` : `exit code ${code}`} at ${new Date().toISOString()}`;
      fs.appendFileSync(this.logFile, `[e2e] ${this.unexpectedExit}\n`);
    });
    fs.closeSync(log);
    running.add(this);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.alive) return false;
      // Only this process's own "listening on" line counts: a health reply alone could come from
      // another daemon that won a race for the same port.
      const own = fs.readFileSync(this.logFile, 'utf8').slice(logStart);
      if (own.includes(`:${this.port}`) && own.includes('listening on')) {
        try {
          if ((await fetch(`${this.base}/api/health`)).ok) return true;
        } catch {
          // not accepting yet
        }
      }
      await sleep(60);
    }
    return false;
  }

  get connectionFile(): string {
    return path.join(this.dataDir, 'connection.json');
  }

  /** The token this process published in its connection file, if it publishes one. */
  private publishedToken(): string | undefined {
    try {
      const file = JSON.parse(fs.readFileSync(this.connectionFile, 'utf8'));
      return file.pid === this.proc?.pid && typeof file.token === 'string' && file.token ? file.token : undefined;
    } catch {
      return undefined;
    }
  }

  private async boot(): Promise<void> {
    await this.bootOnce();
    const published = this.publishedToken();
    if (published) {
      this.token = published;
      this.usesConnectionFile = true;
    } else if (this.tokenMode !== 'none' && !this.configuredToken) {
      // This build creates no token of its own: restart it with one, as its operator would.
      this.configuredToken = crypto.randomBytes(24).toString('hex');
      this.token = this.configuredToken;
      await this.stop();
      await this.bootOnce();
    }
  }

  private async bootOnce(): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const logStart = fs.existsSync(this.logFile) ? fs.statSync(this.logFile).size : 0;
      if (await this.tryBoot()) return;
      const own = fs.readFileSync(this.logFile, 'utf8').slice(logStart);
      if (!own.includes('EADDRINUSE')) break;
      await this.stop('SIGKILL');
      this.port = 0; // someone else took it: pick another
    }
    throw new Error(`Daemon ${this.name} did not start:\n${this.logTail()}`);
  }

  logTail(chars = 2000): string {
    try {
      return fs.readFileSync(this.logFile, 'utf8').slice(-chars);
    } catch {
      return '';
    }
  }

  outboundRequests(): string[] {
    try {
      return fs.readFileSync(this.netLog, 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  }

  async stop(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    for (const tap of this.taps) tap.close();
    this.taps.clear();
    const proc = this.proc;
    this.stopping = true;
    if (!proc || !this.alive) return;
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    fs.appendFileSync(this.logFile, `[e2e] harness sends ${signal} at ${new Date().toISOString()}\n`);
    proc.kill(signal);
    const timer = setTimeout(() => proc.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(timer);
    running.delete(this);
  }

  /** Same data dir, same port, same token. */
  async restart(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    await this.stop(signal);
    await this.boot();
  }

  async dispose(): Promise<void> {
    await this.stop();
    running.delete(this);
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  async api<T = any>(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiReply<T>> {
    const send = () => fetch(`${this.base}${route}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    let res: Response;
    try {
      res = await send();
    } catch (err) {
      await sleep(200); // let the exit event arrive, so the error can say why
      const why = this.unexpectedExit ?? (this.alive ? `daemon ${this.name} is still running` : `daemon ${this.name} is stopped`);
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      throw new Error(`${method} ${route} got no reply (${cause?.code ?? cause?.message ?? String(err)}); ${why}\n${this.logTail(800)}`, { cause: err });
    }
    const text = await res.text();
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      // plain text
    }
    return { status: res.status, data: data as T };
  }

  /** api() that must succeed; used for set-up steps. */
  async ok<T = any>(method: string, route: string, body?: unknown): Promise<T> {
    const reply = await this.api<T>(method, route, body);
    if (reply.status < 200 || reply.status > 299) {
      throw new Error(`${this.name}: ${method} ${route} -> ${reply.status} ${JSON.stringify(reply.data).slice(0, 400)}`);
    }
    return reply.data;
  }

  async ws(): Promise<WsTap> {
    const socket = openSocket(`ws://127.0.0.1:${this.port}/ws`, this.token ? { authorization: `Bearer ${this.token}` } : {});
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error(`${this.name}: WebSocket failed to open`)), { once: true });
    });
    const events: WsEvent[] = [];
    socket.addEventListener('message', (message) => {
      events.push({ receivedAt: Date.now(), ...JSON.parse(String(message.data)) });
    });
    const tap: WsTap = {
      events,
      close: () => socket.close(),
      waitFor: async (match, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = events.find(match);
          if (found) return found;
          await sleep(50);
        }
        return events.find(match);
      },
    };
    this.taps.add(tap);
    return tap;
  }

  /** JSON-RPC call against the daemon's MCP endpoint. */
  async mcp(method: string, params?: unknown): Promise<any> {
    const reply = await this.api('POST', '/mcp', { jsonrpc: '2.0', id: crypto.randomInt(1e9), method, params });
    if (reply.status !== 200) throw new Error(`${this.name}: MCP ${method} -> HTTP ${reply.status}`);
    return reply.data;
  }

  async mcpTool(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; payload: any }> {
    const reply = await this.mcp('tools/call', { name, arguments: args });
    const text = reply.result?.content?.[0]?.text;
    let payload: any = reply.error ?? text;
    try {
      payload = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { isError: Boolean(reply.result?.isError || reply.error), payload };
  }
}
