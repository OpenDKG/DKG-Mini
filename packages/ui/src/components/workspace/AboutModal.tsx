// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Heart,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { OPENDKG_LINKS, type UiCustomization, type WorkspaceMode } from '@dkg-mini/shared';
import { daemonApi, type UpdateStatusResponse } from '../../lib/api';
import { openExternalUrl } from '../../lib/tauri';
import { resolveModeTheme, OVERLAY_ENTER, OVERLAY_EXIT } from '../../lib/theme';

interface AboutModalProps {
  open: boolean;
  activeMode: WorkspaceMode;
  daemonOnline: boolean;
  customization: UiCustomization;
  updateStatus: UpdateStatusResponse | null;
  onUpdateStatusChange: (next: UpdateStatusResponse) => void;
  onClose: () => void;
}

const CREDITS: Array<{ role: string; people: Array<{ handle: string; url: string }> }> = [
  {
    role: 'Founder & Original Creator',
    people: [{ handle: '@a-51-50', url: 'https://github.com/a-51-50' }],
  },
  {
    role: 'Co-Founders & Core Maintainers',
    people: [
      { handle: '@dreddster', url: 'https://github.com/dreddster' },
      { handle: '@brxtrac', url: 'https://github.com/brxtrac' },
    ],
  },
  {
    role: 'Special Thanks',
    people: [{ handle: '@hottogo', url: 'https://github.com/hottogo' }],
  },
];

