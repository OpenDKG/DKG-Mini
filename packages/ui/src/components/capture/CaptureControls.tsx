import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  Camera,
  Check,
  Crop,
  FolderOpen,
  Monitor,
  Pin,
  Square,
  Video,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { MODE_THEMES, type WorkspaceMode } from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';

export type CapturePillMode = 'idle' | 'screenshot' | 'recording';

interface CaptureMenuPopoverProps {
  open: boolean;
  anchorEl: HTMLButtonElement | null;
  activeMode: WorkspaceMode;
  capturePillMode: CapturePillMode;
  includeAudio: boolean;
  onToggleIncludeAudio: () => void;
  onClose: () => void;
  onCaptureFullScreen: () => void;
  onStartAreaSelection: () => void;
  onStartScreenRecording: () => void;
  onToggleScreenshotPill: () => void;
  onOpenCapturesFolder: () => void;
}

export function CaptureMenuPopover({
  open,
  anchorEl,
  activeMode,
  capturePillMode,
  includeAudio,
  onToggleIncludeAudio,
  onClose,
  onCaptureFullScreen,
  onStartAreaSelection,
  onStartScreenRecording,
  onToggleScreenshotPill,
  onOpenCapturesFolder,
}: CaptureMenuPopoverProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top: number; right: number }>({ top: 56, right: 16 });
  const theme = MODE_THEMES[activeMode];

  useLayoutEffect(() => {
    if (!open || !anchorEl || typeof window === 'undefined') return;
    const rect = anchorEl.getBoundingClientRect();
    setCoords({
      top: Math.min(rect.bottom + 8, window.innerHeight - 280),
      right: Math.max(8, window.innerWidth - rect.right),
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
            onClick={() => {
              onClose();
              onStartScreenRecording();
            }}
            className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-2 text-left text-xs font-semibold text-rose-200 transition hover:bg-rose-500/15 hover:text-white"
          >
            <span className="flex items-center gap-2">
              <Video size={13} className="text-rose-400" />
              <span>Record Screen Video</span>
            </span>
            <span className="font-mono-axiom text-[9px] text-rose-300">WebM</span>
          </button>

          <button
            type="button"
            onClick={onToggleIncludeAudio}
            className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-[11px] font-medium text-slate-300 transition hover:bg-white/[0.06] hover:text-white"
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
              <Pin size={12} style={{ color: theme.accentHex }} />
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
  onCaptureRegion: (region: { x: number; y: number; width: number; height: number }) => void;
  onCaptureFullScreen: () => void;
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
        onCaptureRegion(rect);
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
          onClick={() => rect && onCaptureRegion(rect)}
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
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const RecordingStopIcon = Square;

interface CaptureSideRailProps {
  activeMode: WorkspaceMode;
  capturePillMode: CapturePillMode;
  includeAudio: boolean;
  recordingDurationSec?: number;
  onToggleIncludeAudio: () => void;
  onCaptureFullScreen: () => void;
  onStartAreaSelection: () => void;
  onStartScreenRecording: () => void;
  onStopScreenRecording?: () => void;
  onToggleScreenshotPill: () => void;
  onOpenCapturesFolder: () => void;
}

export function CaptureSideRail({
  activeMode,
  capturePillMode,
  includeAudio,
  recordingDurationSec = 0,
  onToggleIncludeAudio,
  onCaptureFullScreen,
  onStartAreaSelection,
  onStartScreenRecording,
  onStopScreenRecording,
  onToggleScreenshotPill,
  onOpenCapturesFolder,
}: CaptureSideRailProps) {
  const theme = MODE_THEMES[activeMode];
  const isRecording = capturePillMode === 'recording';
  const isScreenshotPill = capturePillMode === 'screenshot';

  return (
    <aside
      aria-label="Capture tools rail"
      className="select-none-chrome relative z-10 flex w-[38px] shrink-0 flex-col items-center justify-between border-r border-white/[0.07] bg-[#0c0d11]/90 py-3 backdrop-blur-xl"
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
            className="font-mono-axiom rounded-md border border-rose-400/45 bg-rose-500/20 px-1 py-0.5 text-[8px] font-bold tracking-tight text-rose-200"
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
          <Pin size={13} />
        </button>
      </div>

      <button
        type="button"
        onClick={onOpenCapturesFolder}
        aria-label="Open captures folder"
        title="Open Captures Folder"
        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.04] text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
      >
        <FolderOpen size={13} style={{ color: theme.accentHex }} />
      </button>
    </aside>
  );
}
