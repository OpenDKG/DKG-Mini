import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import {
  Check,
  Download,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Server,
  Shield,
  Smartphone,
  Sparkles,
  X,
} from 'lucide-react';
import { MODE_THEMES, type DkgStatus, type WorkspaceMode } from '@dkg-mini/shared';
import {
  daemonApi,
  getConfiguredBearerToken,
  getConfiguredDaemonUrl,
  setConfiguredDaemonConfig,
} from '../../lib/api';
import type { DockSide } from '../../lib/tauri';
import { SPRING_COZY, type ThemeVariant } from '../../lib/theme';

interface SettingsModalProps {
  open: boolean;
  activeMode: WorkspaceMode;
  themeVariant: ThemeVariant;
  dockSide: DockSide;
  dkgStatus: DkgStatus | null;
  daemonOnline: boolean;
  canInstallPwa: boolean;
  onClose: () => void;
  onChangeDockSide: (side: DockSide) => void;
  onSyncDkg: () => Promise<void>;
  onReconnectDaemon: () => void;
  onInstallPwa: () => Promise<void>;
}

export function SettingsModal({
  open,
  activeMode,
  themeVariant,
  dockSide,
  dkgStatus,
  daemonOnline,
  canInstallPwa,
  onClose,
  onChangeDockSide,
  onSyncDkg,
  onReconnectDaemon,
  onInstallPwa,
}: SettingsModalProps) {
  const [daemonUrl, setDaemonUrl] = useState(() => getConfiguredDaemonUrl());
  const [bearerToken, setBearerToken] = useState(() => getConfiguredBearerToken());
  const [aiProvider, setAiProvider] = useState<string>('auto');
  const [saved, setSaved] = useState(false);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    if (!open || !daemonOnline) return;
    void daemonApi
      .getSettings()
      .then((s) => {
        if (s.aiProvider) setAiProvider(s.aiProvider);
      })
      .catch(() => {});
  }, [open, daemonOnline]);

  if (!open) return null;

  const modeTheme = MODE_THEMES[activeMode];

  const handleSave = () => {
    setConfiguredDaemonConfig(daemonUrl, bearerToken);
    setSaved(true);
    onReconnectDaemon();
    setTimeout(() => setSaved(false), 1600);
  };

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
      className="absolute inset-0 z-50 flex items-center justify-center bg-black/55 p-3 backdrop-blur-md"
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.94, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.94, y: 8 }}
        transition={SPRING_COZY}
        onClick={(e) => e.stopPropagation()}
        className="cozy-scroll max-h-[88%] w-full overflow-y-auto rounded-2xl p-4 shadow-2xl backdrop-blur-2xl"
        style={{
          background:
            themeVariant === 'dark' ? 'rgba(13, 16, 29, 0.97)' : 'rgba(255, 255, 255, 0.98)',
          border: `1px solid ${modeTheme.accentHex}55`,
        }}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
          <div>
            <p
              className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.18em]"
              style={{ color: modeTheme.accentHex }}
            >
              SIDECAR & PWA CONFIG
            </p>
            <h3 className="text-sm font-bold text-[var(--text-primary)]">
              Daemon, DKG V10 & Dock Settings
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X size={15} />
          </button>
        </div>

        <div className="mt-3 space-y-3">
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
                <span>Sidecar Daemon Endpoint</span>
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
                <span>Optional Device Bearer Token (for Mobile PWA)</span>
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

            <button
              type="button"
              onClick={handleSave}
              className="mt-2.5 inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl py-1.5 text-xs font-bold text-slate-950 transition"
              style={{
                background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
              }}
            >
              {saved ? <Check size={13} /> : null}
              <span>{saved ? 'Saved & Reconnecting!' : 'Save & Reconnect'}</span>
            </button>
          </div>

          {/* DKG V10 Bridge Status */}
          <div
            className="rounded-2xl p-3"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[var(--text-primary)]">
                OriginTrail DKG V10 (WM / SWM)
              </span>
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
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold"
                style={{ background: modeTheme.softTintRgba, color: modeTheme.accentHex }}
              >
                <RefreshCw size={11} className={syncing ? 'animate-spin' : ''} />
                <span>Sync Now</span>
              </button>
            </div>
            <div className="font-mono-axiom mt-2 space-y-0.5 text-[10px] text-[var(--text-muted)]">
              <p>Node URL: {dkgStatus?.url ?? 'http://127.0.0.1:9200'}</p>
              <p>Context Graph: {dkgStatus?.contextGraphId ?? 'dkg-mini-team'}</p>
              <p>Queued SWM Packets: {dkgStatus?.queuedSyncCount ?? 0}</p>
            </div>
          </div>

          {/* Ban-Safe AI Intent Provider */}
          {daemonOnline && (
            <div
              className="rounded-2xl p-3"
              style={{
                background: 'var(--surface-card)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                  <Sparkles size={13} style={{ color: modeTheme.accentHex }} />
                  <span>Ban-Safe AI Parser</span>
                </span>
                <select
                  value={aiProvider}
                  onChange={(e) => {
                    const next = e.target.value;
                    setAiProvider(next);
                    void daemonApi.updateSettings({ aiProvider: next }).catch(() => {});
                  }}
                  className="font-mono-axiom cursor-pointer rounded-xl bg-[var(--surface-input)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] focus:outline-none"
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
              </div>
            </div>
          )}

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
        </div>
      </motion.div>
    </motion.div>
  );
}
