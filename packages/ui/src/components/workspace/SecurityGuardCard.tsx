// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Download,
  RefreshCw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type {
  BlackboxStatus,
  GuardMode,
  GuardScanResult,
  GuardVerdictAction,
  SecurityEvent,
} from '@dkg-mini/shared';
import * as daemonApiModule from '../../lib/api';
import { cn } from '../../lib/cn';

const daemonApi = daemonApiModule.daemonApi;

interface SecurityGuardCardProps {
  daemonOnline: boolean;
  accentHex?: string;
  onGuardModeChanged?: (mode: GuardMode) => void;
  healthEntry?: import('@dkg-mini/shared').ServiceHealthEntry | null;
  onRepair?: () => void;
}

/**
 * Optional Umanitek runtime fields of `BlackboxStatus` (#82). Read through a local
 * shape so the card stays truthful & compilable even if the shared protocol types
 * lag behind the daemon payload (the daemon always sends these fields).
 */
interface UmanitekRuntimeFields {
  umanitekRuntimeInstalled?: boolean;
  umanitekRuntimeReady?: boolean;
  umanitekVersion?: string;
  umanitekUpstreamCommit?: string;
  umanitekInstallState?: 'not_installed' | 'installing' | 'ready' | 'degraded' | 'error';
  umanitekInstallError?: string;
  umanitekRulesetSyncedAt?: string;
  umanitekRulesetCount?: number;
  activeEngine?: 'umanitek_blackbox' | 'local_heuristic' | 'degraded';
}

interface GuardScanExtraFields {
  umanitekCoverage?: string;
  degradedReason?: string;
}

interface InstallRuntimeResult {
  ok?: boolean;
  error?: string;
  status?: BlackboxStatus;
}

interface SyncRulesetResult {
  ok?: boolean;
  synced?: boolean;
  rulesetCount?: number;
  rulesetSyncedAt?: string;
  error?: string;
  status?: BlackboxStatus;
}

interface RuntimeApiInvoker {
  installBlackboxRuntime?: () => Promise<InstallRuntimeResult | void>;
  syncBlackboxRuleset?: () => Promise<SyncRulesetResult | void>;
  daemonApi?: {
    installBlackboxRuntime?: () => Promise<InstallRuntimeResult | void>;
    syncBlackboxRuleset?: () => Promise<SyncRulesetResult | void>;
  };
}

const runtimeApi = daemonApiModule as unknown as RuntimeApiInvoker;

async function requestBlackboxInstall(): Promise<InstallRuntimeResult> {
  const direct = runtimeApi.installBlackboxRuntime;
  if (typeof direct === 'function') {
    return (await direct()) ?? { ok: true };
  }
  const nested = runtimeApi.daemonApi?.installBlackboxRuntime;
  if (typeof nested === 'function') {
    return (await nested()) ?? { ok: true };
  }
  throw new Error('Blackbox runtime install is unavailable in this UI build.');
}

async function requestBlackboxSync(): Promise<SyncRulesetResult> {
  const direct = runtimeApi.syncBlackboxRuleset;
  if (typeof direct === 'function') {
    return (await direct()) ?? { ok: true };
  }
  const nested = runtimeApi.daemonApi?.syncBlackboxRuleset;
  if (typeof nested === 'function') {
    return (await nested()) ?? { ok: true };
  }
  throw new Error('Blackbox threat graph sync is unavailable in this UI build.');
}

function readUmanitekFields(status: BlackboxStatus | null): UmanitekRuntimeFields {
  return (status ?? {}) as unknown as UmanitekRuntimeFields;
}

function readScanExtra(scan: GuardScanResult | null): GuardScanExtraFields | null {
  if (!scan) return null;
  return scan as unknown as GuardScanExtraFields;
}

function formatSyncedAt(value?: string): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return parsed.toLocaleString();
  } catch {
    return parsed.toISOString();
  }
}

const GUARD_MODES: Array<{ value: GuardMode; label: string; hint: string }> = [
  {
    value: 'strict',
    label: 'Strict',
    hint: 'Blocks high-risk handoffs & drops; quarantines suspicious external context.',
  },
  {
    value: 'hitl',
    label: 'HITL',
    hint: 'Quarantines flagged threats for human approval; refused commands (disk wipes, home or drive roots, piped downloads) always block.',
  },
  {
    value: 'audit',
    label: 'Audit',
    hint: 'Flags & logs findings without blocking; refused commands (disk wipes, home or drive roots, piped downloads) always block.',
  },
];

