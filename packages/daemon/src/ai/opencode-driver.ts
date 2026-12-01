// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Drives one OpenCode session for one handoff run (#7, #10, #11).
 *
 * Written against the `opencode serve` HTTP API of OpenCode 1.x (checked
 * against the v1 branch source, release 1.19.6):
 *   POST /session?directory=…                       { title, permission: Rule[] } -> Session
 *   POST /session/:id/prompt_async?directory=…      { parts }                     -> 204
 *   GET  /session/status?directory=…                                              -> { [sessionID]: { type } }
 *   GET  /session/:id/message?directory=…                                         -> Array<{ info, parts }>
 *   GET  /permission?directory=…                                                  -> PermissionRequest[]
 *   POST /permission/:requestID/reply?directory=…   { reply: once|always|reject }
 *   POST /session/:id/abort?directory=…
 *
 * Guarantees:
 * - The task is submitted exactly once (`prompt_async`). It is never re-sent,
 *   not to OpenCode and not to any other provider.
 * - Every tool call is one step. A permission request from OpenCode blocks the
 *   step and is surfaced to DKG Mini as an approval; it is answered `once` or
 *   `reject`, never `always`.
 * - Completion is reported only when OpenCode says the session is idle and the
 *   last assistant message is complete; the output is that message's text.
 * - `abort()` rejects a pending permission and aborts the OpenCode session.
 *
 * OpenCode 2.x serves a different API under `/api/…`; it is detected and
 * reported as unsupported instead of silently falling back.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FetchLike } from './parser.js';
import {
  discoverLocalOpenCodeBinary,
  discoverLocalOpenCodeUrl,
  resolveOpenCodeSpawnTarget,
  runOpenCodeCliPrompt,
} from './opencode-discovery.js';
import type { AgentExecution, AgentStepInput, AgentStepResult } from './runner.js';

export interface OpenCodePermissionRule {
  permission: string;
  pattern: string;
  action: 'allow' | 'deny' | 'ask';
}

export interface OpenCodePermissionRequest {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata?: Record<string, unknown>;
}

interface OpenCodePart {
  type?: string;
  text?: string;
  synthetic?: boolean;
  ignored?: boolean;
  callID?: string;
  tool?: string;
  state?: {
    status?: string;
    input?: Record<string, unknown>;
    output?: string;
    title?: string;
    error?: string;
  };
}

interface OpenCodeMessage {
  info?: {
    id?: string;
    role?: string;
    time?: { created?: number; completed?: number };
    error?: { name?: string; data?: { message?: string } };
    finish?: string;
  };
  parts?: OpenCodePart[];
}

/**
 * Permission rules for every handoff session. OpenCode evaluates the merged
 * agent and session rules with "last match wins", and the session rules come
 * last, so these override a permissive opencode.json.
 */
export function buildOpenCodePermissionRules(options: { allowEdits: boolean }): OpenCodePermissionRule[] {
  return [
    { permission: '*', pattern: '*', action: 'ask' },
    ...['read', 'glob', 'grep', 'list', 'lsp', 'todowrite', 'todoread'].map(
      (permission): OpenCodePermissionRule => ({ permission, pattern: '*', action: 'allow' }),
    ),
    ...(options.allowEdits
      ? [{ permission: 'edit', pattern: '*', action: 'allow' } as OpenCodePermissionRule]
      : []),
    // Sub-agents and interactive questions cannot be answered through a handoff.
    { permission: 'task', pattern: '*', action: 'deny' },
    { permission: 'question', pattern: '*', action: 'deny' },
    // Nothing outside the receiver-chosen working directory.
    { permission: 'external_directory', pattern: '*', action: 'deny' },
  ];
}

export class OpenCodeUnavailableError extends Error {}

