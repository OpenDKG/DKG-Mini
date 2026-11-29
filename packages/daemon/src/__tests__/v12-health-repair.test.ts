// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import { FakeDkgNetwork } from './helpers/fake-dkg-node.js';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServicesHealthSnapshot } from '@dkg-mini/shared';
import { loadConfig, type DaemonConfig } from '../config.js';
import { BACKOFF_DELAYS, ServiceHealthSupervisor } from '../health-supervisor.js';
import { BlackboxGuard } from '../security/blackbox.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

type FetchInit = Parameters<typeof fetch>[1];

interface TestDaemon {
  app: ReturnType<typeof createDaemonApp>;
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

interface HealthResponse {
  ok: boolean;
  health: ServicesHealthSnapshot;
}

interface RepairResponse extends HealthResponse {
  target: string;
}

interface DkgStatusResponse {
  connected: boolean;
  queuedSyncCount: number;
  lastError?: string;
  peerId?: string;
  [key: string]: unknown;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(iterations = 12): Promise<void> {
  for (let i = 0; i < iterations; i += 1) {
    await Promise.resolve();
  }
}

async function requestJson<T>(
  url: string,
  init?: FetchInit,
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, init);
  const raw = await response.text();
  const body = raw ? (JSON.parse(raw) as T) : (undefined as T);
  return { status: response.status, body };
}

async function getJson<T>(url: string): Promise<T> {
  const { status, body } = await requestJson<T>(url);
  if (status !== 200) {
    throw new Error(`GET ${url} failed with ${status}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function postJson<T>(url: string, payload: unknown): Promise<{ status: number; body: T }> {
  return requestJson<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function closeServer(server: http.Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function getFreePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  await closeServer(server);
  return port;
}

const V12_NODE_TOKEN = 'v12-fake-node-token';

/** Contract-faithful fake DKG node (helpers/fake-dkg-node.ts) on a fixed port. */
async function startMockDkg(port: number): Promise<http.Server> {
  const node = new FakeDkgNetwork().createNode({ token: V12_NODE_TOKEN });
  await node.listen(port);
  return node.httpServer!;
}

function createMockBlackboxShim(): { guard: BlackboxGuard; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-blackbox-shim-'));
  fs.mkdirSync(path.join(dir, 'plugins', 'blackbox', 'guard'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugins', 'blackbox', 'guard', '__init__.py'), '');
  const shimPath = path.join(dir, 'blackbox_shim.py');
  fs.writeFileSync(
    shimPath,
    [
      '#!/usr/bin/env python3',
      'import json, sys',
      'for raw in sys.stdin:',
      '    raw = raw.strip()',
      '    if not raw:',
      '        continue',
      '    req = json.loads(raw)',
      '    print(json.dumps({',
      '        "id": req.get("id"),',
      '        "ok": True,',
      '        "provider": "umanitek-blackbox",',
      '        "version": "1.7.2",',
      '        "upstreamCommit": "4377c90b050f9ab861723ae0a27bfc8e7eb9ac0d",',
      '        "coverage": "evaluated",',
      '        "decision": "",',
      '        "findings": [],',
      '        "rulesetCount": 0',
      '    }), flush=True)',
    ].join('\n') + '\n',
  );
  return { guard: new BlackboxGuard({ dataDir: dir, shimPath, upstreamDir: dir }), dir };
}

async function startTestDaemon(
  overrides: Partial<DaemonConfig> = {},
  guard?: BlackboxGuard,
): Promise<TestDaemon> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-health-'));
  const base = loadConfig();
  const config: DaemonConfig = {
    ...base,
    dataDir,
    host: '127.0.0.1',
    port: 0,
    deviceBearerToken: '',
    ...overrides,
  };
  const app = createDaemonApp({
    config,
    dataDir,
    startSchedulers: false,
    ...(guard ? { guard } : {}),
  });
  const { port } = await app.listen();

  return {
    app,
    dataDir,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await app.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const startedAt = Date.now();
  let lastValue: T | undefined;
  let lastError: unknown;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      lastValue = await fn();
      if (predicate(lastValue)) return lastValue;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const suffix = lastError ? `; last error: ${String(lastError)}` : '';
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

function runningDkgStatus(): DkgStatusResponse {
  return {
    connected: true,
    url: 'http://mock-dkg.local',
    contextGraphId: 'test-context',
    queuedSyncCount: 0,
    peerId: 'test-peer-1',
    checkedAt: new Date().toISOString(),
  };
}

function offlineDkgStatus(): DkgStatusResponse {
  return {
    connected: false,
    url: 'http://mock-dkg.local',
    contextGraphId: 'test-context',
    queuedSyncCount: 0,
    lastError: 'connect ECONNREFUSED 127.0.0.1:1',
    checkedAt: new Date().toISOString(),
  };
}

const originalBlackboxCliPath = process.env.BLACKBOX_CLI_PATH;

let daemon: TestDaemon | undefined;
let mockDkg: http.Server | undefined;
let injectedBlackbox: { guard: BlackboxGuard; dir: string } | undefined;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();

  if (daemon) {
    const activeDaemon = daemon;
    daemon = undefined;
    await activeDaemon.close().catch(() => undefined);
  }

  if (mockDkg) {
    const activeMock = mockDkg;
    mockDkg = undefined;
    await closeServer(activeMock).catch(() => undefined);
  }

  if (injectedBlackbox) {
    const active = injectedBlackbox;
    injectedBlackbox = undefined;
    active.guard.dispose();
    fs.rmSync(active.dir, { recursive: true, force: true });
  }

  if (originalBlackboxCliPath === undefined) {
    delete process.env.BLACKBOX_CLI_PATH;
  } else {
    process.env.BLACKBOX_CLI_PATH = originalBlackboxCliPath;
  }
});

describe('BlackboxGuard strict health and repair', () => {
  it('reports degraded when Blackbox is not installed and uses local rules', async () => {
    delete process.env.BLACKBOX_CLI_PATH;
    const guard = new BlackboxGuard();
    try {
      const health = guard.healthCheck('strict');
      expect(health.state).toBe('degraded');
      expect(health.summary).toMatch(/not installed|local rules/i);

      const scan = await guard.scan({ text: 'hello world', source: 'manual_scan' });
      expect(scan.umanitekCoverage).toBe('not_installed');
      expect(scan.engineUsed).toBe('local_heuristic');
    } finally {
      guard.dispose();
    }
  });

  it('reports running when the Umanitek runtime is explicitly disabled', () => {
    const guard = new BlackboxGuard({ enableCli: false });
    try {
      expect(guard.healthCheck('strict').state).toBe('running');
    } finally {
      guard.dispose();
    }
  });

  it('reports degraded and shim-probe-failed for a failing shim', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-blackbox-bad-shim-'));
    fs.mkdirSync(path.join(dir, 'plugins', 'blackbox', 'guard'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugins', 'blackbox', 'guard', '__init__.py'), '');
    const shimPath = path.join(dir, 'blackbox_shim.py');
    fs.writeFileSync(shimPath, '#!/usr/bin/env python3\nimport sys\nsys.exit(1)\n');
    const guard = new BlackboxGuard({ dataDir: dir, shimPath, upstreamDir: dir });
    try {
      const repair = await guard.repair('strict');
      expect(repair.repaired).toBe(false);
      expect(repair.state).toBe('degraded');
      expect(repair.actions).toContain('shim-probe-failed');
      expect(guard.healthCheck('strict').state).toBe('degraded');
    } finally {
      guard.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports running and repairs with a working mock shim', async () => {
    const { guard, dir } = createMockBlackboxShim();
    try {
      const health = await guard.checkHealthAsync('strict');
      expect(health.state).toBe('running');

      const repair = await guard.repair('strict');
      expect(repair.repaired).toBe(true);
      expect(repair.state).toBe('running');
      expect(repair.actions).toContain('shim-probe-ok');
    } finally {
      expect(() => guard.dispose()).not.toThrow();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('daemon services health and DKG repair', () => {
  it('returns service snapshots and repairs blackbox, dkg and all targets', async () => {
    const mockBlackbox = createMockBlackboxShim();
    injectedBlackbox = mockBlackbox;
    const port = await getFreePort();
    mockDkg = await startMockDkg(port);
    daemon = await startTestDaemon(
      { dkgApiUrl: `http://127.0.0.1:${port}`, dkgAuthToken: V12_NODE_TOKEN },
      mockBlackbox.guard,
    );

    const initial = await getJson<HealthResponse>(`${daemon.baseUrl}/api/services/health`);
    expect(initial.ok).toBe(true);
    expect(initial.health.blackbox.service).toBe('blackbox');
    expect(initial.health.dkg.service).toBe('dkg');
    expect(initial.health.overall).toMatch(/running|degraded|offline/);

    for (const target of ['blackbox', 'dkg', 'all'] as const) {
      const repaired = await postJson<RepairResponse>(
        `${daemon.baseUrl}/api/services/repair`,
        { target },
      );

      expect(repaired.status).toBe(200);
      expect(repaired.body.ok).toBe(true);
      expect(repaired.body.target).toBe(target);
      expect(repaired.body.health.blackbox.service).toBe('blackbox');
      expect(repaired.body.health.dkg.service).toBe('dkg');
      expect(repaired.body.health.blackbox.state).toBe('running');
      expect(repaired.body.health.dkg.state).toBe('running');
    }

    // An omitted target on POST /api/services/repair must default to 'all'.
    const defaultTarget = await postJson<RepairResponse>(
      `${daemon.baseUrl}/api/services/repair`,
      {},
    );
    expect(defaultTarget.status).toBe(200);
    expect(defaultTarget.body.ok).toBe(true);
    expect(defaultTarget.body.target).toBe('all');

    const finalHealth = await getJson<HealthResponse>(`${daemon.baseUrl}/api/services/health`);
    expect(finalHealth.ok).toBe(true);
    expect(finalHealth.health.blackbox.state).toBe('running');
    expect(finalHealth.health.dkg.state).toBe('running');
    expect(finalHealth.health.overall).toBe('running');
  });

