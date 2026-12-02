// SPDX-License-Identifier: GPL-3.0-or-later
// Wave 5C-1: DkgNodeSupervisor — unit + HTTP API tests.
//
// Everything here goes through dependency injection: no real npm install, no real
// network probes, no real child processes. Where a "child process" is needed we
// hand back a tiny EventEmitter that mimics the sliver of ChildProcess the
// supervisor actually touches (stdout/stderr/pid/kill/exit/close).

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DkgNodeSupervisor } from '../dkg/node-supervisor.js';
import { rawRequest } from './helpers/raw-http.js';
import { spawnDaemon, type SpawnedDaemon } from './helpers/spawn-daemon.js';

const ENABLED_SETTING = 'managedDkgNodeEnabled';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Minimal synchronous in-memory stand-in for the daemon settings store. */
class MemoryStore {
  private readonly values = new Map<string, string>();

  getSetting(key: string): string | undefined {
    return this.values.get(key);
  }

  setSetting(key: string, value: string): void {
    this.values.set(key, value);
  }
}

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter;
  exitCode: number | null;
  signalCode: string | null;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
}

/**
 * A stand-in ChildProcess. `autoExit` mimics a short-lived helper process (npm)
 * that exits with code 0 on its own; long-running node children stay alive
 * until `kill()` is called or the test emits 'exit' manually.
 */
function createFakeChild(options: { pid?: number; autoExit?: boolean } = {}): FakeChild {
  const child = new EventEmitter() as unknown as FakeChild;
  child.pid = options.pid ?? 4242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.unref = vi.fn();
  child.kill = vi.fn(() => {
    child.killed = true;
    if (child.exitCode === null) {
      child.exitCode = 0;
      child.signalCode = 'SIGTERM';
      // nextTick (not setImmediate/setTimeout) so this still fires under fake timers.
      process.nextTick(() => {
        child.emit('exit', 0, 'SIGTERM');
        child.emit('close', 0, 'SIGTERM');
      });
    }
    return true;
  });
  if (options.autoExit) {
    process.nextTick(() => {
      if (child.exitCode === null) {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      }
    });
  }
  return child;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: Record<string, unknown>;
}

/** npm-style installer spawn vs. the managed node process itself. */
function isInstallSpawn(args: string[]): boolean {
  return (
    args.includes('--prefix') ||
    args.includes('install') ||
    args.includes('--omit=dev') ||
    (typeof args[0] === 'string' && args[0].endsWith('npm-cli.js'))
  );
}

function makeSpawnFn(hooks: { onInstallSpawn?: () => void } = {}) {
  const calls: SpawnCall[] = [];
  const children: FakeChild[] = [];
  const spawnFn = vi.fn((command: string, args: string[] = [], options: Record<string, unknown> = {}) => {
    const installSpawn = isInstallSpawn(args);
    calls.push({ command, args, options });
    if (installSpawn) hooks.onInstallSpawn?.();
    const child = createFakeChild({ autoExit: installSpawn, pid: 3000 + calls.length });
    children.push(child);
    return child;
  });
  return {
    spawnFn,
    calls,
    children,
    lastChild: () => children[children.length - 1]!,
    installCalls: () => calls.filter((c) => isInstallSpawn(c.args)),
    nodeCalls: () => calls.filter((c) => !isInstallSpawn(c.args)),
  };
}

function entrypointPathFor(dataDir: string): string {
  return path.join(
    dataDir,
    'dkg-node',
    'node_modules',
    '@origintrail-official',
    'dkg',
    'dist',
    'cli.js',
  );
}

function writeEntrypoint(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '// fake managed dkg entrypoint\n');
  return file;
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000, intervalMs = 10): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor() timed out');
    await delay(intervalMs);
  }
}

function pickNodeStatus(raw: unknown): Record<string, any> {
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, any>;
    if (typeof obj.state === 'string') return obj;
    for (const key of ['status', 'node', 'managedNode', 'dkgNode', 'data']) {
      const nested = obj[key];
      if (nested && typeof nested === 'object' && typeof (nested as Record<string, any>).state === 'string') {
        return nested as Record<string, any>;
      }
    }
  }
  return raw as Record<string, any>;
}

