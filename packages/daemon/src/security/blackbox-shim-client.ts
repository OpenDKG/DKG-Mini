// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export type ShimCallFailureCoverage = 'timed_out' | 'unavailable' | 'guard_error';

export type ShimCallResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; coverage: ShimCallFailureCoverage; error: string };

export interface ShimWorkerTarget {
  pythonCmd: string;
  pythonArgsPrefix: string[];
  shimPath: string;
  upstreamDir?: string;
  hermesHome: string;
  blackboxHome: string;
}

type Timer = ReturnType<typeof setTimeout>;

interface PendingCall {
  resolve: (result: ShimCallResult) => void;
  timer: Timer;
}

interface WorkerState {
  key: string;
  child: ChildProcessWithoutNullStreams;
  pending: Map<number, PendingCall>;
  stdoutBuffer: string;
  stderr: string;
  calls: number;
}

const STDERR_LIMIT = 4096;

export class BlackboxShimClient {
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private worker?: WorkerState;
  private nextId = 1;

  constructor(options?: { requestTimeoutMs?: number; handshakeTimeoutMs?: number }) {
    this.requestTimeoutMs = options?.requestTimeoutMs ?? 8000;
    this.handshakeTimeoutMs = options?.handshakeTimeoutMs ?? 15000;
  }

  public async call(
    target: ShimWorkerTarget,
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<ShimCallResult> {
    const key = this.targetKey(target);
    let worker = this.worker;

    if (
      worker &&
      (worker.key !== key || worker.child.exitCode !== null || worker.child.killed)
    ) {
      const reason =
        worker.key !== key
          ? 'blackbox shim target changed'
          : 'blackbox shim is not running';
      this.failWorker(worker, 'unavailable', reason);
      worker = undefined;
    }

    if (!worker) {
      worker = this.spawnWorker(target, key);
      if (!worker) {
        return {
          ok: false,
          coverage: 'unavailable',
          error: 'failed to spawn blackbox shim',
        };
      }
      this.worker = worker;
    }

    const current = worker;
    const id = this.nextId++;
    const effectiveTimeoutMs =
      timeoutMs ?? (current.calls === 0 ? this.handshakeTimeoutMs : this.requestTimeoutMs);
    current.calls += 1;

    return new Promise<ShimCallResult>((resolve) => {
      const timer = setTimeout(() => this.onTimeout(current, id), effectiveTimeoutMs);
      current.pending.set(id, { resolve, timer });
      try {
        current.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        this.failWorker(current, 'unavailable', this.errorMessage(err));
      }
    });
  }

  public dispose(): void {
    const worker = this.worker;
    this.worker = undefined;
    if (!worker) return;

    for (const pending of worker.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        coverage: 'unavailable',
        error: 'blackbox shim client disposed',
      });
    }
    worker.pending.clear();
    this.killWorker(worker.child);
  }

  private spawnWorker(target: ShimWorkerTarget, key: string): WorkerState | undefined {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(
        target.pythonCmd,
        [...target.pythonArgsPrefix, target.shimPath, '--serve'],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      ) as ChildProcessWithoutNullStreams;
    } catch {
      return undefined;
    }

    const worker: WorkerState = {
      key,
      child,
      pending: new Map(),
      stdoutBuffer: '',
      stderr: '',
      calls: 0,
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.consumeStdout(worker, chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      worker.stderr = (worker.stderr + chunk).slice(-STDERR_LIMIT);
    });

    child.stdin.on('error', (err: Error) => {
      this.failWorker(worker, 'unavailable', this.errorMessage(err));
    });
    child.on('error', (err: Error) => {
      this.failWorker(worker, 'unavailable', this.errorMessage(err));
    });
    child.on('close', (code, signal) => {
      if (this.worker !== worker) return;
      const detail = `blackbox shim exited (${code ?? 'null'}${signal ? `, ${signal}` : ''})`;
      this.failWorker(worker, 'unavailable', detail);
    });

    return worker;
  }

  private consumeStdout(worker: WorkerState, chunk: string): void {
    worker.stdoutBuffer += chunk;
    let newline = worker.stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = worker.stdoutBuffer.slice(0, newline).trim();
      worker.stdoutBuffer = worker.stdoutBuffer.slice(newline + 1);
      if (line) this.handleLine(worker, line);
      newline = worker.stdoutBuffer.indexOf('\n');
    }
  }

  private handleLine(worker: WorkerState, line: string): void {
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      parsed = value as Record<string, unknown>;
    } catch {
      return;
    }

    const id = Number(parsed.id);
    const pending = worker.pending.get(id);
    if (!pending) return;
    worker.pending.delete(id);
    clearTimeout(pending.timer);

    if (parsed.ok === false) {
      const coverage =
        parsed.coverage === 'guard_error' ? 'guard_error' : 'unavailable';
      pending.resolve({
        ok: false,
        coverage,
        error: String(parsed.error || 'shim error'),
      });
    } else {
      pending.resolve({ ok: true, data: parsed });
    }
  }

  private onTimeout(worker: WorkerState, id: number): void {
    const pending = worker.pending.get(id);
    if (!pending) return;
    worker.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve({
      ok: false,
      coverage: 'timed_out',
      error: 'blackbox shim timed out',
    });
    this.failWorker(worker, 'unavailable', 'blackbox shim timed out');
  }

  private failWorker(
    worker: WorkerState,
    coverage: ShimCallFailureCoverage,
    error: string,
  ): void {
    if (this.worker === worker) this.worker = undefined;

    for (const pending of worker.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        coverage,
        error: this.withStderr(error, worker),
      });
    }
    worker.pending.clear();
    this.killWorker(worker.child);
  }

  private killWorker(child: ChildProcessWithoutNullStreams): void {
    try {
      child.stdin.end();
    } catch {
      // ignored
    }
    try {
      if (!child.killed) child.kill();
    } catch {
      // ignored
    }
  }

  private errorMessage(err: unknown): string {
    const text = err instanceof Error ? err.message : String(err);
    return text || 'blackbox shim error';
  }

  private withStderr(message: string, worker: WorkerState): string {
    return worker.stderr ? `${message}: ${worker.stderr}` : message;
  }

  private targetKey(target: ShimWorkerTarget): string {
    return JSON.stringify([
      target.pythonCmd,
      target.pythonArgsPrefix,
      target.shimPath,
      target.upstreamDir ?? '',
      target.hermesHome,
      target.blackboxHome,
    ]);
  }
}
