// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export type ShimCallFailureCoverage = 'timed_out' | 'unavailable' | 'guard_error';

export type ShimCallResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; coverage: ShimCallFailureCoverage; error: string };

export interface ShimWorkerTarget {
  pythonCmd: string; pythonArgsPrefix: string[]; shimPath: string;
  upstreamDir?: string; hermesHome: string; blackboxHome: string;
}

interface PendingCall {
  resolve: (result: ShimCallResult) => void; timer: ReturnType<typeof setTimeout>;
}
interface WorkerState {
  key: string; child: ChildProcessWithoutNullStreams; pending: Map<number, PendingCall>;
  stdoutBuffer: string; stderr: string; calls: number;
}

const STDERR_CAP = 4096;

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)) || 'blackbox shim error';
}

function isDead(worker: WorkerState): boolean {
  return worker.child.exitCode !== null || worker.child.signalCode !== null
    || worker.child.stdin.destroyed;
}

export class BlackboxShimClient {
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private worker: WorkerState | undefined;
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

    if (worker && (worker.key !== key || isDead(worker))) {
      const reason = worker.key !== key
        ? 'blackbox shim target changed'
        : 'blackbox shim is not running';
      this.failWorker(worker, 'unavailable', reason);
      worker = undefined;
    }

    if (!worker) {
      worker = this.spawnWorker(target, key);
      if (!worker) {
        return { ok: false, coverage: 'unavailable', error: 'failed to spawn blackbox shim' };
      }
      this.worker = worker;
    }

    const active = worker;
    const id = this.nextId++;
    const waitMs = timeoutMs
      ?? (active.calls === 0 ? this.handshakeTimeoutMs : this.requestTimeoutMs);
    active.calls += 1;

    return new Promise<ShimCallResult>((resolve) => {
      const timer = setTimeout(() => this.onTimeout(active, id), waitMs);
      active.pending.set(id, { resolve, timer });
      try {
        active.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (error) {
        this.failWorker(active, 'unavailable', errorMessage(error));
      }
    });
  }

  public dispose(): void {
    const worker = this.worker;
    this.worker = undefined;
    if (!worker) return;
    for (const pending of worker.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, coverage: 'unavailable', error: 'blackbox shim client disposed' });
    }
    worker.pending.clear();
    this.killWorker(worker.child);
  }

  private spawnWorker(target: ShimWorkerTarget, key: string): WorkerState | undefined {
    let child: ChildProcessWithoutNullStreams;
    try {
      const args = [...target.pythonArgsPrefix, target.shimPath, '--serve'];
      child = spawn(target.pythonCmd, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams;
    } catch {
      return undefined;
    }

    const worker: WorkerState = {
      key, child, pending: new Map(), stdoutBuffer: '', stderr: '', calls: 0,
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.consumeStdout(worker, chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      worker.stderr = (worker.stderr + chunk).slice(-STDERR_CAP);
    });
    child.stdin.on('error', (error: Error) => this.failWorker(worker, 'unavailable', errorMessage(error)));
    child.on('error', (error: Error) => this.failWorker(worker, 'unavailable', errorMessage(error)));
    child.on('close', (code, signal) => {
      if (this.worker !== worker) return;
      const status = code ?? 'null';
      const detail = signal
        ? `blackbox shim exited (${status}, ${signal})`
        : `blackbox shim exited (${status})`;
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
      const coverage = parsed.coverage === 'guard_error' ? 'guard_error' : 'unavailable';
      pending.resolve({ ok: false, coverage, error: String(parsed.error || 'shim error') });
    } else {
      pending.resolve({ ok: true, data: parsed });
    }
  }

  private onTimeout(worker: WorkerState, id: number): void {
    const pending = worker.pending.get(id);
    if (!pending) return;
    worker.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve({ ok: false, coverage: 'timed_out', error: 'blackbox shim timed out' });
    this.failWorker(worker, 'unavailable', 'blackbox shim timed out');
  }

  private failWorker(worker: WorkerState, coverage: ShimCallFailureCoverage, error: string): void {
    if (this.worker === worker) this.worker = undefined;
    const detail = worker.stderr ? `${error}: ${worker.stderr}` : error;
    for (const pending of worker.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, coverage, error: detail });
    }
    worker.pending.clear();
    this.killWorker(worker.child);
  }

  private killWorker(child: ChildProcessWithoutNullStreams): void {
    try { child.stdin.end(); } catch { /* stdin may already be closed */ }
    try {
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    } catch { /* process may have exited between the checks and the kill */ }
  }

  private targetKey(target: ShimWorkerTarget): string {
    const { pythonCmd, pythonArgsPrefix, shimPath, upstreamDir, hermesHome, blackboxHome } = target;
    return JSON.stringify([pythonCmd, pythonArgsPrefix, shimPath, upstreamDir ?? '', hermesHome, blackboxHome]);
  }
}
