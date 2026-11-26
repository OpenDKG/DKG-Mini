import { useState } from 'react';
import { motion } from 'motion/react';
import { MODE_THEMES, WORKSPACE_MODES, type WorkspaceMode } from '@dkg-mini/shared';
import { SPRING_COZY, type ThemeVariant } from '../../lib/theme';
import { playClickTick } from '../../lib/sound';
import { cn } from '../../lib/cn';
import { MODE_ICON_MAP } from '../animated-icons';

interface ModeBarProps {
  activeMode: WorkspaceMode;
  counts: Record<WorkspaceMode, number>;
  themeVariant: ThemeVariant;
  variant?: 'top' | 'mobile-bottom';
  onSelectMode: (mode: WorkspaceMode) => void;
}

export function ModeBar({
  activeMode,
  counts,
  themeVariant,
  variant = 'top',
  onSelectMode,
}: ModeBarProps) {
  const [hoveredMode, setHoveredMode] = useState<WorkspaceMode | null>(null);

  return (
    <nav
      aria-label="Workspace modes"
      className={cn(
        'grid grid-cols-6 gap-1 rounded-2xl p-1 cozy-morph',
        variant === 'mobile-bottom' ? 'w-full' : '',
      )}
      style={{
        background: themeVariant === 'dark' ? 'rgba(10, 12, 22, 0.56)' : 'rgba(255, 255, 255, 0.72)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      {WORKSPACE_MODES.map((mode) => {
        const theme = MODE_THEMES[mode];
        const Icon = MODE_ICON_MAP[mode];
        const active = activeMode === mode;
        const hovered = hoveredMode === mode;
        const count = counts[mode] ?? 0;

        return (
          <button
            key={mode}
            type="button"
            onClick={() => {
              playClickTick();
              onSelectMode(mode);
            }}
            onMouseEnter={() => setHoveredMode(mode)}
            onMouseLeave={() => setHoveredMode((cur) => (cur === mode ? null : cur))}
            className={cn(
              'relative flex cursor-pointer flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 px-1 transition-colors focus:outline-none',
              active
                ? themeVariant === 'dark'
                  ? 'text-white'
                  : 'text-slate-900'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
            )}
            title={`${theme.label} — ${theme.description}`}
          >
            {active && (
              <motion.span
                layoutId={variant === 'top' ? 'mode-bar-active-top' : 'mode-bar-active-mobile'}
                transition={SPRING_COZY}
                className="absolute inset-0 rounded-xl"
                style={{
                  background: `linear-gradient(155deg, ${theme.accentHex}30, ${theme.secondaryHex}1a)`,
                  border: `1px solid ${theme.accentHex}66`,
                  boxShadow: `0 0 14px -3px ${theme.glowRgba}`,
                }}
              />
            )}

            <span className="relative z-10 flex items-center justify-center">
              <Icon
                active={active}
                hovered={hovered}
                color={active || hovered ? theme.accentHex : 'currentColor'}
                size={17}
              />
              {count > 0 && (
                <span
                  className="font-mono-axiom absolute -top-1 -right-2.5 rounded-full px-1 text-[8px] font-bold leading-3.5"
                  style={{
                    backgroundColor: active ? theme.accentHex : 'var(--surface-chip)',
                    color: active ? '#090d16' : 'var(--text-secondary)',
                  }}
                >
                  {count > 99 ? '99' : count}
                </span>
              )}
            </span>

            <span className="relative z-10 text-[10px] font-semibold tracking-tight leading-none mt-0.5">
              {theme.shortLabel}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
