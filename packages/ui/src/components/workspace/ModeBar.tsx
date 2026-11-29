// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { WORKSPACE_MODES, type UiCustomization, type WorkspaceMode } from '@dkg-mini/shared';
import { getIconShapeStyle, resolveModeTheme, SPRING_TAB } from '../../lib/theme';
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
  // <MotionConfig> does not stop shared-layout travel, so drop the shared id: the highlight
  // then fades in on the chosen tab instead of sliding to it.
  const reducedMotion = useReducedMotion();

  return (
    <nav
      role="tablist"
      aria-label="Workspace modes"
      aria-orientation="horizontal"
      className={cn(
        'grid grid-cols-6 gap-1 rounded-[18px] p-1 cozy-morph',
        variant === 'mobile-bottom' ? 'w-full' : '',
      )}
      style={{
        background: '#111216',
        border: '1px solid rgba(255, 255, 255, 0.08)',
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
            id={`mode-tab-${mode}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-current={active ? 'page' : undefined}
            onClick={() => {
              playClickTick();
              onSelectMode(mode);
            }}
            onMouseEnter={() => setHoveredMode(mode)}
            onMouseLeave={() => setHoveredMode((cur) => (cur === mode ? null : cur))}
            className={cn(
              'relative flex min-h-[44px] sm:min-h-[34px] cursor-pointer flex-col items-center justify-center gap-1 py-1.5 px-1 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2',
              active
                ? 'text-white'
                : 'text-slate-400 hover:text-slate-100',
            )}
            title={`${theme.label} — ${theme.description}`}
          >
            {active && (
              <motion.span
                layoutId={
                  reducedMotion
                    ? undefined
                    : variant === 'top'
                      ? 'mode-bar-active-top'
                      : 'mode-bar-active-mobile'
                }
                initial={reducedMotion ? { opacity: 0 } : false}
                animate={{ opacity: 1 }}
                transition={reducedMotion ? { duration: 0.12 } : SPRING_TAB}
                className="absolute inset-0"
                style={{
                  ...shapeStyle,
                  background: `linear-gradient(160deg, ${theme.accentHex}24, #17181f 85%)`,
                  border: `1px solid ${theme.accentHex}66`,
                  boxShadow: `0 0 18px -4px ${theme.glowRgba}`,
                }}
              />
            )}

            <span className="relative z-10 flex items-center justify-center">
              <Icon
                active={active}
                hovered={hovered}
                running={running}
                color={active || hovered || running ? theme.accentHex : 'currentColor'}
                size={16}
              />
              {count > 0 && (
                <span
                  className="font-mono-axiom absolute -top-1.5 -right-3 rounded-full px-1 text-[8px] font-bold leading-3.5"
                  style={{
                    backgroundColor: active ? theme.accentHex : 'rgba(255,255,255,0.09)',
                    color: active ? '#090d16' : '#cbd5e1',
                  }}
                >
                  {count > 99 ? '99' : count}
                </span>
              )}
            </span>

            <span className="relative z-10 text-[10px] font-semibold leading-none tracking-tight">
              {theme.shortLabel}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