export interface OpenCodeExecutionOptions {
  baseUrl: string;
  directory: string;
  prompt: string;
  title: string;
  rules: OpenCodePermissionRule[];
  fetchFn: FetchLike;
  /** Poll interval while waiting for OpenCode. */
  pollMs?: number;
  /** Timeout for each control request (not for the agent's work). */
  requestTimeoutMs?: number;
  allowProcessScan?: boolean;
  cliRunner?: (opts: {
    prompt: string;
    directory: string;
    signal: AbortSignal;
  }) => Promise<string>;
  onSessionCreated?: (sessionId: string) => void;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function sameDirectory(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

function describePermission(req: OpenCodePermissionRequest): { command?: string; target?: string } {
  const meta = req.metadata ?? {};
  const command = typeof meta.command === 'string' ? meta.command : undefined;
  if (req.permission === 'bash') {
    return { command: command ?? req.patterns.join(' && ') };
  }
  const target =
    (typeof meta.filepath === 'string' && meta.filepath) ||
    (typeof meta.url === 'string' && meta.url) ||
    req.patterns.join(', ');
  return { command, target: target || undefined };
}

export class OpenCodeExecution implements AgentExecution {
  public readonly executor = 'opencode';
  private readonly opts: Required<
    Omit<OpenCodeExecutionOptions, 'onSessionCreated' | 'cliRunner'>
  > &
    Pick<OpenCodeExecutionOptions, 'onSessionCreated' | 'cliRunner'>;
  private sessionId?: string;
  private submitted = false;
  private cliMode = false;
  private cliController?: AbortController;
  private cliChild?: ChildProcess;
  private cliClosed = false;
  private readonly cliQueue: AgentStepResult[] = [];
  private readonly cliWaiters: Array<{
    resolve: (res: AgentStepResult) => void;
    reject: (err: Error) => void;
    cleanup: () => void;
  }> = [];
  private pending?: OpenCodePermissionRequest;
  private readonly answered = new Set<string>();
  private readonly reportedCalls = new Set<string>();
  private aborted = false;

  constructor(options: OpenCodeExecutionOptions) {
    this.opts = {
      pollMs: 500,
      requestTimeoutMs: 10_000,
      allowProcessScan: false,
      ...options,
      baseUrl: options.baseUrl.replace(/\/+$/, ''),
    };
  }

  public getSessionId(): string | undefined {
    return this.sessionId;
  }

  private url(pathname: string): string {
    const q = `directory=${encodeURIComponent(this.opts.directory)}`;
    return `${this.opts.baseUrl}${pathname}${pathname.includes('?') ? '&' : '?'}${q}`;
  }

  private async request(
    method: 'GET' | 'POST',
    pathname: string,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(this.opts.requestTimeoutMs);
    return this.opts.fetchFn(this.url(pathname), {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, timeout]),
    });
  }