function formatReleaseDate(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function formatCheckedAt(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function AboutModal({
  open,
  activeMode,
  daemonOnline,
  customization,
  updateStatus,
  onUpdateStatusChange,
  onClose,
}: AboutModalProps) {
  const [checking, setChecking] = useState(false);
  const [togglingAuto, setTogglingAuto] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const backdropMouseDownRef = useRef(false);

  const modeTheme = resolveModeTheme(activeMode, customization);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !daemonOnline) return;
    let cancelled = false;
    void daemonApi
      .getUpdateStatus()
      .then((res) => {
        if (!cancelled) onUpdateStatusChange(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, daemonOnline, onUpdateStatusChange]);

  if (typeof document === 'undefined') return null;

  const autoCheckEnabled = updateStatus?.checkForUpdates ?? updateStatus?.enabled ?? true;
  const hasNewRelease = Boolean(updateStatus?.updateAvailable && !updateStatus?.isDismissed);
  const latestTag = updateStatus?.latestVersion
    ? updateStatus.latestVersion.startsWith('v')
      ? updateStatus.latestVersion
      : `v${updateStatus.latestVersion}`
    : null;
  const notes =
    updateStatus?.notes && updateStatus.notes.length > 0
      ? updateStatus.notes
      : updateStatus?.releaseNotesText
        ? updateStatus.releaseNotesText
            .split('\n')
            .map((line) => line.replace(/^[-*]\s*/, '').trim())
            .filter(Boolean)
        : [];
  const summary = updateStatus?.summary ?? updateStatus?.summaryText;
  const publishedLabel = formatReleaseDate(updateStatus?.publishedAt);
  const checkedLabel = formatCheckedAt(updateStatus?.lastCheckedAt);
  // "Up to date" only when the last check succeeded and returned a release that is not newer.
  // A failed check or an empty result must never read as up to date.
  const latestKnown = updateStatus?.lastCheckSucceeded === true && Boolean(updateStatus.latestVersion);
  const isUpToDate = latestKnown && !updateStatus?.updateAvailable;
  const isDismissedUpdate = latestKnown && Boolean(updateStatus?.updateAvailable) && !hasNewRelease;

  const handleCheckForUpdates = async () => {
    if (!daemonOnline || checking) return;
    setChecking(true);
    setActionError(null);
    try {
      const next = await daemonApi.checkForUpdates(true);
      onUpdateStatusChange(next);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to check GitHub Releases');
    } finally {
      setChecking(false);
    }
  };

  const handleToggleAutoCheck = async (enabled: boolean) => {
    if (!daemonOnline || togglingAuto) return;
    setTogglingAuto(true);
    setActionError(null);
    try {
      const next = await daemonApi.setUpdateCheckEnabled(enabled);
      onUpdateStatusChange(next);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update auto-check setting');
    } finally {
      setTogglingAuto(false);
    }
  };

  const handleDismiss = async () => {
    const ver = updateStatus?.latestVersion;
    if (!daemonOnline || !ver || dismissing) return;
    setDismissing(true);
    setActionError(null);
    try {
      const next = await daemonApi.dismissUpdateVersion(ver);
      onUpdateStatusChange(next);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to dismiss release');
    } finally {
      setDismissing(false);
    }
  };

  return createPortal(
    <AnimatePresence>
      {open && (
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
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 p-3"
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="About DKG-Mini"
            initial={{ opacity: 0, scale: 0.98, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0, transition: OVERLAY_ENTER }}
            exit={{ opacity: 0, scale: 0.98, y: 6, transition: OVERLAY_EXIT }}
            onClick={(e) => e.stopPropagation()}
            className="cozy-scroll max-h-[88vh] w-full max-w-[440px] overflow-y-auto rounded-2xl p-4 shadow-2xl"
            style={{
              background: 'rgba(10, 12, 22, 0.98)',
              border: `1px solid ${modeTheme.accentHex}60`,
              boxShadow: `0 22px 54px -14px rgba(0,0,0,0.88), 0 0 28px -8px ${modeTheme.glowRgba}`,
            }}
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-extrabold tracking-tight text-white">DKG-Mini</h2>
                  <span
                    className="font-mono-axiom rounded-full border px-2 py-0.5 text-[10px] font-bold"
                    style={{
                      color: modeTheme.accentHex,
                      background: modeTheme.softTintRgba,
                      borderColor: `${modeTheme.accentHex}55`,
                    }}
                  >
                    v1.2.0
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Independent project affiliated with{' '}
                  <button
                    type="button"
                    onClick={() => void openExternalUrl('https://opendkg.org')}
                    className="inline-flex cursor-pointer items-center gap-0.5 font-semibold text-slate-200 underline decoration-white/25 underline-offset-2 hover:text-white"
                  >
                    <span>OpenDKG</span>
                    <ExternalLink size={10} />
                  </button>
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close about modal"
                title="Close"
                className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:bg-white/[0.08] hover:text-[var(--text-primary)]"
              >
                <X size={15} />
              </button>
            </div>

            <div className="mt-3 space-y-3">
              {/* Zero Telemetry & Free Software */}
              <section
                className="rounded-2xl p-3"
                style={{
                  background: 'var(--surface-card)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                    <ShieldCheck size={13} className="text-emerald-400" />
                    <span>Zero Telemetry &amp; Free Software</span>
                  </span>
                  <span className="font-mono-axiom rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                    GPL-3.0-or-later
                  </span>
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  Free &amp; open-source software modeled on OpenDKG/Axiom privacy standards.
                </p>
                <ul className="mt-1.5 space-y-1 text-[10px] text-[var(--text-muted)]">
                  <li>• Zero usage analytics, zero crash telemetry, zero advertising IDs.</li>
                  <li>• Zero tracking profiles — all workspace data stays in local-first SQLite.</li>
                  <li>• Your local data and accounts can be exported or deleted anytime.</li>
                </ul>
              </section>

              {/* Updates (GitHub Releases) */}
              <section
                className="rounded-2xl p-3"
                style={{
                  background: 'var(--surface-card)',
                  border: `1px solid ${hasNewRelease ? `${modeTheme.accentHex}55` : 'var(--border-subtle)'}`,
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                    <Sparkles size={13} style={{ color: modeTheme.accentHex }} />
                    <span>Updates (GitHub Releases)</span>
                  </span>
                  <button
                    type="button"
                    disabled={!daemonOnline || checking}
                    onClick={() => void handleCheckForUpdates()}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-bold text-slate-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                    style={{ backgroundColor: modeTheme.accentHex }}
                  >
                    <RefreshCw size={10} className={checking ? 'animate-spin' : ''} />
                    <span>{checking ? 'Checking…' : 'Check for Updates'}</span>
                  </button>
                </div>

                <label className="mt-2 flex cursor-pointer items-center justify-between rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-[11px]">
                  <span className="text-[var(--text-secondary)]">
                    Automatically check for updates
                  </span>
                  <input
                    type="checkbox"
                    checked={autoCheckEnabled}
                    disabled={!daemonOnline || togglingAuto}
                    onChange={(e) => void handleToggleAutoCheck(e.target.checked)}
                    className="h-3.5 w-3.5 cursor-pointer accent-emerald-400"
                  />
                </label>

                {hasNewRelease && latestTag ? (
                  <div
                    className="mt-2 rounded-xl p-2.5"
                    style={{
                      background: modeTheme.softTintRgba,
                      border: `1px solid ${modeTheme.accentHex}45`,
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-axiom text-xs font-bold text-white">
                        Update available: {latestTag}
                      </span>
                      {publishedLabel && (
                        <span className="font-mono-axiom text-[9px] text-slate-300">
                          {publishedLabel}
                        </span>
                      )}
                    </div>
                    {summary && (
                      <p className="mt-1 text-[11px] leading-snug text-slate-200">{summary}</p>
                    )}
                    {notes.length > 0 && (
                      <ul className="mt-1.5 space-y-0.5 text-[10px] text-slate-300">
                        {notes.slice(0, 6).map((note, idx) => (
                          <li key={idx}>• {note}</li>
                        ))}
                      </ul>
                    )}
                    <div className="mt-2.5 flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          void openExternalUrl(
                            updateStatus?.releaseUrl || `${OPENDKG_LINKS.githubRepo}/releases`,
                          )
                        }
                        className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-xl bg-white py-1.5 text-[11px] font-bold text-slate-950 hover:bg-slate-100"
                      >
                        <Download size={11} />
                        <span>Open Release / Download</span>
                      </button>
                      <button
                        type="button"
                        disabled={dismissing}
                        onClick={() => void handleDismiss()}
                        className="cursor-pointer rounded-xl border border-white/[0.12] bg-white/[0.06] px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 hover:bg-white/[0.12]"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                ) : isUpToDate ? (
                  <div className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-[var(--surface-input)] px-2.5 py-2 text-[11px]">
                    <span className="flex items-center gap-1.5 font-medium text-emerald-300">
                      <CheckCircle2 size={13} />
                      <span>You are up to date (v{updateStatus?.currentVersion})</span>
                    </span>
                    {checkedLabel && (
                      <span className="font-mono-axiom text-[9px] text-[var(--text-muted)]">
                        Checked {checkedLabel}
                      </span>
                    )}
                  </div>
                ) : isDismissedUpdate ? (
                  <div className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-[var(--surface-input)] px-2.5 py-2 text-[11px]">
                    <span className="font-medium text-slate-300">Update {latestTag} dismissed</span>
                    {checkedLabel && (
                      <span className="font-mono-axiom text-[9px] text-[var(--text-muted)]">
                        Checked {checkedLabel}
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-[var(--surface-input)] px-2.5 py-2 text-[11px]">
                    <span className="flex items-center gap-1.5 font-medium text-amber-300">
                      <AlertCircle size={13} />
                      <span>Update information is not available</span>
                    </span>
                    {checkedLabel && (
                      <span className="font-mono-axiom text-[9px] text-[var(--text-muted)]">
                        Checked {checkedLabel}
                      </span>
                    )}
                  </div>
                )}

                {(actionError || updateStatus?.error) && (
                  <p className="mt-1.5 text-[10px] text-amber-300">
                    {actionError || updateStatus?.error}
                  </p>
                )}
              </section>

              {/* Credits */}
              <section
                className="rounded-2xl p-3"
                style={{
                  background: 'var(--surface-card)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
                  <Users size={13} style={{ color: modeTheme.accentHex }} />
                  <span>Credits</span>
                </div>
                <div className="mt-2 space-y-1.5 text-[11px]">
                  {CREDITS.map((group) => (
                    <div key={group.role} className="flex flex-wrap items-baseline justify-between gap-1">
                      <span className="text-[var(--text-muted)]">{group.role}</span>
                      <span className="flex flex-wrap items-center gap-2">
                        {group.people.map((person) => (
                          <button
                            key={person.handle}
                            type="button"
                            onClick={() => void openExternalUrl(person.url)}
                            className="font-mono-axiom inline-flex cursor-pointer items-center gap-0.5 font-semibold text-slate-100 hover:underline"
                            style={{ color: modeTheme.accentHex }}
                          >
                            <span>{person.handle}</span>
                            <ExternalLink size={9} />
                          </button>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-3 border-t border-[var(--border-subtle)] pt-2 text-[10px]">
                  <button
                    type="button"
                    onClick={() => void openExternalUrl('https://opendkg.org')}
                    className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)] hover:text-white"
                  >
                    <ExternalLink size={10} />
                    <span>opendkg.org</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void openExternalUrl(OPENDKG_LINKS.githubRepo)}
                    className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)] hover:text-white"
                  >
                    <ExternalLink size={10} />
                    <span>GitHub</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void openExternalUrl(OPENDKG_LINKS.donateUrl)}
                    className="inline-flex cursor-pointer items-center gap-1 font-semibold"
                    style={{ color: modeTheme.accentHex }}
                  >
                    <Heart size={10} />
                    <span>Donate</span>
                  </button>
                </div>
              </section>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
