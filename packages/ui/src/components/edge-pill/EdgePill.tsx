import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type PointerEvent } from 'react';
import { motion } from 'motion/react';
import type { BotMood, UiCustomization, WorkspaceMode } from '@dkg-mini/shared';
import { isTauriRuntime, startTauriWindowDrag, type DockSide } from '../../lib/tauri';
import { getIconShapeStyle, resolveModeTheme, SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';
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
  onExpand: () => void;
  onDragExpand: (files?: File[]) => void;
  onPreviewDragDelta?: (dx: number, dy: number) => void;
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
  onExpand,
  onDragExpand,
  onPreviewDragDelta,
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

  const modeTheme = resolveModeTheme(mode, customization);
  const effectiveMood: BotMood = hovered && mood === 'idle' ? 'peeking' : mood;
  const isRight = dockSide === 'right';
  const isMicro = displayMode === 'micro';

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const handleMouseEnter = () => {
    setHovered(true);
    if (customization.hoverExpandEnabled && !draggingPointer) {
      clearHoverTimer();
      const delay = customization.hoverExpandDelayMs ?? 150;
      hoverTimerRef.current = setTimeout(() => {
        onExpand();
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
        void startTauriWindowDrag();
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
      onExpand();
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
        className="group relative flex h-[38px] w-[38px] cursor-pointer items-center justify-center overflow-visible backdrop-blur-2xl cozy-morph focus:outline-none"
        style={{
          ...shapeStyle,
          background: `radial-gradient(circle at 32% 28%, ${modeTheme.accentHex}30, #111216 74%)`,
          border: `1.5px solid ${modeTheme.accentHex}b5`,
          boxShadow: `0 8px 22px -4px rgba(0,0,0,0.75), 0 0 18px ${modeTheme.glowRgba}, inset 0 1px 0 rgba(255,255,255,0.12)`,
        }}
      >
        {/* Live Progress Ring SVG */}
        {hasRunningHandoff && (
          <svg
            aria-hidden="true"
            viewBox="0 0 42 42"
            className="pointer-events-none absolute -inset-1 h-[46px] w-[46px] -rotate-90"
          >
            <motion.circle
              cx="21"
              cy="21"
              r="19"
              fill="none"
              stroke={modeTheme.accentHex}
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray="119"
              animate={{ strokeDashoffset: [119, 26, 119], rotate: [0, 360] }}
              transition={{ duration: 2.2, repeat: Infinity, ease: 'linear' }}
              style={{ transformOrigin: '21px 21px' }}
            />
          </svg>
        )}

        {/* Glowing visor core with expressive mini PocketBot eyes */}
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
        'group relative flex h-[108px] w-[48px] cursor-pointer flex-col items-center justify-between overflow-visible py-2.5 text-slate-100 backdrop-blur-2xl cozy-morph focus:outline-none',
        isRight ? 'rounded-l-[22px] rounded-r-[12px]' : 'rounded-r-[22px] rounded-l-[12px]',
      )}
      style={{
        background: `linear-gradient(165deg, #17181f, #111216), ${modeTheme.softTintRgba}`,
        border: `1px solid ${modeTheme.accentHex}75`,
        boxShadow: `0 14px 30px -6px rgba(0,0,0,0.75), 0 0 22px -4px ${modeTheme.glowRgba}, inset 0 1px 0 rgba(255,255,255,0.07)`,
      }}
    >
      {/* Live Progress Ring SVG around Pill while any handoff has status === 'running' */}
      {hasRunningHandoff && (
        <svg
          aria-hidden="true"
          viewBox="0 0 56 116"
          className="pointer-events-none absolute -inset-1 h-[116px] w-[56px]"
        >
          <motion.rect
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
            animate={{ strokeDashoffset: [0, -294] }}
            transition={{ duration: 1.8, repeat: Infinity, ease: 'linear' }}
          />
        </svg>
      )}

      {/* Active mode neon edge glow strip */}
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

      {/* Unread / Inbox badge */}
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

      {/* Top DKG status dot */}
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

      {/* Peeking PocketBot */}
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

      {/* Mode short eyebrow */}
      <span
        className="font-mono-axiom text-[8px] font-semibold uppercase tracking-[0.14em] opacity-85"
        style={{ color: modeTheme.accentHex }}
      >
        {modeTheme.shortLabel}
      </span>
    </motion.button>
  );
}
