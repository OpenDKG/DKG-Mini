// SPDX-License-Identifier: GPL-3.0-or-later
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  AlertTriangle,
  Bot,
  Check,
  GripVertical,
  Loader2,
  Pin,
  Plus,
  Send,
  Sparkles,
  Trash2,
  User,
  Users,
} from 'lucide-react';
import {
  STICKY_COLORS,
  type ActorIdentity,
  type RecipientRef,
  type StickyColor,
  type StickyMeta,
  type TeamGroup,
  type UiCustomization,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { SPRING_COZY, STICKY_PALETTE } from '../../lib/theme';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { cn } from '../../lib/cn';
import { DeliveryBadge } from './DeliveryBadge';
import { deliveryState, ownActorKeys } from '../../lib/itemState';
import { AiAssistBar, invokeAiAssist } from './AiAssistBar';
import {
  formatRecipientSummary,
  TeamRecipientPicker,
  type TeamRecipientPickerValue,
} from './TeamRecipientPicker';

interface StickyWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  teams?: TeamGroup[];
  daemonOnline?: boolean;
  customization?: UiCustomization;
  onUpdateSticky: (id: string, sticky: StickyMeta) => Promise<void>;
  onUpdateStickyContent?: (id: string, title: string, body: string) => Promise<void>;
  onQuickCreate: (color: StickyColor, target?: TeamRecipientPickerValue) => Promise<void>;
  onRetrySync?: (itemId: string) => Promise<void>;
  onCreateAiSticky?: (
    title: string,
    body: string,
    color: StickyColor,
    target?: TeamRecipientPickerValue,
  ) => Promise<void>;
  onSendSticky?: (itemId: string, target: TeamRecipientPickerValue) => Promise<void>;
  onReorderItems?: (mode: WorkspaceMode, orderedIds: string[]) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onPopoverOpenChange?: (open: boolean) => void;
}

const DEFAULT_ROTATIONS = [-2.2, 1.8, -1.2, 2.4, -1.6, 1.4];

function actorToRecipientRef(actor: ActorIdentity): RecipientRef {
  return {
    kind: actor.kind === 'agent' ? 'agent' : 'human',
    actorId: actor.actorId,
    handle: actor.handle,
    displayName: actor.displayName,
  };
}

