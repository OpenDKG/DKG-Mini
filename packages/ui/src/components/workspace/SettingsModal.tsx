// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Heart,
  Palette,
  PanelLeft,
  PanelRight,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  ICON_SHAPES,
  OPENDKG_LINKS,
  type ActorIdentity,
  type DkgStatus,
  type GuardMode,
  type IconShape,
  type SandboxPolicy,
  type ServiceHealthState,
  type ServicesHealthSnapshot,
  type TeamGroup,
  type UiCustomization,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import {
  daemonApi,
  getConfiguredBearerToken,
  getConfiguredDaemonUrl,
  setConfiguredDaemonConfig,
  type DetectedApiKeyProvider,
  type ManagedDkgNodeStatus,
} from '../../lib/api';
import {
  getTauriAutostart,
  getTauriSilentTrayMode,
  isTauriRuntime,
  setTauriAutostart,
  setTauriSilentTrayMode,
  writeTauriClipboardText,
  type DockSide,
} from '../../lib/tauri';
import {
  ACCENT_PRESETS,
  DEFAULT_UI_CUSTOMIZATION,
  getIconShapeStyle,
  resolveModeTheme,
  OVERLAY_ENTER,
  OVERLAY_EXIT,
} from '../../lib/theme';
import { useDialogFocusTrap } from '../../lib/useDialogFocusTrap';
import { HarnessesMcpSection } from './HarnessesMcpSection';
import { SecurityGuardCard } from './SecurityGuardCard';
import { TeamsAndMembersSection } from './TeamsAndMembersSection';

export type SettingsSectionId =
  | 'general'
  | 'people'
  | 'ai'
  | 'connections'
  | 'security'
  | 'advanced';

const SETTINGS_SECTIONS: Array<{ id: SettingsSectionId; label: string }> = [
  { id: 'general', label: 'General' },
  { id: 'people', label: 'People' },
  { id: 'ai', label: 'AI' },
  { id: 'connections', label: 'Connections' },
  { id: 'security', label: 'Security' },
  { id: 'advanced', label: 'Advanced' },
];

interface SettingsModalProps {
  open: boolean;
  initialSection?: SettingsSectionId;
  activeMode: WorkspaceMode;
  dockSide: DockSide;
  dkgStatus: DkgStatus | null;
  daemonOnline: boolean;
  canInstallPwa: boolean;
  customization: UiCustomization;
  localAgents: ActorIdentity[];
  contacts: ActorIdentity[];
  teams: TeamGroup[];
  onTeamsAndContactsChanged: () => Promise<void> | void;
  onUpdateCustomization: (next: UiCustomization) => void;
  onClearHistory: (target: string) => Promise<number>;
  onClose: () => void;
  onChangeDockSide: (side: DockSide) => void;
  onSyncDkg: () => Promise<void>;
  onReconnectDaemon: () => void;
  onInstallPwa: () => Promise<void>;
  onGuardModeChanged?: (mode: GuardMode) => void;
  servicesHealth?: ServicesHealthSnapshot | null;
  onRepairServices?: (target: 'all' | 'blackbox' | 'dkg') => Promise<void> | void;
}

const SHAPE_LABELS: Record<IconShape, string> = {
  squircle: 'Squircle',
  orb: 'Orb',
  hex: 'Hex',
  pebble: 'Pebble',
};

const SERVICE_HEALTH_PILL: Record<
  ServiceHealthState,
  { label: string; pill: string; dot: string }
> = {
  running: {
    label: 'Running',
    pill: 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300',
    dot: 'bg-emerald-400',
  },
  degraded: {
    label: 'Degraded',
    pill: 'border-amber-400/35 bg-amber-500/15 text-amber-300',
    dot: 'bg-amber-400',
  },
  offline: {
    label: 'Offline',
    pill: 'border-rose-400/35 bg-rose-500/15 text-rose-300',
    dot: 'bg-rose-400',
  },
};

