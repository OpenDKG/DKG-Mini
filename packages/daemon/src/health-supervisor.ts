// SPDX-License-Identifier: GPL-3.0-or-later
import {
  ServicesHealthSnapshotSchema,
  type DkgStatus,
  type GuardMode,
  type ServiceHealthEntry,
  type ServiceHealthState,
  type ServicesHealthSnapshot,
} from '@dkg-mini/shared';
import type { BlackboxGuard } from './security/blackbox.js';
import type { DkgBridge } from './dkg/client.js';

/** Exponential backoff ladder used for silent background auto-repair attempts. */
export const BACKOFF_DELAYS = [15_000, 30_000, 60_000, 120_000] as const;

/** How often the supervisor wakes up to re-check + potentially repair services. */
const TICK_INTERVAL_MS = 5_000;

export interface BlackboxHealthReport {
  state: ServiceHealthState;
  summary: string;
  detail?: string;
}

export interface BlackboxRepairReport extends BlackboxHealthReport {
  repaired: boolean;
  actions: string[];
}

export interface DkgRepairReport {
  repaired: boolean;
  status: DkgStatus;
  state: ServiceHealthState;
  summary: string;
  detail?: string;
  actions: string[];
}

export interface ServiceHealthSupervisorOptions {
  guard: BlackboxGuard;
  bridge: DkgBridge;
  getGuardMode: () => GuardMode;
  onHealthChanged?: (snapshot: ServicesHealthSnapshot) => void;
  /** Optional kill-switch for the silent background auto-repair loop (defaults to enabled). */
  autoRepairEnabled?: boolean;
  /**
   * Optional hook invoked by `repair('dkg')` before the bridge-level repair re-check.
   * Returns `true` when the managed DKG node was (re)started, `false` otherwise.
   * Failures are swallowed and treated as `false` (#219).
   */
  onRepairManagedNode?: (options?: { manual?: boolean }) => Promise<boolean>;
}

/** Structural view of the (optional) health surface exposed by BlackboxGuard. */
type GuardWithHealth = {
  healthCheck?: (mode: GuardMode) => BlackboxHealthReport | Promise<BlackboxHealthReport>;
  checkHealthAsync?: (mode: GuardMode) => Promise<BlackboxHealthReport>;
  repair?: (mode: GuardMode) => Promise<BlackboxRepairReport>;
};

/** Structural view of the (optional) repair surface exposed by DkgBridge. */
type BridgeWithRepair = {
  repair?: () => Promise<DkgRepairReport>;
};

type RepairTarget = 'all' | 'blackbox' | 'dkg';

const SERVICE_HEALTH_STATES: readonly ServiceHealthState[] = ['running', 'degraded', 'offline'];

