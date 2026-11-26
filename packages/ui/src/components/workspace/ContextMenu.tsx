import { useEffect } from 'react';
import { motion } from 'motion/react';
import {
  CheckSquare,
  Clipboard,
  Copy,
  Dot,
  EyeOff,
  Pin,
  PinOff,
  Scissors,
  UserCheck,
} from 'lucide-react';
import type { ActorIdentity, UiCustomization, WorkspaceMode } from '@dkg-mini/shared';
import { readTauriClipboardText } from '../../lib/tauri';
import { resolveModeTheme, SPRING_COZY } from '../../lib/theme';

export interface ContextMenuState {
  open: boolean;
  x: number;
  y: number;
}

interface ContextMenuProps {
  menu: ContextMenuState;
  activeMode: WorkspaceMode;
  pinned: boolean;
  selfIdentity: ActorIdentity;
  customization: UiCustomization;
  onClose: () => void;
  onTogglePin: () => void;
  onMinimizeMicro: () => void;
  onHideToTray: () => void;
  onStatusToast?: (msg: string) => void;
}

export function ContextMenu({
  menu,
  activeMode,
  pinned,
  selfIdentity,
  customization,
  onClose,
  onTogglePin,
  onMinimizeMicro,
  onHideToTray,
  onStatusToast,
}: ContextMenuProps) {
  const modeTheme = resolveModeTheme(activeMode, customization);

  useEffect(() => {
    if (!menu.open) return;
    const close = () => onClose();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu.open, onClose]);

  if (!menu.open) return null;

  const clampedX =
    typeof window !== 'undefined' ? Math.min(menu.x, window.innerWidth - 210) : menu.x;
  const clampedY =
    typeof window !== 'undefined' ? Math.min(menu.y, window.innerHeight - 280) : menu.y;

  const handleCopy = async () => {
    const active = document.activeElement;
    let text = '';
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      const start = active.selectionStart ?? 0;
      const end = active.selectionEnd ?? 0;
      text = active.value.slice(start, end);
    } else {
      text = window.getSelection()?.toString() ?? '';
    }
    if (text) {
      await navigator.clipboard?.writeText(text).catch(() => {});
    } else {
      document.execCommand?.('copy');
    }
    onClose();
  };

  const handleCut = async () => {
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      const start = active.selectionStart ?? 0;
      const end = active.selectionEnd ?? 0;
      if (end > start) {
        const selected = active.value.slice(start, end);
        await navigator.clipboard?.writeText(selected).catch(() => {});
        const next = active.value.slice(0, start) + active.value.slice(end);
        const setter = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(active),
          'value',
        )?.set;
        setter?.call(active, next);
        active.dispatchEvent(new Event('input', { bubbles: true }));
        active.setSelectionRange(start, start);
      }
    } else {
      document.execCommand?.('cut');
    }
    onClose();
  };

  const handlePaste = async () => {
    const clip = await readTauriClipboardText();
    const active = document.activeElement;
    if (clip && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) {
      const start = active.selectionStart ?? active.value.length;
      const end = active.selectionEnd ?? active.value.length;
      const next = active.value.slice(0, start) + clip + active.value.slice(end);
      const setter = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(active),
        'value',
      )?.set;
      setter?.call(active, next);
      active.dispatchEvent(new Event('input', { bubbles: true }));
      const caret = start + clip.length;
      active.setSelectionRange(caret, caret);
    } else {
      document.execCommand?.('paste');
    }
    onClose();
  };

  const handleSelectAll = () => {
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      active.select();
    } else {
      document.execCommand?.('selectAll');
    }
    onClose();
  };

  const handleCopyIdentity = async () => {
    const label = `${selfIdentity.handle} (${selfIdentity.actorId})`;
    await navigator.clipboard?.writeText(label).catch(() => {});
    onStatusToast?.(`Copied ${label}`);
    onClose();
  };

  const rows: Array<{
    label: string;
    icon: typeof Copy;
    onClick: () => void;
    dividerBefore?: boolean;
  }> = [
    { label: 'Copy', icon: Copy, onClick: () => void handleCopy() },
    { label: 'Cut', icon: Scissors, onClick: () => void handleCut() },
    { label: 'Paste', icon: Clipboard, onClick: () => void handlePaste() },
    { label: 'Select All', icon: CheckSquare, onClick: handleSelectAll },
    {
      label: 'Copy My Handle & ID',
      icon: UserCheck,
      dividerBefore: true,
      onClick: () => void handleCopyIdentity(),
    },
    {
      label: pinned ? 'Unpin Panel' : 'Pin Panel Open',
      icon: pinned ? PinOff : Pin,
      dividerBefore: true,
      onClick: () => {
        onTogglePin();
        onClose();
      },
    },
    {
      label: 'Minimize to Micro-Dot',
      icon: Dot,
      onClick: () => {
        onMinimizeMicro();
        onClose();
      },
    },
    {
      label: 'Hide to Tray',
      icon: EyeOff,
      onClick: () => {
        onHideToTray();
        onClose();
      },
    },
  ];

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.94 }}
      transition={SPRING_COZY}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      style={{
        top: Math.max(8, clampedY),
        left: Math.max(8, clampedX),
        background: 'rgba(10, 12, 22, 0.98)',
        border: `1px solid ${modeTheme.accentHex}55`,
        boxShadow: `0 18px 42px -8px rgba(0,0,0,0.8), 0 0 22px -6px ${modeTheme.glowRgba}`,
      }}
      className="fixed z-[80] w-[198px] rounded-2xl p-1.5 backdrop-blur-2xl"
    >
      {rows.map((row) => {
        const Icon = row.icon;
        return (
          <div key={row.label}>
            {row.dividerBefore && <div className="my-1 border-t border-[var(--border-subtle)]" />}
            <button
              type="button"
              onClick={row.onClick}
              className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
            >
              <Icon size={13} style={{ color: modeTheme.accentHex }} />
              <span>{row.label}</span>
            </button>
          </div>
        );
      })}
    </motion.div>
  );
}
