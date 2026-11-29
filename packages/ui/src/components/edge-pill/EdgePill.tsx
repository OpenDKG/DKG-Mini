// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type PointerEvent } from 'react';
import { motion } from 'motion/react';
import { Camera, Crop, Monitor, Pause, Play, Square, X } from 'lucide-react';
import type { BotMood, UiCustomization, WorkspaceMode } from '@dkg-mini/shared';
import { isTauriRuntime, setTauriPillSize, snapTauriAfterDrag, startTauriWindowDrag, type DockSide } from '../../lib/tauri';
import { getIconShapeStyle, resolveModeTheme, SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';
import { formatRecTime, type CapturePillMode } from '../capture/CaptureControls';
import { PocketBot } from '../mascot/PocketBot';

interface EdgePillProps {
  mood: BotMood;
  mode: WorkspaceMode;
  displayMode: 'pill' | 'micro';
  dockSide: DockSide;
  unreadCount: number;
  dkgConnected: boolean;
  hasRunningHandoff: boolean;
  customization: UiCustomization;
  capturePillMode?: CapturePillMode;
  recordingDurationSec?: number;
  recordingPaused?: boolean;
  onCaptureFull?: () => void;
  onCaptureArea?: () => void;
  onTogglePauseRecording?: () => void;
  onStopRecording?: () => void;
  onExitCapturePill?: () => void;
  onExpand: (viaHover?: boolean) => void;
  onDragExpand: (files?: File[]) => void;
  onPreviewDragDelta?: (dx: number, dy: number) => void;
  onDockSideSnapped?: (side: DockSide) => void;
  onContextMenu?: (e: MouseEvent) => void;
}

export function EdgePill({
  mood,
  mode,
  displayMode,
  dockSide,
  unreadCount,
  dkgConnected,
  hasRunningHandoff,
  customization,
  capturePillMode = 'idle',
  recordingDurationSec = 0,
  recordingPaused = false,
  onCaptureFull,
  onCaptureArea,
  onTogglePauseRecording,
  onStopRecording,
  onExitCapturePill,
  onExpand,
  onDragExpand,
  onPreviewDragDelta,
  onDockSideSnapped,
  onContextMenu,
}: EdgePillProps) {
  const [hovered, setHovered] = useState(false);
  const [draggingPointer, setDraggingPointer] = useState(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerStateRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    didDrag: boolean;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    didDrag: false,
  });
  const prevCaptureModeRef = useRef<CapturePillMode>(capturePillMode);
  const suppressHoverUntilRef = useRef<number>(0);

  const modeTheme = resolveModeTheme(mode, customization);
  const effectiveMood: BotMood = hovered && mood === 'idle' ? 'peeking' : mood;
  const isRight = dockSide === 'right';
  const isMicro = displayMode === 'micro';

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (isMicro) return;
    if (capturePillMode !== 'idle') {
      void setTauriPillSize(148, 168);
    } else {
      void setTauriPillSize(76, 128);
    }
  }, [capturePillMode, isMicro]);

  useEffect(() => {
    const prev = prevCaptureModeRef.current;
    if ((prev === 'screenshot' || prev === 'recording') && capturePillMode === 'idle') {
      suppressHoverUntilRef.current = Date.now() + 450;
    }
    prevCaptureModeRef.current = capturePillMode;
  }, [capturePillMode]);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const handleMouseEnter = () => {
    setHovered(true);
    if (Date.now() < suppressHoverUntilRef.current) {
      return;
    }
    if (customization.hoverExpandEnabled && !draggingPointer && capturePillMode === 'idle') {
      clearHoverTimer();
      const delay = customization.hoverExpandDelayMs ?? 150;
      hoverTimerRef.current = setTimeout(() => {
        onExpand(true);
      }, delay);
    }
  };

  const handleMouseLeave = () => {
    setHovered(false);
    clearHoverTimer();
  };

  const handlePointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    pointerStateRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      didDrag: false,
    };
  };

  const handlePointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const st = pointerStateRef.current;
    if (!st.active) return;

    const totalDist = Math.hypot(e.clientX - st.startX, e.clientY - st.startY);
    if (!st.didDrag && totalDist > 5) {
      st.didDrag = true;
      setDraggingPointer(true);
      clearHoverTimer();
      if (isTauriRuntime()) {
        st.active = false;
        setDraggingPointer(false);
        void startTauriWindowDrag().then(async () => {
          const anchor = await snapTauriAfterDrag();
          if (anchor) {
            onDockSideSnapped?.(anchor.dockSide);
          }
        });
        return;
      }
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure
      }
    }

    if (st.didDrag && !isTauriRuntime()) {
      const dx = e.clientX - st.lastX;
      const dy = e.clientY - st.lastY;
      st.lastX = e.clientX;
      st.lastY = e.clientY;
      onPreviewDragDelta?.(dx, dy);
    }
  };

  const handlePointerUp = (e: PointerEvent<HTMLButtonElement>) => {
    const st = pointerStateRef.current;
    const wasDrag = st.didDrag;
    st.active = false;
    st.didDrag = false;
    setDraggingPointer(false);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }
    if (!wasDrag) {
      clearHoverTimer();
      onExpand(false);
    } else if (!isTauriRuntime() && typeof window !== 'undefined') {
      const midX = window.innerWidth / 2;
      const nextSide: DockSide = e.clientX < midX ? 'left' : 'right';
      onDockSideSnapped?.(nextSide);
    }
  };

  const handleDragEnterOrOver = (e: DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    clearHoverTimer();
    onDragExpand();
  };

  const handleDrop = (e: DragEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    clearHoverTimer();
    const files = Array.from(e.dataTransfer?.files ?? []).slice(0, 5);
    onDragExpand(files);
  };

  if (isMicro) {
    const shapeStyle = getIconShapeStyle(customization.iconShape);
    return (
      <motion.button
        type="button"
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onDragEnter={handleDragEnterOrOver}
        onDragOver={handleDragEnterOrOver}
        onDrop={handleDrop}
        onContextMenu={onContextMenu}
        title="Pocket Bot Micro-Dot · Hover/Click to expand · Right-click to restore Pill"
        aria-label="Pocket Bot Micro-Dot"
        initial={{ opacity: 0, scale: 0.72 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.72 }}
        whileHover={{ scale: 1.09 }}
        whileTap={{ scale: 0.94 }}
        transition={SPRING_COZY}
        className="select-none-chrome group relative flex h-[38px] w-[38px] cursor-pointer items-center justify-center overflow-visible cozy-morph focus:outline-none"
        style={{
          ...shapeStyle,
          background: `radial-gradient(circle at 32% 28%, ${modeTheme.accentHex}30, #111216 74%)`,
          border: `1.5px solid ${modeTheme.accentHex}b5`,
          boxShadow: `0 8px 22px -4px rgba(0,0,0,0.75), 0 0 18px ${modeTheme.glowRgba}, inset 0 1px 0 rgba(255,255,255,0.12)`,
        }}
      >
        {hasRunningHandoff && (
          <svg
            aria-hidden="true"
            viewBox="0 0 42 42"
            className="pointer-events-none absolute -inset-1 h-[46px] w-[46px] -rotate-90"
          >
            <circle
              cx="21"
              cy="21"
              r="19"
              fill="none"
              stroke={modeTheme.accentHex}
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray="119"
              className="pb-run-ring"
              style={{ transformOrigin: '21px 21px' }}
            />
          </svg>
        )}

        <div
          className={cn(
            'relative flex h-[22px] w-[24px] items-center justify-center gap-1 rounded-[9px] cozy-morph',
            dkgConnected ? 'dkg-breathe' : '',
          )}
          style={{
            background: '#090b10',
            border: `1px solid ${modeTheme.accentHex}70`,
            boxShadow: `0 0 12px ${modeTheme.glowRgba}`,
          }}
        >
          <span
            className="h-2 w-1.5 rounded-full transition-transform group-hover:scale-y-110"
            style={{
              backgroundColor: modeTheme.accentHex,
              boxShadow: `0 0 8px ${modeTheme.accentHex}`,
            }}
          />
          <span
            className="h-2 w-1.5 rounded-full transition-transform group-hover:scale-y-110"
            style={{
              backgroundColor: modeTheme.accentHex,
              boxShadow: `0 0 8px ${modeTheme.accentHex}`,
            }}
          />
        </div>

        {unreadCount > 0 && (
          <span
            className="font-mono-axiom absolute -top-1.5 -right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-bold text-slate-950"
            style={{
              background: modeTheme.accentHex,
              boxShadow: `0 0 8px ${modeTheme.glowRgba}`,
            }}
          >
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </motion.button>
    );
  }

  if (capturePillMode === 'recording') {
    return (
      <motion.div
        key="capture-pill-recording"
        onContextMenu={onContextMenu}
        onPointerDown={(e) => {
          if (e.button === 0 && !(e.target as HTMLElement).closest('button') && isTauriRuntime()) {
            void startTauriWindowDrag().then(async () => {
              const anchor = await snapTauriAfterDrag();
              if (anchor) {
                onDockSideSnapped?.(anchor.dockSide);
              }
            });
          }
        }}
        initial={{ opacity: 0, x: isRight ? 18 : -18, scale: 0.92 }}
        animate={{ opacity: 1, x: 0, scale: 1 }}
        exit={{ opacity: 0, x: isRight ? 18 : -18, scale: 0.92 }}
        transition={SPRING_COZY}
        className={cn(
          'select-none-chrome relative flex h-[144px] w-[132px] cursor-grab flex-col items-center justify-between p-2.5 text-slate-100 active:cursor-grabbing',
          isRight ? 'rounded-l-[22px] rounded-r-[12px]' : 'rounded-r-[22px] rounded-l-[12px]',
        )}
        style={{
          background: 'linear-gradient(165deg, #1a1218, #111216)',
          border: '1.5px solid rgba(251, 113, 133, 0.78)',
          boxShadow: '0 14px 32px -6px rgba(0,0,0,0.8), 0 0 22px -4px rgba(251,113,133,0.4)',
        }}
      >
        <div className="flex w-full items-center justify-between gap-1">
          <span className="flex items-center gap-1.5">
            <span className={cn('h-2 w-2 rounded-full bg-rose-500', !recordingPaused && 'animate-pulse dkg-live')} />
            <span className="font-mono-axiom text-[10px] font-bold text-rose-200">
              {recordingPaused ? 'PAUSED' : 'REC'}
            </span>
          </span>
          <button
            type="button"
            title="Expand Panel"
            onClick={() => onExpand(false)}
            className="font-mono-axiom cursor-pointer rounded px-1 text-[9px] text-slate-400 hover:bg-white/10 hover:text-white"
          >
            Open
          </button>
        </div>

        <div className="font-mono-axiom text-base font-extrabold tracking-wider text-white">
          {formatRecTime(recordingDurationSec)}
        </div>

        <div className="flex w-full items-center gap-1">
          <button
            type="button"
            title={recordingPaused ? 'Resume recording' : 'Pause recording'}
            onClick={(e) => {
              e.stopPropagation();
              onTogglePauseRecording?.();
            }}
            className="flex flex-1 cursor-pointer items-center justify-center rounded-lg bg-white/10 py-1.5 text-slate-200 transition hover:bg-white/20"
          >
            {recordingPaused ? <Play size={12} /> : <Pause size={12} />}
          </button>
          <button
            type="button"
            title="Stop recording and save WebM"
            onClick={(e) => {
              e.stopPropagation();
              onStopRecording?.();
            }}
            className="flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-lg bg-rose-500 py-1.5 text-[10px] font-bold text-slate-950 transition hover:bg-rose-400"
          >
            <Square size={11} className="fill-current" />
            <span>Stop</span>
          </button>
        </div>
      </motion.div>
    );
  }

  if (capturePillMode === 'screenshot') {
    return (
      <motion.div
        key="capture-pill-screenshot"
        onContextMenu={onContextMenu}
        initial={{ opacity: 0, x: isRight ? 18 : -18, scale: 0.92 }}
        animate={{ opacity: 1, x: 0, scale: 1 }}
        exit={{ opacity: 0, x: isRight ? 18 : -18, scale: 0.92 }}
        transition={SPRING_COZY}
        className={cn(
          'select-none-chrome relative flex h-[138px] w-[112px] flex-col items-center justify-between p-2 text-slate-100',
          isRight ? 'rounded-l-[22px] rounded-r-[12px]' : 'rounded-r-[22px] rounded-l-[12px]',
        )}
        style={{
          background: `linear-gradient(165deg, #17181f, #111216), ${modeTheme.softTintRgba}`,
          border: `1.5px solid ${modeTheme.accentHex}90`,
          boxShadow: `0 14px 32px -6px rgba(0,0,0,0.8), 0 0 22px -4px ${modeTheme.glowRgba}`,
        }}
      >
        <div className="flex w-full items-center justify-between">
          <span
            className="font-mono-axiom flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider"
            style={{ color: modeTheme.accentHex }}
          >
            <Camera size={10} />
            <span>Snap</span>
          </span>
          <button
            type="button"
            title="Exit Screenshot Pill"
            aria-label="Exit Screenshot Pill"
            onClick={(e) => {
              e.stopPropagation();
              onExitCapturePill?.();
            }}
            className="cursor-pointer rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X size={11} />
          </button>
        </div>

        <div className="flex w-full flex-col gap-1">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onCaptureFull?.();
            }}
            className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-white/10 py-1.5 text-[11px] font-semibold text-white transition hover:bg-white/20"
          >
            <Monitor size={11} style={{ color: modeTheme.accentHex }} />
            <span>Full</span>
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onCaptureArea?.();
            }}
            className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl py-1.5 text-[11px] font-bold text-slate-950 transition hover:opacity-95"
            style={{ backgroundColor: modeTheme.accentHex }}
          >
            <Crop size={11} />
            <span>Area</span>
          </button>
        </div>

        <button
          type="button"
          onClick={() => onExpand(false)}
          className="font-mono-axiom w-full cursor-pointer rounded-lg py-0.5 text-center text-[9px] font-semibold text-slate-400 hover:bg-white/5 hover:text-white"
        >
          Expand Panel
        </button>
      </motion.div>
    );
  }

  return (
    <motion.button
      type="button"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onDragEnter={handleDragEnterOrOver}
      onDragOver={handleDragEnterOrOver}
      onDrop={handleDrop}
      onContextMenu={onContextMenu}
      title="Open Pocket Bot (Alt+Space) · Drag to move · Drop files to stage"
      aria-label="Open Pocket Bot sidecar"
      initial={{ opacity: 0, x: isRight ? 18 : -18, scale: 0.92 }}
      animate={{ opacity: 1, x: 0, scale: 1 }}
      exit={{ opacity: 0, x: isRight ? 18 : -18, scale: 0.92 }}
      whileHover={{ scale: 1.04, x: isRight ? -3 : 3 }}
      whileTap={{ scale: 0.96 }}
      transition={SPRING_COZY}
      className={cn(
        'select-none-chrome group relative flex h-[108px] w-[48px] cursor-pointer flex-col items-center justify-between overflow-visible py-2.5 text-slate-100 cozy-morph focus:outline-none',
        isRight ? 'rounded-l-[22px] rounded-r-[12px]' : 'rounded-r-[22px] rounded-l-[12px]',
      )}
      style={{
        background: `linear-gradient(165deg, #17181f, #111216), ${modeTheme.softTintRgba}`,
        border: `1px solid ${modeTheme.accentHex}75`,
        boxShadow: `0 14px 30px -6px rgba(0,0,0,0.75), 0 0 22px -4px ${modeTheme.glowRgba}, inset 0 1px 0 rgba(255,255,255,0.07)`,
      }}
    >
      {hasRunningHandoff && (
        <svg
          aria-hidden="true"
          viewBox="0 0 56 116"
          className="pointer-events-none absolute -inset-1 h-[116px] w-[56px]"
        >
          <rect
            x="2"
            y="2"
            width="52"
            height="112"
            rx="20"
            fill="none"
            stroke={modeTheme.accentHex}
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeDasharray="64 230"
            className="pb-run-outline"
          />
        </svg>
      )}

      <span
        aria-hidden="true"
        className={cn(
          'absolute top-3 bottom-3 w-[3px] rounded-full cozy-morph',
          isRight ? 'right-[3px]' : 'left-[3px]',
        )}
        style={{
          background: `linear-gradient(180deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
          boxShadow: `0 0 10px ${modeTheme.accentHex}`,
        }}
      />

      {unreadCount > 0 && (
        <motion.span
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={SPRING_COZY}
          className={cn(
            'font-mono-axiom absolute -top-1.5 z-20 flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[10px] font-bold text-slate-950 shadow-md',
            isRight ? '-left-1.5' : '-right-1.5',
          )}
          style={{
            background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
            boxShadow: `0 0 12px ${modeTheme.glowRgba}`,
          }}
        >
          {unreadCount > 9 ? '9+' : unreadCount}
        </motion.span>
      )}

      <div className="flex items-center gap-1">
        <span
          className={cn(
            'h-1.5 w-1.5 rounded-full transition-colors',
            dkgConnected ? 'animate-pulse' : '',
          )}
          style={{
            backgroundColor: dkgConnected ? '#34d399' : '#fbbf24',
            boxShadow: dkgConnected ? '0 0 6px #34d399' : '0 0 6px #fbbf24',
          }}
        />
      </div>

      <div className="relative flex items-center justify-center">
        <PocketBot
          mood={effectiveMood}
          mode={mode}
          size="sm"
          dockSide={dockSide}
          focusDnd={customization.focusDndMode}
          accentHex={modeTheme.accentHex}
          secondaryHex={modeTheme.secondaryHex}
          glowRgba={modeTheme.glowRgba}
        />
      </div>

      <span
        className="font-mono-axiom text-[8px] font-semibold uppercase tracking-[0.14em] opacity-85"
        style={{ color: modeTheme.accentHex }}
      >
        {modeTheme.shortLabel}
      </span>
    </motion.button>
  );
}
