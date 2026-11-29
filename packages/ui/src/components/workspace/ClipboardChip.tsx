// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  Clipboard,
  History,
  Languages,
  Send,
  ShieldCheck,
  Sparkles,
  StickyNote,
  Trash2,
} from 'lucide-react';
import {
  isSensitiveClipboardText,
  type ClipboardEntry,
  type UiCustomization,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { daemonApi } from '../../lib/api';
import { readTauriClipboardText } from '../../lib/tauri';
import { resolveModeTheme, SPRING_COZY } from '../../lib/theme';

interface ClipboardChipProps {
  expanded: boolean;
  activeMode: WorkspaceMode;
  daemonOnline: boolean;
  customization: UiCustomization;
  history: ClipboardEntry[];
  onHistoryChange: (entries: ClipboardEntry[]) => void;
  onQuickAction: (action: 'summarize' | 'translate' | 'sticky' | 'send', text: string) => void;
  onPopoverOpenChange?: (open: boolean) => void;
}

export function ClipboardChip({
  expanded,
  activeMode,
  daemonOnline,
  customization,
  history,
  onHistoryChange,
  onQuickAction,
  onPopoverOpenChange,
}: ClipboardChipProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [filteredNotice, setFilteredNotice] = useState(false);
  const lastSeenRef = useRef<string>('');
  const barRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverCoords, setPopoverCoords] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
    maxHeight: number;
  }>({
    bottom: 96,
    left: 16,
    width: 380,
    maxHeight: 220,
  });
  const modeTheme = resolveModeTheme(activeMode, customization);

  useEffect(() => {
    onPopoverOpenChange?.(popoverOpen);
  }, [popoverOpen, onPopoverOpenChange]);

  useLayoutEffect(() => {
    if (!popoverOpen || !barRef.current || typeof window === 'undefined') return;
    const rect = barRef.current.getBoundingClientRect();
    const width = Math.min(rect.width, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    if (spaceAbove >= 160 || spaceAbove >= spaceBelow) {
      setPopoverCoords({
        bottom: window.innerHeight - rect.top + 8,
        left,
        width,
        maxHeight: Math.max(140, Math.min(240, spaceAbove)),
      });
    } else {
      setPopoverCoords({
        top: rect.bottom + 8,
        left,
        width,
        maxHeight: Math.max(140, Math.min(240, spaceBelow)),
      });
    }
  }, [popoverOpen]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || barRef.current?.contains(target)) return;
      setPopoverOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setPopoverOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen]);

  const checkClipboard = useCallback(async () => {
    const raw = await readTauriClipboardText();
    const trimmed = raw.trim();
    if (!trimmed || trimmed === lastSeenRef.current) return;
    lastSeenRef.current = trimmed;

    if (isSensitiveClipboardText(trimmed)) {
      setFilteredNotice(true);
      return;
    }

    setFilteredNotice(false);
    if (history[0]?.text === trimmed) return;

    if (daemonOnline) {
      const res = await daemonApi
        .pushClipboardHistory({ text: trimmed, source: 'clipboard' })
        .catch(() => null);
      if (res?.skipped) {
        setFilteredNotice(true);
        return;
      }
      if (res?.entry) {
        onHistoryChange([
          res.entry,
          ...history.filter((e) => e.id !== res.entry!.id && e.text !== res.entry!.text),
        ].slice(0, 20));
        return;
      }
    }

    const localEntry: ClipboardEntry = {
      id: `clip_${Date.now().toString(36)}`,
      text: trimmed,
      preview: trimmed.replace(/\s+/g, ' ').slice(0, 88),
      source: 'local',
      createdAt: new Date().toISOString(),
    };
    onHistoryChange([localEntry, ...history.filter((e) => e.text !== trimmed)].slice(0, 20));
  }, [daemonOnline, history, onHistoryChange]);

  useEffect(() => {
    if (expanded) {
      void checkClipboard();
    }
  }, [expanded, checkClipboard]);

  // Text the filter flags is never rendered, including entries stored before a rule existed (#23).
  const safeHistory = history.filter((e) => !isSensitiveClipboardText(e.text));
  const hidden = filteredNotice || (history.length > 0 && safeHistory[0] !== history[0]);
  const latest = hidden ? undefined : safeHistory[0];
  if (!latest && !hidden) return null;

  return (
    <div
      ref={barRef}
      className="relative"
      onMouseEnter={() => {
        void checkClipboard();
      }}
    >
      <div
        className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 cozy-morph"
        style={{
          background: '#17181f',
          border: '1px solid rgba(255, 255, 255, 0.08)',
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Clipboard size={12} style={{ color: modeTheme.accentHex }} className="shrink-0" />
          {hidden ? (
            <span className="font-mono-axiom flex items-center gap-1 truncate text-[10px] text-amber-300">
              <ShieldCheck size={11} />
              <span>Hidden: looks like a secret</span>
            </span>
          ) : (
            <span className="truncate text-[11px] text-[var(--text-secondary)]" title={latest?.text}>
              {latest?.preview}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {latest && (
            <>
              {/* Icon-only actions (#154): the clipboard text keeps the room. Labels stay in title and aria-label. */}
              <button
                type="button"
                title="Summarize clipboard"
                aria-label="Summarize clipboard"
                onClick={() => onQuickAction('summarize', latest.text)}
                className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Sparkles size={10} style={{ color: modeTheme.accentHex }} />
              </button>
              <button
                type="button"
                title="Translate clipboard"
                aria-label="Translate clipboard"
                onClick={() => onQuickAction('translate', latest.text)}
                className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Languages size={10} />
              </button>
              <button
                type="button"
                title="Save as Sticky"
                aria-label="Save as Sticky"
                onClick={() => onQuickAction('sticky', latest.text)}
                className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <StickyNote size={10} />
              </button>
              <button
                type="button"
                title="Insert into Magic Input"
                aria-label="Insert into Magic Input"
                onClick={() => onQuickAction('send', latest.text)}
                className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-lg text-slate-950"
                style={{
                  background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
                }}
              >
                <Send size={9} />
              </button>
            </>
          )}

          <button
            type="button"
            title={`Clipboard History (${safeHistory.length}/20)`}
            onClick={() => setPopoverOpen((o) => !o)}
            className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <History size={11} />
            <span className="font-mono-axiom text-[9px]">{safeHistory.length}</span>
          </button>
        </div>
      </div>

      {/* 20-item History Popover (portaled above all layers) */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {popoverOpen && (
              <motion.div
                ref={popoverRef}
                initial={{ opacity: 0, y: 6, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 6, scale: 0.97 }}
                transition={SPRING_COZY}
                className="cozy-scroll fixed z-[9999] overflow-y-auto rounded-2xl p-2 shadow-2xl backdrop-blur-2xl"
                style={{
                  ...(popoverCoords.top !== undefined ? { top: popoverCoords.top } : {}),
                  ...(popoverCoords.bottom !== undefined ? { bottom: popoverCoords.bottom } : {}),
                  left: popoverCoords.left,
                  width: popoverCoords.width,
                  maxHeight: popoverCoords.maxHeight,
                  background: '#111216',
                  border: `1px solid ${modeTheme.accentHex}55`,
                  boxShadow: `0 20px 48px -10px rgba(0,0,0,0.9), 0 0 22px -6px ${modeTheme.glowRgba}`,
                }}
              >
            <div className="mb-1.5 flex items-center justify-between px-1">
              <span className="font-mono-axiom text-[9px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                Smart Clipboard History ({safeHistory.length}/20 · secrets filtered)
              </span>
              {history.length > 0 && (
                <button
                  type="button"
                  onClick={async () => {
                    if (daemonOnline) await daemonApi.clearClipboardHistory().catch(() => {});
                    onHistoryChange([]);
                    setPopoverOpen(false);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 text-[10px] text-rose-400 hover:underline"
                >
                  <Trash2 size={10} />
                  <span>Clear</span>
                </button>
              )}
            </div>

            {safeHistory.length === 0 ? (
              <p className="px-2 py-3 text-center text-[11px] text-[var(--text-muted)]">
                No safe clipboard entries recorded yet.
              </p>
            ) : (
              <div className="space-y-1">
                {safeHistory.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => {
                      onQuickAction('send', entry.text);
                      setPopoverOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-left text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                  >
                    <span className="truncate">{entry.preview}</span>
                    <span className="font-mono-axiom shrink-0 text-[9px] text-[var(--text-muted)]">
                      {new Date(entry.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}