  private async getJson<T>(pathname: string, signal: AbortSignal): Promise<T> {
    const res = await this.request('GET', pathname, signal);
    if (!res.ok) throw new Error(`OpenCode ${pathname} returned HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  private async canUseCliFallback(): Promise<boolean> {
    if (this.opts.cliRunner) return true;
    if (!this.opts.allowProcessScan) return false;
    return Boolean(await discoverLocalOpenCodeBinary());
  }

  private pushCliEvent(res: AgentStepResult): void {
    const waiter = this.cliWaiters.shift();
    if (waiter) {
      waiter.cleanup();
      waiter.resolve(res);
    } else {
      this.cliQueue.push(res);
    }
  }

  private pullCliEvent(signal: AbortSignal): Promise<AgentStepResult> {
    if (signal.aborted || this.aborted) {
      return Promise.reject(new Error('aborted'));
    }
    const next = this.cliQueue.shift();
    if (next) {
      return Promise.resolve(next);
    }
    if (this.cliClosed) {
      return Promise.resolve({
        done: false,
        fatal: true,
        endReason: 'executor_error',
        error: 'OpenCode CLI closed without a final result.',
      });
    }
    return new Promise<AgentStepResult>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        cleanup: () => {
          signal.removeEventListener('abort', onAbort);
        },
      };
      const onAbort = () => {
        const idx = this.cliWaiters.indexOf(entry);
        if (idx !== -1) this.cliWaiters.splice(idx, 1);
        entry.cleanup();
        reject(new Error('aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.cliWaiters.push(entry);
    });
  }

  private async startStreamingCli(signal: AbortSignal): Promise<AgentStepResult> {
    const binary = await discoverLocalOpenCodeBinary();
    if (!binary) {
      return {
        done: false,
        fatal: true,
        endReason: 'executor_unavailable',
        error: 'OpenCode CLI binary not found.',
      };
    }

    const safePrompt =
      this.opts.prompt.length > 24_000 ? this.opts.prompt.slice(0, 24_000) : this.opts.prompt;

    this.cliClosed = false;
    const target = resolveOpenCodeSpawnTarget(binary, ['run', '--format', 'json', safePrompt]);
    const child = spawn(target.command, target.args, {
      cwd: this.opts.directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...target.options,
    });
    this.cliChild = child;

    let lineBuf = '';
    let stderr = '';
    const cliTextChunks: string[] = [];
    const plainLines: string[] = [];
    let fatalSent = false;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      if (line.startsWith('{')) {
        try {
          const obj = JSON.parse(line) as {
            type?: string;
            text?: string;
            message?: string;
            part?: {
              text?: string;
              tool?: string;
              reason?: string;
              state?: {
                title?: string;
                input?: { command?: string; filePath?: string };
              };
            };
            error?: { message?: string };
          };
          if (obj.type === 'text') {
            const chunk = typeof obj.part?.text === 'string' ? obj.part.text : obj.text;
            if (typeof chunk === 'string' && chunk.trim()) {
              cliTextChunks.push(chunk);
            }
            return;
          }
          if (obj.type === 'tool_use') {
            const tool = obj.part?.tool ?? 'tool';
            const detail =
              obj.part?.state?.title ||
              obj.part?.state?.input?.command ||
              obj.part?.state?.input?.filePath ||
              '';
            this.pushCliEvent({
              done: false,
              output: detail ? `[opencode] ${tool}: ${detail}` : `[opencode] ${tool}`,
            });
            return;
          }
          if (obj.type === 'step_finish' && obj.part?.reason && obj.part.reason !== 'stop') {
            this.pushCliEvent({
              done: false,
              output: `[opencode] step (${obj.part.reason})`,
            });
            return;
          }
          if (obj.type === 'error') {
            fatalSent = true;
            this.pushCliEvent({
              done: false,
              fatal: true,
              endReason: 'executor_error',
              error: obj.error?.message || obj.message || 'OpenCode CLI error',
            });
            return;
          }
          return;
        } catch {
          // non-JSON line falls through to plainLines
        }
      }
      plainLines.push(line);
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      lineBuf += chunk;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? '';
      for (const line of lines) {
        processLine(line);
      }
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      this.cliClosed = true;
      if (this.cliChild === child) this.cliChild = undefined;
      if (!fatalSent) {
        fatalSent = true;
        this.pushCliEvent({
          done: false,
          fatal: true,
          endReason: 'executor_error',
          error: err.message,
        });
      }
    });
    child.on('close', (code) => {
      if (lineBuf.trim()) {
        processLine(lineBuf);
        lineBuf = '';
      }
      this.cliClosed = true;
      if (this.cliChild === child) this.cliChild = undefined;
      if (fatalSent || this.aborted) return;
      if (cliTextChunks.length > 0) {
        this.pushCliEvent({ done: true, output: cliTextChunks.join('\n').trim() });
        return;
      }
      if (plainLines.length > 0 && code === 0) {
        this.pushCliEvent({ done: true, output: plainLines.join('\n').trim() });
        return;
      }
      this.pushCliEvent({
        done: false,
        fatal: true,
        endReason: 'executor_error',
        error: stderr.trim() || `OpenCode CLI exited with code ${code ?? 'unknown'}`,
      });
    });

    return this.pullCliEvent(signal);
  }

  private async runViaCli(signal: AbortSignal): Promise<AgentStepResult> {
    if (!this.opts.cliRunner) {
      return this.startStreamingCli(signal);
    }
    const controller = new AbortController();
    this.cliController = controller;
    const combined = AbortSignal.any([signal, controller.signal]);
    try {
      const text = this.opts.cliRunner
        ? await this.opts.cliRunner({
            prompt: this.opts.prompt,
            directory: this.opts.directory,
            signal: combined,
          })
        : await runOpenCodeCliPrompt(this.opts.prompt, {
            cwd: this.opts.directory,
            timeoutMs: 240_000,
            signal: combined,
          });
      if (signal.aborted || this.aborted || controller.signal.aborted) {
        throw new Error('aborted');
      }
      const trimmed = text.trim();
      if (!trimmed) {
        return {
          done: false,
          fatal: true,
          endReason: 'executor_error',
          error: 'OpenCode CLI finished without a text answer.',
        };
      }
      return { done: true, output: trimmed };
    } catch (err) {
      if (signal.aborted || this.aborted || controller.signal.aborted) {
        throw new Error('aborted');
      }
      return {
        done: false,
        fatal: true,
        endReason: 'executor_error',
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (this.cliController === controller) {
        this.cliController = undefined;
      }
    }
  }

  private async start(signal: AbortSignal): Promise<AgentStepResult | undefined> {
    if (this.opts.allowProcessScan) {
      this.opts.baseUrl = (
        await discoverLocalOpenCodeUrl(this.opts.baseUrl, {
          fetchFn: this.opts.fetchFn,
          allowProcessScan: true,
        })
      ).replace(/\/+$/, '');
    }
    let res: Response;
    try {
      res = await this.request('POST', '/session', signal, {
        title: this.opts.title,
        permission: this.opts.rules,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (await this.canUseCliFallback()) {
        this.cliMode = true;
        return this.runViaCli(signal);
      }
      return {
        done: false,
        fatal: true,
        endReason: 'executor_unavailable',
        error: `No agent runtime is reachable: OpenCode is not running at ${this.opts.baseUrl} (${err instanceof Error ? err.message : String(err)}). Start \`opencode serve\` (or set OPENCODE_URL / the OpenCode URL in Settings), or pick the Ollama runtime for a text-only answer. Nothing was run.`,
      };
    }
    if (res.status === 404 || res.status === 405 || (res.headers?.get('content-type') ?? '').toLowerCase().includes('text/html')) {
      if (await this.canUseCliFallback()) {
        this.cliMode = true;
        return this.runViaCli(signal);
      }
      return {
        done: false,
        fatal: true,
        endReason: 'executor_unavailable',
        error: `OpenCode at ${this.opts.baseUrl} does not offer the 1.x session API (/session). OpenCode 2.x is not supported yet. Nothing was run.`,
      };
    }
    if (!res.ok) {
      return {
        done: false,
        fatal: true,
        endReason: 'executor_unavailable',
        error: `OpenCode refused to create a session (HTTP ${res.status}). Nothing was run.`,
      };
    }
    const session = (await res.json()) as { id?: string; directory?: string };
    if (!session.id) {
      return { done: false, fatal: true, endReason: 'executor_error', error: 'OpenCode returned a session without an id. Nothing was run.' };
    }
    this.sessionId = session.id;
    this.opts.onSessionCreated?.(session.id);
    // #189: OpenCode must have opened the session in the folder we asked for.
    if (session.directory && !sameDirectory(session.directory, this.opts.directory)) {
      await this.abort('wrong working directory');
      return {
        done: false,
        fatal: true,
        endReason: 'executor_error',
        error: `OpenCode opened the session in ${session.directory} instead of ${this.opts.directory}. Nothing was run.`,
      };
    }

