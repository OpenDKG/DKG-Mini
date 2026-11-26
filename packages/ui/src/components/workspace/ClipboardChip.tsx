import { useCallback, useEffect, useRef, useState } from 'react';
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
}

export function ClipboardChip({
  expanded,
  activeMode,
  daemonOnline,
  customization,
  history,
  onHistoryChange,
  onQuickAction,
}: ClipboardChipProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [filteredNotice, setFilteredNotice] = useState(false);
  const lastSeenRef = useRef<string>('');
  const modeTheme = resolveModeTheme(activeMode, customization);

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

  const latest = history[0];
  if (!latest && !filteredNotice) return null;

  return (
    <div
      className="relative"
      onMouseEnter={() => {
        void checkClipboard();
      }}
    >
      <div
        className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 cozy-morph"
        style={{
          background: 'rgba(14, 17, 30, 0.85)',
          border: `1px solid ${modeTheme.accentHex}38`,
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Clipboard size={12} style={{ color: modeTheme.accentHex }} className="shrink-0" />
          {filteredNotice && !latest ? (
            <span className="font-mono-axiom flex items-center gap-1 truncate text-[10px] text-amber-300">
              <ShieldCheck size={11} />
              <span>Secret-pattern clipboard masked</span>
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
              <button
                type="button"
                title="Summarize clipboard"
                onClick={() => onQuickAction('summarize', latest.text)}
                className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Sparkles size={10} style={{ color: modeTheme.accentHex }} />
                <span>Summarize</span>
              </button>
              <button
                type="button"
                title="Translate clipboard"
                onClick={() => onQuickAction('translate', latest.text)}
                className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Languages size={10} />
                <span>Translate</span>
              </button>
              <button
                type="button"
                title="Save as Sticky"
                onClick={() => onQuickAction('sticky', latest.text)}
                className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <StickyNote size={10} />
                <span>Sticky</span>
              </button>
              <button
                type="button"
                title="Insert into Magic Input"
                onClick={() => onQuickAction('send', latest.text)}
                className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg px-1.5 py-0.5 text-[10px] font-bold text-slate-950"
                style={{
                  background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
                }}
              >
                <Send size={9} />
                <span>Send</span>
              </button>
            </>
          )}

          <button
            type="button"
            title={`Clipboard History (${history.length}/20)`}
            onClick={() => setPopoverOpen((o) => !o)}
            className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <History size={11} />
            <span className="font-mono-axiom text-[9px]">{history.length}</span>
          </button>
        </div>
      </div>

      {/* 20-item History Popover */}
      <AnimatePresence>
        {popoverOpen && (
          <motion.div
            initial={{ opacity: 0, y: -4, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.97 }}
            transition={SPRING_COZY}
            className="cozy-scroll absolute right-0 left-0 z-50 mt-1.5 max-h-56 overflow-y-auto rounded-2xl p-2 shadow-2xl backdrop-blur-2xl"
            style={{
              background: 'rgba(11, 14, 26, 0.98)',
              border: `1px solid ${modeTheme.accentHex}55`,
            }}
          >
            <div className="mb-1.5 flex items-center justify-between px-1">
              <span className="font-mono-axiom text-[9px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                Smart Clipboard History ({history.length}/20 · secrets filtered)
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

            {history.length === 0 ? (
              <p className="px-2 py-3 text-center text-[11px] text-[var(--text-muted)]">
                No safe clipboard entries recorded yet.
              </p>
            ) : (
              <div className="space-y-1">
                {history.map((entry) => (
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
      </AnimatePresence>
    </div>
  );
}
