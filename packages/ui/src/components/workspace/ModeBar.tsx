import { useState } from 'react';
import { motion } from 'motion/react';
import { WORKSPACE_MODES, type UiCustomization, type WorkspaceMode } from '@dkg-mini/shared';
import { getIconShapeStyle, resolveModeTheme, SPRING_COZY } from '../../lib/theme';
import { playClickTick } from '../../lib/sound';
import { cn } from '../../lib/cn';
import { MODE_ICON_MAP } from '../animated-icons';

interface ModeBarProps {
  activeMode: WorkspaceMode;
  counts: Record<WorkspaceMode, number>;
  customization: UiCustomization;
  hasRunningHandoff?: boolean;
  variant?: 'top' | 'mobile-bottom';
  onSelectMode: (mode: WorkspaceMode) => void;
}

export function ModeBar({
  activeMode,
  counts,
  customization,
  hasRunningHandoff = false,
  variant = 'top',
  onSelectMode,
}: ModeBarProps) {
  const [hoveredMode, setHoveredMode] = useState<WorkspaceMode | null>(null);
  const shapeStyle = getIconShapeStyle(customization.iconShape);

  return (
    <nav
      aria-label="Workspace modes"
      className={cn(
        'grid grid-cols-6 gap-1 rounded-2xl p-1 cozy-morph',
        variant === 'mobile-bottom' ? 'w-full' : '',
      )}
      style={{
        background: 'rgba(10, 12, 22, 0.72)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      {WORKSPACE_MODES.map((mode) => {
        const theme = resolveModeTheme(mode, customization);
        const Icon = MODE_ICON_MAP[mode];
        const active = activeMode === mode;
        const hovered = hoveredMode === mode;
        const count = counts[mode] ?? 0;
        const running = mode === 'handoff' && hasRunningHandoff;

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
              'relative flex cursor-pointer flex-col items-center justify-center gap-0.5 py-1.5 px-1 transition-colors focus:outline-none',
              active
                ? 'text-white'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
            )}
            style={shapeStyle}
            title={`${theme.label} — ${theme.description}`}
          >
            {active && (
              <motion.span
                layoutId={variant === 'top' ? 'mode-bar-active-top' : 'mode-bar-active-mobile'}
                transition={SPRING_COZY}
                className="absolute inset-0"
                style={{
                  ...shapeStyle,
                  background: `linear-gradient(155deg, ${theme.accentHex}34, ${theme.secondaryHex}1c)`,
                  border: `1px solid ${theme.accentHex}75`,
                  boxShadow: `0 0 18px -3px ${theme.glowRgba}`,
                }}
              />
            )}

            <span className="relative z-10 flex items-center justify-center">
              <Icon
                active={active}
                hovered={hovered}
                running={running}
                color={active || hovered || running ? theme.accentHex : 'currentColor'}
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

            <span className="relative z-10 mt-0.5 text-[10px] font-semibold leading-none tracking-tight">
              {theme.shortLabel}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