function getHeaderValue(init: any, name: string): string | undefined {
  const headers = init?.headers;
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    return headers.get(name) ?? headers.get(name.toLowerCase()) ?? undefined;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === name.toLowerCase()) return String(value);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

describe('DkgNodeSupervisor', () => {
  let dataDir: string;
  const supervisors: DkgNodeSupervisor[] = [];

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-node-sup-'));
  });

  afterEach(async () => {
    for (const sup of supervisors.splice(0)) {
      try {
        await sup.close();
      } catch {
        /* best effort */
      }
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function makeSupervisor(options: Record<string, unknown> & { store: MemoryStore }): DkgNodeSupervisor {
    const sup = new DkgNodeSupervisor({
      dataDir,
      spawnFn: undefined,
      probeFn: undefined,
      ...options,
    } as any);
    supervisors.push(sup);
    return sup;
  }

  it('stay in zero-network standby on a fresh install (no spawns, no probes)', async () => {
    const store = new MemoryStore();
    const { spawnFn } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);
    const installFn = vi.fn(async () => undefined);

    const sup = makeSupervisor({ store, spawnFn, probeFn, installFn });

    // Constructing the supervisor must be inert.
    expect(spawnFn).not.toHaveBeenCalled();
    expect(probeFn).not.toHaveBeenCalled();
    expect(installFn).not.toHaveBeenCalled();

    // Enabled is unset -> standby.
    await sup.autoStartIfEnabled();
    expect(spawnFn).not.toHaveBeenCalled();
    expect(probeFn).not.toHaveBeenCalled();
    expect(installFn).not.toHaveBeenCalled();

    const status = sup.getStatus() as any;
    expect(status.state).toBe('not_installed');
    expect(status.enabled).toBe(false);
    expect(status.installed).toBe(false);
    expect(status.nodeDir).toBe(path.join(dataDir, 'dkg-node'));
    expect(status.nodeHomeDir).toBe(path.join(dataDir, 'dkg-node-home'));
    expect(typeof status.updatedAt).toBe('string');

    // Enabled but not installed -> still standby (privacy-first, issue #116).
    store.setSetting(ENABLED_SETTING, 'true');
    await sup.autoStartIfEnabled();
    expect(spawnFn).not.toHaveBeenCalled();
    expect(probeFn).not.toHaveBeenCalled();
    expect((sup.getStatus() as any).state).toBe('not_installed');
  });

  it('fails closed on a tarball checksum mismatch (no spawn, no enable)', async () => {
    const store = new MemoryStore();
    const tarballPath = path.join(dataDir, 'dkg-node.tgz');
    fs.writeFileSync(tarballPath, 'this is not a real tarball');
    const { spawnFn } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);
    const installFn = vi.fn(async () => undefined);
    const entrypointPath = entrypointPathFor(dataDir);

    const sup = makeSupervisor({ store, spawnFn, probeFn, installFn, entrypointPath });

    await expect(
      sup.installAndStart({ tarballPath, expectedSha256: 'f'.repeat(64) } as any),
    ).rejects.toBeTruthy();

    expect(installFn).not.toHaveBeenCalled();
    expect(spawnFn).not.toHaveBeenCalled();
    expect(probeFn).not.toHaveBeenCalled();
    expect((sup.getStatus() as any).state).toBe('error');
    expect(store.getSetting(ENABLED_SETTING)).not.toBe('true');
  });

  it('verifies a matching checksum, installs, and reaches state running', async () => {
    const store = new MemoryStore();
    const tarballPath = path.join(dataDir, 'dkg-node.tgz');
    fs.writeFileSync(tarballPath, 'pretend package tarball bytes');
    const expectedSha256 = crypto.createHash('sha256').update(fs.readFileSync(tarballPath)).digest('hex');

    const entrypointPath = entrypointPathFor(dataDir);
    const installFn = vi.fn(async () => {
      writeEntrypoint(entrypointPath);
    });
    const { spawnFn, nodeCalls } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({ store, spawnFn, probeFn, installFn, entrypointPath });

    await sup.installAndStart({ tarballPath, expectedSha256 } as any);

    expect(installFn).toHaveBeenCalledTimes(1);
    expect(store.getSetting(ENABLED_SETTING)).toBe('true');

    const nodeCallsSeen = nodeCalls();
    expect(nodeCallsSeen.length).toBe(1);
    expect(nodeCallsSeen[0]!.args).toContain('start');

    const status = sup.getStatus() as any;
    expect(status.state).toBe('running');
    expect(status.installed).toBe(true);
    expect(status.enabled).toBe(true);
    expect(typeof status.pid).toBe('number');
  });

  it('is single-flight: concurrent installAndStart() calls install once', async () => {
    const store = new MemoryStore();
    const entrypointPath = entrypointPathFor(dataDir);
    const installFn = vi.fn(async () => {
      await delay(10);
      writeEntrypoint(entrypointPath);
    });
    const { spawnFn } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({ store, spawnFn, probeFn, installFn, entrypointPath });

    await Promise.all([sup.installAndStart() as any, sup.installAndStart() as any]);

    expect(installFn).toHaveBeenCalledTimes(1);
    expect(spawnFn.mock.calls.length).toBeLessThanOrEqual(1);
    expect((sup.getStatus() as any).state).toBe('running');
  });

  it('spawns with windowsHide and the managed DKG_HOME', async () => {
    const store = new MemoryStore();
    const entrypointPath = entrypointPathFor(dataDir);
    // The real installer runs through the injected spawnFn; emulate a successful
    // npm run by creating the entrypoint the supervisor will launch afterwards.
    const { spawnFn, calls, installCalls, nodeCalls } = makeSpawnFn({
      onInstallSpawn: () => writeEntrypoint(entrypointPath),
    });
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({ store, spawnFn, probeFn, entrypointPath });
    await sup.installAndStart();

    const installs = installCalls();
    expect(installs.length).toBeGreaterThanOrEqual(1);
    for (const call of installs) {
      expect(call.options.cwd).toBe(path.join(dataDir, 'dkg-node'));
      expect(call.options.windowsHide).toBe(true);
    }
    for (const call of calls) {
      expect(call.options.windowsHide).toBe(true);
    }

    const nodes = nodeCalls();
    expect(nodes.length).toBe(1);
    const nodeCall = nodes[0]!;
    expect(nodeCall.options.windowsHide).toBe(true);
    const env = (nodeCall.options.env ?? {}) as Record<string, string>;
    expect(env.DKG_HOME).toBe(path.join(dataDir, 'dkg-node-home'));
    expect(nodeCall.args).toContain('start');
    expect(nodeCall.args).toContain('--foreground');
  });

  it('caps and rotates the managed node log file', async () => {
    const store = new MemoryStore();
    store.setSetting(ENABLED_SETTING, 'true');

    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const { spawnFn, lastChild } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({
      store,
      spawnFn,
      probeFn,
      entrypointPath,
      maxLogBytes: 128,
    });
    await sup.start();

    const logFilePath = path.join(dataDir, 'logs', 'dkg-node.log');
    const rotatedPath = `${logFilePath}.1`;

    const nodeChild = lastChild();
    nodeChild.stdout.emit('data', Buffer.from('A'.repeat(90)));
    nodeChild.stderr.emit('data', Buffer.from('B'.repeat(90)));
    nodeChild.stdout.emit('data', Buffer.from('NEWEST-CHUNK'));

    await waitFor(() => fs.existsSync(rotatedPath), 3000);
    await delay(50);

    expect(fs.existsSync(logFilePath)).toBe(true);
    const rotated = fs.readFileSync(rotatedPath, 'utf8');
    const current = fs.readFileSync(logFilePath, 'utf8');

    expect(rotated).toContain('A'.repeat(50));
    expect(rotated).not.toContain('NEWEST-CHUNK');
    expect(current).toContain('NEWEST-CHUNK');
    expect(fs.statSync(logFilePath).size).toBeLessThanOrEqual(128);
  });

  it('stop() kills the child, cancels restarts and disables the setting', async () => {
    const store = new MemoryStore();
    store.setSetting(ENABLED_SETTING, 'true');

    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const { spawnFn, lastChild } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({ store, spawnFn, probeFn, entrypointPath, backoffMs: [30, 30, 30, 30] });
    await sup.start();
    expect((sup.getStatus() as any).state).toBe('running');

    const nodeChild = lastChild();

    // Simulate an unexpected exit so a restart timer is armed, then stop before it fires.
    nodeChild.exitCode = 1;
    nodeChild.emit('exit', 1, null);
    await delay(1);

    await sup.stop();
    await delay(120);

    expect(nodeChild.kill).toHaveBeenCalled();
    expect(spawnFn.mock.calls.length).toBe(1);
    expect((sup.getStatus() as any).state).toBe('stopped');
    expect(store.getSetting(ENABLED_SETTING)).toBe('false');
  });

  it('close() kills the child without changing the enabled setting', async () => {
    const store = new MemoryStore();
    store.setSetting(ENABLED_SETTING, 'true');

    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const { spawnFn, lastChild } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({ store, spawnFn, probeFn, entrypointPath });
    await sup.start();

    const nodeChild = lastChild();
    await sup.close();
    await delay(20);

    expect(nodeChild.kill).toHaveBeenCalled();
    expect(store.getSetting(ENABLED_SETTING)).toBe('true');
    expect(spawnFn.mock.calls.length).toBe(1);
  });

  it('restarts an unexpectedly exited node with bounded backoff', async () => {
    const store = new MemoryStore();
    store.setSetting(ENABLED_SETTING, 'true');

    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const { spawnFn, lastChild } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({ store, spawnFn, probeFn, entrypointPath, backoffMs: [10, 40, 40, 40] });
    await sup.start();
    expect(spawnFn.mock.calls.length).toBe(1);

    // First crash: restarted after the first (shortest) backoff step.
    const first = lastChild();
    first.exitCode = 1;
    first.emit('exit', 1, null);
    await waitFor(() => spawnFn.mock.calls.length === 2, 3000);

    // Second crash: the backoff index has advanced to the next step (>= 40ms).
    const second = lastChild();
    second.exitCode = 1;
    const startedAt = Date.now();
    second.emit('exit', 1, null);
    await waitFor(() => spawnFn.mock.calls.length === 3, 3000);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(30);

    expect((sup.getStatus() as any).state).toBe('running');
    await sup.stop();
  });

  it('repair() restarts a broken node when enabled and installed', async () => {
    const store = new MemoryStore();
    store.setSetting(ENABLED_SETTING, 'true');

    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const { spawnFn, lastChild } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({ store, spawnFn, probeFn, entrypointPath });
    await sup.start();

    const first = lastChild();
    first.exitCode = 0;
    first.emit('exit', 0, null);
    await delay(5);

    const repaired = await (sup.repair() as any);
    expect(typeof repaired).toBe('boolean');
    expect(spawnFn.mock.calls.length).toBeGreaterThanOrEqual(2);

    await sup.stop();
  });

  it('repair() is a no-op when the managed node is disabled', async () => {
    const store = new MemoryStore();
    const { spawnFn } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);
    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));

    const sup = makeSupervisor({ store, spawnFn, probeFn, entrypointPath });
    await (sup.repair() as any);

    expect(spawnFn).not.toHaveBeenCalled();
    expect((sup.getStatus() as any).state).toBe('stopped');
    expect((sup.getStatus() as any).installed).toBe(true);
  });

  it('start() persists managedDkgNodeEnabled and repair({ forceEnable: true }) starts an installed disabled node', async () => {
    const store = new MemoryStore();
    store.setSetting(ENABLED_SETTING, 'false');
    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const { spawnFn } = makeSpawnFn();
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({ store, spawnFn, probeFn, entrypointPath });
    expect((sup.getStatus() as any).state).toBe('stopped');

    const started = await sup.start();
    expect(started).toBe(true);
    expect(store.getSetting(ENABLED_SETTING)).toBe('true');
    expect((sup.getStatus() as any).state).toBe('running');
    await sup.stop();
    expect(store.getSetting(ENABLED_SETTING)).toBe('false');

    const repaired = await sup.repair({ forceEnable: true });
    expect(repaired).toBe(true);
    expect(store.getSetting(ENABLED_SETTING)).toBe('true');
    expect((sup.getStatus() as any).state).toBe('running');
    await sup.stop();
  });

  it('repair() while state === starting does not kill booting child and onReady fires when healthy', async () => {
    const store = new MemoryStore();
    store.setSetting(ENABLED_SETTING, 'true');
    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const { spawnFn, lastChild } = makeSpawnFn();

    let allowReady = false;
    const probeFn = vi.fn(async () => allowReady);
    const onReady = vi.fn();

    const sup = new DkgNodeSupervisor({
      dataDir,
      store,
      spawnFn: spawnFn as any,
      probeFn,
      entrypointPath,
      onReady,
    });

    const startPromise = sup.start();
    await delay(25);
    expect((sup.getStatus() as any).state).toBe('starting');
    const bootingChild = lastChild();

    // Background health-supervisor repair while booting must be a non-destructive no-op
    const autoRepaired = await sup.repair();
    expect(autoRepaired).toBe(false);
    expect(bootingChild.kill).not.toHaveBeenCalled();
    expect(spawnFn).toHaveBeenCalledTimes(1);

    allowReady = true;
    expect(await startPromise).toBe(true);
    expect((sup.getStatus() as any).state).toBe('running');
    expect(onReady).toHaveBeenCalledTimes(1);

    await sup.stop();
  });

  it('.runtime-bin shim is created and prepended to PATH for install and node spawns', async () => {
    const store = new MemoryStore();
    const entrypointPath = entrypointPathFor(dataDir);
    const { spawnFn, calls, installCalls } = makeSpawnFn({
      onInstallSpawn: () => writeEntrypoint(entrypointPath),
    });
    const probeFn = vi.fn(async () => true);

    const sup = makeSupervisor({ store, spawnFn, probeFn, entrypointPath });
    await sup.installAndStart();

    const shimDir = path.join(dataDir, 'dkg-node', '.runtime-bin');
    if (process.platform === 'win32') {
      const shimFile = path.join(shimDir, 'node.cmd');
      expect(fs.existsSync(shimFile)).toBe(true);
      expect(fs.readFileSync(shimFile, 'utf8')).toContain(process.execPath);
    } else {
      expect(fs.existsSync(path.join(shimDir, 'node'))).toBe(true);
    }

    expect(calls.length).toBeGreaterThanOrEqual(2);
    const expectedPrefix = `${shimDir}${path.delimiter}`;
    for (const call of calls) {
      const env = (call.options.env ?? {}) as Record<string, string | undefined>;
      expect(env.PATH).toBeDefined();
      expect(env.PATH!.startsWith(expectedPrefix)).toBe(true);
      if (process.platform === 'win32' && process.env.Path !== undefined) {
        expect(env.Path).toBeDefined();
        expect(env.Path!.startsWith(expectedPrefix)).toBe(true);
      }
    }

    const installs = installCalls();
    expect(installs.length).toBeGreaterThan(0);
    for (const call of installs) {
      expect(call.options.cwd).toBe(path.join(dataDir, 'dkg-node'));
      expect(call.options.windowsHide).toBe(true);
    }
  });

  it('launchAndProbe writes a default config.json with apiPort 9200 when missing, and preserves an existing one', async () => {
    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const configPath = path.join(dataDir, 'dkg-node-home', 'config.json');

    const supA = makeSupervisor({
      store: new MemoryStore(),
      spawnFn: makeSpawnFn().spawnFn,
      probeFn: vi.fn(async () => true),
      entrypointPath,
    });
    await supA.start();
    expect(fs.existsSync(configPath)).toBe(true);
    const freshConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(freshConfig).toMatchObject({
      name: 'dkg-mini-local',
      apiPort: 9200,
      listenPort: 0,
      nodeRole: 'edge',
    });
    await supA.close();

    const customConfig = { name: 'custom', apiPort: 9999 };
    fs.writeFileSync(configPath, JSON.stringify(customConfig));
    const supB = makeSupervisor({
      store: new MemoryStore(),
      spawnFn: makeSpawnFn().spawnFn,
      probeFn: vi.fn(async () => true),
      entrypointPath,
    });
    await supB.start();

    const preservedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(preservedConfig.name).toBe('custom');
    expect(preservedConfig.apiPort).toBe(9999);
  });

  it('defaultProbe falls back to port 9200 and sends the node auth.token as a Bearer header', async () => {
    const store = new MemoryStore();
    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const tokenPath = path.join(dataDir, 'dkg-node-home', 'auth.token');
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, 'test-token-abc\n# comment\n\n');

    const { spawnFn } = makeSpawnFn();
    const fetchMock = vi.fn(async (_url: string, _init?: any) =>
      new Response(JSON.stringify({ version: '10.1.3' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const sup = makeSupervisor({ store, spawnFn, probeFn: undefined, entrypointPath });
    const started = await sup.start();

    expect(started).toBe(true);
    expect((sup.getStatus() as any).state).toBe('running');
    expect(fetchMock).toHaveBeenCalled();
    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl).startsWith('http://127.0.0.1:9200/api/status')).toBe(true);
    expect(getHeaderValue(init, 'authorization')).toBe('Bearer test-token-abc');
    expect((sup.getStatus() as any).version).toBe('10.1.3');
  });

  it('adopts an existing healthy local DKG node without installing or spawning a duplicate (#237)', async () => {
    const store = new MemoryStore();
    const entrypointPath = writeEntrypoint(entrypointPathFor(dataDir));
    const { spawnFn } = makeSpawnFn();
    const installFn = vi.fn(async () => undefined);
    const checkExternalNode = vi.fn(async () => ({
      available: true,
      url: 'http://127.0.0.1:9200',
      version: '10.1.2',
    }));

    const sup = makeSupervisor({ store, spawnFn, installFn, checkExternalNode, entrypointPath });
    await sup.installAndStart();

    expect(installFn).not.toHaveBeenCalled();
    expect(spawnFn).not.toHaveBeenCalled();
    expect(checkExternalNode).toHaveBeenCalledTimes(1);
    expect(sup.getStatus()).toMatchObject({
      state: 'running',
      enabled: true,
      apiUrl: 'http://127.0.0.1:9200',
      version: '10.1.2',
    });
    expect(sup.getStatus().pid).toBeUndefined();

    await sup.autoStartIfEnabled();
    expect(spawnFn).not.toHaveBeenCalled();
    await expect(sup.close()).resolves.toBeUndefined();
  });

  it('never calls checkExternalNode in zero-network standby and still fails closed on tarball checksum mismatch', async () => {
    const store = new MemoryStore();
    const checkExternalNode = vi.fn(async () => ({
      available: true,
      url: 'http://127.0.0.1:9200',
      version: '10.1.2',
    }));
    const { spawnFn } = makeSpawnFn();
    const installFn = vi.fn(async () => undefined);

    const sup = makeSupervisor({ store, spawnFn, installFn, checkExternalNode });
    await sup.autoStartIfEnabled();
    expect(checkExternalNode).not.toHaveBeenCalled();

    const tarballPath = path.join(dataDir, 'bad-tarball.tgz');
    fs.writeFileSync(tarballPath, 'bad');
    await expect(
      sup.installAndStart({ tarballPath, expectedSha256: 'f'.repeat(64) }),
    ).rejects.toThrow(/SHA-256 mismatch/);
    expect(checkExternalNode).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// HTTP API tests
// ---------------------------------------------------------------------------

describe('managed DKG node HTTP API', () => {
  let daemon: SpawnedDaemon | undefined;
  let cwd = '';
  let home = '';

  afterEach(async () => {
    if (daemon) {
      try {
        await daemon.stop();
      } catch {
        /* best effort */
      }
      daemon = undefined;
    }
    if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
    if (home) fs.rmSync(home, { recursive: true, force: true });
    cwd = '';
    home = '';
  });

  it(
    'serves node status, tolerates install/start/stop on a fresh install and keeps repair working',
    async () => {
      cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-node-http-cwd-'));
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-node-http-home-'));

      const tarballPath = path.join(cwd, 'dkg-node.tgz');
      fs.writeFileSync(tarballPath, 'deliberately-not-a-real-package');

      daemon = spawnDaemon({
        cwd,
        home,
        env: {
          // Even if the install route reaches the supervisor it must fail closed
          // instead of touching the real registry: the checksum is wrong on purpose.
          DKG_NODE_TARBALL: tarballPath,
          DKG_NODE_SHA256: 'a'.repeat(64),
          DEVICE_BEARER_TOKEN: 'dkg-node-http-test-token',
        },
      });

      const base = await daemon.ready;
      const port = Number(new URL(base).port);
      const authHeaders = { authorization: 'Bearer dkg-node-http-test-token' };
      const postHeaders = { ...authHeaders, origin: base, 'content-type': 'application/json' };

      // --- GET /api/dkg/node/status ---------------------------------------
      const statusRes = await rawRequest({ port, path: '/api/dkg/node/status', headers: authHeaders });
      expect(statusRes.status).toBe(200);
      const statusBody = JSON.parse(statusRes.body);
      const node = pickNodeStatus(statusBody);

      expect(node.state).toBe('not_installed');
      expect(node.enabled).toBe(false);
      expect(node.installed).toBe(false);
      expect(typeof node.nodeDir).toBe('string');
      expect(typeof node.nodeHomeDir).toBe('string');
      expect(path.basename(node.nodeDir)).toBe('dkg-node');
      expect(path.basename(node.nodeHomeDir)).toBe('dkg-node-home');

      // --- start/stop on a not-installed node must not crash the daemon ----
      const startRes = await rawRequest({
        port,
        method: 'POST',
        path: '/api/dkg/node/start',
        headers: postHeaders,
        body: '{}',
      });
      expect(startRes.status).toBeGreaterThanOrEqual(200);

      const stopRes = await rawRequest({
        port,
        method: 'POST',
        path: '/api/dkg/node/stop',
        headers: postHeaders,
        body: '{}',
      });
      expect(stopRes.status).toBeGreaterThanOrEqual(200);

      // --- install fails closed (bad checksum) but never takes the daemon down
      const installRes = await rawRequest({
        port,
        method: 'POST',
        path: '/api/dkg/node/install',
        headers: postHeaders,
        body: '{}',
      });
      expect(installRes.status).toBeGreaterThanOrEqual(200);

      const afterInstall = await rawRequest({ port, path: '/api/dkg/node/status', headers: authHeaders });
      expect(afterInstall.status).toBe(200);
      const afterNode = pickNodeStatus(JSON.parse(afterInstall.body));
      expect(['not_installed', 'error', 'stopped']).toContain(afterNode.state);

      // --- /api/services/repair still works with the managed-node hook wired
      const repairRes = await rawRequest({
        port,
        method: 'POST',
        path: '/api/services/repair',
        headers: postHeaders,
        body: '{}',
      });
      expect(repairRes.status).toBeGreaterThanOrEqual(200);
      expect(repairRes.status).toBeLessThan(300);

      // The daemon process is still healthy after the whole dance.
      const finalRes = await rawRequest({ port, path: '/api/dkg/node/status', headers: authHeaders });
      expect(finalRes.status).toBe(200);
    },
    60_000,
  );

  it('unpacks and resolves bundled npm-runtime.tar.gz when PATH has no npm (#231)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-npm-bundle-'));
    const prevArchive = process.env.DKG_MINI_NPM_ARCHIVE;
    const prevCli = process.env.DKG_MINI_NPM_CLI;
    try {
      const fakeNpmSrc = path.join(tmpRoot, 'npm-src');
      fs.mkdirSync(path.join(fakeNpmSrc, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(fakeNpmSrc, 'bin', 'npm-cli.js'), '// bundled npm stub\n', 'utf8');
      const archivePath = path.join(tmpRoot, 'npm-runtime.tar.gz');
      execFileSync('tar', ['-czf', archivePath, '-C', fakeNpmSrc, '.']);

      delete process.env.DKG_MINI_NPM_CLI;
      process.env.DKG_MINI_NPM_ARCHIVE = archivePath;

      const supDataDir = path.join(tmpRoot, 'data');
      fs.mkdirSync(supDataDir, { recursive: true });
      const sup = new DkgNodeSupervisor({
        dataDir: supDataDir,
        store: new MemoryStore(),
      });

      const resolved = (sup as unknown as { resolveNpmCliPath: () => string | undefined }).resolveNpmCliPath();
      expect(resolved).toBe(path.join(supDataDir, 'npm-runtime', 'bin', 'npm-cli.js'));
      expect(fs.existsSync(resolved!)).toBe(true);
    } finally {
      if (prevArchive === undefined) delete process.env.DKG_MINI_NPM_ARCHIVE;
      else process.env.DKG_MINI_NPM_ARCHIVE = prevArchive;
      if (prevCli === undefined) delete process.env.DKG_MINI_NPM_CLI;
      else process.env.DKG_MINI_NPM_CLI = prevCli;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