  it('repairs DKG offline -> running and flushes queued sync entries', async () => {
    const port = await getFreePort();
    daemon = await startTestDaemon({ dkgApiUrl: `http://127.0.0.1:${port}`, dkgAuthToken: V12_NODE_TOKEN });

    const before = await waitFor(
      async () =>
        (
          await requestJson<DkgStatusResponse>(`${daemon!.baseUrl}/api/dkg/status`)
        ).body,
      (status) => status.connected === false,
      'DKG to report offline',
    );
    expect(before.queuedSyncCount).toBe(0);

    const item = daemon.app.store.createItem({
      mode: 'note',
      title: 'Queued sync entry',
      body: 'Created while the DKG node is offline',
      visibility: 'team_swm',
    });

    try {
      await daemon.app.dkg.publishItem(item);
    } catch {
      // Offline publication is expected to fail after queueing locally.
    }

    const queued = await waitFor(
      async () =>
        (
          await requestJson<DkgStatusResponse>(`${daemon!.baseUrl}/api/dkg/status`)
        ).body,
      (status) => status.queuedSyncCount > 0,
      'a queued DKG sync entry',
    );
    expect(queued.queuedSyncCount).toBeGreaterThan(0);

    mockDkg = await startMockDkg(port);

    const repaired = await postJson<RepairResponse>(
      `${daemon.baseUrl}/api/services/repair`,
      { target: 'dkg' },
    );
    expect(repaired.status).toBe(200);
    expect(repaired.body.target).toBe('dkg');
    expect(repaired.body.health.dkg.state).toBe('running');

    const after = await waitFor(
      async () =>
        (
          await requestJson<DkgStatusResponse>(`${daemon!.baseUrl}/api/dkg/status`)
        ).body,
      (status) => status.connected === true && status.queuedSyncCount === 0,
      'DKG running with a flushed sync queue',
    );
    expect(after.connected).toBe(true);
    expect(after.queuedSyncCount).toBe(0);

    const health = await getJson<HealthResponse>(`${daemon.baseUrl}/api/services/health`);
    expect(health.health.dkg.state).toBe('running');
    expect(health.health.dkg.service).toBe('dkg');
  });
});

