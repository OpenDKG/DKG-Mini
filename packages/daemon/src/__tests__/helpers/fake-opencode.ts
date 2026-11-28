// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * In-process fake of the `opencode serve` 1.x HTTP API (the subset DKG Mini
 * uses). It evaluates the session's permission rules the way OpenCode does
 * ("last matching rule wins", default ask), blocks a tool call on `ask` until
 * `/permission/:id/reply`, and records every request and every command it
 * "executes" so tests can prove what ran and how often.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

export interface FakeToolCall {
  tool: 'bash' | 'edit' | 'read' | 'webfetch';
  command?: string;
  file?: string;
  url?: string;
  /** How long the tool takes once allowed. */
  durationMs?: number;
  output?: string;
  /** Make the tool fail with this error after it was allowed. */
  error?: string;
}

export interface FakeScenario {
  steps: FakeToolCall[];
  finalText?: string;
  /** Model "thinking" time before each tool call and before the final answer. */
  thinkMs?: number;
  /** Serve the OpenCode 2.x layout: `/session` returns 404. */
  v2?: boolean;
  /** Behave like the bug in #189: ignore the requested directory. */
  ignoreDirectory?: boolean;
}

interface Rule {
  permission: string;
  pattern: string;
  action: 'allow' | 'deny' | 'ask';
}

interface PendingPermission {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always: string[];
  resolve: (reply: 'once' | 'always' | 'reject') => void;
}

interface FakeSession {
  id: string;
  directory: string;
  title?: string;
  rules: Rule[];
  status: 'idle' | 'busy';
  messages: Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>;
  prompts: string[];
  aborted: boolean;
  wake?: () => void;
}

export interface FakeRequestLog {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

function wildcard(value: string, pattern: string): boolean {
  const re = new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]')}$`,
  );
  return re.test(value);
}

export function evaluateRules(rules: Rule[], permission: string, pattern: string): Rule['action'] {
  const hit = [...rules].reverse().find((r) => wildcard(permission, r.permission) && wildcard(pattern, r.pattern));
  return hit?.action ?? 'ask';
}

export class FakeOpenCode {
  public readonly requests: FakeRequestLog[] = [];
  public readonly sessions = new Map<string, FakeSession>();
  public readonly executed: Array<{ sessionId: string; tool: string; detail: string }> = [];
  public readonly pending = new Map<string, PendingPermission>();
  public readonly replies: Array<{ requestId: string; reply: string }> = [];
  public readonly aborts: string[] = [];
  public scenario: FakeScenario = { steps: [], finalText: 'done' };
  private server?: http.Server;
  private seq = 0;
  public url = '';

  constructor(scenario?: FakeScenario) {
    if (scenario) this.scenario = scenario;
  }