export function StickyWorkspace({
  items,
  selfIdentity,
  contacts,
  localAgents,
  teams = [],
  daemonOnline = true,
  customization,
  onUpdateSticky,
  onUpdateStickyContent,
  onQuickCreate,
  onRetrySync,
  onCreateAiSticky,
  onSendSticky,
  onReorderItems,
  onDelete,
  onPopoverOpenChange,
}: StickyWorkspaceProps) {
  const [polishingId, setPolishingId] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [stickyTarget, setStickyTarget] = useState<TeamRecipientPickerValue>({
    visibility: 'private',
    recipients: [
      { kind: 'self', actorId: selfIdentity.actorId, handle: selfIdentity.handle, displayName: 'Only Me' },
    ],
  });

  // Mini Send popup state
  const [sendMenuItemId, setSendMenuItemId] = useState<string | null>(null);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [sentFeedbackId, setSentFeedbackId] = useState<string | null>(null);
  const sendMenuRef = useRef<HTMLDivElement | null>(null);
  const sendAnchorRef = useRef<HTMLButtonElement | null>(null);
  const prevSendOpenRef = useRef(false);
  const sentFeedbackTimerRef = useRef<number | null>(null);
  const [sendCoords, setSendCoords] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
  }>({ top: 120, left: 24, width: 244 });

  // Drag-and-drop state
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dragDisabled, setDragDisabled] = useState(false);
  const [armedDragId, setArmedDragId] = useState<string | null>(null);

  useEffect(() => {
    if (!armedDragId) return;
    const disarm = () => setArmedDragId(null);
    window.addEventListener('pointerup', disarm);
    window.addEventListener('mouseup', disarm);
    window.addEventListener('dragend', disarm);
    return () => {
      window.removeEventListener('pointerup', disarm);
      window.removeEventListener('mouseup', disarm);
      window.removeEventListener('dragend', disarm);
    };
  }, [armedDragId]);

  const [draftSticky, setDraftSticky] = useState<{ color: StickyColor; text: string } | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const draftTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (draftSticky) {
      draftTextareaRef.current?.focus();
    }
  }, [draftSticky?.color]);

  const theme = useResolvedModeTheme('sticky', customization);
  // #226 motion polish: respect reduced-motion and avoid decorative hover work.
  const prefersReducedMotion = useReducedMotion();

  const sorted = [...items].sort((a, b) => {
    if (a.sortOrder !== undefined || b.sortOrder !== undefined) {
      return (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER);
    }
    const aPin = a.sticky?.pinned ? 1 : 0;
    const bPin = b.sticky?.pinned ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    return b.createdAt.localeCompare(a.createdAt);
  });

  useEffect(() => {
    const isOpen = sendMenuItemId !== null;
    if (prevSendOpenRef.current !== isOpen) {
      prevSendOpenRef.current = isOpen;
      onPopoverOpenChange?.(isOpen);
    }
  }, [sendMenuItemId, onPopoverOpenChange]);

  useLayoutEffect(() => {
    if (!sendMenuItemId || !sendAnchorRef.current || typeof window === 'undefined') return;
    const rect = sendAnchorRef.current.getBoundingClientRect();
    const width = 244;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    if (spaceBelow >= 200 || spaceBelow >= spaceAbove) {
      setSendCoords({ top: rect.bottom + 6, left, width });
    } else {
      setSendCoords({ bottom: window.innerHeight - rect.top + 6, left, width });
    }
  }, [sendMenuItemId]);

  useEffect(() => {
    if (!sendMenuItemId) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node;
      if (sendMenuRef.current?.contains(target) || sendAnchorRef.current?.contains(target)) {
        return;
      }
      setSendMenuItemId(null);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setSendMenuItemId(null);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [sendMenuItemId]);

  useEffect(() => {
    const resetDragLock = () => setDragDisabled(false);
    window.addEventListener('pointerup', resetDragLock);
    return () => window.removeEventListener('pointerup', resetDragLock);
  }, []);

  // #226 idle-cost polish: never leave a feedback timer running after unmount.
  useEffect(
    () => () => {
      if (sentFeedbackTimerRef.current !== null) {
        window.clearTimeout(sentFeedbackTimerRef.current);
        sentFeedbackTimerRef.current = null;
      }
    },
    [],
  );

  const activeContacts = contacts.filter((c) => !c.blocked);
  const activeAgents = localAgents.filter((a) => !a.blocked);
  const actorDirectory = new Map<string, ActorIdentity>();
  for (const actor of [...activeContacts, ...activeAgents]) {
    actorDirectory.set(actor.actorId, actor);
  }

  const handleMiniSend = async (itemId: string, target: TeamRecipientPickerValue) => {
    if (sendingId) return;
    setSendError(null);
    setSendingId(itemId);
    try {
      await onSendSticky?.(itemId, target);
      setSendMenuItemId(null);
      setSentFeedbackId(itemId);
      if (sentFeedbackTimerRef.current !== null) {
        window.clearTimeout(sentFeedbackTimerRef.current);
      }
      sentFeedbackTimerRef.current = window.setTimeout(() => {
        sentFeedbackTimerRef.current = null;
        setSentFeedbackId((cur) => (cur === itemId ? null : cur));
      }, 1800);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Unable to send sticky right now.');
    } finally {
      setSendingId(null);
    }
  };

  const handlePolishSticky = async (item: WorkspaceItem) => {
    if (!onUpdateStickyContent || polishingId) return;
    setAiError(null);
    setPolishingId(item.id);
    try {
      const res = await invokeAiAssist(
        {
          mode: 'sticky',
          action: 'improve',
          prompt: 'Polish and shorten this sticky note so it is punchy and actionable.',
          currentTitle: item.title.slice(0, 300),
          currentBody: item.body.slice(0, 8000),
          tone: 'concise',
        },
        daemonOnline,
      );
      await onUpdateStickyContent(item.id, res.title || item.title, res.text);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI polish failed');
    } finally {
      setPolishingId(null);
    }
  };

  const handleDragStart = (e: DragEvent<HTMLDivElement>, id: string) => {
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest('input, textarea, select')) {
      e.preventDefault();
      return;
    }
    setDraggedId(id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
  };

  const handleDropOnCard = (e: DragEvent<HTMLDivElement>, targetId: string) => {
    e.preventDefault();
    const sourceId = draggedId || e.dataTransfer.getData('text/plain');
    setDraggedId(null);
    setDragOverId(null);
    setArmedDragId(null);
    if (!sourceId || sourceId === targetId) return;
    const ids = sorted.map((s) => s.id);
    const fromIdx = ids.indexOf(sourceId);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx === -1 || toIdx === -1) return;
    const nextIds = [...ids];
    const [moved] = nextIds.splice(fromIdx, 1);
    nextIds.splice(toIdx, 0, moved);
    void onReorderItems?.('sticky', nextIds);
  };

  const activeSendItem = sendMenuItemId
    ? sorted.find((s) => s.id === sendMenuItemId) ?? null
    : null;

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {/* Quick color bar + Team SWM Target */}
      <div
        className="flex flex-col gap-2 rounded-xl px-3 py-2"
        style={{
          background: 'var(--surface-card)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono-axiom text-[10px] uppercase tracking-[0.14em] text-[var(--text-muted)]">
            Quick Pin Sticky
          </span>
          <div className="flex items-center gap-1.5">
            {STICKY_COLORS.map((color) => {
              const palette = STICKY_PALETTE[color];
              return (
                <button
                  key={color}
                  type="button"
                  data-compact-dot="true"
                  aria-label={`New ${palette.label} sticky`}
                  title={`New ${palette.label} sticky`}
                  onClick={() => setDraftSticky({ color, text: '' })}
                  className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-white/30 transition hover:scale-110"
                  style={{ backgroundColor: palette.swatch }}
                >
                  <Plus size={10} className="text-slate-950 opacity-80" />
                </button>
              );
            })}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] pt-1.5">
          <span className="font-mono-axiom text-[9px] uppercase tracking-[0.12em] text-[var(--text-muted)]">
            Send To
          </span>
          <TeamRecipientPicker
            mode="sticky"
            selfIdentity={selfIdentity}
            contacts={activeContacts}
            localAgents={activeAgents}
            teams={teams}
            value={stickyTarget}
            onChange={setStickyTarget}
            onPopoverOpenChange={onPopoverOpenChange}
          />
        </div>
      </div>

      {/* AI Write Sticky bar */}
      <AiAssistBar
        mode="sticky"
        daemonOnline={daemonOnline}
        compact
        triggerLabel="AI Write Sticky"
        placeholder="Describe a quick sticky note (color auto-selected)…"
        defaultAction="sticky"
        onApply={async (res) => {
          if (onCreateAiSticky) {
            await onCreateAiSticky(
              res.title || res.text.slice(0, 48),
              res.text,
              res.stickyColor ?? 'sun',
              stickyTarget,
            );
          }
        }}
      />

      {aiError && (
        <p className="rounded-xl border border-rose-400/35 bg-rose-500/12 px-2.5 py-1.5 text-[11px] text-rose-300">
          {aiError}
        </p>
      )}

      {sendError && (
        <div className="flex items-start justify-between gap-2 rounded-xl border border-amber-400/45 bg-amber-400/12 px-2.5 py-2 text-[11px] text-amber-200">
          <div className="flex min-w-0 items-start gap-1.5">
            <AlertTriangle size={13} className="mt-0.5 shrink-0 text-amber-400" />
            <span className="break-words">{sendError}</span>
          </div>
          <button
            type="button"
            onClick={() => setSendError(null)}
            className="shrink-0 cursor-pointer text-[10px] font-semibold text-amber-300 hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {draftSticky && (() => {
        const draftPalette = STICKY_PALETTE[draftSticky.color];
        const saveDraft = async () => {
          const text = draftSticky.text.trim();
          if (!text || savingDraft) return;
          setSavingDraft(true);
          try {
            const firstLine = text.split(/\r?\n/)[0]?.trim() || text;
            const title = firstLine.length <= 48 ? firstLine : `${firstLine.slice(0, 45).trim()}...`;
            if (onCreateAiSticky) {
              await onCreateAiSticky(title, text, draftSticky.color, stickyTarget);
            } else {
              await onQuickCreate(draftSticky.color, stickyTarget);
            }
            setDraftSticky(null);
          } finally {
            setSavingDraft(false);
          }
        };
        return (
          <div
            className="rounded-2xl p-3"
            style={{
              background: draftPalette.darkBg,
              border: `1.5px solid ${draftPalette.accent}`,
            }}
          >
            <textarea
              ref={draftTextareaRef}
              rows={3}
              aria-label="New sticky note"
              placeholder="Write a sticky note…"
              value={draftSticky.text}
              onChange={(e) => setDraftSticky((cur) => (cur ? { ...cur, text: e.target.value } : null))}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setDraftSticky(null);
                } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void saveDraft();
                }
              }}
              className="w-full resize-none bg-transparent text-xs text-white placeholder:text-slate-400 focus:outline-none"
            />
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setDraftSticky(null)}
                className="cursor-pointer rounded-lg bg-white/10 px-2.5 py-1 text-[10px] font-semibold text-slate-200 hover:bg-white/20"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!draftSticky.text.trim() || savingDraft}
                onClick={() => void saveDraft()}
                className="cursor-pointer rounded-lg px-2.5 py-1 text-[10px] font-bold text-slate-950 disabled:cursor-not-allowed disabled:opacity-45"
                style={{ backgroundColor: draftPalette.swatch }}
              >
                {savingDraft ? 'Saving…' : 'Save Sticky'}
              </button>
            </div>
          </div>
        );
      })()}

      {sorted.length === 0 && !draftSticky ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
          <p className="text-xs font-semibold text-[var(--text-primary)]">
            Your pinboard is clean!
          </p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Click any pastel swatch above or drop a thought in Magic Input.
          </p>
        </div>
      ) : (
        <div className="grid min-w-0 grid-cols-2 gap-2.5">
          {sorted.map((item, idx) => {
            const color: StickyColor = item.sticky?.color ?? 'sun';
            const pinned = item.sticky?.pinned ?? false;
            const rot = item.sticky?.rotation ?? DEFAULT_ROTATIONS[idx % DEFAULT_ROTATIONS.length];
            const palette = STICKY_PALETTE[color];
            const itemRecipients =
              item.recipients && item.recipients.length > 0
                ? item.recipients
                : item.recipient
                  ? [item.recipient]
                  : [];
            const isMenuOpen = sendMenuItemId === item.id;
            const justSent = sentFeedbackId === item.id;
            const isDragging = draggedId === item.id;
            const isDragTarget = dragOverId === item.id && draggedId !== item.id;

            return (
              <div
                key={item.id}
                data-item-id={item.id}
                draggable={armedDragId === item.id && !dragDisabled}
                onDragStart={(e) => handleDragStart(e, item.id)}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverId !== item.id) setDragOverId(item.id);
                }}
                onDragLeave={() => {
                  if (dragOverId === item.id) setDragOverId(null);
                }}
                onDrop={(e) => handleDropOnCard(e, item.id)}
                onDragEnd={() => {
                  setDraggedId(null);
                  setDragOverId(null);
                  setArmedDragId(null);
                }}
                className={cn(
                  'min-w-0 rounded-2xl transition-opacity',
                  isDragging && 'opacity-50',
                  isDragTarget && 'ring-2 ring-amber-300/70',
                )}
              >
                <motion.div
                  layout={!prefersReducedMotion}
                  initial={prefersReducedMotion ? false : { opacity: 0, scale: 0.9, rotate: rot }}
                  animate={{ opacity: 1, scale: 1, rotate: pinned || isDragging ? 0 : rot }}
                  whileHover={
                    prefersReducedMotion ? undefined : { scale: 1.02, rotate: 0, zIndex: 10 }
                  }
                  transition={prefersReducedMotion ? { duration: 0 } : SPRING_COZY}
                  className="group relative flex min-h-[132px] min-w-0 flex-col justify-between overflow-hidden rounded-2xl p-3 shadow-md"
                  style={{
                    background: palette.darkBg,
                    border: `1px solid ${isMenuOpen ? palette.accent : palette.darkBorder}`,
                  }}
                >
                  {/* Header: Drag Grip + Pin + Send + AI Polish + Delete */}
                  <div className="flex min-w-0 items-center justify-between gap-1">
                    <div className="flex min-w-0 items-center gap-0.5">
                      <span
                        title="Drag to reorder sticky"
                        onPointerDown={() => setArmedDragId(item.id)}
                        onMouseDown={() => setArmedDragId(item.id)}
                        className="select-none-chrome cursor-grab text-[var(--text-muted)] opacity-55 transition hover:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
                      >
                        <GripVertical size={11} />
                      </span>
                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() =>
                          void onUpdateSticky(item.id, {
                            color,
                            pinned: !pinned,
                            rotation: rot,
                          })
                        }
                        aria-label={pinned ? 'Unpin sticky' : 'Pin sticky'}
                        title={pinned ? 'Unpin sticky' : 'Pin sticky to top'}
                        className={cn(
                          'inline-flex cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold transition',
                          pinned
                            ? 'bg-black/25 text-[var(--text-primary)]'
                            : 'text-[var(--text-muted)] hover:bg-black/15',
                        )}
                      >
                        <Pin
                          size={11}
                          className={pinned ? 'fill-current' : ''}
                          style={{ color: palette.accent }}
                        />
                        {pinned && <span>Pinned</span>}
                      </button>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        ref={isMenuOpen ? sendAnchorRef : undefined}
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSendError(null);
                          sendAnchorRef.current = e.currentTarget;
                          setSendMenuItemId((cur) => (cur === item.id ? null : item.id));
                        }}
                        aria-label="Send sticky"
                        title="Send sticky to teammate or team"
                        className={cn(
                          'cursor-pointer rounded-md p-1 transition hover:bg-black/20',
                          isMenuOpen
                            ? 'bg-black/25 text-white opacity-100'
                            : 'text-[var(--text-muted)] opacity-75 group-hover:opacity-100 hover:text-white',
                        )}
                        style={justSent ? { color: '#34d399' } : undefined}
                      >
                        {justSent ? <Check size={11} /> : <Send size={11} />}
                      </button>

                      {onUpdateStickyContent && (
                        <button
                          type="button"
                          disabled={polishingId === item.id}
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={() => void handlePolishSticky(item)}
                          aria-label="AI polish sticky"
                          title="AI Polish sticky"
                          className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-75 transition hover:bg-black/20 hover:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-45"
                          style={{ color: palette.accent }}
                        >
                          {polishingId === item.id ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <Sparkles size={11} />
                          )}
                        </button>
                      )}

                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() => void onDelete(item.id)}
                        aria-label="Delete sticky"
                        title="Remove sticky"
                        className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-60 transition hover:text-rose-400 group-hover:opacity-100"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  {/* Content */}
                  <div className="my-1.5 min-w-0">
                    <h4 className="break-words [overflow-wrap:anywhere] text-xs font-bold leading-snug text-[var(--text-primary)]">
                      {item.title}
                    </h4>
                    {item.body && item.body !== item.title && (
                      <p className="mt-1 line-clamp-3 break-words [overflow-wrap:anywhere] text-[11px] leading-snug text-[var(--text-secondary)]">
                        {item.body}
                      </p>
                    )}
                  </div>

                  {/* Footer: Color swatches + Shared / Sent badge */}
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 pt-1">
                    <div className="flex shrink-0 items-center gap-1">
                      {STICKY_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          aria-label={`Set ${STICKY_PALETTE[c].label} color`}
                          title={STICKY_PALETTE[c].label}
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={() =>
                            void onUpdateSticky(item.id, {
                              color: c,
                              pinned,
                              rotation: rot,
                            })
                          }
                          className={cn(
                            'h-3 w-3 cursor-pointer rounded-full transition',
                            c === color
                              ? 'scale-110 ring-2 ring-white/80'
                              : 'opacity-65 hover:opacity-100',
                          )}
                          style={{ backgroundColor: STICKY_PALETTE[c].swatch }}
                        />
                      ))}
                    </div>

                    {item.visibility !== 'private' && (
                      <DeliveryBadge
                        state={deliveryState(item, ownActorKeys(selfIdentity, localAgents))}
                        onRetry={onRetrySync && (() => onRetrySync(item.id))}
                      />
                    )}
                    {justSent ? (
                      <span className="font-mono-axiom inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                        <Check size={9} />
                        <span>Saved</span>
                      </span>
                    ) : (
                      item.visibility !== 'private' && (
                        <span
                          className="font-mono-axiom inline-flex min-w-0 max-w-[115px] items-center gap-1 rounded-full bg-black/25 px-1.5 py-0.5 text-[9px] text-[var(--text-secondary)]"
                          title={`For ${formatRecipientSummary(item.visibility, itemRecipients)}`}
                        >
                          <Users size={9} className="shrink-0" style={{ color: palette.accent }} />
                          <span className="truncate">
                            {formatRecipientSummary(item.visibility, itemRecipients)}
                          </span>
                        </span>
                      )
                    )}
                  </div>
                </motion.div>
              </div>
            );
          })}
        </div>
      )}

      {/* Portaled Mini Send Popup */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {activeSendItem && (
              <motion.div
                ref={sendMenuRef}
                initial={prefersReducedMotion ? false : { opacity: 0, y: 4, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.96 }}
                transition={prefersReducedMotion ? { duration: 0 } : SPRING_COZY}
                onClick={(e) => e.stopPropagation()}
                className="cozy-scroll fixed z-[9999] max-h-[260px] overflow-y-auto rounded-2xl p-1.5 shadow-2xl backdrop-blur-2xl"
                style={{
                  ...(sendCoords.top !== undefined ? { top: sendCoords.top } : {}),
                  ...(sendCoords.bottom !== undefined ? { bottom: sendCoords.bottom } : {}),
                  left: sendCoords.left,
                  width: sendCoords.width,
                  background: '#111216',
                  border: `1px solid ${theme.accentHex}55`,
                  boxShadow: `0 20px 48px -10px rgba(0,0,0,0.9), 0 0 22px -6px ${theme.glowRgba}`,
                }}
              >
                <div className="font-mono-axiom px-2 py-1 text-[9px] font-bold uppercase tracking-[0.15em] text-slate-400">
                  Send Sticky via SWM
                </div>

                {sendError && (
                  <div className="mx-1 mb-1.5 flex items-start gap-1.5 rounded-xl border border-amber-400/45 bg-amber-400/12 px-2 py-1.5 text-[10px] text-amber-200">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-400" />
                    <span className="break-words">{sendError}</span>
                  </div>
                )}

                <button
                  type="button"
                  disabled={sendingId === activeSendItem.id}
                  onClick={() =>
                    void handleMiniSend(activeSendItem.id, {
                      visibility: 'team_swm',
                      recipients: [{ kind: 'team', handle: '@team', displayName: 'Team SWM' }],
                    })
                  }
                  className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs text-slate-200 transition hover:bg-white/[0.07] hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="flex items-center gap-2">
                    <Users size={12} style={{ color: theme.accentHex }} />
                    <span className="font-semibold">All Team (@team)</span>
                  </span>
                  <Send size={10} className="text-slate-400" />
                </button>

                {teams.length > 0 && (
                  <>
                    <div className="my-1 border-t border-white/[0.08]" />
                    <div className="font-mono-axiom px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                      Teams
                    </div>
                    {teams.map((team) => {
                      const memberRefs: RecipientRef[] = [];
                      const seen = new Set<string>();
                      for (const id of team.memberActorIds) {
                        const actor = actorDirectory.get(id);
                        if (actor && !seen.has(actor.actorId)) {
                          seen.add(actor.actorId);
                          memberRefs.push(actorToRecipientRef(actor));
                        }
                      }
                      return (
                        <button
                          key={team.id}
                          type="button"
                          disabled={memberRefs.length === 0 || sendingId === activeSendItem.id}
                          onClick={() =>
                            void handleMiniSend(activeSendItem.id, {
                              visibility: 'team_swm',
                              recipients: memberRefs,
                            })
                          }
                          className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs text-slate-200 transition hover:bg-white/[0.07] hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Users size={11} style={{ color: theme.accentHex }} className="shrink-0" />
                            <span className="truncate font-medium">{team.name}</span>
                          </span>
                          <span className="font-mono-axiom ml-2 shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                            {memberRefs.length}
                          </span>
                        </button>
                      );
                    })}
                  </>
                )}

                <div className="my-1 border-t border-white/[0.08]" />
                <div className="font-mono-axiom px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                  Teammates & Agents
                </div>

                {activeContacts.length === 0 && activeAgents.length === 0 ? (
                  <p className="px-2.5 py-2 text-[11px] text-slate-400">
                    No active teammates or agents yet.
                  </p>
                ) : (
                  [...activeContacts, ...activeAgents].map((actor) => (
                    <button
                      key={actor.actorId}
                      type="button"
                      disabled={sendingId === activeSendItem.id}
                      onClick={() =>
                        void handleMiniSend(activeSendItem.id, {
                          visibility: 'team_swm',
                          recipients: [actorToRecipientRef(actor)],
                        })
                      }
                      className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs text-slate-200 transition hover:bg-white/[0.07] hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {actor.kind === 'agent' ? (
                          <Bot size={11} style={{ color: theme.accentHex }} className="shrink-0" />
                        ) : (
                          <User size={11} style={{ color: theme.accentHex }} className="shrink-0" />
                        )}
                        <span className="truncate">{actor.displayName || actor.handle}</span>
                      </span>
                      <span className="font-mono-axiom ml-2 shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                        {actor.kind === 'agent' ? actor.agentRuntime ?? 'agent' : 'member'}
                      </span>
                    </button>
                  ))
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}