const VERDICT_STYLES: Record<
  GuardVerdictAction,
  { label: string; bg: string; fg: string; border: string }
> = {
  allow: {
    label: 'ALLOW',
    bg: 'rgba(52, 211, 153, 0.16)',
    fg: '#34d399',
    border: 'rgba(52, 211, 153, 0.40)',
  },
  flag: {
    label: 'FLAG',
    bg: 'rgba(56, 189, 248, 0.16)',
    fg: '#38bdf8',
    border: 'rgba(56, 189, 248, 0.40)',
  },
  quarantine: {
    label: 'QUARANTINE',
    bg: 'rgba(251, 191, 36, 0.18)',
    fg: '#fbbf24',
    border: 'rgba(251, 191, 36, 0.45)',
  },
  block: {
    label: 'BLOCK',
    bg: 'rgba(251, 113, 133, 0.18)',
    fg: '#fb7185',
    border: 'rgba(251, 113, 133, 0.48)',
  },
};

const PILL_EMERALD = 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300';
const PILL_AMBER = 'border-amber-400/35 bg-amber-500/15 text-amber-300';
const PILL_ROSE = 'border-rose-400/35 bg-rose-500/15 text-rose-300';

export function SecurityGuardCard({
  daemonOnline,
  accentHex = '#34d399',
  onGuardModeChanged,
  healthEntry = null,
  onRepair,
}: SecurityGuardCardProps) {
  const [status, setStatus] = useState<BlackboxStatus | null>(null);
  const [mode, setMode] = useState<GuardMode>('strict');
  const [savingMode, setSavingMode] = useState(false);
  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [eventsOpen, setEventsOpen] = useState(false);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [clearConfirming, setClearConfirming] = useState(false);

  const [scanInput, setScanInput] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<GuardScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [repairing, setRepairing] = useState(false);

  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const loadStatusOnly = useCallback(async () => {
    if (!daemonOnline) return;
    try {
      const nextStatus = await daemonApi.getSecurityStatus();
      setStatus(nextStatus);
      if (nextStatus.mode) {
        setMode(nextStatus.mode);
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Blackbox Guard status');
    }
  }, [daemonOnline]);

  const loadEvents = useCallback(async () => {
    if (!daemonOnline) return;
    setLoadingEvents(true);
    try {
      const [nextStatus, nextEvents] = await Promise.all([
        daemonApi.getSecurityStatus(),
        daemonApi.getSecurityEvents(30),
      ]);
      setStatus(nextStatus);
      if (nextStatus.mode) {
        setMode(nextStatus.mode);
      }
      setEvents(nextEvents);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Blackbox Guard events');
    } finally {
      setLoadingEvents(false);
    }
  }, [daemonOnline]);

  useEffect(() => {
    if (!daemonOnline) return;
    let cancelled = false;
    void daemonApi
      .getSecurityStatus()
      .then((nextStatus) => {
        if (cancelled) return;
        setStatus(nextStatus);
        if (nextStatus.mode) setMode(nextStatus.mode);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load Blackbox Guard status');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [daemonOnline]);

  useEffect(() => {
    if (!daemonOnline || !eventsOpen) return;
    let cancelled = false;
    setLoadingEvents(true);
    void daemonApi
      .getSecurityEvents(30)
      .then((nextEvents) => {
        if (!cancelled) {
          setEvents(nextEvents);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load security events');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingEvents(false);
      });
    return () => {
      cancelled = true;
    };
  }, [daemonOnline, eventsOpen]);

  const handleModeChange = async (nextMode: GuardMode) => {
    const previousMode = mode;
    if (nextMode === previousMode) return;
    setMode(nextMode);
    onGuardModeChanged?.(nextMode);
    if (!daemonOnline) return;
    setSavingMode(true);
    setError(null);
    try {
      await daemonApi.updateSettings({ guardMode: nextMode });
      setStatus((prev) => (prev ? { ...prev, mode: nextMode } : prev));
    } catch (err) {
      setMode(previousMode);
      onGuardModeChanged?.(previousMode);
      setError(err instanceof Error ? err.message : 'Failed to update guard mode');
    } finally {
      setSavingMode(false);
    }
  };

  const handleScan = async () => {
    const trimmed = scanInput.trim();
    if (!trimmed) return;
    if (!daemonOnline) {
      setError('Daemon offline — start the local sidecar daemon to run Blackbox scans.');
      return;
    }
    setScanning(true);
    setError(null);
    try {
      const result = await daemonApi.scanWithBlackbox({
        text: trimmed,
        source: 'manual_scan',
      });
      setScanResult(result);
      if (eventsOpen) {
        await loadEvents();
      } else {
        await loadStatusOnly();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Blackbox scan failed');
    } finally {
      setScanning(false);
    }
  };

  const handleScanKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      void handleScan();
    }
  };

  const handleClearEvents = async () => {
    if (!daemonOnline) return;
    setError(null);
    try {
      await daemonApi.clearSecurityEvents();
      setEvents([]);
      setClearConfirming(false);
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              totalEvents: 0,
              blockedCount: 0,
              quarantinedCount: 0,
              flaggedCount: 0,
            }
          : prev,
      );
    } catch (err) {
      setClearConfirming(false);
      setError(err instanceof Error ? err.message : 'Failed to clear security events');
    }
  };

  const handleRepair = async () => {
    if (!onRepair || repairing) return;
    setRepairing(true);
    try {
      await onRepair();
      await loadStatusOnly();
    } finally {
      setRepairing(false);
    }
  };

  const handleInstallRuntime = async () => {
    if (!daemonOnline || installing) return;
    setInstalling(true);
    setInstallError(null);
    try {
      const result = await requestBlackboxInstall();
      if (result.status) setStatus(result.status);
      if (result.ok === false || result.error) {
        setInstallError(result.error ?? 'Umanitek Blackbox install failed');
        return;
      }
      // Let the supervisor / Header immediately re-sync to the real (green) state.
      onRepair?.();
      await loadStatusOnly();
    } catch (err) {
      setInstallError(
        err instanceof Error ? err.message : 'Umanitek Blackbox install failed',
      );
    } finally {
      setInstalling(false);
    }
  };

  const handleSyncRuleset = async () => {
    if (!daemonOnline || syncing) return;
    setSyncing(true);
    setSyncError(null);
    setSyncMessage(null);
    try {
      const result = await requestBlackboxSync();
      if (result.status) setStatus(result.status);
      if (result.ok === false || result.error || result.synced === false) {
        setSyncError(
          result.error ??
            'Threat graph sync failed — the local DKG node has no published threat graph yet.',
        );
        return;
      }
      const syncedAt = formatSyncedAt(result.rulesetSyncedAt);
      const count = result.rulesetCount;
      setSyncMessage(
        typeof count === 'number' && count > 0
          ? `Synced ${count} threat rules${syncedAt ? ` · ${syncedAt}` : ''}`
          : syncedAt
            ? `Threat graph synced ${syncedAt}`
            : 'Threat graph sync complete.',
      );
      await loadStatusOnly();
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Threat graph sync failed');
    } finally {
      setSyncing(false);
    }
  };

  const activeModeMeta = GUARD_MODES.find((m) => m.value === mode) ?? GUARD_MODES[0];
  const verdictStyle = scanResult ? VERDICT_STYLES[scanResult.action] : null;

  const uma = readUmanitekFields(status);
  const runtimeInstalled = Boolean(uma.umanitekRuntimeInstalled ?? uma.umanitekRuntimeReady);
  const runtimeVersion = uma.umanitekVersion ?? '1.7.2';
  const installInProgress = installing || uma.umanitekInstallState === 'installing';
  const installErrorText = installError ?? uma.umanitekInstallError ?? null;

  const syncedAtLabel = formatSyncedAt(uma.umanitekRulesetSyncedAt);
  const rulesetSummary =
    typeof uma.umanitekRulesetCount === 'number' && uma.umanitekRulesetCount > 0
      ? `${uma.umanitekRulesetCount} synced rules${syncedAtLabel ? ` · ${syncedAtLabel}` : ''}`
      : syncedAtLabel
        ? `Threat graph synced ${syncedAtLabel}`
        : 'Built-in + local rules (no threat graph synced yet)';

  const scanExtra = readScanExtra(scanResult);
  const scanDegradedReason = scanExtra?.degradedReason?.trim() || null;
  const scanCoverage = scanExtra?.umanitekCoverage;

  const runtimeBadge = (() => {
    const summarySuffix = healthEntry?.summary ? ` — ${healthEntry.summary}` : '';
    if (!daemonOnline) {
      return {
        label: 'Offline',
        pill: PILL_ROSE,
        dot: 'bg-rose-400',
        title: 'Umanitek Blackbox Guard: daemon offline',
      };
    }
    if (uma.umanitekRuntimeReady) {
      return {
        label: `Umanitek v${runtimeVersion}`,
        pill: PILL_EMERALD,
        dot: 'bg-emerald-400',
        title: `Umanitek Agent Blackbox v${runtimeVersion} active${summarySuffix}`,
      };
    }
    if (runtimeInstalled) {
      return {
        label: 'Umanitek Degraded',
        pill: PILL_AMBER,
        dot: 'bg-amber-400',
        title: `Umanitek Blackbox installed but the live shim health probe is failing${summarySuffix}`,
      };
    }
    return {
      label: 'Local Rules Only',
      pill: PILL_AMBER,
      dot: 'bg-amber-400',
      title: `Umanitek Blackbox not installed — DKG Sidekick local rules only${summarySuffix}`,
    };
  })();

  return (
    <div
      className="min-w-0 overflow-hidden rounded-2xl p-3"
      style={{
        background: '#17181f',
        border: '1px solid rgba(255, 255, 255, 0.08)',
      }}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-bold text-white">
          <ShieldCheck size={14} style={{ color: accentHex }} />
          <span>Umanitek Blackbox Guard</span>
        </span>

        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={cn(
              'font-mono-axiom inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[9px] font-bold',
              runtimeBadge.pill,
            )}
            title={runtimeBadge.title}
          >
            <span className={cn('h-1.5 w-1.5 rounded-full', runtimeBadge.dot)} />
            <span>{runtimeBadge.label}</span>
          </span>
          {onRepair && (
            <button
              type="button"
              disabled={!daemonOnline || repairing}
              onClick={() => void handleRepair()}
              title="Repair Umanitek Blackbox Guard (restart shim & re-run self-test)"
              className={cn(
                'font-mono-axiom inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-[9px] font-bold transition disabled:cursor-not-allowed disabled:opacity-45',
                uma.umanitekRuntimeReady
                  ? 'border border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
                  : 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/25',
              )}
            >
              <RefreshCw size={9} className={repairing ? 'animate-spin' : ''} />
              <span>{repairing ? 'Repairing…' : 'Repair'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Umanitek runtime management bar (truthful install / sync state) */}
      {daemonOnline && !runtimeInstalled && (
        <div
          className="mt-2.5 rounded-xl px-2.5 py-2"
          style={{
            background: '#111216',
            border: '1px solid rgba(251, 191, 36, 0.28)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="font-mono-axiom text-[10px] font-bold text-amber-200">
                Local heuristic rules only
              </p>
              <p className="font-mono-axiom mt-0.5 text-[9px] leading-snug text-slate-400">
                Umanitek Agent Blackbox is not installed — only DKG Sidekick built-in fast-path rules
                run. Install it to activate the upstream threat rules, agent hooks and threat-graph
                sync (requires Python 3.10+).
              </p>
            </div>
            <button
              type="button"
              disabled={installInProgress}
              onClick={() => void handleInstallRuntime()}
              title="Download & install the pinned Umanitek Agent Blackbox runtime"
              className="font-mono-axiom inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl bg-emerald-500 px-2.5 py-1.5 text-[10px] font-bold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {installInProgress ? (
                <RefreshCw size={11} className="animate-spin" />
              ) : (
                <Download size={11} />
              )}
              <span>
                {installInProgress ? 'Installing Umanitek Blackbox…' : 'Install Umanitek Blackbox'}
              </span>
            </button>
          </div>
          {installErrorText && (
            <p className="font-mono-axiom mt-1.5 min-w-0 break-all rounded-lg border border-rose-400/30 bg-rose-500/12 px-2 py-1 text-[10px] text-rose-300">
              {installErrorText}
            </p>
          )}
        </div>
      )}

      {daemonOnline && runtimeInstalled && (
        <div
          className="mt-2.5 rounded-xl px-2.5 py-2"
          style={{
            background: '#111216',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="font-mono-axiom text-[10px] font-bold text-slate-200">
                Umanitek Agent Blackbox v{runtimeVersion}
                {uma.umanitekUpstreamCommit ? (
                  <span className="text-slate-500">
                    {' '}
                    · commit {uma.umanitekUpstreamCommit.slice(0, 7)}
                  </span>
                ) : null}
              </p>
              <p className="font-mono-axiom mt-0.5 min-w-0 break-words text-[9px] text-slate-400">{rulesetSummary}</p>
              {!uma.umanitekRuntimeReady && (
                <p className="font-mono-axiom mt-1 min-w-0 break-words text-[9px] leading-snug text-amber-300">
                  Installed, but the live shim health probe has not succeeded yet — DKG Sidekick local
                  rules keep enforcing until it recovers. Try Repair.
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {!uma.umanitekRuntimeReady && (
                <button
                  type="button"
                  disabled={installInProgress}
                  onClick={() => void handleInstallRuntime()}
                  title="Reinstall the pinned Umanitek Agent Blackbox runtime"
                  className="font-mono-axiom inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl bg-amber-500/15 px-2.5 py-1.5 text-[10px] font-bold text-amber-300 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {installInProgress ? (
                    <RefreshCw size={11} className="animate-spin" />
                  ) : (
                    <Download size={11} />
                  )}
                  <span>{installInProgress ? 'Reinstalling…' : 'Reinstall'}</span>
                </button>
              )}
              <button
                type="button"
                disabled={syncing || !uma.umanitekRuntimeReady}
                onClick={() => void handleSyncRuleset()}
                title="Pull the latest threat graph ruleset from the local DKG node into Umanitek Blackbox"
                className="font-mono-axiom inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl border border-white/10 bg-white/5 px-2.5 py-1.5 text-[10px] font-bold text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <RefreshCw size={11} className={syncing ? 'animate-spin' : ''} />
                <span>{syncing ? 'Syncing…' : 'Sync Threat Graph'}</span>
              </button>
            </div>
          </div>
          {!uma.umanitekRuntimeReady && (installErrorText || status?.lastError) && (
            <p className="font-mono-axiom mt-1.5 min-w-0 break-words rounded-lg border border-rose-400/30 bg-rose-500/12 px-2 py-1 text-[10px] text-rose-300">
              {installErrorText ?? status?.lastError}
            </p>
          )}
          {syncMessage && (
            <p className="font-mono-axiom mt-1.5 min-w-0 break-words rounded-lg border border-emerald-400/30 bg-emerald-500/12 px-2 py-1 text-[10px] text-emerald-300">
              {syncMessage}
            </p>
          )}
          {syncError && (
            <p className="font-mono-axiom mt-1.5 min-w-0 break-all rounded-lg border border-rose-400/30 bg-rose-500/12 px-2 py-1 text-[10px] text-rose-300">
              {syncError}
            </p>
          )}
        </div>
      )}

      {/* Segmented Guard Mode Selector */}
      <div className="mt-2.5">
        <div
          className="grid grid-cols-3 gap-1 rounded-xl p-1"
          style={{
            background: '#111216',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          {GUARD_MODES.map((opt) => {
            const active = mode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={savingMode}
                onClick={() => void handleModeChange(opt.value)}
                className={cn(
                  'font-mono-axiom cursor-pointer rounded-lg py-1 text-[10px] font-bold transition disabled:opacity-60',
                  active
                    ? 'bg-white text-slate-950 shadow-sm'
                    : 'text-slate-400 hover:text-white',
                )}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        <p className="font-mono-axiom mt-1.5 text-[10px] text-slate-400">
          {activeModeMeta.hint}
        </p>
        {healthEntry && (
          <p className="font-mono-axiom mt-1 min-w-0 break-words text-[10px] text-slate-500">
            {healthEntry.repairing ? 'Auto-repairing in background… · ' : ''}
            {healthEntry.summary}
            {healthEntry.lastRepairResult && healthEntry.lastRepairResult !== healthEntry.summary
              ? ` · ${healthEntry.lastRepairResult}`
              : ''}
          </p>
        )}
      </div>

      {/* Compact 3-stat strip */}
      <div className="mt-2.5 grid grid-cols-3 gap-1.5">
        <div
          className="rounded-xl px-2.5 py-1.5"
          style={{
            background: '#111216',
            border: '1px solid rgba(255, 255, 255, 0.06)',
          }}
        >
          <p className="font-mono-axiom text-[9px] uppercase text-slate-400">Blocked</p>
          <p className="font-mono-axiom text-xs font-bold text-rose-300">
            {status?.blockedCount ?? 0}
          </p>
        </div>
        <div
          className="rounded-xl px-2.5 py-1.5"
          style={{
            background: '#111216',
            border: '1px solid rgba(255, 255, 255, 0.06)',
          }}
        >
          <p className="font-mono-axiom text-[9px] uppercase text-slate-400">Quarantined</p>
          <p className="font-mono-axiom text-xs font-bold text-amber-300">
            {status?.quarantinedCount ?? 0}
          </p>
        </div>
        <div
          className="rounded-xl px-2.5 py-1.5"
          style={{
            background: '#111216',
            border: '1px solid rgba(255, 255, 255, 0.06)',
          }}
        >
          <p className="font-mono-axiom text-[9px] uppercase text-slate-400">Flagged</p>
          <p className="font-mono-axiom text-xs font-bold text-sky-300">
            {status?.flaggedCount ?? 0}
          </p>
        </div>
      </div>

      {/* Quick Test Payload Scan */}
      <div className="mt-2.5">
        <span className="font-mono-axiom text-[10px] text-slate-400">
          Test Payload Scan
        </span>
        <div className="mt-1 flex items-center gap-1.5">
          <input
            type="text"
            value={scanInput}
            onChange={(e) => setScanInput(e.target.value)}
            onKeyDown={handleScanKeyDown}
            placeholder="Paste text, prompt, or command to inspect…"
            className="font-mono-axiom flex-1 rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
            style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
          />
          <button
            type="button"
            disabled={!scanInput.trim() || scanning}
            onClick={() => void handleScan()}
            className="font-mono-axiom inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl bg-white px-2.5 py-1.5 text-[10px] font-bold text-slate-950 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ScanSearch size={11} />
            <span>{scanning ? 'Scanning…' : 'Scan'}</span>
          </button>
        </div>

        {!daemonOnline && (
          <p className="font-mono-axiom mt-1.5 text-[10px] text-amber-300">
            Daemon offline — live Blackbox scanning & event history require the local daemon.
          </p>
        )}

        {error && (
          <p className="font-mono-axiom mt-1.5 min-w-0 break-all rounded-lg border border-rose-400/30 bg-rose-500/12 px-2 py-1 text-[10px] text-rose-300">
            {error}
          </p>
        )}

        {scanResult && verdictStyle && (
          <div
            className="mt-2 rounded-xl p-2"
            style={{
              background: '#111216',
              border: `1px solid ${verdictStyle.border}`,
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span
                  className="font-mono-axiom rounded-full px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider"
                  style={{
                    background: verdictStyle.bg,
                    color: verdictStyle.fg,
                  }}
                >
                  {verdictStyle.label}
                </span>
                <span className="font-mono-axiom text-[10px] font-semibold text-slate-300">
                  Risk {scanResult.riskScore}/100
                </span>
              </div>
              <span className="font-mono-axiom text-[9px] text-slate-400">
                {scanResult.engineUsed}
                {scanCoverage && scanCoverage !== 'evaluated' ? ` · ${scanCoverage}` : ''}
              </span>
            </div>

            {scanDegradedReason && (
              <p className="font-mono-axiom mt-1.5 min-w-0 break-words rounded-lg border border-amber-400/30 bg-amber-500/12 px-2 py-1 text-[10px] text-amber-200">
                Umanitek Blackbox fallback
                {scanCoverage ? ` (${scanCoverage})` : ''}: {scanDegradedReason}
              </p>
            )}

            {scanResult.findings.length === 0 ? (
              <p className="font-mono-axiom mt-1 text-[10px] text-emerald-400">
                No threats detected.
              </p>
            ) : (
              <div className="mt-1.5 space-y-1">
                {scanResult.findings.map((finding, idx) => (
                  <div
                    key={`${finding.ruleId}-${idx}`}
                    className="rounded-lg bg-white/[0.03] px-2 py-1 text-[10px]"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-mono-axiom flex items-center gap-1 font-semibold text-amber-200">
                        <ShieldAlert size={10} className="shrink-0 text-amber-400" />
                        <span>{finding.ruleId}</span>
                      </span>
                      <span className="font-mono-axiom text-[9px] uppercase text-slate-400">
                        {finding.severity} · {finding.category}
                      </span>
                    </div>
                    <p className="mt-0.5 min-w-0 break-words text-slate-300">{finding.message}</p>
                    {finding.excerpt && (
                      <p className="font-mono-axiom mt-0.5 truncate text-[9px] text-slate-500">
                        {finding.excerpt}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Collapsible Recent Security Events Drawer */}
      <div className="mt-2.5 border-t border-white/[0.08] pt-2">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              setClearConfirming(false);
              setEventsOpen((o) => !o);
            }}
            className="font-mono-axiom inline-flex cursor-pointer items-center gap-1 text-[10px] font-bold text-slate-200 hover:text-white"
          >
            {eventsOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            <span>
              Recent Security Events ({eventsOpen ? events.length : (status?.totalEvents ?? events.length)})
            </span>
          </button>

          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={!daemonOnline || loadingEvents}
              onClick={() => void (eventsOpen ? loadEvents() : loadStatusOnly())}
              title="Refresh security events"
              className="font-mono-axiom inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-2 py-0.5 text-[9px] font-semibold text-slate-300 hover:bg-white/[0.12] hover:text-white disabled:opacity-45"
            >
              <RefreshCw size={10} className={loadingEvents ? 'animate-spin' : ''} />
              <span>Refresh</span>
            </button>
            {!clearConfirming ? (
              <button
                type="button"
                disabled={!daemonOnline || (status?.totalEvents ?? events.length) === 0}
                onClick={() => setClearConfirming(true)}
                title="Clear security events"
                className="font-mono-axiom inline-flex cursor-pointer items-center gap-1 rounded-lg bg-rose-500/15 px-2 py-0.5 text-[9px] font-semibold text-rose-300 hover:bg-rose-500/25 disabled:opacity-45"
              >
                <Trash2 size={10} />
                <span>Clear</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!daemonOnline}
                onClick={() => void handleClearEvents()}
                title="Confirm clearing all security events"
                className="font-mono-axiom inline-flex cursor-pointer items-center gap-1 rounded-lg bg-rose-500 px-2 py-0.5 text-[9px] font-bold text-white hover:bg-rose-400 disabled:opacity-45"
              >
                <span>Confirm</span>
              </button>
            )}
          </div>
        </div>

        {eventsOpen && (
          <div
            className="cozy-scroll mt-2 max-h-44 space-y-1.5 overflow-y-auto rounded-xl p-2"
            style={{
              background: '#111216',
              border: '1px solid rgba(255, 255, 255, 0.06)',
            }}
          >
            {events.length === 0 ? (
              <p className="font-mono-axiom py-2 text-center text-[10px] text-slate-500">
                No security events recorded.
              </p>
            ) : (
              events.map((ev, idx) => {
                const evStyle = VERDICT_STYLES[ev.action];
                return (
                  <div
                    key={`${ev.createdAt}-${idx}`}
                    className="rounded-lg border border-white/[0.06] bg-[#17181f] px-2 py-1.5"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="font-mono-axiom rounded px-1.5 py-0.5 text-[8px] font-bold uppercase"
                          style={{ background: evStyle.bg, color: evStyle.fg }}
                        >
                          {ev.action}
                        </span>
                        <span className="font-mono-axiom truncate text-[9px] text-slate-300">
                          {ev.source}
                        </span>
                        <span className="font-mono-axiom text-[9px] uppercase text-slate-500">
                          {ev.severity}
                        </span>
                      </div>
                      <span className="font-mono-axiom shrink-0 text-[9px] text-slate-500">
                        {new Date(ev.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                          hour12: false,
                        })}
                      </span>
                    </div>
                    <p className="mt-1 min-w-0 break-words text-[10px] leading-snug text-slate-300">
                      {ev.summary}
                    </p>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </div>
  );
}
