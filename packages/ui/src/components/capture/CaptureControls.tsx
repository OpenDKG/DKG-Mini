// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  BookOpen,
  Calculator,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Crop,
  ExternalLink,
  FolderOpen,
  Monitor,
  PictureInPicture2,
  Send,
  Square,
  Video,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  type DkgWikiStatus,
  type GuardMode,
  type ServiceHealthState,
  type UiCustomization,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import type { WikiPromoteResponse } from '../../lib/api';
import { openExternalUrl } from '../../lib/tauri';
import { SPRING_COZY } from '../../lib/theme';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { cn } from '../../lib/cn';
import { normalizeSelection, type CssRect, type NormalizedRegion } from '../../lib/capture';
import { MiniCalculator } from '../workspace/MiniCalculator';

export type CapturePillMode = 'idle' | 'screenshot' | 'recording';

interface CaptureMenuPopoverProps {
  open: boolean;
  anchorEl: HTMLButtonElement | null;
  activeMode: WorkspaceMode;
  customization?: UiCustomization;
  capturePillMode: CapturePillMode;
  includeAudio: boolean;
  onToggleIncludeAudio: () => void;
  onClose: () => void;
  onCaptureFullScreen: () => void;
  onStartAreaSelection: () => void;
  onStartScreenRecording: () => void;
  onStopScreenRecording?: () => void;
  onToggleScreenshotPill: () => void;
  onOpenCapturesFolder: () => void;
}