export function SettingsModal({
  open,
  initialSection = 'general',
  activeMode,
  dockSide,
  dkgStatus,
  daemonOnline,
  canInstallPwa,
  customization,
  localAgents,
  contacts,
  teams,
  onTeamsAndContactsChanged,
  onUpdateCustomization,
  onClearHistory,
  onClose,
  onChangeDockSide,
  onSyncDkg,
  onReconnectDaemon,
  onInstallPwa,
  onGuardModeChanged,
  servicesHealth = null,
  onRepairServices,
}: SettingsModalProps) {
  const [daemonUrl, setDaemonUrl] = useState(() => getConfiguredDaemonUrl());
  const [bearerToken, setBearerToken] = useState(() => {
    const savedToken = getConfiguredBearerToken();
    return savedToken === '[REDACTED]' ? '' : savedToken;
  });
  const [aiProvider, setAiProvider] = useState<string>('auto');
  const [opencodeUrl, setOpencodeUrl] = useState<string>('http://127.0.0.1:4096');
  const [ollamaModel, setOllamaModel] = useState<string>('llama3.2');
  const [aiProviderApiKey, setAiProviderApiKey] = useState<string>('');
  const [hasAiApiKey, setHasAiApiKey] = useState<boolean>(false);
  const [savingAi, setSavingAi] = useState<boolean>(false);
  const [savedAi, setSavedAi] = useState<boolean>(false);
  const [aiSaveError, setAiSaveError] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);
  const [savingDaemon, setSavingDaemon] = useState(false);
  const [daemonSaveError, setDaemonSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [clearingDead, setClearingDead] = useState(false);
  const [repairingAll, setRepairingAll] = useState(false);
  const [repairingDkg, setRepairingDkg] = useState(false);
  const [managedNode, setManagedNode] = useState<ManagedDkgNodeStatus | null>(null);
  const [nodeBusy, setNodeBusy] = useState<string | null>(null);
  const [nodeActionError, setNodeActionError] = useState<string | null>(null);

  const [accentScope, setAccentScope] = useState<'mode' | 'global'>('mode');
  const [clearTarget, setClearTarget] = useState<string>('all');
  const [clearConfirming, setClearConfirming] = useState(false);
  const [clearResultMsg, setClearResultMsg] = useState<string | null>(null);
  const [clearErrorMsg, setClearErrorMsg] = useState<string | null>(null);
  const [sandboxPolicy, setSandboxPolicy] = useState<SandboxPolicy | null>(null);
  const [copiedEth, setCopiedEth] = useState(false);
  const [selectedKeyHint, setSelectedKeyHint] = useState<string | null>(null);
  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [autostartError, setAutostartError] = useState<string | null>(null);
  const [silentTrayEnabled, setSilentTrayEnabled] = useState(false);
  const [silentTrayBusy, setSilentTrayBusy] = useState(false);
  const [pairingCode, setPairingCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [copiedPairingCode, setCopiedPairingCode] = useState(false);
  const [pairedDevices, setPairedDevices] = useState<
    Array<{ id: string; name: string; origin: string | null; host: string | null; createdAt: string }>
  >([]);
  const [bodyReady, setBodyReady] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocusTrap(open, dialogRef, onClose);

  useEffect(() => {
    if (open) {
      setActiveSection(initialSection);
    }
  }, [open, initialSection]);
  // Fallback in case the entrance never reports completion (for example, a hidden window).
  useEffect(() => {
    const timer = setTimeout(() => setBodyReady(true), 260);
    return () => clearTimeout(timer);
  }, []);
  const backdropMouseDownRef = useRef(false);
  const aiSectionRef = useRef<HTMLDivElement | null>(null);
  const aiApiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const ollamaModelInputRef = useRef<HTMLInputElement | null>(null);
  const timersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  const scheduleTimeout = (fn: () => void, ms: number) => {
    const id = setTimeout(fn, ms);
    timersRef.current.push(id);
  };

  useEffect(() => {
    return () => {
      for (const id of timersRef.current) clearTimeout(id);
      timersRef.current = [];
    };
  }, []);

  useEffect(() => {
    if (!open || !isTauriRuntime()) return;
    let cancelled = false;
    void getTauriAutostart().then((enabled) => {
      if (!cancelled) setAutostartEnabled(enabled);
    });
    void getTauriSilentTrayMode().then((enabled) => {
      if (!cancelled) setSilentTrayEnabled(enabled);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open || !daemonOnline || activeSection !== 'connections') return;
    if (typeof daemonApi.listPairedDevices !== 'function') return;
    let cancelled = false;
    void daemonApi
      .listPairedDevices()
      .then((devices) => {
        if (!cancelled && Array.isArray(devices)) setPairedDevices(devices);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, daemonOnline, activeSection]);

  useEffect(() => {
    if (!open || !daemonOnline) return;
    let cancelled = false;
    void daemonApi
      .getSettings()
      .then((s) => {
        if (cancelled) return;
        if (s.aiProvider) setAiProvider(s.aiProvider);
        if (typeof s.opencodeUrl === 'string') setOpencodeUrl(s.opencodeUrl);
        if (typeof s.ollamaModel === 'string') setOllamaModel(s.ollamaModel);
        setHasAiApiKey(Boolean(s.hasAiApiKey));
      })
      .catch(() => {});
    void daemonApi
      .getSandboxPolicy()
      .then((p) => {
        if (!cancelled) setSandboxPolicy(p);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, daemonOnline]);

  // Local on-demand DKG node (#219). Never fetched on initial app load; only while the modal is open.
  useEffect(() => {
    if (!open || !daemonOnline) return;
    let cancelled = false;
    void daemonApi
      .getManagedDkgNodeStatus()
      .then((status) => {
        if (cancelled) return;
        setManagedNode(status);
        setNodeActionError(null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, daemonOnline]);

  // Poll install/start progress, then let the existing WS-driven status props take over.
  useEffect(() => {
    if (!open || !daemonOnline) return;
    const state = managedNode?.state;
    if (state !== 'installing' && state !== 'starting') return;

    let cancelled = false;
    const interval = setInterval(() => {
      void daemonApi
        .getManagedDkgNodeStatus()
        .then((status) => {
          if (cancelled) return;
          setManagedNode(status);
          if (status.state === 'running') {
            void onRepairServices?.('dkg');
          }
        })
        .catch(() => {});
    }, 1500);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [open, daemonOnline, managedNode?.state, onRepairServices]);

  const handleManagedNodeAction = async (action: 'install' | 'start' | 'stop') => {
    if (nodeBusy !== null || !daemonOnline) return;
    setNodeBusy(action);
    setNodeActionError(null);
    try {
      const next =
        action === 'install'
          ? await daemonApi.installManagedDkgNode()
          : action === 'start'
            ? await daemonApi.startManagedDkgNode()
            : await daemonApi.stopManagedDkgNode();
      setManagedNode(next);
      if (next.state === 'running') {
        void onRepairServices?.('dkg');
      }
    } catch (err) {
      setNodeActionError(
        err instanceof Error ? err.message : 'Local DKG node action failed',
      );
    } finally {
      setNodeBusy(null);
    }
  };

  const handleSaveAiSettings = async (clearKey = false) => {
    setSavingAi(true);
    setAiSaveError(null);
    try {
      const payload: Record<string, unknown> = {
        aiProvider,
        opencodeUrl: opencodeUrl.trim(),
        ollamaModel: ollamaModel.trim(),
      };
      if (clearKey) {
        payload.aiProviderApiKey = '';
      } else if (aiProviderApiKey.trim()) {
        payload.aiProviderApiKey = aiProviderApiKey.trim();
      }
      const updated = await daemonApi.updateSettings(payload);
      if (updated.aiProvider) setAiProvider(updated.aiProvider);
      if (typeof updated.opencodeUrl === 'string') setOpencodeUrl(updated.opencodeUrl);
      if (typeof updated.ollamaModel === 'string') setOllamaModel(updated.ollamaModel);
      setHasAiApiKey(Boolean(updated.hasAiApiKey));
      setAiProviderApiKey('');
      setSavedAi(true);
      scheduleTimeout(() => setSavedAi(false), 1800);
    } catch (err) {
      setAiSaveError(err instanceof Error ? err.message : 'Failed to save AI settings');
    } finally {
      setSavingAi(false);
    }
  };

  const modeTheme = resolveModeTheme(activeMode, customization);

  const handleSave = async () => {
    setDaemonSaveError(null);
    const trimmed = daemonUrl.trim();
    let probeUrl: string;
    if (!trimmed) {
      probeUrl = '/api/health';
    } else {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        setDaemonSaveError('Enter a valid http:// or https:// URL.');
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        setDaemonSaveError('URL must start with http:// or https://.');
        return;
      }
      probeUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/api/health`;
    }

    setSavingDaemon(true);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? window.setTimeout(() => controller.abort(), 4000) : 0;
    try {
      const headers: Record<string, string> = {};
      const tok = bearerToken.trim();
      if (tok) headers.Authorization = `Bearer ${tok}`;
      const res = await fetch(probeUrl, {
        headers,
        signal: controller?.signal,
      });
      if (!res.ok) {
        setDaemonSaveError(`Service check failed (HTTP ${res.status}) — previous connection kept.`);
        return;
      }
      const bodyText = await res.text();
      try {
        const payload = JSON.parse(bodyText) as unknown;
        if (!payload || typeof payload !== 'object') {
          throw new Error('non-object');
        }
      } catch {
        setDaemonSaveError('Service endpoint did not return JSON health status — previous connection kept.');
        return;
      }
      setConfiguredDaemonConfig(trimmed, tok);
      setSaved(true);
      onReconnectDaemon();
      scheduleTimeout(() => setSaved(false), 1600);
    } catch {
      setDaemonSaveError(
        `Could not reach ${trimmed || 'local proxy'} — previous connection kept.`,
      );
    } finally {
      if (timer) window.clearTimeout(timer);
      setSavingDaemon(false);
    }
  };

  const handleResetDaemon = () => {
    const defaultUrl = 'http://127.0.0.1:43110';
    setDaemonUrl(defaultUrl);
    setBearerToken('');
    setDaemonSaveError(null);
    setConfiguredDaemonConfig(defaultUrl, '');
    setSaved(true);
    onReconnectDaemon();
    scheduleTimeout(() => setSaved(false), 1600);
  };

  const currentAccent =
    accentScope === 'global'
      ? customization.globalAccentOverride ?? modeTheme.accentHex
      : customization.customModeAccents?.[activeMode] ?? modeTheme.accentHex;

  const applyAccentHex = (hex: string) => {
    if (accentScope === 'global') {
      onUpdateCustomization({
        ...customization,
        globalAccentOverride: hex,
      });
    } else {
      onUpdateCustomization({
        ...customization,
        globalAccentOverride: undefined,
        customModeAccents: {
          ...(customization.customModeAccents ?? {}),
          [activeMode]: hex,
        },
      });
    }
  };

  const resetAccents = () => {
    onUpdateCustomization({
      ...customization,
      globalAccentOverride: undefined,
      customModeAccents: {},
      iconShape: DEFAULT_UI_CUSTOMIZATION.iconShape,
    });
  };

  const handleConfirmClear = async () => {
    setClearErrorMsg(null);
    try {
      const count = await onClearHistory(clearTarget);
      setClearResultMsg(
        `Cleared ${count} item(s) for ${clearTarget === 'all' ? 'All Chats' : clearTarget}.`,
      );
      scheduleTimeout(() => setClearResultMsg(null), 3000);
    } catch (err) {
      setClearErrorMsg(err instanceof Error ? err.message : 'Failed to clear history');
    } finally {
      setClearConfirming(false);
    }
  };

  const handleCopyEth = async () => {
    await navigator.clipboard?.writeText(OPENDKG_LINKS.ethAddress).catch(() => {});
    setCopiedEth(true);
    scheduleTimeout(() => setCopiedEth(false), 1800);
  };

  const historyTargets = useMemo<Array<{ value: string; label: string }>>(() => {
    const seen = new Set<string>();
    const rows: Array<{ value: string; label: string }> = [
      { value: 'all', label: 'All Chats & Handoffs' },
    ];
    seen.add('all');
    for (const a of localAgents) {
      if (!seen.has(a.handle)) {
        seen.add(a.handle);
        rows.push({ value: a.handle, label: `${a.displayName} (${a.handle})` });
      }
    }
    for (const c of contacts) {
      if (!seen.has(c.handle)) {
        seen.add(c.handle);
        rows.push({ value: c.handle, label: `${c.displayName} (${c.handle})` });
      }
    }
    return rows;
  }, [localAgents, contacts]);

  const handleSelectDirectApiProvider = (provider: DetectedApiKeyProvider) => {
    const supportedDirect = ['openrouter', 'anthropic', 'gemini', 'ollama'] as const;
    if ((supportedDirect as readonly string[]).includes(provider.id)) {
      setAiProvider(provider.id);
      setSelectedKeyHint(
        provider.id === 'ollama'
          ? 'Local Ollama active — verify your model below.'
          : `Selected ${provider.name} — paste your API key below (${provider.envVar ?? provider.envKey ?? ''}).`,
      );
    } else {
      setAiProvider('openrouter');
      setSelectedKeyHint(
        `${provider.name} (${provider.envVar ?? provider.envKey ?? ''}) can be used via OpenRouter or daemon environment.`,
      );
    }
    aiSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    scheduleTimeout(() => {
      if (provider.id === 'ollama') {
        ollamaModelInputRef.current?.focus();
      } else {
        aiApiKeyInputRef.current?.focus();
      }
    }, 180);
  };

  const handleRepairAll = async () => {
    if (!onRepairServices || repairingAll) return;
    setRepairingAll(true);
    try {
      await onRepairServices('all');
      if (daemonOnline) {
        await daemonApi.getManagedDkgNodeStatus().then(setManagedNode).catch(() => {});
      }
    } finally {
      setRepairingAll(false);
    }
  };

  const handleRepairDkg = async () => {
    if (!onRepairServices || repairingDkg) return;
    setRepairingDkg(true);
    try {
      await onRepairServices('dkg');
      if (daemonOnline) {
        await daemonApi.getManagedDkgNodeStatus().then(setManagedNode).catch(() => {});
      }
    } finally {
      setRepairingDkg(false);
    }
  };

  const handleClearDeadLetters = async () => {
    if (!daemonOnline || clearingDead) return;
    setClearingDead(true);
    try {
      await daemonApi.clearDkgDeadLetters();
      await onSyncDkg();
    } catch {
      // ignore; DKG status will still show current count
    } finally {
      setClearingDead(false);
    }
  };

  const blackboxStripState: ServiceHealthState = servicesHealth?.blackbox.state ?? 'offline';
  const dkgStripState: ServiceHealthState = servicesHealth?.dkg.state ?? 'offline';
  const dkgDisplayState: ServiceHealthState =
    servicesHealth?.dkg.state ?? (dkgStatus?.connected ? 'running' : 'offline');
  const dkgDisplayPill = SERVICE_HEALTH_PILL[dkgDisplayState];
  const needsServiceRepair =
    blackboxStripState !== 'running' || dkgStripState !== 'running';
  const dkgAutoRepairLine = servicesHealth?.dkg.repairing
    ? 'Auto-repairing in background…'
    : servicesHealth?.dkg.lastRepairAt
      ? `Last repair: ${new Date(servicesHealth.dkg.lastRepairAt).toLocaleTimeString()}`
      : 'Auto-repair monitoring';
  const serviceStripRows: Array<{
    key: string;
    title: string;
    state: ServiceHealthState;
    summary: string;
  }> = [
    {
      key: 'blackbox',
      title: 'Blackbox Guard',
      state: blackboxStripState,
      summary: servicesHealth?.blackbox.summary ?? 'Awaiting health check',
    },
    {
      key: 'dkg',
      title: 'DKG Node',
      state: dkgStripState,
      summary: servicesHealth?.dkg.summary ?? 'Awaiting health check',
    },
  ];

  const managedNodeState =
    managedNode?.state === 'not_installed' && managedNode.installed
      ? 'stopped'
      : (managedNode?.state ?? null);
  const managedNodeBadge =
    managedNodeState === 'not_installed'
      ? {
          label: 'Standby — not installed',
          pill: 'border-slate-400/30 bg-slate-500/15 text-slate-300',
          dot: 'bg-slate-400',
        }
      : managedNodeState === 'installing'
        ? {
            label: 'Installing…',
            pill: 'border-amber-400/35 bg-amber-500/15 text-amber-300',
            dot: 'bg-amber-400',
          }
        : managedNodeState === 'starting'
          ? {
              label: 'Starting…',
              pill: 'border-amber-400/35 bg-amber-500/15 text-amber-300',
              dot: 'bg-amber-400',
            }
          : managedNodeState === 'running'
            ? {
                label:
                  managedNode?.pid !== undefined && managedNode?.pid !== null
                    ? `Running (PID ${managedNode.pid})`
                    : 'Running',
                pill: 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300',
                dot: 'bg-emerald-400',
              }
            : managedNodeState === 'stopped'
              ? {
                  label: 'Stopped',
                  pill: 'border-slate-400/30 bg-slate-500/15 text-slate-300',
                  dot: 'bg-slate-400',
                }
              : managedNodeState === 'error'
                ? {
                    label: 'Error',
                    pill: 'border-rose-400/35 bg-rose-500/15 text-rose-300',
                    dot: 'bg-rose-400',
                  }
                : {
                    label: 'Checking…',
                    pill: 'border-slate-400/30 bg-slate-500/15 text-slate-300',
                    dot: 'bg-slate-400',
                  };
  const managedNodeActive =
    managedNodeState === 'installing' || managedNodeState === 'starting';
  const managedNodePercent =
    typeof managedNode?.percent === 'number'
      ? Math.max(0, Math.min(100, managedNode.percent))
      : null;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: OVERLAY_ENTER }}
      exit={{ opacity: 0, transition: OVERLAY_EXIT }}
      onMouseDown={(e) => {
        backdropMouseDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropMouseDownRef.current && e.target === e.currentTarget) {
          onClose();
        }
        backdropMouseDownRef.current = false;
      }}
      className="absolute inset-0 z-50 flex items-center justify-center bg-black/75 p-3"
    >
      <motion.div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        tabIndex={-1}
        initial={{ opacity: 0, scale: 0.98, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0, transition: OVERLAY_ENTER }}
        exit={{ opacity: 0, scale: 0.98, y: 6, transition: OVERLAY_EXIT }}
        onAnimationComplete={() => setBodyReady(true)}
        onClick={(e) => e.stopPropagation()}
        // Fixed height, so the card does not grow when the body arrives.
        className="cozy-scroll h-[90%] w-full overflow-y-auto rounded-2xl p-4 shadow-2xl"
        style={{
          background: 'rgba(10, 12, 22, 0.98)',
          border: `1px solid ${modeTheme.accentHex}60`,
          boxShadow: `0 22px 54px -14px rgba(0,0,0,0.85), 0 0 28px -8px ${modeTheme.glowRgba}`,
        }}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
          <div>
            <p
              className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.18em]"
              style={{ color: modeTheme.accentHex }}
            >
              OBSIDIAN WORKSPACE · V1.2.0
            </p>
            <h3 id="settings-modal-title" className="text-sm font-bold text-[var(--text-primary)]">
              Settings
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            title="Close settings"
            className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X size={15} />
          </button>
        </div>

        {/* Section navigation tabs (#169) */}
        <div
          role="tablist"
          aria-label="Settings sections"
          className="mt-2.5 flex flex-wrap gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-input)] p-1"
        >
          {SETTINGS_SECTIONS.map((sec) => {
            const active = activeSection === sec.id;
            return (
              <button
                key={sec.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveSection(sec.id)}
                className="cursor-pointer rounded-lg px-2 py-1 text-[10px] font-semibold transition"
                style={
                  active
                    ? {
                        background: modeTheme.softTintRgba,
                        color: modeTheme.accentHex,
                        border: `1px solid ${modeTheme.accentHex}55`,
                      }
                    : {
                        color: 'var(--text-muted)',
                        border: '1px solid transparent',
                      }
                }
              >
                {sec.label}
              </button>
            );
          })}
        </div>

        {/* The long body mounts once the card has arrived, so the entrance stays smooth. */}
        {bodyReady && (
        <div className="dkg-settings-body mt-3 space-y-3">
          {activeSection === 'general' && (
          <>
          {/* Appearance & Ergonomics */}
          <div
            className="rounded-2xl p-3"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                <Palette size={13} style={{ color: modeTheme.accentHex }} />
                <span>Frame-Reactive Appearance</span>
              </span>
              <button
                type="button"
                onClick={resetAccents}
                title="Reset shape & custom colors"
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw size={10} />
                <span>Reset</span>
              </button>
            </div>

            {/* Interface Scale (1080p / 1440p / 4K readability) */}
            <div className="mt-2.5">
              <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                Interface Size (Display Scaling)
              </span>
              <div className="mt-1.5 grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'compact', label: 'Compact', sub: '100%' },
                    { id: 'comfortable', label: 'Comfortable', sub: '112%' },
                    { id: 'large', label: 'Large', sub: '125%' },
                  ] as const
                ).map((opt) => {
                  const active = (customization.uiScale ?? 'comfortable') === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        onUpdateCustomization({ ...customization, uiScale: opt.id })
                      }
                      className="flex cursor-pointer flex-col items-center gap-0.5 rounded-xl px-2 py-2 text-[11px] font-semibold transition"
                      style={{
                        background: active ? modeTheme.softTintRgba : 'var(--surface-input)',
                        border: `1px solid ${active ? modeTheme.accentHex : 'var(--border-subtle)'}`,
                        color: active ? modeTheme.accentHex : 'var(--text-secondary)',
                      }}
                    >
                      <span>{opt.label}</span>
                      <span className="font-mono-axiom text-[9.5px] opacity-75">{opt.sub}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 4 Icon Shapes */}
            <div className="mt-2.5">
              <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                Mode Icon Shape
              </span>
              <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                {ICON_SHAPES.map((shape) => {
                  const active = customization.iconShape === shape;
                  return (
                    <button
                      key={shape}
                      type="button"
                      onClick={() =>
                        onUpdateCustomization({ ...customization, iconShape: shape })
                      }
                      className="flex cursor-pointer flex-col items-center gap-1 rounded-xl px-2 py-1.5 text-[10px] font-semibold transition"
                      style={{
                        background: active ? modeTheme.softTintRgba : 'var(--surface-input)',
                        border: `1px solid ${active ? modeTheme.accentHex : 'var(--border-subtle)'}`,
                        color: active ? modeTheme.accentHex : 'var(--text-secondary)',
                      }}
                    >
                      <span
                        className="h-4 w-4"
                        style={{
                          ...getIconShapeStyle(shape),
                          background: active
                            ? `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`
                            : 'rgba(148,163,184,0.35)',
                        }}
                      />
                      <span>{SHAPE_LABELS[shape]}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Custom Accent Presets + Color Picker */}
            <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                  Accent Override ({accentScope === 'global' ? 'All Modes' : `${modeTheme.shortLabel} Mode`})
                </span>
                <div className="inline-flex rounded-lg bg-[var(--surface-input)] p-0.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => setAccentScope('mode')}
                    className="cursor-pointer rounded-md px-2 py-0.5 font-semibold"
                    style={
                      accentScope === 'mode'
                        ? { background: modeTheme.softTintRgba, color: modeTheme.accentHex }
                        : { color: 'var(--text-muted)' }
                    }
                  >
                    This Mode
                  </button>
                  <button
                    type="button"
                    onClick={() => setAccentScope('global')}
                    className="cursor-pointer rounded-md px-2 py-0.5 font-semibold"
                    style={
                      accentScope === 'global'
                        ? { background: modeTheme.softTintRgba, color: modeTheme.accentHex }
                        : { color: 'var(--text-muted)' }
                    }
                  >
                    Global
                  </button>
                </div>
              </div>

              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {ACCENT_PRESETS.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    onClick={() => applyAccentHex(hex)}
                    aria-label={`Select accent color ${hex}`}
                    title={hex}
                    className="h-5 w-5 cursor-pointer rounded-full border border-white/25 transition hover:scale-110"
                    style={{
                      backgroundColor: hex,
                      boxShadow:
                        currentAccent.toLowerCase() === hex.toLowerCase()
                          ? `0 0 0 2px #0a0c16, 0 0 0 3.5px ${hex}`
                          : 'none',
                    }}
                  />
                ))}
                <label
                  title="Pick custom hex accent"
                  className="ml-1 inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--surface-input)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]"
                  style={{ border: '1px solid var(--border-subtle)' }}
                >
                  <input
                    type="color"
                    value={currentAccent}
                    onChange={(e) => applyAccentHex(e.target.value)}
                    className="h-4 w-4 cursor-pointer border-0 bg-transparent p-0"
                  />
                  <span className="font-mono-axiom">{currentAccent}</span>
                </label>
              </div>
            </div>

            {/* Hover-to-Expand toggle */}
            <label className="mt-2.5 flex cursor-pointer items-center justify-between border-t border-[var(--border-subtle)] pt-2.5 text-xs">
              <div>
                <p className="font-semibold text-[var(--text-primary)]">Hover-to-Expand</p>
                <p className="text-[10px] text-[var(--text-muted)]">
                  150ms hover opens panel · 420ms leave collapses (unless pinned/typing)
                </p>
              </div>
              <input
                type="checkbox"
                checked={customization.hoverExpandEnabled}
                onChange={(e) =>
                  onUpdateCustomization({
                    ...customization,
                    hoverExpandEnabled: e.target.checked,
                  })
                }
                className="h-4 w-4 cursor-pointer accent-emerald-400"
              />
            </label>
          </div>
          </>
          )}

          {activeSection === 'people' && (
          <>
          {/* Teams, Members & Offboarding */}
          <TeamsAndMembersSection
            daemonOnline={daemonOnline}
            accentHex={modeTheme.accentHex}
            softTintRgba={modeTheme.softTintRgba}
            contacts={contacts}
            localAgents={localAgents}
            teams={teams}
            onChanged={onTeamsAndContactsChanged}
          />
          </>
          )}

          {activeSection === 'advanced' && (
          <>
          {/* Clear Chat History */}
          <div
            className="rounded-2xl p-3"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                <Trash2 size={13} className="text-rose-400" />
                <span>Clear Chat & Handoff History</span>
              </span>
            </div>
            <div className="mt-2 flex items-center gap-1.5">
              <select
                value={clearTarget}
                className="font-mono-axiom min-w-0 flex-1 cursor-pointer rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                onChange={(e) => {
                  setClearTarget(e.target.value);
                  setClearConfirming(false);
                }}
                style={{ border: '1px solid var(--border-subtle)' }}
              >
                {historyTargets.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
              {!clearConfirming ? (
                <button
                  type="button"
                  onClick={() => setClearConfirming(true)}
                  className="cursor-pointer rounded-xl bg-rose-500/15 px-3 py-1.5 text-[11px] font-bold text-rose-300 transition hover:bg-rose-500/25"
                >
                  Clear…
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleConfirmClear()}
                  className="cursor-pointer rounded-xl bg-rose-500 px-3 py-1.5 text-[11px] font-bold text-white transition hover:bg-rose-400"
                >
                  Confirm Delete
                </button>
              )}
            </div>
            {clearResultMsg && (
              <p className="font-mono-axiom mt-1.5 text-[10px] text-emerald-400">
                {clearResultMsg}
              </p>
            )}
            {clearErrorMsg && (
              <p className="font-mono-axiom mt-1.5 text-[10px] text-rose-400">
                {clearErrorMsg}
              </p>
            )}
          </div>

          {/* v1.2 Auto-Repair Service Health Summary */}
          <div
            className="rounded-2xl p-3"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                <ShieldCheck size={13} style={{ color: modeTheme.accentHex }} />
                <span>Auto-Repair Service Health</span>
              </span>
              {needsServiceRepair && daemonOnline && (
                <button
                  type="button"
                  disabled={repairingAll}
                  onClick={() => void handleRepairAll()}
                  title="Repair Blackbox Guard & DKG node"
                  className="font-mono-axiom inline-flex cursor-pointer items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-0.5 text-[10px] font-bold text-amber-300 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <RefreshCw size={10} className={repairingAll ? 'animate-spin' : ''} />
                  <span>{repairingAll ? 'Repairing…' : 'Repair All'}</span>
                </button>
              )}
            </div>
            <div className="mt-2 grid grid-cols-2 gap-1.5">
              {serviceStripRows.map((svc) => {
                const pill = SERVICE_HEALTH_PILL[svc.state];
                return (
                  <div
                    key={svc.key}
                    className="rounded-xl px-2.5 py-1.5"
                    style={{
                      background: 'var(--surface-input)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-mono-axiom text-[10px] font-semibold text-[var(--text-secondary)]">
                        {svc.title}
                      </span>
                      <span
                        className={`font-mono-axiom inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[9px] font-bold ${pill.pill}`}
                        title={svc.summary}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${pill.dot}`} />
                        <span>{pill.label}</span>
                      </span>
                    </div>
                    <p className="font-mono-axiom mt-0.5 truncate text-[9px] text-[var(--text-muted)]">
                      {svc.summary}
                    </p>
                  </div>
                );
              })}
            </div>
            {!daemonOnline && (
              <p className="font-mono-axiom mt-1.5 text-[10px] text-amber-300">
                Daemon offline — live service health & auto-repair require the local daemon.
              </p>
            )}
          </div>
          </>
          )}

          {activeSection === 'security' && (
          <>
          {/* Umanitek Blackbox Guard + Sandbox Policy Summary */}
          <SecurityGuardCard
            daemonOnline={daemonOnline}
            accentHex={modeTheme.accentHex}
            onGuardModeChanged={onGuardModeChanged}
            healthEntry={servicesHealth?.blackbox ?? null}
            onRepair={() => onRepairServices?.('blackbox')}
          />

          <div
            className="rounded-2xl p-3"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
              <ShieldAlert size={13} style={{ color: modeTheme.accentHex }} />
              <span>Agent Handoff Protection (no OS sandbox)</span>
            </div>
            <div className="font-mono-axiom mt-1.5 space-y-1 text-[10px] text-[var(--text-muted)]">
              {(sandboxPolicy?.layers ?? []).map((layer) => (
                <p key={layer.id}>
                  <span className="font-semibold text-[var(--text-secondary)]">{layer.title}:</span> {layer.guarantee}
                </p>
              ))}
              <p>
                Agent may:{' '}
                <span className="text-emerald-400">
                  {(sandboxPolicy?.allowedCapabilities ?? []).join(', ') || 'unknown (daemon offline)'}
                </span>
              </p>
              <p>
                Command check labels:{' '}
                <span className="text-rose-300">
                  {(sandboxPolicy?.forbiddenOperations ?? []).join(', ') || 'unknown (daemon offline)'}
                </span>
              </p>
              {sandboxPolicy?.osIsolation === false && (
                <p className="text-amber-300">
                  The agent starts in its working folder, but a command you approve runs with your user rights and can reach anything your account can. OS-level isolation is not built yet.
                </p>
              )}
              {sandboxPolicy?.stagingDir && (
                <p className="truncate">Staging Dir: {sandboxPolicy.stagingDir}</p>
              )}
            </div>
          </div>
          </>
          )}

          {activeSection === 'connections' && (
          <>
          {/* Remote / Local Daemon Connection */}
          <div
            className="rounded-2xl p-3"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                <Server size={13} style={{ color: modeTheme.accentHex }} />
                <span>Local Service Connection</span>
              </span>
              <span
                className="font-mono-axiom text-[10px] font-semibold"
                style={{ color: daemonOnline ? '#34d399' : '#fbbf24' }}
              >
                {daemonOnline ? '● Connected' : '○ Offline / Preview'}
              </span>
            </div>

            <label className="mt-2.5 block">
              <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                Daemon URL (blank = local proxy, or Tailscale/Tunnel HTTPS URL)
              </span>
              <input
                type="url"
                value={daemonUrl}
                onChange={(e) => setDaemonUrl(e.target.value)}
                placeholder="http://127.0.0.1:43110"
                className="font-mono-axiom mt-1 w-full rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
                style={{ border: '1px solid var(--border-subtle)' }}
              />
            </label>

            <label className="mt-2 block">
              <span className="font-mono-axiom flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
                <Shield size={10} />
                <span>Optional Access Token (for Mobile PWA)</span>
              </span>
              <input
                type="password"
                value={bearerToken}
                onChange={(e) => setBearerToken(e.target.value)}
                placeholder="DEVICE_BEARER_TOKEN"
                className="font-mono-axiom mt-1 w-full rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
                style={{ border: '1px solid var(--border-subtle)' }}
              />
            </label>

            {daemonSaveError && (
              <p role="alert" className="mt-2 rounded-lg bg-rose-500/12 px-2 py-1 text-[10px] text-rose-300">
                {daemonSaveError}
              </p>
            )}

            <div className="mt-2.5 flex items-center gap-1.5">
              <button
                type="button"
                disabled={savingDaemon}
                onClick={() => void handleSave()}
                className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl py-1.5 text-xs font-bold text-slate-950 transition disabled:opacity-50"
                style={{
                  background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
                }}
              >
                {saved ? <Check size={13} /> : null}
                <span>
                  {savingDaemon ? 'Checking…' : saved ? 'Saved & Reconnecting!' : 'Save & Reconnect'}
                </span>
              </button>
              <button
                type="button"
                disabled={savingDaemon}
                onClick={handleResetDaemon}
                className="cursor-pointer rounded-xl bg-[var(--surface-chip)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                Reset Default
              </button>
            </div>
          </div>

          {/* Connect a Phone / Paired Devices (#164) */}
          <div
            className="rounded-2xl p-3 space-y-2"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                <Smartphone size={13} style={{ color: modeTheme.accentHex }} />
                <span>Connect a Phone (PWA Pairing)</span>
              </span>
              <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                {pairedDevices.length} paired
              </span>
            </div>

            <ol className="list-decimal space-y-0.5 pl-4 text-[10.5px] leading-relaxed text-[var(--text-secondary)]">
              <li>
                Expose this desktop over HTTPS with Tailscale Serve or Cloudflare Tunnel (loopback
                default stays protected).
              </li>
              <li>Generate a one-time pairing code below.</li>
              <li>
                Open the tunnel URL on your phone, paste the code into <strong>Access Token</strong>,
                and tap <strong>Save &amp; Reconnect</strong>.
              </li>
            </ol>

            {pairingError && (
              <p role="alert" className="rounded-lg bg-rose-500/12 px-2 py-1 text-[10px] text-rose-300">
                {pairingError}
              </p>
            )}

            {pairingCode ? (
              <div className="space-y-1.5 rounded-xl border border-teal-400/35 bg-teal-500/10 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-axiom text-sm font-bold tracking-widest text-teal-200 select-all">
                    {pairingCode.code}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        void writeTauriClipboardText(pairingCode.code).then(() => {
                          setCopiedPairingCode(true);
                          scheduleTimeout(() => setCopiedPairingCode(false), 1600);
                        });
                      }}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/10 px-2 py-1 text-[10px] font-semibold text-white hover:bg-white/20"
                    >
                      {copiedPairingCode ? <Check size={10} /> : <Copy size={10} />}
                      <span>{copiedPairingCode ? 'Copied' : 'Copy Code'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={pairingBusy}
                      onClick={() => {
                        setPairingBusy(true);
                        setPairingError(null);
                        void daemonApi
                          .cancelDevicePairing()
                          .then(() => setPairingCode(null))
                          .catch((err) =>
                            setPairingError(
                              err instanceof Error ? err.message : 'Failed to cancel pairing code',
                            ),
                          )
                          .finally(() => setPairingBusy(false));
                      }}
                      className="cursor-pointer rounded-lg bg-rose-500/20 px-2 py-1 text-[10px] font-semibold text-rose-200 hover:bg-rose-500/30"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
                <p className="font-mono-axiom text-[9.5px] text-teal-200/80">
                  One-time code · expires {new Date(pairingCode.expiresAt).toLocaleTimeString()}
                </p>
              </div>
            ) : (
              <button
                type="button"
                disabled={!daemonOnline || pairingBusy}
                onClick={() => {
                  setPairingBusy(true);
                  setPairingError(null);
                  void daemonApi
                    .startDevicePairing()
                    .then((res) => setPairingCode(res))
                    .catch((err) =>
                      setPairingError(
                        err instanceof Error ? err.message : 'Failed to generate pairing code',
                      ),
                    )
                    .finally(() => setPairingBusy(false));
                }}
                className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.06] py-1.5 text-[11px] font-bold text-[var(--text-primary)] hover:bg-white/[0.12] disabled:opacity-45"
              >
                <Smartphone size={12} />
                <span>{pairingBusy ? 'Generating…' : 'Generate Pairing Code'}</span>
              </button>
            )}

            {pairedDevices.length > 0 && (
              <div className="space-y-1 pt-1">
                {pairedDevices.map((dev) => (
                  <div
                    key={dev.id}
                    className="flex items-center justify-between gap-2 rounded-lg bg-white/[0.04] px-2 py-1 text-[10px]"
                  >
                    <span className="truncate text-[var(--text-secondary)]">
                      {dev.name || dev.host || dev.id}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setPairingError(null);
                        void daemonApi
                          .revokePairedDevice(dev.id)
                          .then(() =>
                            setPairedDevices((prev) => prev.filter((item) => item.id !== dev.id)),
                          )
                          .catch((err) =>
                            setPairingError(
                              err instanceof Error ? err.message : 'Failed to revoke device',
                            ),
                          );
                      }}
                      className="cursor-pointer rounded bg-rose-500/20 px-1.5 py-0.5 text-[9.5px] font-semibold text-rose-200 hover:bg-rose-500/35"
                    >
                      Revoke
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* DKG V10 Bridge Status */}
          <div
            className="rounded-2xl p-3"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                <span>OriginTrail DKG V10 (WM / SWM)</span>
                <span
                  className={`font-mono-axiom inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[9px] font-bold ${dkgDisplayPill.pill}`}
                  title={
                    servicesHealth?.dkg.summary ??
                    (dkgStatus?.connected ? 'Connected to DKG node' : 'DKG node unreachable')
                  }
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${dkgDisplayPill.dot}`} />
                  <span>{dkgDisplayPill.label}</span>
                </span>
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!daemonOnline || repairingDkg}
                  onClick={() => void handleRepairDkg()}
                  title="Repair DKG node connection, rediscover local node & flush offline queue"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-300 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <RefreshCw size={11} className={repairingDkg ? 'animate-spin' : ''} />
                  <span>{repairingDkg ? 'Repairing…' : 'Repair'}</span>
                </button>
                <button
                  type="button"
                  disabled={syncing}
                  onClick={async () => {
                    setSyncing(true);
                    try {
                      await onSyncDkg();
                    } finally {
                      setSyncing(false);
                    }
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
                  style={{ background: modeTheme.softTintRgba, color: modeTheme.accentHex }}
                >
                  <RefreshCw size={11} className={syncing ? 'animate-spin' : ''} />
                  <span>Sync Now</span>
                </button>
              </div>
            </div>
            <div className="font-mono-axiom mt-2 space-y-0.5 text-[10px] text-[var(--text-muted)]">
              <p>Node URL: {dkgStatus?.url ?? 'http://127.0.0.1:9200'}</p>
              <p>Context Graph: {dkgStatus?.contextGraphId ?? 'dkg-mini-team'}</p>
              <p>Queued SWM Packets: {dkgStatus?.queuedSyncCount ?? 0}</p>
              {(dkgStatus?.deadLetterCount ?? 0) > 0 && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5 text-amber-300">
                  <span>Rejected Queue Items: {dkgStatus?.deadLetterCount}</span>
                  <button
                    type="button"
                    disabled={!daemonOnline || clearingDead}
                    onClick={() => void handleClearDeadLetters()}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-amber-200 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Trash2 size={9} />
                    <span>{clearingDead ? 'Clearing…' : 'Clear Rejected'}</span>
                  </button>
                </div>
              )}
              {dkgStatus?.peerId && (
                <p className="truncate">Peer ID: {dkgStatus.peerId}</p>
              )}
              {dkgStatus?.asyncPublisherAvailable === false && (
                <div
                  data-testid="dkg-async-publisher-hint"
                  className="mt-1 rounded-lg border border-amber-400/25 bg-amber-500/10 p-2 text-[9.5px] leading-relaxed text-amber-100/90"
                >
                  <p className="font-semibold text-amber-200">
                    On-chain VM anchoring disabled ({dkgStatus.asyncPublisherReason ?? 'publisher_disabled'})
                  </p>
                  <p className="mt-0.5 text-amber-100/80">
                    Zero-gas Working Memory (WM) and encrypted team SWM work without funding. For
                    on-chain VM anchoring, fund the node wallet on Base Sepolia (<code>base:84532</code>)
                    with gas ETH + testnet TRAC and run <code>dkg publisher enable</code>.
                  </p>
                  {dkgStatus.operationalWalletAddress && (
                    <p className="mt-0.5 truncate font-mono text-[9px] text-amber-200/90">
                      Wallet: {dkgStatus.operationalWalletAddress}
                    </p>
                  )}
                </div>
              )}
              {dkgStatus?.lastError && (
                <p className="text-amber-300">Last error: {dkgStatus.lastError}</p>
              )}
              <p className="text-slate-500">{dkgAutoRepairLine}</p>
            </div>
            <div className='mt-2.5 border-t border-[var(--border-subtle)] pt-2.5'>
              <div className='flex items-center justify-between gap-2'>
                <span className='font-mono-axiom text-[10px] font-bold uppercase tracking-[0.12em] text-[var(--text-secondary)]'>
                  Local DKG Node (On-Demand)
                </span>
                <span
                  className={`font-mono-axiom inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[9px] font-bold ${managedNodeBadge.pill}`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${managedNodeBadge.dot}`} />
                  <span>{managedNodeBadge.label}</span>
                </span>
              </div>

              {managedNodeActive && (
                <div className='mt-1.5'>
                  {managedNode?.phase && (
                    <p className='font-mono-axiom truncate text-[9px] text-[var(--text-muted)]'>
                      {managedNode.phase}
                    </p>
                  )}
                  {managedNodePercent !== null && (
                    <div className='mt-1 h-1 w-full overflow-hidden rounded-full bg-[var(--surface-input)]'>
                      <div
                        className='h-full rounded-full transition-all duration-500'
                        style={{
                          width: `${managedNodePercent}%`,
                          background: modeTheme.accentHex,
                        }}
                      />
                    </div>
                  )}
                </div>
              )}

              {managedNodeState === 'error' && (
                <p className='font-mono-axiom mt-1.5 text-[10px] text-rose-400'>
                  {managedNode?.lastError ?? 'Local DKG node reported an error.'}
                </p>
              )}
              {nodeActionError && (
                <p className='font-mono-axiom mt-1.5 text-[10px] text-rose-400'>
                  {nodeActionError}
                </p>
              )}

              <div className='mt-2 flex flex-wrap items-center gap-1.5'>
                {(managedNodeState === 'not_installed' || managedNodeState === 'error') && (
                  <button
                    type='button'
                    disabled={nodeBusy !== null || !daemonOnline}
                    onClick={() => void handleManagedNodeAction('install')}
                    className='inline-flex cursor-pointer items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-300 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45'
                  >
                    <RefreshCw size={11} className={nodeBusy === 'install' ? 'animate-spin' : ''} />
                    <span>{nodeBusy === 'install' ? 'Installing…' : 'Install Local Node'}</span>
                  </button>
                )}
                {managedNodeState === 'stopped' && (
                  <button
                    type='button'
                    disabled={nodeBusy !== null || !daemonOnline}
                    onClick={() => void handleManagedNodeAction('start')}
                    className='inline-flex cursor-pointer items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-300 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45'
                  >
                    <RefreshCw size={11} className={nodeBusy === 'start' ? 'animate-spin' : ''} />
                    <span>{nodeBusy === 'start' ? 'Starting…' : 'Start Node'}</span>
                  </button>
                )}
                {(managedNodeState === 'running' || managedNodeState === 'starting') && (
                  <button
                    type='button'
                    disabled={nodeBusy !== null || !daemonOnline}
                    onClick={() => void handleManagedNodeAction('stop')}
                    className='inline-flex cursor-pointer items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-300 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45'
                  >
                    <RefreshCw size={11} className={nodeBusy === 'stop' ? 'animate-spin' : ''} />
                    <span>{nodeBusy === 'stop' ? 'Stopping…' : 'Stop Node'}</span>
                  </button>
                )}
              </div>

              {!daemonOnline && (
                <p className='font-mono-axiom mt-1.5 text-[10px] text-amber-300'>
                  Daemon offline — local node controls unavailable.
                </p>
              )}
            </div>
          </div>
          </>
          )}

          {activeSection === 'ai' && (
          <>
          {/* AI Harnesses Auto-Detect, ToS-Safe MCP & Direct API Key Setup */}
          <HarnessesMcpSection
            daemonOnline={daemonOnline}
            accentHex={modeTheme.accentHex}
            softTintRgba={modeTheme.softTintRgba}
            activeAiProvider={aiProvider}
            onSelectApiKeyProvider={handleSelectDirectApiProvider}
          />

          {/* Ban-Safe AI Assistant (Writer & Parser) */}
          {daemonOnline && (
            <div
              ref={aiSectionRef}
              className="rounded-2xl p-3"
              style={{
                background: 'var(--surface-card)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                  <Sparkles size={13} style={{ color: modeTheme.accentHex }} />
                  <span>Ban-Safe AI Assistant (Writer & Parser)</span>
                </span>
                {hasAiApiKey && (
                  <span className="font-mono-axiom inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-400">
                    <Check size={9} />
                    <span>API Key Saved</span>
                  </span>
                )}
              </div>

              <div className="mt-2.5 space-y-2">
                <label className="block">
                  <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                    Active Provider
                  </span>
                  <select
                    value={aiProvider}
                    onChange={(e) => {
                      const prev = aiProvider;
                      const next = e.target.value;
                      setAiProvider(next);
                      setAiSaveError(null);
                      void daemonApi
                        .updateSettings({ aiProvider: next })
                        .then(() => {
                          setSavedAi(true);
                          scheduleTimeout(() => setSavedAi(false), 1400);
                        })
                        .catch((err) => {
                          setAiProvider(prev);
                          setAiSaveError(
                            err instanceof Error ? err.message : 'Failed to switch AI provider',
                          );
                        });
                    }}
                    className="font-mono-axiom mt-1 w-full cursor-pointer rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                    style={{ border: '1px solid var(--border-subtle)' }}
                  >
                    <option value="auto">auto (OpenCode → API → Ollama → Heuristic)</option>
                    <option value="opencode">opencode</option>
                    <option value="openrouter">openrouter</option>
                    <option value="anthropic">anthropic</option>
                    <option value="gemini">gemini</option>
                    <option value="ollama">ollama</option>
                    <option value="heuristic">heuristic (offline)</option>
                  </select>
                </label>

                <div className="grid grid-cols-2 gap-1.5">
                  <label className="block">
                    <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                      OpenCode URL
                    </span>
                    <input
                      type="url"
                      value={opencodeUrl}
                      onChange={(e) => setOpencodeUrl(e.target.value)}
                      placeholder="http://127.0.0.1:4096"
                      className="font-mono-axiom mt-1 w-full rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                      style={{ border: '1px solid var(--border-subtle)' }}
                    />
                  </label>
                  <label className="block">
                    <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                      Ollama Model
                    </span>
                    <input
                      ref={ollamaModelInputRef}
                      type="text"
                      value={ollamaModel}
                      onChange={(e) => setOllamaModel(e.target.value)}
                      placeholder="llama3.2"
                      className="font-mono-axiom mt-1 w-full rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                      style={{ border: '1px solid var(--border-subtle)' }}
                    />
                  </label>
                </div>

                {selectedKeyHint && (
                  <p className="rounded-lg border border-sky-400/30 bg-sky-500/10 px-2.5 py-1 text-[10px] text-sky-200">
                    {selectedKeyHint}
                  </p>
                )}

                <label className="block">
                  <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                    AI API Key (OpenRouter / Anthropic / Gemini — encrypted on daemon)
                  </span>
                  <input
                    ref={aiApiKeyInputRef}
                    type="password"
                    value={aiProviderApiKey}
                    onChange={(e) => setAiProviderApiKey(e.target.value)}
                    placeholder={
                      hasAiApiKey
                        ? '•••••••• (saved encrypted — enter new key to replace)'
                        : 'Optional official API key (sk-or-... / sk-ant-... / AIza...)'
                    }
                    className="font-mono-axiom mt-1 w-full rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                    style={{ border: '1px solid var(--border-subtle)' }}
                  />
                </label>

                {aiSaveError && (
                  <p className="text-[10px] text-rose-400">{aiSaveError}</p>
                )}

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={savingAi}
                    onClick={() => void handleSaveAiSettings(false)}
                    className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl py-1.5 text-[11px] font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-45"
                    style={{
                      background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
                    }}
                  >
                    {savedAi ? <Check size={12} /> : <Sparkles size={11} />}
                    <span>{savingAi ? 'Saving…' : savedAi ? 'AI Config Saved!' : 'Save AI Config'}</span>
                  </button>
                  {hasAiApiKey && (
                    <button
                      type="button"
                      disabled={savingAi}
                      onClick={() => void handleSaveAiSettings(true)}
                      className="cursor-pointer rounded-xl bg-rose-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-rose-300 transition hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      Clear Key
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
          </>
          )}

          {activeSection === 'general' && (
          <>
          {/* Dock Side & Mobile PWA */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onChangeDockSide('left')}
              className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-semibold transition"
              style={{
                background: dockSide === 'left' ? modeTheme.softTintRgba : 'var(--surface-card)',
                color: dockSide === 'left' ? modeTheme.accentHex : 'var(--text-secondary)',
                border: `1px solid ${dockSide === 'left' ? `${modeTheme.accentHex}66` : 'var(--border-subtle)'}`,
              }}
            >
              <PanelLeft size={13} />
              <span>Dock Left</span>
            </button>
            <button
              type="button"
              onClick={() => onChangeDockSide('right')}
              className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-semibold transition"
              style={{
                background: dockSide === 'right' ? modeTheme.softTintRgba : 'var(--surface-card)',
                color: dockSide === 'right' ? modeTheme.accentHex : 'var(--text-secondary)',
                border: `1px solid ${dockSide === 'right' ? `${modeTheme.accentHex}66` : 'var(--border-subtle)'}`,
              }}
            >
              <PanelRight size={13} />
              <span>Dock Right</span>
            </button>
          </div>

          {/* Sign-in Autostart (#151) */}
          {isTauriRuntime() && (
            <div
              className="rounded-2xl p-3"
              style={{
                background: 'var(--surface-card)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <label className="flex cursor-pointer items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-bold text-[var(--text-primary)]">
                    Start DKG Sidekick when I sign in
                  </p>
                  <p className="text-[10px] text-[var(--text-muted)]">
                    Keeps reminders, inbox sync, and team messages running after a reboot.
                  </p>
                </div>
                <input
                  type="checkbox"
                  disabled={autostartBusy}
                  checked={autostartEnabled}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setAutostartBusy(true);
                    setAutostartError(null);
                    void setTauriAutostart(next)
                      .then((applied) => setAutostartEnabled(applied))
                      .catch((err) =>
                        setAutostartError(
                          err instanceof Error ? err.message : 'Failed to update sign-in autostart',
                        ),
                      )
                      .finally(() => setAutostartBusy(false));
                  }}
                />
              </label>
              {autostartError && (
                <p role="alert" className="mt-1.5 text-[10px] text-rose-300">
                  {autostartError}
                </p>
              )}
              <label className="mt-2.5 flex cursor-pointer items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                <div>
                  <p className="text-xs font-bold text-[var(--text-primary)]">
                    Silent / Background-Only Tray Mode
                  </p>
                  <p className="text-[10px] text-[var(--text-muted)]">
                    Start hidden in the system tray (no floating pill) while keeping MCP, Blackbox
                    guardrails, and SWM sync active for your IDE.
                  </p>
                </div>
                <input
                  type="checkbox"
                  disabled={silentTrayBusy}
                  checked={silentTrayEnabled}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setSilentTrayBusy(true);
                    setAutostartError(null);
                    void setTauriSilentTrayMode(next)
                      .then((applied) => setSilentTrayEnabled(applied))
                      .catch((err) =>
                        setAutostartError(
                          err instanceof Error ? err.message : 'Failed to update silent tray mode',
                        ),
                      )
                      .finally(() => setSilentTrayBusy(false));
                  }}
                />
              </label>
            </div>
          )}

          <div
            className="rounded-2xl p-3"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Smartphone size={14} style={{ color: modeTheme.accentHex }} />
                <div>
                  <p className="text-xs font-bold text-[var(--text-primary)]">
                    Mobile PWA Install
                  </p>
                  <p className="text-[10px] text-[var(--text-muted)]">
                    iOS Safari: Share → Add to Home Screen · Android: Install App
                  </p>
                </div>
              </div>
              {canInstallPwa && (
                <button
                  type="button"
                  onClick={() => void onInstallPwa()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] font-bold text-slate-950"
                  style={{
                    background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
                  }}
                >
                  <Download size={11} />
                  <span>Install</span>
                </button>
              )}
            </div>
          </div>
          </>
          )}

          {activeSection === 'advanced' && (
          <>
          {/* Discreet OpenDKG / Donate / GPL-3.0 Footer */}
          <div
            className="rounded-2xl p-3"
            style={{
              background: 'rgba(13, 16, 28, 0.88)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Heart size={12} className="text-rose-400" />
                <span className="text-xs font-bold text-[var(--text-primary)]">
                  OpenDKG · Free & Open Source
                </span>
              </div>
              <span className="font-mono-axiom rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-[9px] font-semibold text-emerald-400">
                {OPENDKG_LINKS.license}
              </span>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
              <a
                href={OPENDKG_LINKS.website}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <ExternalLink size={10} />
                <span>Website</span>
              </a>
              <a
                href={OPENDKG_LINKS.githubRepo}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <ExternalLink size={10} />
                <span>GitHub</span>
              </a>
              <a
                href={OPENDKG_LINKS.donateUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-semibold"
                style={{ color: modeTheme.accentHex }}
              >
                <Heart size={10} />
                <span>Donate</span>
              </a>
            </div>

            <div className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5">
              <span className="font-mono-axiom truncate text-[10px] text-[var(--text-muted)]">
                ETH: {OPENDKG_LINKS.ethAddress}
              </span>
              <button
                type="button"
                onClick={() => void handleCopyEth()}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {copiedEth ? <Check size={10} className="text-emerald-400" /> : <Copy size={10} />}
                <span>{copiedEth ? 'Copied' : 'Copy ETH'}</span>
              </button>
            </div>
          </div>
          </>
          )}
        </div>
        )}
      </motion.div>
    </motion.div>
  );
}