describe('ServiceHealthSupervisor', () => {
  it('serializes concurrent checkAll calls through the inFlight guard', async () => {
    const release = deferred();
    const started = deferred();

    const healthCheck = vi.fn(async () => {
      started.resolve();
      await release.promise;
      return { state: 'running' as const, summary: 'Blackbox running' };
    });
    const checkStatus = vi.fn(async () => {
      await release.promise;
      return runningDkgStatus();
    });

    const supervisor = new ServiceHealthSupervisor({
      guard: { healthCheck } as never,
      bridge: { checkStatus } as never,
      getGuardMode: () => 'strict',
    });

    const first = supervisor.checkAll();
    await started.promise;
    expect(healthCheck).toHaveBeenCalledTimes(1);
    expect(checkStatus).toHaveBeenCalledTimes(1);

    const second = supervisor.checkAll();
    await expect(second).resolves.toBeTruthy();

    expect(healthCheck).toHaveBeenCalledTimes(1);
    expect(checkStatus).toHaveBeenCalledTimes(1);

    release.resolve();
    await expect(first).resolves.toBeTruthy();
    expect(healthCheck).toHaveBeenCalledTimes(1);
  });

  it('schedules failed auto-repairs with the BACKOFF_DELAYS ladder', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));

    const healthCheck = vi.fn(async () => ({
      state: 'degraded' as const,
      summary: 'Blackbox degraded',
    }));
    const guardRepair = vi.fn(async () => ({
      repaired: false,
      state: 'degraded' as const,
      summary: 'Blackbox still degraded',
      actions: ['probe-failed'],
    }));
    const checkStatus = vi.fn(async () => offlineDkgStatus());

    const supervisor = new ServiceHealthSupervisor({
      guard: { healthCheck, repair: guardRepair } as never,
      bridge: { checkStatus } as never,
      getGuardMode: () => 'strict',
      autoRepairEnabled: true,
    });

    await supervisor.repair('blackbox');
    const first = supervisor.getSnapshot();
    expect(first.blackbox.repairAttempts).toBe(1);
    expect(first.blackbox.nextRetryAt).toBe(
      new Date(Date.now() + BACKOFF_DELAYS[0]).toISOString(),
    );

    await supervisor.repair('blackbox');
    const second = supervisor.getSnapshot();
    expect(second.blackbox.repairAttempts).toBe(2);
    expect(second.blackbox.nextRetryAt).toBe(
      new Date(Date.now() + BACKOFF_DELAYS[1]).toISOString(),
    );
  });

  it('clears timer-driven checks on stop()', async () => {
    vi.useFakeTimers();

    const healthCheck = vi.fn(async () => ({
      state: 'running' as const,
      summary: 'Blackbox running',
    }));
    const checkStatus = vi.fn(async () => runningDkgStatus());

    const supervisor = new ServiceHealthSupervisor({
      guard: { healthCheck } as never,
      bridge: { checkStatus } as never,
      getGuardMode: () => 'strict',
    });

    supervisor.start();
    await flushMicrotasks();

    const callsAfterStart = healthCheck.mock.calls.length;
    expect(callsAfterStart).toBeGreaterThanOrEqual(1);

    supervisor.stop();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(healthCheck).toHaveBeenCalledTimes(callsAfterStart);
  });
});
