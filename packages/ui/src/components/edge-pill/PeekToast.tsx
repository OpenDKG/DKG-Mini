// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { ArrowUpRight, Bell, X } from 'lucide-react';
import type { UiCustomization, WorkspaceMode } from '@dkg-mini/shared';
import type { DockSide } from '../../lib/tauri';
import { resolveModeTheme, TOAST_ENTER, TOAST_EXIT } from '../../lib/theme';
import { cn } from '../../lib/cn';
import { MODE_ICON_MAP } from '../animated-icons';

export const PEEK_TOAST_MS = 6500;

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
  /** The desktop panel has its mode tabs under the header; the phone layout has them at the bottom. */
  tabsAtTop: boolean;
  customization: UiCustomization;
  onFocusItem: (notification: PeekNotificationData) => void;
  onDismiss: (id: string) => void;
}

export function PeekToast({
  notification,
  dockSide,
  expanded,
  tabsAtTop,
  customization,
  onFocusItem,
  onDismiss,
}: PeekToastProps) {
  const [hovered, setHovered] = useState(false);
  const modeTheme = resolveModeTheme(notification.mode, customization);
  const Icon = MODE_ICON_MAP[notification.mode];
  const isRight = dockSide === 'right';

  // The timer belongs to the notification, not to the callback identity: a parent that
  // re-renders every second (while recording, say) must not keep restarting it.
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    if (hovered) return;
    const timer = setTimeout(() => {
      dismissRef.current(notification.id);
    }, PEEK_TOAST_MS);
    return () => clearTimeout(timer);
  }, [hovered, notification.id]);

  return (
    <div role="status" aria-live="polite" aria-atomic="true">
    <motion.div
      initial={{ opacity: 0, y: -10 }}
      animate={{ opacity: 1, y: 0, transition: TOAST_ENTER }}
      exit={{ opacity: 0, y: -8, transition: TOAST_EXIT }}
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
        'group fixed z-50 flex w-[250px] max-w-[calc(100vw-24px)] cursor-pointer flex-col gap-1 rounded-2xl p-2.5 text-left',
        // In the open panel the toast sits below the header (and, on desktop, below the
        // mode tabs) so Close, Settings and navigation stay usable while it shows.
        expanded
          ? cn(tabsAtTop ? 'top-[132px]' : 'top-[68px]', isRight ? 'right-4' : 'left-4')
          : isRight
            ? 'top-3 right-16'
            : 'top-3 left-16',
      )}
      style={{
        background: '#0a0c16',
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
    </div>
  );
}
