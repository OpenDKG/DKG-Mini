import { useState } from 'react';
import { motion } from 'motion/react';
import { MODE_THEMES, type BotMood, type WorkspaceMode } from '@dkg-mini/shared';
import type { DockSide } from '../../lib/tauri';
import { SPRING_COZY, type ThemeVariant } from '../../lib/theme';
import { cn } from '../../lib/cn';
import { PocketBot } from '../mascot/PocketBot';

interface EdgePillProps {
  mood: BotMood;
  mode: WorkspaceMode;
  dockSide: DockSide;
  unreadCount: number;
  dkgConnected: boolean;
  themeVariant: ThemeVariant;
  onExpand: () => void;
}

export function EdgePill({
  mood,
  mode,
  dockSide,
  unreadCount,
  dkgConnected,
  themeVariant,
  onExpand,
}: EdgePillProps) {
  const [hovered, setHovered] = useState(false);
  const modeTheme = MODE_THEMES[mode];
  const effectiveMood: BotMood = hovered && mood === 'idle' ? 'peeking' : mood;
  const isRight = dockSide === 'right';

  return (
    <motion.button
      type="button"
      onClick={onExpand}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title="Open Pocket Bot (Alt+Space)"
      aria-label="Open Pocket Bot sidecar"
      initial={{ opacity: 0, x: isRight ? 18 : -18, scale: 0.9 }}
      animate={{ opacity: 1, x: 0, scale: 1 }}
      exit={{ opacity: 0, x: isRight ? 18 : -18, scale: 0.9 }}
      whileHover={{ scale: 1.04, x: isRight ? -3 : 3 }}
      whileTap={{ scale: 0.96 }}
      transition={SPRING_COZY}
      className={cn(
        'group relative flex h-[108px] w-[48px] cursor-pointer flex-col items-center justify-between overflow-visible py-2.5 backdrop-blur-2xl cozy-morph focus:outline-none',
        isRight ? 'rounded-l-[22px] rounded-r-[12px]' : 'rounded-r-[22px] rounded-l-[12px]',
        themeVariant === 'dark' ? 'text-slate-100' : 'text-slate-900',
      )}
      style={{
        background:
          themeVariant === 'dark'
            ? `linear-gradient(165deg, rgba(20, 24, 42, 0.94), rgba(11, 13, 24, 0.96)), ${modeTheme.softTintRgba}`
            : `linear-gradient(165deg, rgba(255, 255, 255, 0.96), rgba(246, 244, 239, 0.94))`,
        border: `1px solid ${modeTheme.accentHex}55`,
        boxShadow: `0 12px 28px -6px rgba(0,0,0,0.45), 0 0 18px -4px ${modeTheme.glowRgba}`,
      }}
    >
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
        <PocketBot mood={effectiveMood} mode={mode} size="sm" dockSide={dockSide} />
      </div>

      {/* Mode short eyebrow */}
      <span
        className="font-mono-axiom text-[8px] font-semibold uppercase tracking-[0.14em] opacity-80"
        style={{ color: modeTheme.accentHex }}
      >
        {modeTheme.shortLabel}
      </span>
    </motion.button>
  );
}