  public async listen(port = 0, host = '127.0.0.1'): Promise<string> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(port, host, resolve));
    const addr = this.server.address() as AddressInfo;
    this.url = `http://${host}:${addr.port}`;
    return this.url;
  }

  public async close(): Promise<void> {
    for (const s of this.sessions.values()) {
      s.aborted = true;
      s.wake?.();
    }
    for (const p of this.pending.values()) p.resolve('reject');
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  public count(method: string, pattern: RegExp): number {
    return this.requests.filter((r) => r.method === method && pattern.test(r.path)).length;
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(4, '0')}`;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    const query = Object.fromEntries(url.searchParams.entries());
    this.requests.push({ method: req.method ?? 'GET', path: url.pathname, query, body });
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(payload === undefined ? '' : JSON.stringify(payload));
    };
    const p = url.pathname;
    const method = req.method ?? 'GET';

    if (this.scenario.v2 && !p.startsWith('/api/')) return json(404, { error: 'not found' });

    if (method === 'POST' && p === '/session') {
      const b = (body ?? {}) as { title?: string; permission?: Rule[] };
      const id = this.nextId('ses');
      this.sessions.set(id, {
        id,
        directory: (!this.scenario.ignoreDirectory && query.directory) || process.cwd(),
        title: b.title,
        rules: Array.isArray(b.permission) ? b.permission : [],
        status: 'idle',
        messages: [],
        prompts: [],
        aborted: false,
      });
      return json(200, { id, directory: this.sessions.get(id)!.directory, title: b.title });
    }
    if (method === 'GET' && p === '/session/status') {
      const out: Record<string, { type: string }> = {};
      for (const s of this.sessions.values()) if (s.status === 'busy') out[s.id] = { type: 'busy' };
      return json(200, out);
    }
    if (method === 'GET' && p === '/permission') {
      return json(
        200,
        [...this.pending.values()].map(({ resolve: _r, ...rest }) => rest),
      );
    }
    const reply = p.match(/^\/permission\/([^/]+)\/reply$/);
    if (method === 'POST' && reply) {
      const pending = this.pending.get(reply[1]);
      if (!pending) return json(404, { error: 'permission not found' });
      const r = ((body ?? {}) as { reply?: string }).reply as 'once' | 'always' | 'reject';
      this.replies.push({ requestId: reply[1], reply: r });
      this.pending.delete(reply[1]);
      pending.resolve(r);
      return json(200, true);
    }
    const m = p.match(/^\/session\/([^/]+)(\/[a-z_]+)?$/);
    const session = m ? this.sessions.get(m[1]) : undefined;
    if (m && !session) return json(404, { error: 'session not found' });
    if (session && method === 'GET' && m![2] === '/message') return json(200, session.messages);
    if (session && method === 'POST' && m![2] === '/message') {
      // Legacy synchronous call: DKG Mini must not use it.
      return json(410, { error: 'synchronous /message is not used by the fixed runner' });
    }
    if (session && method === 'POST' && m![2] === '/abort') {
      this.aborts.push(session.id);
      this.abortSession(session);
      return json(200, true);
    }
    if (session && method === 'POST' && m![2] === '/prompt_async') {
      const text = (((body ?? {}) as { parts?: Array<{ text?: string }> }).parts ?? []).map((x) => x.text ?? '').join('\n');
      session.prompts.push(text);
      session.messages.push({
        info: { id: this.nextId('msg'), role: 'user', time: { created: Date.now() } },
        parts: [{ type: 'text', text }],
      });
      session.status = 'busy';
      void this.runAgent(session);
      res.writeHead(204);
      res.end();
      return;
    }
    return json(404, { error: `unknown route ${method} ${p}` });
  }

  private abortSession(session: FakeSession): void {
    session.aborted = true;
    for (const [id, pend] of this.pending) {
      if (pend.sessionID === session.id) {
        this.pending.delete(id);
        pend.resolve('reject');
      }
    }
    session.wake?.();
  }

  private sleep(session: FakeSession, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        session.wake = undefined;
        resolve();
      }, ms);
      session.wake = () => {
        clearTimeout(t);
        session.wake = undefined;
        resolve();
      };
    });
  }

  private async runAgent(session: FakeSession): Promise<void> {
    const assistant = {
      info: { id: this.nextId('msg'), role: 'assistant', time: { created: Date.now() } as Record<string, number> } as Record<string, unknown>,
      parts: [] as Array<Record<string, unknown>>,
    };
    session.messages.push(assistant);
    const finishAborted = () => {
      assistant.info.error = { name: 'MessageAbortedError', data: { message: 'aborted' } };
      (assistant.info.time as Record<string, number>).completed = Date.now();
      session.status = 'idle';
    };
    for (const call of this.scenario.steps) {
      await this.sleep(session, this.scenario.thinkMs ?? 0);
      if (session.aborted) return finishAborted();
      const callID = this.nextId('call');
      const part: Record<string, unknown> = {
        type: 'tool',
        callID,
        tool: call.tool,
        state: { status: 'running', input: { ...call }, time: { start: Date.now() } },
      };
      assistant.parts.push(part);

      const checks: Array<{ permission: string; pattern: string; metadata: Record<string, unknown> }> = [];
      const target = call.file ?? '';
      if (target && path.isAbsolute(target) && !target.startsWith(session.directory)) {
        checks.push({ permission: 'external_directory', pattern: `${path.dirname(target)}/*`, metadata: { filepath: target } });
      }
      if (call.tool === 'bash') checks.push({ permission: 'bash', pattern: call.command ?? '', metadata: { command: call.command } });
      if (call.tool === 'edit') checks.push({ permission: 'edit', pattern: target, metadata: { filepath: target } });
      if (call.tool === 'read') checks.push({ permission: 'read', pattern: target, metadata: { filepath: target } });
      if (call.tool === 'webfetch') checks.push({ permission: 'webfetch', pattern: call.url ?? '', metadata: { url: call.url } });

      let blocked: string | undefined;
      for (const check of checks) {
        const action = evaluateRules(session.rules, check.permission, check.pattern);
        if (action === 'deny') {
          blocked = `denied by rule: ${check.permission}`;
          break;
        }
        if (action === 'ask') {
          const id = this.nextId('per');
          const answer = await new Promise<'once' | 'always' | 'reject'>((resolve) => {
            this.pending.set(id, {
              id,
              sessionID: session.id,
              permission: check.permission,
              patterns: [check.pattern],
              metadata: check.metadata,
              always: [check.pattern],
              resolve,
            });
          });
          if (answer === 'reject') {
            blocked = 'The user rejected permission to use this specific tool call.';
            break;
          }
        }
      }
      if (session.aborted) return finishAborted();
      if (blocked) {
        part.state = { status: 'error', input: { ...call }, error: blocked, time: { start: Date.now(), end: Date.now() } };
        continue;
      }
      this.executed.push({ sessionId: session.id, tool: call.tool, detail: call.command ?? call.file ?? call.url ?? '' });
      if (call.durationMs) await this.sleep(session, call.durationMs);
      if (session.aborted) return finishAborted();
      part.state = call.error
        ? { status: 'error', input: { ...call }, error: call.error, time: { start: Date.now(), end: Date.now() } }
        : {
            status: 'completed',
            input: { ...call },
            output: call.output ?? 'ok',
            title: call.command ?? call.file ?? call.url ?? call.tool,
            metadata: {},
            time: { start: Date.now(), end: Date.now() },
          };
    }
    await this.sleep(session, this.scenario.thinkMs ?? 0);
    if (session.aborted) return finishAborted();
    assistant.parts.push({ type: 'text', text: this.scenario.finalText ?? 'done' });
    (assistant.info.time as Record<string, number>).completed = Date.now();
    assistant.info.finish = 'stop';
    session.status = 'idle';
  }
}