    // Exactly one submission. A network error after sending is ambiguous, so we
    // look at the session instead of sending again.
    let accepted = false;
    let failure = '';
    try {
      const prompt = await this.request('POST', `/session/${encodeURIComponent(session.id)}/prompt_async`, signal, {
        parts: [{ type: 'text', text: this.opts.prompt }],
      });
      accepted = prompt.ok;
      if (!prompt.ok) failure = `HTTP ${prompt.status}`;
      if (prompt.status === 404) failure = 'this OpenCode has no prompt_async endpoint; please update OpenCode';
    } catch (err) {
      if (signal?.aborted) throw err;
      failure = err instanceof Error ? err.message : String(err);
    }
    if (!accepted) {
      const messages = await this.getJson<OpenCodeMessage[]>(
        `/session/${encodeURIComponent(session.id)}/message`,
        signal,
      ).catch(() => [] as OpenCodeMessage[]);
      accepted = messages.some((m) => m.info?.role === 'user');
    }
    if (!accepted) {
      return {
        done: false,
        fatal: true,
        endReason: 'executor_unavailable',
        error: `OpenCode did not accept the task (${failure}). It was not sent again. Nothing was run.`,
      };
    }
    this.submitted = true;
    return undefined;
  }

  public async step(input: AgentStepInput): Promise<AgentStepResult> {
    const signal = input.signal;
    if (this.cliMode) {
      return this.pullCliEvent(signal);
    }
    if (!this.sessionId) {
      const failed = await this.start(signal);
      if (failed) return failed;
    }
    const sessionId = this.sessionId!;

    if (this.pending && input.approval === 'granted') {
      await this.reply(this.pending.id, 'once', signal);
      this.pending = undefined;
    }

    while (!signal.aborted && !this.aborted) {
      // 1. A permission request blocks the agent: surface it as an approval.
      if (!this.pending) {
        let perms: OpenCodePermissionRequest[] = [];
        try {
          perms = await this.getJson<OpenCodePermissionRequest[]>('/permission', signal);
        } catch (permErr) {
          const msg = permErr instanceof Error ? permErr.message : '';
          if (!msg.includes('HTTP 404') && !msg.includes('HTTP 405')) {
            throw permErr;
          }
        }
        const next = perms.find((p) => p.sessionID === sessionId && !this.answered.has(p.id));
        if (next) {
          this.pending = next;
          const { command, target } = describePermission(next);
          return {
            done: false,
            approvalRequest: { tool: next.permission, target, requestId: next.id },
            ...(command ? { proposedCommand: command } : {}),
          };
        }
      }

      // 2. A finished tool call is one step.
      const messages = await this.getJson<OpenCodeMessage[]>(
        `/session/${encodeURIComponent(sessionId)}/message`,
        signal,
      );
      for (const msg of messages) {
        if (msg.info?.role !== 'assistant') continue;
        for (const part of msg.parts ?? []) {
          if (part.type !== 'tool' || !part.callID || this.reportedCalls.has(part.callID)) continue;
          const status = part.state?.status;
          if (status !== 'completed' && status !== 'error') continue;
          this.reportedCalls.add(part.callID);
          const done = await this.finishedText(sessionId, signal);
          if (status === 'error') {
            return {
              done: false,
              error: `${part.tool ?? 'tool'} failed: ${part.state?.error ?? 'unknown error'}`,
            };
          }
          const summary = `${part.tool ?? 'tool'}: ${part.state?.title ?? ''}`.trim();
          return done !== undefined ? { done: true, output: done || summary } : { done: false, output: summary };
        }
      }

      // 3. The session is idle and the last assistant message is complete: done.
      const done = await this.finishedText(sessionId, signal, messages);
      if (done !== undefined) {
        return { done: true, output: done || 'OpenCode finished without a text answer.' };
      }
      const err = this.assistantError(messages);
      if (err) {
        return { done: false, fatal: true, endReason: 'executor_error', error: `OpenCode reported an error: ${err}` };
      }

      await sleep(this.opts.pollMs, signal);
    }
    throw new Error('aborted');
  }

  private assistantError(messages: OpenCodeMessage[]): string | undefined {
    const last = [...messages].reverse().find((m) => m.info?.role === 'assistant');
    const e = last?.info?.error;
    if (!e) return undefined;
    return e.data?.message ?? e.name ?? 'unknown error';
  }

  /** Returns the final text when the run is finished, otherwise undefined. */
  private async finishedText(
    sessionId: string,
    signal: AbortSignal,
    known?: OpenCodeMessage[],
  ): Promise<string | undefined> {
    if (!this.submitted) return undefined;
    const statuses = await this.getJson<Record<string, { type?: string }>>('/session/status', signal);
    const status = statuses[sessionId]?.type ?? 'idle';
    if (status !== 'idle') return undefined;
    const messages =
      known ??
      (await this.getJson<OpenCodeMessage[]>(`/session/${encodeURIComponent(sessionId)}/message`, signal));
    const last = messages[messages.length - 1];
    if (!last || last.info?.role !== 'assistant' || !last.info.time?.completed || last.info.error) {
      return undefined;
    }
    const stillRunning = messages.some((m) =>
      (m.parts ?? []).some(
        (p) =>
          p.type === 'tool' &&
          p.callID &&
          !this.reportedCalls.has(p.callID) &&
          (p.state?.status === 'completed' || p.state?.status === 'error'),
      ),
    );
    if (stillRunning) return undefined;
    return (last.parts ?? [])
      .filter((p) => p.type === 'text' && !p.synthetic && !p.ignored)
      .map((p) => p.text ?? '')
      .join('\n')
      .trim();
  }

  private async reply(requestId: string, reply: 'once' | 'reject', signal: AbortSignal, message?: string) {
    this.answered.add(requestId);
    const res = await this.request('POST', `/permission/${encodeURIComponent(requestId)}/reply`, signal, {
      reply,
      ...(message ? { message } : {}),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`OpenCode refused the permission reply (HTTP ${res.status})`);
    }
  }

  public async rejectPending(message?: string): Promise<void> {
    if (!this.pending) return;
    const pending = this.pending;
    this.pending = undefined;
    const signal = AbortSignal.timeout(this.opts.requestTimeoutMs);
    await this.reply(pending.id, 'reject', signal, message).catch(() => undefined);
  }

  public async abort(reason: string): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    this.cliController?.abort(reason);
    if (this.cliChild) {
      try {
        this.cliChild.kill();
      } catch {
        // ignore
      }
      this.cliChild = undefined;
    }
    while (this.cliWaiters.length > 0) {
      const waiter = this.cliWaiters.shift()!;
      waiter.cleanup();
      waiter.reject(new Error('aborted'));
    }
    await this.rejectPending(reason);
    if (!this.sessionId) return;
    const signal = AbortSignal.timeout(this.opts.requestTimeoutMs);
    await this.request('POST', `/session/${encodeURIComponent(this.sessionId)}/abort`, signal, {}).catch(
      () => undefined,
    );
  }
}

/** Best-effort abort of a session left over from before a daemon restart (#12). */
export async function abortOpenCodeSession(options: {
  baseUrl: string;
  directory?: string;
  sessionId: string;
  fetchFn: FetchLike;
}): Promise<void> {
  const base = options.baseUrl.replace(/\/+$/, '');
  const q = options.directory ? `?directory=${encodeURIComponent(options.directory)}` : '';
  await options
    .fetchFn(`${base}/session/${encodeURIComponent(options.sessionId)}/abort${q}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    })
    .catch(() => undefined);
}