function normalizeState(value: unknown): ServiceHealthState {
  return SERVICE_HEALTH_STATES.includes(value as ServiceHealthState)
    ? (value as ServiceHealthState)
    : 'offline';
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function buildPlaceholderEntry(service: 'blackbox' | 'dkg'): ServiceHealthEntry {
  return {
    service,
    state: 'offline',
    summary:
      service === 'blackbox'
        ? 'Blackbox guard health not checked yet'
        : 'DKG node health not checked yet',
    autoRepairEnabled: true,
    repairing: false,
    repairAttempts: 0,
    lastCheckedAt: new Date().toISOString(),
  };
}

/**
 * Watches Blackbox + DKG service health and silently auto-repairs them using an
 * exponential backoff loop (15s -> 30s -> 60s -> 120s), resetting back to zero
 * attempts whenever a service returns to `running`.
 */
export class ServiceHealthSupervisor {
  private readonly guard: BlackboxGuard;
  private readonly bridge: DkgBridge;
  private readonly getGuardMode: () => GuardMode;
  private readonly onHealthChanged?: (snapshot: ServicesHealthSnapshot) => void;
  private readonly autoRepairEnabled: boolean;
  private readonly onRepairManagedNode?: (options?: { manual?: boolean }) => Promise<boolean>;

  private lastBlackboxEntry: ServiceHealthEntry = buildPlaceholderEntry('blackbox');
  private lastDkgEntry: ServiceHealthEntry = buildPlaceholderEntry('dkg');
  private updatedAt: string = new Date().toISOString();

  private inFlight = false;
  private running = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(options: ServiceHealthSupervisorOptions) {
    this.guard = options.guard;
    this.bridge = options.bridge;
    this.getGuardMode = options.getGuardMode;
    this.onHealthChanged = options.onHealthChanged;
    this.autoRepairEnabled = options.autoRepairEnabled !== false;
    this.onRepairManagedNode = options.onRepairManagedNode;
    this.lastBlackboxEntry = { ...this.lastBlackboxEntry, autoRepairEnabled: this.autoRepairEnabled };
    this.lastDkgEntry = { ...this.lastDkgEntry, autoRepairEnabled: this.autoRepairEnabled };
  }

  public getSnapshot(): ServicesHealthSnapshot {
    const overall: ServiceHealthState =
      this.lastBlackboxEntry.state === 'offline' || this.lastDkgEntry.state === 'offline'
        ? 'offline'
        : this.lastBlackboxEntry.state === 'degraded' || this.lastDkgEntry.state === 'degraded'
          ? 'degraded'
          : 'running';

    return ServicesHealthSnapshotSchema.parse({
      overall,
      blackbox: this.lastBlackboxEntry,
      dkg: this.lastDkgEntry,
      updatedAt: this.updatedAt,
    });
  }

  public isBusy(): boolean {
    return this.inFlight;
  }

  public async checkAll(): Promise<ServicesHealthSnapshot> {
    if (this.inFlight) {
      return this.getSnapshot();
    }
    this.inFlight = true;

    try {
      const previousOverall = this.getSnapshot().overall;
      const previousBlackboxState = this.lastBlackboxEntry.state;
      const previousDkgState = this.lastDkgEntry.state;

      const mode = this.getGuardMode();
      const [guardResult, dkgResult] = await Promise.allSettled([
        this.runGuardHealthCheck(mode),
        this.bridge.checkStatus(),
      ]);

      const now = new Date().toISOString();

      // --- Blackbox -------------------------------------------------------
      let blackboxState: ServiceHealthState = 'offline';
      let blackboxSummary = 'Blackbox guard unavailable';
      let blackboxDetail: string | undefined;
      if (guardResult.status === 'fulfilled') {
        blackboxState = normalizeState(guardResult.value?.state);
        blackboxSummary = guardResult.value?.summary?.trim() || blackboxSummary;
        blackboxDetail = guardResult.value?.detail;
      } else {
        blackboxSummary = 'Blackbox health check failed';
        blackboxDetail = errorMessage(guardResult.reason);
      }

      // --- DKG ------------------------------------------------------------
      let dkgState: ServiceHealthState = 'offline';
      let dkgSummary = 'DKG node unreachable';
      let dkgDetail: string | undefined;
      if (dkgResult.status === 'fulfilled') {
        const status = dkgResult.value;
        const queued = status?.queuedSyncCount ?? 0;
        if (status?.healthState) {
          // The bridge derives the state from the last probe, write and poll results (#86).
          dkgState = status.healthState;
          dkgSummary = status.summary ?? (status.connected ? 'DKG node reachable' : 'DKG node unreachable');
        } else if (status?.connected) {
          dkgState = 'running';
          dkgSummary = 'DKG node reachable';
        } else if (queued > 0) {
          dkgState = 'degraded';
          dkgSummary = 'DKG node unreachable \u00b7 Local offline queue active';
        } else {
          dkgState = 'offline';
          dkgSummary = 'DKG node unreachable';
        }
        dkgDetail = status?.lastError;
      } else {
        dkgSummary = 'DKG health check failed';
        dkgDetail = errorMessage(dkgResult.reason);
      }

      this.lastBlackboxEntry = this.composeEntry(this.lastBlackboxEntry, {
        service: 'blackbox',
        state: blackboxState,
        summary: blackboxSummary,
        detail: blackboxDetail,
        lastCheckedAt: now,
      });
      this.lastDkgEntry = this.composeEntry(this.lastDkgEntry, {
        service: 'dkg',
        state: dkgState,
        summary: dkgSummary,
        detail: dkgDetail,
        lastCheckedAt: now,
      });
      this.updatedAt = now;

      const snapshot = this.getSnapshot();
      const changed =
        previousOverall !== snapshot.overall ||
        previousBlackboxState !== snapshot.blackbox.state ||
        previousDkgState !== snapshot.dkg.state;
      if (changed) {
        this.onHealthChanged?.(snapshot);
      }
      return snapshot;
    } finally {
      this.inFlight = false;
    }
  }

  public async repair(
    target: RepairTarget = 'all',
    options: { manual?: boolean } = {},
  ): Promise<ServicesHealthSnapshot> {
    const repairBlackbox = target === 'all' || target === 'blackbox';
    const repairDkg = target === 'all' || target === 'dkg';
    const manual = Boolean(options.manual);
    const startedAt = new Date().toISOString();

    if (repairBlackbox) {
      this.lastBlackboxEntry = {
        ...this.lastBlackboxEntry,
        repairing: true,
        lastCheckedAt: startedAt,
      };
    }
    if (repairDkg) {
      this.lastDkgEntry = { ...this.lastDkgEntry, repairing: true, lastCheckedAt: startedAt };
    }
    this.updatedAt = startedAt;
    this.onHealthChanged?.(this.getSnapshot());

    const tasks: Array<Promise<void>> = [];
    if (repairBlackbox) tasks.push(this.repairBlackbox(startedAt));
    if (repairDkg) tasks.push(this.repairDkg(startedAt, manual));
    await Promise.allSettled(tasks);

    this.lastBlackboxEntry = { ...this.lastBlackboxEntry, repairing: false };
    this.lastDkgEntry = { ...this.lastDkgEntry, repairing: false };

    return this.checkAll();
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    void this.autoRepairTick().catch(() => {});
    this.timer = setInterval(() => {
      void this.autoRepairTick().catch(() => {});
    }, TICK_INTERVAL_MS);
    this.timer.unref?.();
  }

  public stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  private async autoRepairTick(): Promise<void> {
    if (!this.running || this.inFlight) return;

    try {
      await this.checkAll();
    } catch {
      // Silent background loop: never let a single failed check kill the ticker.
    }
    if (!this.running) return;

    const now = Date.now();
    const due: Array<'blackbox' | 'dkg'> = [];
    if (this.isRepairDue(this.lastBlackboxEntry, now)) due.push('blackbox');
    if (this.isRepairDue(this.lastDkgEntry, now)) due.push('dkg');

    for (const target of due) {
      if (!this.running) return;
      try {
        await this.repair(target, { manual: false });
      } catch {
        // Ignore; next tick will retry based on backoff timing.
      }
    }
  }

  private isRepairDue(entry: ServiceHealthEntry, now: number): boolean {
    if (!this.autoRepairEnabled) return false;
    if (entry.state === 'running') return false;
    if (!entry.nextRetryAt) return true;
    const next = Date.parse(entry.nextRetryAt);
    if (Number.isNaN(next)) return true;
    return next <= now;
  }

  private async repairBlackbox(startedAt: string): Promise<void> {
    let report: BlackboxRepairReport;
    try {
      report = await this.runGuardRepair(this.getGuardMode());
    } catch (err) {
      report = {
        repaired: false,
        state: 'offline',
        summary: 'Blackbox auto-repair failed',
        detail: errorMessage(err),
        actions: [],
      };
    }

    const state = normalizeState(report.state);
    const attempts =
      report.repaired && state === 'running' ? 0 : this.lastBlackboxEntry.repairAttempts + 1;
    const resultText = report.detail
      ? `${report.summary} \u2014 ${report.detail}`
      : report.summary;

    this.lastBlackboxEntry = {
      ...this.lastBlackboxEntry,
      state,
      summary: report.summary || this.lastBlackboxEntry.summary,
      ...(report.detail ? { detail: report.detail } : {}),
      repairing: false,
      repairAttempts: attempts,
      lastRepairAt: startedAt,
      lastRepairResult: resultText,
      lastCheckedAt: startedAt,
      ...(state === 'running'
        ? {}
        : { nextRetryAt: new Date(Date.now() + this.retryDelayFor(attempts)).toISOString() }),
    };
    if (state === 'running') {
      const { nextRetryAt: _drop, ...rest } = this.lastBlackboxEntry;
      this.lastBlackboxEntry = rest;
    }
  }

  private async repairDkg(startedAt: string, manual = false): Promise<void> {
    // Give the managed DKG node supervisor a chance to (re)start the node before the
    // bridge-level repair re-check runs, so a freshly bootstrapped node is reflected (#219).
    if (this.onRepairManagedNode) {
      try {
        await this.onRepairManagedNode({ manual });
      } catch {
        // Swallow: a failed managed-node repair must never break the existing repair path.
      }
    }

    let report: DkgRepairReport;
    try {
      report = await this.runDkgRepair();
    } catch (err) {
      report = {
        repaired: false,
        status: {
          connected: false,
          url: '',
          contextGraphId: '',
          queuedSyncCount: 0,
          lastError: errorMessage(err),
          checkedAt: startedAt,
        },
        state: 'offline',
        summary: 'DKG auto-repair failed',
        detail: errorMessage(err),
        actions: [],
      };
    }

    const state = normalizeState(report.state);
    const attempts = report.repaired && state === 'running' ? 0 : this.lastDkgEntry.repairAttempts + 1;
    const resultText = report.detail
      ? `${report.summary} \u2014 ${report.detail}`
      : report.summary;

    this.lastDkgEntry = {
      ...this.lastDkgEntry,
      state,
      summary: report.summary || this.lastDkgEntry.summary,
      ...(report.detail ? { detail: report.detail } : {}),
      repairing: false,
      repairAttempts: attempts,
      lastRepairAt: startedAt,
      lastRepairResult: resultText,
      lastCheckedAt: startedAt,
      ...(state === 'running'
        ? {}
        : { nextRetryAt: new Date(Date.now() + this.retryDelayFor(attempts)).toISOString() }),
    };
    if (state === 'running') {
      const { nextRetryAt: _drop, ...rest } = this.lastDkgEntry;
      this.lastDkgEntry = rest;
    }
  }

  private composeEntry(
    previous: ServiceHealthEntry,
    next: {
      service: 'blackbox' | 'dkg';
      state: ServiceHealthState;
      summary: string;
      detail?: string;
      lastCheckedAt: string;
    },
  ): ServiceHealthEntry {
    const isRunning = next.state === 'running';
    return {
      service: next.service,
      state: next.state,
      summary: next.summary,
      ...(next.detail ? { detail: next.detail } : {}),
      autoRepairEnabled: this.autoRepairEnabled,
      repairing: false,
      repairAttempts: isRunning ? 0 : previous.repairAttempts,
      lastCheckedAt: next.lastCheckedAt,
      ...(previous.lastRepairAt ? { lastRepairAt: previous.lastRepairAt } : {}),
      ...(previous.lastRepairResult ? { lastRepairResult: previous.lastRepairResult } : {}),
      ...(isRunning || !previous.nextRetryAt ? {} : { nextRetryAt: previous.nextRetryAt }),
    };
  }

  private retryDelayFor(attempts: number): number {
    const index = Math.min(Math.max(attempts - 1, 0), BACKOFF_DELAYS.length - 1);
    return BACKOFF_DELAYS[index];
  }

  private async runGuardHealthCheck(mode: GuardMode): Promise<BlackboxHealthReport> {
    const guard = this.guard as unknown as GuardWithHealth;
    if (typeof guard.checkHealthAsync === 'function') {
      return await guard.checkHealthAsync(mode);
    }
    if (typeof guard.healthCheck === 'function') {
      return await guard.healthCheck(mode);
    }
    return {
      state: 'running',
      summary: 'Blackbox guard ready (local heuristics)',
    };
  }

  private async runGuardRepair(mode: GuardMode): Promise<BlackboxRepairReport> {
    const guard = this.guard as unknown as GuardWithHealth;
    if (typeof guard.repair === 'function') {
      return await guard.repair(mode);
    }
    const health = await this.runGuardHealthCheck(mode);
    return {
      repaired: health.state === 'running',
      state: health.state,
      summary: health.summary,
      ...(health.detail ? { detail: health.detail } : {}),
      actions: [],
    };
  }

  private async runDkgRepair(): Promise<DkgRepairReport> {
    const bridge = this.bridge as unknown as BridgeWithRepair;
    if (typeof bridge.repair === 'function') {
      return await bridge.repair();
    }

    const status = await this.bridge.checkStatus();
    const queued = status.queuedSyncCount ?? 0;
    if (status.connected) {
      return {
        repaired: true,
        status: { ...status, healthState: 'running' },
        state: 'running',
        summary: 'DKG node reachable',
        actions: ['recheck'],
      };
    }
    const state: ServiceHealthState = queued > 0 ? 'degraded' : 'offline';
    return {
      repaired: false,
      status: { ...status, healthState: state },
      state,
      summary:
        queued > 0
          ? 'DKG node unreachable \u00b7 Local offline queue active'
          : 'DKG node unreachable',
      ...(status.lastError ? { detail: status.lastError } : {}),
      actions: ['recheck'],
    };
  }
}
