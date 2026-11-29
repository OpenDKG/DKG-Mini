// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';
import {
  CheckSquare,
  Clipboard,
  Copy,
  Dot,
  EyeOff,
  Maximize2,
  Pin,
  PinOff,
  Scissors,
  UserCheck,
} from 'lucide-react';
import type { ActorIdentity, UiCustomization, WorkspaceMode } from '@dkg-mini/shared';
import { readTauriClipboardText, writeTauriClipboardText } from '../../lib/tauri';
import { resolveModeTheme, SPRING_COZY } from '../../lib/theme';

export interface ContextMenuState {
  open: boolean;
  x: number;
  y: number;
  selectedText?: string;
  targetEl?: HTMLInputElement | HTMLTextAreaElement | null;
  selectionStart?: number;
  selectionEnd?: number;
}

interface ContextMenuProps {
  menu: ContextMenuState;
  activeMode: WorkspaceMode;
  pinned: boolean;
  selfIdentity: ActorIdentity;
  customization: UiCustomization;
  onClose: () => void;
  onTogglePin: () => void;
  onRestorePill: () => void;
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
  onRestorePill,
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
    typeof window !== 'undefined' ? Math.max(8, Math.min(menu.x, window.innerWidth - 216)) : menu.x;
  const clampedY =
    typeof window !== 'undefined' ? Math.max(8, Math.min(menu.y, window.innerHeight - 320)) : menu.y;

  const handleCopy = async () => {
    let text = menu.selectedText ?? '';
    if (!text) {
      const target = menu.targetEl ?? document.activeElement;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        const start = menu.selectionStart ?? target.selectionStart ?? 0;
        const end = menu.selectionEnd ?? target.selectionEnd ?? 0;
        text = target.value.slice(start, end);
      } else {
        text = window.getSelection()?.toString() ?? '';
      }
    }

    if (text) {
      const ok = await writeTauriClipboardText(text);
      onStatusToast?.(ok ? 'Copied selected text' : 'Clipboard copy failed');
    } else {
      const copied = document.execCommand?.('copy');
      onStatusToast?.(copied ? 'Copied selection' : 'Select text first to copy');
    }
    onClose();
  };

  const handleCut = async () => {
    const target = menu.targetEl ?? document.activeElement;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      const start = menu.selectionStart ?? target.selectionStart ?? 0;
      const end = menu.selectionEnd ?? target.selectionEnd ?? 0;
      if (end > start) {
        const selected = target.value.slice(start, end);
        await writeTauriClipboardText(selected);
        const next = target.value.slice(0, start) + target.value.slice(end);
        const setter = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(target),
          'value',
        )?.set;
        setter?.call(target, next);
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.setSelectionRange(start, start);
        onStatusToast?.('Cut selected text');
      }
    } else {
      document.execCommand?.('cut');
    }
    onClose();
  };

  const handlePaste = async () => {
    const clip = await readTauriClipboardText();
    const target = menu.targetEl ?? document.activeElement;
    let pasteText = clip;
    if (!pasteText && navigator.clipboard?.readText) {
      pasteText = await navigator.clipboard.readText().catch(() => '');
    }
    if (pasteText && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
      const start = menu.selectionStart ?? target.selectionStart ?? target.value.length;
      const end = menu.selectionEnd ?? target.selectionEnd ?? target.value.length;
      const next = target.value.slice(0, start) + pasteText + target.value.slice(end);
      const setter = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(target),
        'value',
      )?.set;
      setter?.call(target, next);
      target.dispatchEvent(new Event('input', { bubbles: true }));
      const caret = start + pasteText.length;
      target.focus();
      target.setSelectionRange(caret, caret);
    } else if (pasteText && target instanceof HTMLElement && target.isContentEditable) {
      target.focus();
      document.execCommand?.('insertText', false, pasteText);
    } else {
      document.execCommand?.('paste');
    }
    onClose();
  };

  const handleSelectAll = () => {
    const target = menu.targetEl ?? document.activeElement;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      target.focus();
      target.select();
    } else {
      const sel = window.getSelection();
      const dialogEl = document.querySelector('[role="dialog"]');
      const scopeEl = dialogEl ?? document.querySelector('main');
      if (sel && scopeEl) {
        const range = document.createRange();
        range.selectNodeContents(scopeEl);
        sel.removeAllRanges();
        sel.addRange(range);
      } else {
        document.execCommand?.('selectAll');
      }
    }
    onClose();
  };

  const handleCopyIdentity = async () => {
    const label = `${selfIdentity.handle} (${selfIdentity.actorId})`;
    await writeTauriClipboardText(label);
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
      label: 'Restore Normal Pill',
      icon: Maximize2,
      onClick: () => {
        onRestorePill();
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

  const menuEl = (
    <motion.div
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.94 }}
      transition={SPRING_COZY}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      style={{
        top: clampedY,
        left: clampedX,
        background: '#111216',
        border: `1px solid ${modeTheme.accentHex}55`,
        boxShadow: `0 20px 48px -10px rgba(0,0,0,0.88), 0 0 22px -6px ${modeTheme.glowRgba}`,
      }}
      className="fixed z-[9999] w-[206px] rounded-2xl p-1.5 backdrop-blur-2xl"
    >
      {rows.map((row) => {
        const Icon = row.icon;
        return (
          <div key={row.label}>
            {row.dividerBefore && <div className="my-1 border-t border-white/[0.08]" />}
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={row.onClick}
              className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-slate-300 transition hover:bg-white/[0.07] hover:text-white"
            >
              <Icon size={13} style={{ color: modeTheme.accentHex }} />
              <span>{row.label}</span>
            </button>
          </div>
        );
      })}
    </motion.div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(menuEl, document.body);
  }
  return menuEl;
}
