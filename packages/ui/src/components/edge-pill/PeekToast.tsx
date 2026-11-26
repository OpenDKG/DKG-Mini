import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { ArrowUpRight, Bell, X } from 'lucide-react';
import type { UiCustomization, WorkspaceMode } from '@dkg-mini/shared';
import type { DockSide } from '../../lib/tauri';
import { resolveModeTheme, SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';
import { MODE_ICON_MAP } from '../animated-icons';

export interface PeekNotificationData {
  id: string;
  mode: WorkspaceMode;
  title: string;
  body: string;
  itemId?: string;
  actionLabel?: string;
  timestamp: string;
}

interface PeekToastProps {
  notification: PeekNotificationData;
  dockSide: DockSide;
  expanded: boolean;
  customization: UiCustomization;
  onFocusItem: (notification: PeekNotificationData) => void;
  onDismiss: (id: string) => void;
}

export function PeekToast({
  notification,
  dockSide,
  expanded,
  customization,
  onFocusItem,
  onDismiss,
}: PeekToastProps) {
  const [hovered, setHovered] = useState(false);
  const modeTheme = resolveModeTheme(notification.mode, customization);
  const Icon = MODE_ICON_MAP[notification.mode];
  const isRight = dockSide === 'right';

  useEffect(() => {
    if (hovered) return;
    const timer = setTimeout(() => {
      onDismiss(notification.id);
    }, 6500);
    return () => clearTimeout(timer);
  }, [hovered, notification.id, onDismiss]);

  return (
    <motion.div
      initial={{ opacity: 0, x: isRight ? 24 : -24, scale: 0.92 }}
      animate={{ opacity: 1, x: 0, scale: 1 }}
      exit={{ opacity: 0, x: isRight ? 24 : -24, scale: 0.92 }}
      transition={SPRING_COZY}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={() => onFocusItem(notification)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onFocusItem(notification);
        }
      }}
      className={cn(
        'group fixed z-50 flex w-[250px] max-w-[calc(100vw-24px)] cursor-pointer flex-col gap-1 rounded-2xl p-2.5 text-left backdrop-blur-2xl cozy-morph',
        expanded
          ? isRight
            ? 'top-3 right-4'
            : 'top-3 left-4'
          : isRight
            ? 'top-3 right-16'
            : 'top-3 left-16',
      )}
      style={{
        background: 'rgba(10, 12, 22, 0.96)',
        border: `1px solid ${modeTheme.accentHex}70`,
        boxShadow: `0 16px 36px -8px rgba(0,0,0,0.75), 0 0 22px -4px ${modeTheme.glowRgba}`,
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className="font-mono-axiom inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider"
          style={{ background: modeTheme.softTintRgba, color: modeTheme.accentHex }}
        >
          <Icon active color={modeTheme.accentHex} size={11} />
          <span>{modeTheme.shortLabel}</span>
        </span>
        <button
          type="button"
          aria-label="Dismiss peek notification"
          onClick={(e) => {
            e.stopPropagation();
            onDismiss(notification.id);
          }}
          className="cursor-pointer rounded-md p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
        >
          <X size={12} />
        </button>
      </div>

      <div className="flex items-start gap-1.5">
        <Bell size={12} className="mt-0.5 shrink-0" style={{ color: modeTheme.accentHex }} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-bold text-[var(--text-primary)]">
            {notification.title}
          </p>
          {notification.body && (
            <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-[var(--text-secondary)]">
              {notification.body}
            </p>
          )}
        </div>
      </div>

      <div className="mt-0.5 flex items-center justify-between text-[10px]">
        <span className="font-mono-axiom text-[9px] text-[var(--text-muted)]">
          {new Date(notification.timestamp).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          })}
        </span>
        <span
          className="inline-flex items-center gap-0.5 font-semibold"
          style={{ color: modeTheme.accentHex }}
        >
          <span>{notification.actionLabel ?? 'Open & Focus'}</span>
          <ArrowUpRight size={11} />
        </span>
      </div>
    </motion.div>
  );
}
