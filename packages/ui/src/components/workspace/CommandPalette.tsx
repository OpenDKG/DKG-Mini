// SPDX-License-Identifier: GPL-3.0-or-later
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { motion } from 'motion/react';
import {
  Bot,
  FolderOpen,
  Headphones,
  RefreshCw,
  Search,
  Settings,
  User,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  WORKSPACE_MODES,
  type ActorIdentity,
  type RecipientRef,
  type UiCustomization,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { OVERLAY_ENTER, OVERLAY_EXIT, resolveModeTheme } from '../../lib/theme';
import { useDialogFocusTrap } from '../../lib/useDialogFocusTrap';
import { MODE_ICON_MAP } from '../animated-icons';

interface CommandPaletteProps {
  open: boolean;
  activeMode: WorkspaceMode;
  customization: UiCustomization;
  muted: boolean;
  items: WorkspaceItem[];
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  onClose: () => void;
  onSelectMode: (mode: WorkspaceMode) => void;
  /** Open one workspace item: switch to its mode, then bring that card into view. */
  onSelectItem: (item: WorkspaceItem) => void;
  onSelectRecipient: (recipient: RecipientRef, mode: WorkspaceMode) => void;
  onToggleFocusDnd: () => void;
  onOpenCaptures: () => void;
  onToggleMute: () => void;
  onSyncDkg: () => Promise<void>;
  onOpenSettings: () => void;
  onOpenIdentity: () => void;
}

const MAX_ITEM_RESULTS = 8;

export function CommandPalette({
  open,
  activeMode,
  customization,
  muted,
  items,
  contacts,
  localAgents,
  onClose,
  onSelectMode,
  onSelectItem,
  onSelectRecipient,
  onToggleFocusDnd,
  onOpenCaptures,
  onToggleMute,
  onSyncDkg,
  onOpenSettings,
  onOpenIdentity,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  // null = follow the default (first result); a number = the user moved the highlight.
  const [highlight, setHighlight] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const modeTheme = resolveModeTheme(activeMode, customization);
  useDialogFocusTrap(open, dialogRef, onClose);

  useEffect(() => {
    if (open) {
      setQuery('');
      setHighlight(null);
      setTimeout(() => inputRef.current?.focus(), 40);
    }
  }, [open]);

  if (!open) return null;

  const q = query.trim().toLowerCase();

  const matchingModes = WORKSPACE_MODES.filter((m) => {
    const t = resolveModeTheme(m, customization);
    return !q || t.label.toLowerCase().includes(q) || m.includes(q) || t.eyebrow.toLowerCase().includes(q);
  });

  const matchingActors = [...localAgents, ...contacts].filter(
    (a) =>
      !q ||
      a.handle.toLowerCase().includes(q) ||
      a.displayName.toLowerCase().includes(q),
  );

  const allMatchingItems = items.filter(
    (i) =>
      !q ||
      i.title.toLowerCase().includes(q) ||
      i.body.toLowerCase().includes(q) ||
      i.senderHandle.toLowerCase().includes(q),
  );
  const matchingItems = allMatchingItems.slice(0, MAX_ITEM_RESULTS);
  const hiddenItemCount = allMatchingItems.length - matchingItems.length;
  const selectActor = (actor: ActorIdentity) => {
    onSelectRecipient(
      {
        kind: actor.kind,
        actorId: actor.actorId,
        handle: actor.handle,
        displayName: actor.displayName,
      },
      actor.kind === 'agent' ? 'handoff' : 'message',
    );
    onClose();
  };

  const quickActions: Array<{ id: string; label: string; icon: ReactNode; run: () => void }> = [
    {
      id: 'focus',
      label: customization.focusDndMode ? 'Disable Focus DND' : 'Focus / DND Mode',
      icon: (
        <Headphones size={13} style={{ color: customization.focusDndMode ? modeTheme.accentHex : undefined }} />
      ),
      run: () => {
        onToggleFocusDnd();
        onClose();
      },
    },
    {
      id: 'captures',
      label: 'Open Captures',
      icon: <FolderOpen size={13} />,
      run: () => {
        onOpenCaptures();
        onClose();
      },
    },
    {
      id: 'mute',
      label: muted ? 'Unmute Chimes' : 'Mute Chimes',
      icon: muted ? <VolumeX size={13} /> : <Volume2 size={13} />,
      run: () => {
        onToggleMute();
        onClose();
      },
    },
    {
      id: 'sync',
      label: 'Sync DKG SWM',
      icon: <RefreshCw size={13} />,
      run: () => {
        void onSyncDkg();
        onClose();
      },
    },
    {
      id: 'identity',
      label: 'Identity & Cards',
      icon: <User size={13} />,
      run: () => {
        onClose();
        onOpenIdentity();
      },
    },
    {
      id: 'settings',
      label: 'Settings & OpenDKG',
      icon: <Settings size={13} />,
      run: () => {
        onClose();
        onOpenSettings();
      },
    },
  ];

  const matchingQuickActions = quickActions.filter(
    (a) => !q || a.label.toLowerCase().includes(q) || a.id.toLowerCase().includes(q),
  );
  const visibleQuickActions = matchingQuickActions.length > 0 ? matchingQuickActions : quickActions;
  const noMatches =
    q !== '' &&
    matchingModes.length + matchingActors.length + matchingItems.length + matchingQuickActions.length === 0;

  // One flat list, in on-screen order, drives the keyboard highlight.
  const actions: Array<() => void> = [
    ...matchingModes.map((m) => () => {
      onSelectMode(m);
      onClose();
    }),
    ...matchingActors.map((actor) => () => selectActor(actor)),
    ...matchingItems.map((item) => () => {
      onSelectItem(item);
      onClose();
    }),
    ...visibleQuickActions.map((a) => a.run),
  ];
  const actorStart = matchingModes.length;
  const itemStart = actorStart + matchingActors.length;
  const quickStart = itemStart + matchingItems.length;
  // With a query that matched nothing, Enter must not fire an unrelated quick action.
  const activeIndex =
    highlight !== null && highlight < actions.length ? highlight : noMatches ? -1 : 0;
  const optionId = (index: number) => `${baseId}-option-${index}`;

  const moveTo = (index: number) => {
    setHighlight(index);
    listRef.current
      ?.querySelector(`[id="${optionId(index)}"]`)
      ?.scrollIntoView?.({ block: 'nearest' });
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Close here and stop the event so the app's global Escape shortcuts
      // do not also fire while the palette owns focus.
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (actions.length === 0 || e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveTo(activeIndex < 0 ? 0 : (activeIndex + 1) % actions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveTo(activeIndex <= 0 ? actions.length - 1 : activeIndex - 1);
    } else if (e.key === 'Enter' && e.target === inputRef.current) {
      e.preventDefault();
      actions[activeIndex]?.();
    }
  };

  const optionProps = (index: number) => ({
    id: optionId(index),
    role: 'option' as const,
    'aria-selected': index === activeIndex,
    'data-active': index === activeIndex,
    onMouseMove: () => {
      if (index !== activeIndex) setHighlight(index);
    },
  });
  const highlightStyle = (index: number): CSSProperties =>
    index === activeIndex
      ? { outline: `1.5px solid ${modeTheme.accentHex}`, outlineOffset: -1.5 }
      : {};

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: OVERLAY_ENTER }}
      exit={{ opacity: 0, transition: OVERLAY_EXIT }}
      onClick={onClose}
      onKeyDown={handleKeyDown}
      className="absolute inset-0 z-50 flex items-start justify-center bg-black/75 p-3 pt-12"
    >
      <motion.div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        initial={{ opacity: 0, y: 8, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1, transition: OVERLAY_ENTER }}
        exit={{ opacity: 0, y: 6, scale: 0.98, transition: OVERLAY_EXIT }}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[82%] w-full flex-col overflow-hidden rounded-2xl shadow-2xl"
        style={{
          background: 'rgba(10, 12, 22, 0.97)',
          border: `1px solid ${modeTheme.accentHex}55`,
          boxShadow: `0 20px 50px -12px rgba(0,0,0,0.8), 0 0 28px -8px ${modeTheme.glowRgba}`,
        }}
      >
        {/* Search bar */}
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
          <Search size={15} style={{ color: modeTheme.accentHex }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHighlight(null);
            }}
            role="combobox"
            aria-label="Search modes, contacts, items and commands"
            aria-expanded="true"
            aria-controls={`${baseId}-list`}
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
            placeholder="Jump to mode, @contact, note, or command…"
            className="flex-1 bg-transparent text-xs font-medium text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close command palette"
            className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X size={14} />
          </button>
        </div>

        {/* Results */}
        <div
          ref={listRef}
          id={`${baseId}-list`}
          role="listbox"
          aria-label="Results"
          className="cozy-scroll flex-1 space-y-3 overflow-y-auto p-3"
        >
          {noMatches && (
            <p role="status" className="px-1 py-2 text-center text-xs text-[var(--text-secondary)]">
              No matches for “{query.trim()}”. Try a shorter word, or pick an action below.
            </p>
          )}

          {matchingModes.length > 0 && (
            <div>
              <div className="font-mono-axiom mb-1 px-1 text-[9px] font-bold uppercase tracking-[0.16em] text-[var(--text-muted)]">
                Switch Mode
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {matchingModes.map((m, index) => {
                  const t = resolveModeTheme(m, customization);
                  const Icon = MODE_ICON_MAP[m];
                  return (
                    <button
                      key={m}
                      type="button"
                      {...optionProps(index)}
                      onClick={actions[index]}
                      className="flex cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-semibold text-[var(--text-primary)] transition hover:scale-[1.02]"
                      style={{
                        background: 'var(--surface-card)',
                        border: `1px solid ${t.accentHex}44`,
                        ...highlightStyle(index),
                      }}
                    >
                      <Icon active color={t.accentHex} size={15} />
                      <span className="truncate">{t.shortLabel}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {matchingActors.length > 0 && (
            <div>
              <div className="font-mono-axiom mb-1 px-1 text-[9px] font-bold uppercase tracking-[0.16em] text-[var(--text-muted)]">
                Humans & Agents
              </div>
              <div className="space-y-1">
                {matchingActors.map((actor, index) => (
                  <button
                    key={actor.actorId}
                    type="button"
                    {...optionProps(actorStart + index)}
                    onClick={actions[actorStart + index]}
                    style={highlightStyle(actorStart + index)}
                    className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition hover:bg-[var(--surface-chip)] data-[active=true]:bg-[var(--surface-chip)]"
                  >
                    <span className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
                      {actor.kind === 'agent' ? (
                        <Bot size={13} style={{ color: modeTheme.accentHex }} />
                      ) : (
                        <User size={13} style={{ color: modeTheme.accentHex }} />
                      )}
                      <span>{actor.displayName}</span>
                      <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                        {actor.handle}
                      </span>
                    </span>
                    <span className="font-mono-axiom text-[9px] uppercase text-[var(--text-muted)]">
                      {actor.kind === 'agent' ? 'Handoff' : 'Mail'}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {matchingItems.length > 0 && (
            <div>
              <div className="font-mono-axiom mb-1 px-1 text-[9px] font-bold uppercase tracking-[0.16em] text-[var(--text-muted)]">
                Workspace Items
              </div>
              <div className="space-y-1">
                {matchingItems.map((item, index) => {
                  const t = resolveModeTheme(item.mode, customization);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      {...optionProps(itemStart + index)}
                      onClick={actions[itemStart + index]}
                      style={highlightStyle(itemStart + index)}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition hover:bg-[var(--surface-chip)] data-[active=true]:bg-[var(--surface-chip)]"
                    >
                      <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                        {item.title}
                      </span>
                      <span
                        className="font-mono-axiom shrink-0 rounded-md px-1.5 py-0.5 text-[9px] uppercase"
                        style={{ background: t.softTintRgba, color: t.accentHex }}
                      >
                        {t.shortLabel}
                      </span>
                    </button>
                  );
                })}
              </div>
              {hiddenItemCount > 0 && (
                <p className="px-2.5 pt-1 text-[10px] text-[var(--text-muted)]">
                  +{hiddenItemCount} more. Keep typing to narrow the list.
                </p>
              )}
            </div>
          )}

          <div>
            <div className="font-mono-axiom mb-1 px-1 text-[9px] font-bold uppercase tracking-[0.16em] text-[var(--text-muted)]">
              Quick Actions
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {visibleQuickActions.map((action, index) => (
                <button
                  key={action.id}
                  type="button"
                  {...optionProps(quickStart + index)}
                  onClick={action.run}
                  style={highlightStyle(quickStart + index)}
                  className="flex cursor-pointer items-center gap-2 rounded-xl bg-[var(--surface-card)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:opacity-90"
                >
                  {action.icon}
                  <span>{action.label}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </motion.div>
    </motion.div>
  );
}