export function CaptureMenuPopover({
  open,
  anchorEl,
  activeMode,
  customization,
  capturePillMode,
  includeAudio,
  onToggleIncludeAudio,
  onClose,
  onCaptureFullScreen,
  onStartAreaSelection,
  onStartScreenRecording,
  onStopScreenRecording,
  onToggleScreenshotPill,
  onOpenCapturesFolder,
}: CaptureMenuPopoverProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; right: number }>({ top: 56, right: 16 });
  const theme = useResolvedModeTheme(activeMode, customization);
  const isRecording = capturePillMode === 'recording';

  useLayoutEffect(() => {
    if (!open || !anchorEl || typeof window === 'undefined') return;
    const rect = anchorEl.getBoundingClientRect();
    setCoords({
      top: Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 280)),
      right: Math.max(8, Math.min(window.innerWidth - rect.right, Math.max(8, window.innerWidth - 246))),
    });
  }, [open, anchorEl]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || anchorEl?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, anchorEl, onClose]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          ref={menuRef}
          initial={{ opacity: 0, y: -4, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -4, scale: 0.96 }}
          transition={SPRING_COZY}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-[9999] w-[238px] rounded-2xl p-2 shadow-2xl backdrop-blur-2xl"
          style={{
            top: coords.top,
            right: coords.right,
            background: '#111216',
            border: `1px solid ${theme.accentHex}55`,
            boxShadow: `0 20px 48px -10px rgba(0,0,0,0.9), 0 0 24px -6px ${theme.glowRgba}`,
          }}
        >
          <div className="flex items-center justify-between px-2 py-1">
            <span className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.16em] text-slate-400">
              Vivaldi-Style Capture
            </span>
            <Camera size={11} style={{ color: theme.accentHex }} />
          </div>

          <button
            type="button"
            onClick={() => {
              onClose();
              onCaptureFullScreen();
            }}
            className="mt-0.5 flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-2 text-left text-xs font-semibold text-slate-200 transition hover:bg-white/[0.08] hover:text-white"
          >
            <span className="flex items-center gap-2">
              <Monitor size={13} style={{ color: theme.accentHex }} />
              <span>Capture Full Screen</span>
            </span>
            <span className="font-mono-axiom text-[9px] text-slate-400">PNG</span>
          </button>

          <button
            type="button"
            onClick={() => {
              onClose();
              onStartAreaSelection();
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-2 text-left text-xs font-semibold text-slate-200 transition hover:bg-white/[0.08] hover:text-white"
          >
            <span className="flex items-center gap-2">
              <Crop size={13} style={{ color: theme.accentHex }} />
              <span>Select Area (Mouse)</span>
            </span>
            <span className="font-mono-axiom text-[9px] text-slate-400">Drag</span>
          </button>

          <div className="my-1.5 border-t border-white/[0.08]" />

          <button
            type="button"
            disabled={isRecording && !onStopScreenRecording}
            onClick={() => {
              onClose();
              if (isRecording) {
                onStopScreenRecording?.();
                return;
              }
              onStartScreenRecording();
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-2 text-left text-xs font-semibold text-rose-200 transition hover:bg-rose-500/15 hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span className="flex items-center gap-2">
              {isRecording ? (
                <Square size={12} className="fill-current text-rose-400" />
              ) : (
                <Video size={13} className="text-rose-400" />
              )}
              <span>{isRecording ? 'Stop Recording' : 'Record Screen Video'}</span>
            </span>
            <span className="font-mono-axiom text-[9px] text-rose-300">
              {isRecording ? 'STOP' : 'WebM'}
            </span>
          </button>

          <button
            type="button"
            disabled={isRecording}
            onClick={onToggleIncludeAudio}
            title={
              isRecording
                ? 'Audio setting applies to next recording'
                : `Include Audio in Video: ${includeAudio ? 'ON' : 'OFF'}`
            }
            className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-300 transition hover:bg-white/[0.06] hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span className="flex items-center gap-2">
              {includeAudio ? (
                <Volume2 size={12} style={{ color: theme.accentHex }} />
              ) : (
                <VolumeX size={12} className="text-slate-500" />
              )}
              <span>Include Audio in Video</span>
            </span>
            <span
              className="font-mono-axiom rounded px-1.5 py-0.5 text-[9px] font-bold"
              style={{
                background: includeAudio ? theme.softTintRgba : 'rgba(255,255,255,0.06)',
                color: includeAudio ? theme.accentHex : '#94a3b8',
              }}
            >
              {includeAudio ? 'ON' : 'OFF'}
            </span>
          </button>

          <div className="my-1.5 border-t border-white/[0.08]" />

          <button
            type="button"
            onClick={() => {
              onClose();
              onToggleScreenshotPill();
            }}
            className={cn(
              'flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-[11px] font-medium transition hover:bg-white/[0.07]',
              capturePillMode === 'screenshot' ? 'text-white' : 'text-slate-300',
            )}
          >
            <span className="flex items-center gap-2">
              <PictureInPicture2 size={12} style={{ color: theme.accentHex }} />
              <span>Screenshot Pill Mode</span>
            </span>
            {capturePillMode === 'screenshot' && (
              <Check size={12} style={{ color: theme.accentHex }} />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenCapturesFolder();
            }}
            className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-300 transition hover:bg-white/[0.07] hover:text-white"
          >
            <FolderOpen size={12} style={{ color: theme.accentHex }} />
            <span>Open Captures Folder</span>
          </button>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

interface AreaSelectionOverlayProps {
  open: boolean;
  accentHex: string;
  onCancel: () => void;
  /** Selection in monitor fractions, measured on this overlay before the window changes size (#61). */
  onCaptureRegion: (region: NormalizedRegion) => void;
  onCaptureFullScreen: () => void;
}

function selectionToRegion(rect: CssRect): NormalizedRegion {
  return normalizeSelection(rect, { width: window.innerWidth, height: window.innerHeight });
}

export function AreaSelectionOverlay({
  open,
  accentHex,
  onCancel,
  onCaptureRegion,
  onCaptureFullScreen,
}: AreaSelectionOverlayProps) {
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [rect, setRect] = useState<{ x: number; y: number; width: number; height: number } | null>(
    null,
  );

  useEffect(() => {
    if (!open) {
      setDragStart(null);
      setRect(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      } else if (e.key === 'Enter' && rect && rect.width >= 12 && rect.height >= 12) {
        e.preventDefault();
        onCaptureRegion(selectionToRegion(rect));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, rect, onCancel, onCaptureRegion]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[9998] cursor-crosshair select-none overflow-hidden bg-slate-950/35"
      onPointerDown={(e) => {
        if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
        const start = { x: e.clientX, y: e.clientY };
        setDragStart(start);
        setRect({ x: start.x, y: start.y, width: 0, height: 0 });
      }}
      onPointerMove={(e) => {
        if (!dragStart) return;
        const x = Math.min(dragStart.x, e.clientX);
        const y = Math.min(dragStart.y, e.clientY);
        const width = Math.abs(e.clientX - dragStart.x);
        const height = Math.abs(e.clientY - dragStart.y);
        setRect({ x, y, width, height });
      }}
      onPointerUp={() => {
        setDragStart(null);
      }}
    >
      {/* Hint Bar at Top */}
      <div className="pointer-events-none fixed top-4 left-1/2 z-20 -translate-x-1/2 rounded-full border border-white/15 bg-[#111216]/90 px-4 py-1.5 text-xs font-semibold text-white shadow-xl backdrop-blur-xl">
        Drag across any area to capture · Press <span className="font-mono-axiom text-slate-300">Esc</span> to cancel
      </div>

      {/* Selected Crop Box */}
      {rect && rect.width > 4 && rect.height > 4 && (
        <div
          className="pointer-events-none fixed z-10 rounded-lg"
          style={{
            left: rect.x,
            top: rect.y,
            width: rect.width,
            height: rect.height,
            border: `2px solid ${accentHex}`,
            boxShadow: '0 0 0 9999px rgba(4, 6, 12, 0.52)',
          }}
        >
          <span
            className="font-mono-axiom absolute -top-6 left-0 rounded-md px-1.5 py-0.5 text-[10px] font-bold text-slate-950 shadow"
            style={{ backgroundColor: accentHex }}
          >
            {Math.round(rect.width)} × {Math.round(rect.height)} px
          </span>
        </div>
      )}

      {/* Floating Vivaldi Action Bar */}
      <div
        className="fixed bottom-6 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-2xl border border-white/15 bg-[#111216]/95 p-2 shadow-2xl backdrop-blur-2xl"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          disabled={!rect || rect.width < 12 || rect.height < 12}
          onClick={() => rect && onCaptureRegion(selectionToRegion(rect))}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-40"
          style={{ backgroundColor: accentHex }}
        >
          <Camera size={13} />
          <span>Capture Area</span>
        </button>

        <button
          type="button"
          onClick={onCaptureFullScreen}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-white/[0.1] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-white/[0.18]"
        >
          <Monitor size={13} />
          <span>Full Screen</span>
        </button>

        <button
          type="button"
          onClick={onCancel}
          className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-rose-500/20 px-3 py-1.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/30"
        >
          <X size={13} />
          <span>Cancel</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}

export function formatRecTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const SERVICE_HEALTH_LABEL: Record<ServiceHealthState, string> = {
  running: 'Running',
  degraded: 'Degraded',
  offline: 'Offline',
};

const SERVICE_HEALTH_DOT: Record<ServiceHealthState, string> = {
  running: 'bg-emerald-400',
  degraded: 'bg-amber-400',
  offline: 'bg-rose-400',
};

export const RecordingStopIcon = Square;

function formatShortVersion(rawVersion: string): string {
  const clean = rawVersion.trim().replace(/^v/i, '');
  const parts = clean.split('.');
  if (parts.length >= 2) {
    return `v${parts[0]}.${parts[1]}`;
  }
  return clean ? `v${clean}` : 'v1.0';
}

function formatWikiHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^https?:\/\//i, '');
  }
}

interface WikiPopoverProps {
  open: boolean;
  anchorEl: HTMLButtonElement | null;
  accentHex: string;
  softTintRgba: string;
  glowRgba: string;
  wikiStatus: DkgWikiStatus | null;
  daemonOnline: boolean;
  onClose: () => void;
  onPromoteToWiki?: () => Promise<WikiPromoteResponse | null>;
  onUpdateWikiSettings?: (payload: {
    url?: string;
    token?: string;
    clearToken?: boolean;
  }) => Promise<DkgWikiStatus | null>;
}

function DkgWikiPopover({
  open,
  anchorEl,
  accentHex,
  softTintRgba,
  glowRgba,
  wikiStatus,
  daemonOnline,
  onClose,
  onPromoteToWiki,
  onUpdateWikiSettings,
}: WikiPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 140, left: 48 });
  const [promoting, setPromoting] = useState(false);
  const [promoteFeedback, setPromoteFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [wikiUrlInput, setWikiUrlInput] = useState(wikiStatus?.url ?? 'http://127.0.0.1:3929');
  const [wikiTokenInput, setWikiTokenInput] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);

  useEffect(() => {
    if (wikiStatus?.url) {
      setWikiUrlInput(wikiStatus.url);
    }
  }, [wikiStatus?.url]);

  useLayoutEffect(() => {
    if (!open || !anchorEl || typeof window === 'undefined') return;
    const rect = anchorEl.getBoundingClientRect();
    const width = 264;
    const height = configOpen ? 330 : 230;
    const left = Math.max(8, Math.min(rect.right + 8, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(rect.top - 72, window.innerHeight - height - 8));
    setCoords({ top, left });
  }, [open, anchorEl, configOpen]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || anchorEl?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, anchorEl, onClose]);

  if (typeof document === 'undefined') return null;

  const wikiUrl = wikiStatus?.url ?? 'http://127.0.0.1:3929';
  const repoUrl = wikiStatus?.repoUrl ?? 'https://github.com/OpenDKG/DKG-Wiki';
  const reachable = Boolean(wikiStatus?.reachable);

  const handlePromote = async () => {
    if (!onPromoteToWiki || promoting) return;
    setPromoting(true);
    setPromoteFeedback(null);
    try {
      const res = await onPromoteToWiki();
      if (!res) {
        setPromoteFeedback({ ok: false, text: 'Create a note or plan first to send to Wiki.' });
        return;
      }
      if (res.ok) {
        setPromoteFeedback({ ok: true, text: 'Sent latest note/plan to DKG-Wiki.' });
      } else if (res.needsToken) {
        setConfigOpen(true);
        setPromoteFeedback({
          ok: false,
          text: res.error || 'Bearer token required — add token below.',
        });
      } else {
        setPromoteFeedback({ ok: false, text: res.error || 'Could not reach DKG-Wiki.' });
      }
    } catch (err) {
      setPromoteFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to send to DKG-Wiki.',
      });
    } finally {
      setPromoting(false);
    }
  };

  const handleSaveConfig = async (clearToken = false) => {
    if (!onUpdateWikiSettings || savingConfig) return;
    setSavingConfig(true);
    setPromoteFeedback(null);
    try {
      await onUpdateWikiSettings({
        ...(wikiUrlInput.trim() ? { url: wikiUrlInput.trim() } : {}),
        ...(clearToken ? { clearToken: true } : wikiTokenInput.trim() ? { token: wikiTokenInput.trim() } : {}),
      });
      setWikiTokenInput('');
      setPromoteFeedback({ ok: true, text: 'DKG-Wiki settings saved.' });
    } catch (err) {
      setPromoteFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to save settings.',
      });
    } finally {
      setSavingConfig(false);
    }
  };

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          ref={popoverRef}
          role="dialog"
          aria-label="DKG-Wiki Advanced Mode"
          initial={{ opacity: 0, x: -6, scale: 0.96 }}
          animate={{ opacity: 1, x: 0, scale: 1 }}
          exit={{ opacity: 0, x: -6, scale: 0.96 }}
          transition={SPRING_COZY}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-[9999] w-[264px] rounded-2xl p-3 shadow-2xl backdrop-blur-2xl"
          style={{
            top: coords.top,
            left: coords.left,
            background: 'rgba(13, 15, 22, 0.97)',
            border: `1px solid ${accentHex}55`,
            boxShadow: `0 22px 48px -12px rgba(0,0,0,0.92), 0 0 24px -6px ${glowRgba}`,
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span
              className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.16em]"
              style={{ color: accentHex }}
            >
              DKG-Wiki · Advanced Mode
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close DKG-Wiki popover"
              className="cursor-pointer rounded-md p-0.5 text-slate-400 hover:bg-white/[0.08] hover:text-white"
            >
              <X size={11} />
            </button>
          </div>

          <div className="mt-2 flex items-center justify-between rounded-xl border border-white/[0.07] bg-[#090b10] px-2.5 py-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  'h-2 w-2 shrink-0 rounded-full',
                  reachable ? 'bg-emerald-400' : 'bg-amber-400/80',
                )}
              />
              <span className="truncate text-[11px] font-semibold text-white">
                {reachable ? 'Running' : 'Not Running'}
              </span>
            </div>
            <span className="font-mono-axiom truncate text-[10px] text-slate-400">
              {formatWikiHost(wikiUrl)}
            </span>
          </div>

          {!reachable && (
            <div className="mt-2 rounded-xl border border-white/[0.08] bg-white/[0.03] p-2">
              <p className="text-[10px] leading-relaxed text-slate-300">
                Fast mode here · Advanced team wiki in OpenDKG/DKG-Wiki
              </p>
              <button
                type="button"
                onClick={() => void openExternalUrl(repoUrl)}
                className="mt-1.5 inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.06] py-1.5 text-[11px] font-semibold text-white transition hover:bg-white/[0.12]"
              >
                <ExternalLink size={11} />
                <span>Open GitHub Repo</span>
              </button>
            </div>
          )}

          <div className="mt-2 space-y-1.5">
            <button
              type="button"
              onClick={() => void openExternalUrl(wikiUrl)}
              className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl py-1.5 text-[11px] font-bold text-slate-950 transition hover:brightness-110"
              style={{ backgroundColor: accentHex }}
            >
              <ExternalLink size={12} />
              <span>Open DKG-Wiki (Advanced Mode)</span>
            </button>

            <button
              type="button"
              disabled={!daemonOnline || promoting}
              onClick={() => void handlePromote()}
              className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.06] py-1.5 text-[11px] font-semibold text-slate-100 transition hover:bg-white/[0.12] disabled:cursor-not-allowed disabled:opacity-45"
              style={
                reachable
                  ? { borderColor: `${accentHex}45`, background: softTintRgba, color: '#f8fafc' }
                  : undefined
              }
            >
              <Send size={11} style={{ color: accentHex }} />
              <span>{promoting ? 'Sending…' : 'Send Latest Note/Plan to Wiki'}</span>
            </button>
          </div>

          {promoteFeedback && (
            <p
              className={cn(
                'mt-2 rounded-lg px-2 py-1 text-[10px] leading-snug',
                promoteFeedback.ok
                  ? 'border border-emerald-400/30 bg-emerald-500/12 text-emerald-200'
                  : 'border border-amber-400/35 bg-amber-500/12 text-amber-200',
              )}
            >
              {promoteFeedback.text}
            </p>
          )}

          <button
            type="button"
            onClick={() => setConfigOpen((v) => !v)}
            className="mt-2 inline-flex cursor-pointer items-center gap-1 text-[10px] font-semibold text-slate-400 hover:text-white"
          >
            {configOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            <span>Wiki URL &amp; Token</span>
          </button>

          {configOpen && (
            <div className="mt-1.5 space-y-1.5 rounded-xl border border-white/[0.08] bg-[#090b10] p-2">
              <input
                type="url"
                value={wikiUrlInput}
                onChange={(e) => setWikiUrlInput(e.target.value)}
                placeholder="http://127.0.0.1:3929"
                className="font-mono-axiom w-full rounded-lg border border-white/[0.08] bg-[#14161e] px-2 py-1 text-[10px] text-white focus:outline-none"
              />
              <input
                type="password"
                value={wikiTokenInput}
                onChange={(e) => setWikiTokenInput(e.target.value)}
                placeholder={
                  wikiStatus?.hasToken ? 'Token saved (enter to replace)' : 'Optional Bearer token'
                }
                className="font-mono-axiom w-full rounded-lg border border-white/[0.08] bg-[#14161e] px-2 py-1 text-[10px] text-white focus:outline-none"
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={savingConfig || !daemonOnline}
                  onClick={() => void handleSaveConfig(false)}
                  className="flex-1 cursor-pointer rounded-lg bg-white px-2 py-1 text-[10px] font-bold text-slate-950 hover:bg-slate-100 disabled:opacity-45"
                >
                  Save
                </button>
                {wikiStatus?.hasToken && (
                  <button
                    type="button"
                    disabled={savingConfig || !daemonOnline}
                    onClick={() => void handleSaveConfig(true)}
                    className="cursor-pointer rounded-lg bg-rose-500/20 px-2 py-1 text-[10px] font-semibold text-rose-200 hover:bg-rose-500/30"
                  >
                    Clear Token
                  </button>
                )}
              </div>
            </div>
          )}
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

interface CaptureSideRailProps {
  activeMode: WorkspaceMode;
  customization?: UiCustomization;
  capturePillMode: CapturePillMode;
  includeAudio: boolean;
  recordingDurationSec?: number;
  guardMode?: GuardMode | 'off';
  dkgConnected?: boolean;
  daemonOnline?: boolean;
  /** False when no DKG node identity/settings exist yet — first-run neutral badge (#116). */
  dkgConfigured?: boolean;
  blackboxHealthState?: ServiceHealthState;
  dkgHealthState?: ServiceHealthState;
  wikiStatus?: DkgWikiStatus | null;
  appVersion?: string;
  hasUpdateAvailable?: boolean;
  onToggleIncludeAudio: () => void;
  onCaptureFullScreen: () => void;
  onStartAreaSelection: () => void;
  onStartScreenRecording: () => void;
  onStopScreenRecording?: () => void;
  onToggleScreenshotPill: () => void;
  onOpenCapturesFolder: () => void;
  onOpenSettings?: () => void;
  onOpenSecuritySettings?: () => void;
  onOpenDkgSettings?: () => void;
  onOpenAbout?: () => void;
  onPromoteToWiki?: () => Promise<WikiPromoteResponse | null>;
  onUpdateWikiSettings?: (payload: {
    url?: string;
    token?: string;
    clearToken?: boolean;
  }) => Promise<DkgWikiStatus | null>;
  onPopoverOpenChange?: (open: boolean) => void;
}

export function CaptureSideRail({
  activeMode,
  customization,
  capturePillMode,
  includeAudio,
  recordingDurationSec = 0,
  guardMode = 'strict',
  dkgConnected = false,
  daemonOnline = false,
  dkgConfigured,
  blackboxHealthState,
  dkgHealthState,
  wikiStatus = null,
  appVersion = '1.2.0',
  hasUpdateAvailable = false,
  onToggleIncludeAudio,
  onCaptureFullScreen,
  onStartAreaSelection,
  onStartScreenRecording,
  onStopScreenRecording,
  onToggleScreenshotPill,
  onOpenCapturesFolder,
  onOpenSettings,
  onOpenSecuritySettings,
  onOpenDkgSettings,
  onOpenAbout,
  onPromoteToWiki,
  onUpdateWikiSettings,
  onPopoverOpenChange,
}: CaptureSideRailProps) {
  const theme = useResolvedModeTheme(activeMode, customization);
  const isRecording = capturePillMode === 'recording';
  const isScreenshotPill = capturePillMode === 'screenshot';

  const [calcOpen, setCalcOpen] = useState(false);
  const [wikiOpen, setWikiOpen] = useState(false);
  const calcBtnRef = useRef<HTMLButtonElement | null>(null);
  const wikiBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    onPopoverOpenChange?.(calcOpen || wikiOpen);
  }, [calcOpen, wikiOpen, onPopoverOpenChange]);

  const guardActive = String(guardMode) !== 'off';
  // #116: first run — daemon is reachable but no DKG node has been configured yet.
  // Show a calm neutral badge instead of Degraded/Offline so nothing looks broken.
  const localStandby = daemonOnline && !dkgConnected && dkgConfigured === false;
  const dkgStatusLabel = dkgConnected
    ? 'Connected'
    : localStandby
      ? 'Local mode'
      : daemonOnline
        ? 'Daemon Online (Queued)'
        : 'Offline';
  const shortVersion = formatShortVersion(appVersion);

  const blackboxHealth: ServiceHealthState =
    blackboxHealthState ?? (guardActive ? 'running' : 'degraded');
  const dkgHealth: ServiceHealthState =
    dkgHealthState ?? (dkgConnected ? 'running' : daemonOnline ? 'degraded' : 'offline');
  const blackboxStateLabel = SERVICE_HEALTH_LABEL[blackboxHealth];
  const dkgStateLabel = localStandby ? 'Standby' : SERVICE_HEALTH_LABEL[dkgHealth];
  const blackboxDotClass = SERVICE_HEALTH_DOT[blackboxHealth] ?? 'bg-slate-500';
  const dkgDotClass = localStandby
    ? 'bg-slate-400'
    : SERVICE_HEALTH_DOT[dkgHealth] ?? 'bg-slate-500';

  return (
    <aside
      aria-label="Capture tools rail"
      className="select-none-chrome relative z-10 flex w-[38px] shrink-0 flex-col items-center justify-between border-r border-white/[0.07] bg-[#0c0d11]/90 py-2.5 backdrop-blur-xl"
    >
      <div className="flex flex-col items-center gap-1.5">
        <span
          className="font-mono-axiom mb-0.5 text-[7px] font-bold uppercase tracking-[0.14em] text-slate-500"
          title="Capture Tools"
        >
          CAP
        </span>

        <button
          type="button"
          onClick={onCaptureFullScreen}
          aria-label="Capture full screen PNG"
          title="Capture Full Screen (PNG)"
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.04] text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
        >
          <Monitor size={13} style={{ color: theme.accentHex }} />
        </button>

        <button
          type="button"
          onClick={onStartAreaSelection}
          aria-label="Select area screenshot"
          title="Select Area (Mouse Drag)"
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.04] text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
        >
          <Crop size={13} style={{ color: theme.accentHex }} />
        </button>

        <div className="my-0.5 h-px w-4 bg-white/[0.08]" />

        <button
          type="button"
          onClick={isRecording ? onStopScreenRecording : onStartScreenRecording}
          aria-label={isRecording ? 'Stop screen recording' : 'Record screen video'}
          title={isRecording ? 'Stop Recording & Save WebM' : 'Record Screen Video (WebM)'}
          className={cn(
            'flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border transition',
            isRecording
              ? 'animate-pulse border-rose-400/70 bg-rose-500/25 text-rose-200 hover:bg-rose-500/35'
              : 'border-white/[0.06] bg-white/[0.04] text-rose-300 hover:bg-rose-500/15 hover:text-rose-200',
          )}
        >
          {isRecording ? <Square size={12} className="fill-current" /> : <Video size={13} />}
        </button>

        {isRecording && (
          <span
            aria-label="Recording duration"
            className="font-mono-axiom truncate rounded-md border border-rose-400/45 bg-rose-500/20 px-1 py-0.5 text-[8px] font-bold tracking-tight text-rose-200 tabular-nums"
          >
            {formatRecTime(recordingDurationSec)}
          </span>
        )}

        <button
          type="button"
          onClick={onToggleIncludeAudio}
          aria-label={includeAudio ? 'Disable audio in video recording' : 'Enable audio in video recording'}
          title={`Include Audio in Video: ${includeAudio ? 'ON' : 'OFF'}`}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.04] transition hover:bg-white/[0.12]"
          style={
            includeAudio
              ? {
                  borderColor: `${theme.accentHex}55`,
                  background: theme.softTintRgba,
                  color: theme.accentHex,
                }
              : { color: '#94a3b8' }
          }
        >
          {includeAudio ? <Volume2 size={13} /> : <VolumeX size={13} />}
        </button>

        <div className="my-0.5 h-px w-4 bg-white/[0.08]" />

        <button
          type="button"
          onClick={onToggleScreenshotPill}
          aria-label="Toggle screenshot pill mode"
          title="Screenshot Pill Mode"
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.04] text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
          style={
            isScreenshotPill
              ? {
                  borderColor: `${theme.accentHex}66`,
                  background: theme.softTintRgba,
                  color: theme.accentHex,
                }
              : undefined
          }
        >
          <PictureInPicture2 size={13} />
        </button>

        <button
          type="button"
          onClick={onOpenCapturesFolder}
          aria-label="Open captures folder"
          title="Open Captures Folder"
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.04] text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
        >
          <FolderOpen size={13} style={{ color: theme.accentHex }} />
        </button>

        <div className="my-0.5 h-px w-4 bg-white/[0.08]" />

        {/* Mini Calculator Utility */}
        <button
          ref={calcBtnRef}
          type="button"
          onClick={() => {
            setWikiOpen(false);
            setCalcOpen((o) => !o);
          }}
          aria-label="Open mini calculator"
          title="Mini Calculator"
          aria-expanded={calcOpen}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.04] text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
          style={
            calcOpen
              ? {
                  borderColor: `${theme.accentHex}66`,
                  background: theme.softTintRgba,
                  color: theme.accentHex,
                }
              : undefined
          }
        >
          <Calculator size={13} />
        </button>

        {/* DKG-Wiki Advanced Mode Trigger */}
        <button
          ref={wikiBtnRef}
          type="button"
          onClick={() => {
            setCalcOpen(false);
            setWikiOpen((o) => !o);
          }}
          aria-label="DKG-Wiki Advanced Mode"
          title="DKG-Wiki (Advanced Mode)"
          aria-expanded={wikiOpen}
          className="relative flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.04] text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
          style={
            wikiOpen
              ? {
                  borderColor: `${theme.accentHex}66`,
                  background: theme.softTintRgba,
                  color: theme.accentHex,
                }
              : undefined
          }
        >
          <BookOpen size={13} />
          {wikiStatus?.reachable && (
            <span
              aria-hidden="true"
              className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_#34d399]"
            />
          )}
        </button>
      </div>

      {/* Bottom-left minimalist Blackbox / DKG / version strip */}
      <div className="flex w-full flex-col items-center gap-1 px-1 pt-2">
        <button
          type="button"
          onClick={onOpenSecuritySettings ?? onOpenSettings}
          title={`Blackbox Security Guard (${guardMode}, ${blackboxStateLabel}) — open Security settings`}
          aria-label={`Blackbox Security Guard: ${guardMode}, ${blackboxStateLabel} — open Security settings`}
          className="font-mono-axiom flex w-full cursor-pointer items-center justify-center gap-1 rounded-md py-0.5 text-[7px] font-bold tracking-tight text-slate-400 transition hover:bg-white/[0.08] hover:text-white"
        >
          <span
            aria-hidden="true"
            className={cn('h-1.5 w-1.5 shrink-0 rounded-full', blackboxDotClass)}
          />
          <span>BB</span>
        </button>

        <button
          type="button"
          onClick={onOpenDkgSettings ?? onOpenSettings}
          title={`DKG Sync Node (${dkgStatusLabel}, ${dkgStateLabel}) — open Connections settings`}
          aria-label={`DKG Sync Node: ${dkgStatusLabel}, ${dkgStateLabel} — open Connections settings`}
          className="font-mono-axiom flex w-full cursor-pointer items-center justify-center gap-1 rounded-md py-0.5 text-[7px] font-bold tracking-tight text-slate-400 transition hover:bg-white/[0.08] hover:text-white"
        >
          <span
            aria-hidden="true"
            className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dkgDotClass)}
          />
          <span>DKG</span>
        </button>

        <button
          type="button"
          onClick={onOpenAbout}
          title={hasUpdateAvailable ? `DKG-Mini ${shortVersion} · Update available` : `About DKG-Mini (${shortVersion})`}
          aria-label="Open About and Updates modal"
          className="font-mono-axiom relative flex w-full cursor-pointer items-center justify-center rounded-md py-0.5 text-[8px] font-semibold tracking-tight text-slate-400 transition hover:bg-white/[0.08] hover:text-white"
        >
          <span>{shortVersion}</span>
          {hasUpdateAvailable && (
            <span
              aria-hidden="true"
              className="absolute top-0.5 right-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400 shadow-[0_0_6px_#34d399]"
            />
          )}
        </button>
      </div>

      <MiniCalculator
        open={calcOpen}
        anchorEl={calcBtnRef.current}
        accentHex={theme.accentHex}
        softTintRgba={theme.softTintRgba}
        glowRgba={theme.glowRgba}
        onClose={() => setCalcOpen(false)}
      />

      <DkgWikiPopover
        open={wikiOpen}
        anchorEl={wikiBtnRef.current}
        accentHex={theme.accentHex}
        softTintRgba={theme.softTintRgba}
        glowRgba={theme.glowRgba}
        wikiStatus={wikiStatus}
        daemonOnline={daemonOnline}
        onClose={() => setWikiOpen(false)}
        onPromoteToWiki={onPromoteToWiki}
        onUpdateWikiSettings={onUpdateWikiSettings}
      />
    </aside>
  );
}
