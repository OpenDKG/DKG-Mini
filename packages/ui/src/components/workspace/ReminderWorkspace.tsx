// SPDX-License-Identifier: GPL-3.0-or-later
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { usePersistedDraft } from '../../lib/drafts';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlarmClock,
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  GripVertical,
  Plus,
  Send,
  Trash2,
  User,
  Users,
  Volume2,
} from 'lucide-react';
import {
  type ActorIdentity,
  type RecipientRef,
  type TeamGroup,
  type UiCustomization,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { SPRING_COZY } from '../../lib/theme';
import { useMotionPaused } from '../../lib/visibility';
import { playReminderAlarm } from '../../lib/sound';
import { cn } from '../../lib/cn';
import { DeliveryBadge } from './DeliveryBadge';
import { deliveryState, ownActorKeys } from '../../lib/itemState';
import { AiAssistBar } from './AiAssistBar';
import {
  formatRecipientSummary,
  TeamRecipientPicker,
  type TeamRecipientPickerValue,
} from './TeamRecipientPicker';

interface ReminderWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  teams?: TeamGroup[];
  daemonOnline?: boolean;
  customization?: UiCustomization;
  onRetrySync?: (itemId: string) => Promise<void>;
  onCreateReminder: (
    title: string,
    dueAt: string,
    target?: TeamRecipientPickerValue,
  ) => Promise<void>;
  onSendReminder?: (itemId: string, target: TeamRecipientPickerValue) => Promise<void>;
  onUpdateDueAt?: (itemId: string, dueAtIso: string) => Promise<void>;
  onToggleDone: (item: WorkspaceItem) => Promise<void>;
  onReorderItems?: (mode: WorkspaceMode, orderedIds: string[]) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onPopoverOpenChange?: (open: boolean) => void;
}

function actorToRecipientRef(actor: ActorIdentity): RecipientRef {
  return {
    kind: actor.kind === 'agent' ? 'agent' : 'human',
    actorId: actor.actorId,
    handle: actor.handle,
    displayName: actor.displayName,
  };
}

function toLocalDatetimeInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function getQuickDate(kind: '1m' | '5m' | '15m' | '1h' | 'tomorrow10'): Date {
  const now = new Date();
  if (kind === '1m') return new Date(now.getTime() + 60_000);
  if (kind === '5m') return new Date(now.getTime() + 5 * 60_000);
  if (kind === '15m') return new Date(now.getTime() + 15 * 60_000);
  if (kind === '1h') return new Date(now.getTime() + 60 * 60_000);
  const t = new Date(now);
  t.setDate(t.getDate() + 1);
  t.setHours(10, 0, 0, 0);
  return t;
}

function formatCountdown(targetMs: number, nowMs: number): string {
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return 'Due now!';
  if (diffSec < 60) return `in ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return remMins > 0 ? `in ${hrs}h ${remMins}m` : `in ${hrs}h`;
  return `in ${Math.floor(hrs / 24)}d`;
}

export function ReminderWorkspace({
  items,
  selfIdentity,
  contacts,
  localAgents,
  teams = [],
  daemonOnline = true,
  customization,
  onCreateReminder,
  onRetrySync,
  onSendReminder,
  onUpdateDueAt,
  onToggleDone,
  onReorderItems,
  onDelete,
  onPopoverOpenChange,
}: ReminderWorkspaceProps) {
  const [title, setTitle] = usePersistedDraft('reminder:title', '');
  const [dueLocal, setDueLocal] = usePersistedDraft('reminder:dueLocal', () => toLocalDatetimeInputValue(getQuickDate('5m')));
  const [submitting, setSubmitting] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [schedulerOpen, setSchedulerOpen] = usePersistedDraft('reminder:schedulerOpen', items.length === 0);
  const userToggledSchedulerRef = useRef(false);
  const [target, setTarget] = useState<TeamRecipientPickerValue>({
    visibility: 'private',
    recipients: [
      { kind: 'self', actorId: selfIdentity.actorId, handle: selfIdentity.handle, displayName: 'Only Me' },
    ],
  });

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [editingDueId, setEditingDueId] = useState<string | null>(null);
  const [draftDueLocal, setDraftDueLocal] = useState('');
  const [savingDueId, setSavingDueId] = useState<string | null>(null);
  const [sendMenuItemId, setSendMenuItemId] = useState<string | null>(null);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [sentItemId, setSentItemId] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const sendMenuRef = useRef<HTMLDivElement | null>(null);
  const sendAnchorRef = useRef<HTMLButtonElement | null>(null);
  const prevSendOpenRef = useRef(false);
  const [sendMenuPos, setSendMenuPos] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
  }>({ top: 120, left: 24, width: 244 });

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

  const theme = useResolvedModeTheme('reminder', customization);

  // The countdown clock only ticks while someone can see it.
  const clockPaused = useMotionPaused();
  useEffect(() => {
    if (clockPaused) return;
    setNowMs(Date.now());
    const t = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(t);
  }, [clockPaused]);

  useEffect(() => {
    if (!userToggledSchedulerRef.current) {
      setSchedulerOpen(items.length === 0);
    }
  }, [items.length]);

  useEffect(() => {
    const isOpen = Boolean(sendMenuItemId && items.some((r) => r.id === sendMenuItemId));
    if (sendMenuItemId && !isOpen) {
      setSendMenuItemId(null);
    }
    if (prevSendOpenRef.current !== isOpen) {
      prevSendOpenRef.current = isOpen;
      onPopoverOpenChange?.(isOpen);
    }
  }, [sendMenuItemId, items, onPopoverOpenChange]);

  useEffect(
    () => () => {
      if (prevSendOpenRef.current) {
        prevSendOpenRef.current = false;
        onPopoverOpenChange?.(false);
      }
    },
    [onPopoverOpenChange],
  );

  useLayoutEffect(() => {
    if (!sendMenuItemId || !sendAnchorRef.current || typeof window === 'undefined') return;
    const rect = sendAnchorRef.current.getBoundingClientRect();
    const width = 244;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    if (spaceBelow >= 200 || spaceBelow >= spaceAbove) {
      setSendMenuPos({ top: rect.bottom + 6, left, width });
    } else {
      setSendMenuPos({ bottom: window.innerHeight - rect.top + 6, left, width });
    }
  }, [sendMenuItemId]);

  useEffect(() => {
    if (!sendMenuItemId) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const targetNode = e.target as Node;
      if (sendMenuRef.current?.contains(targetNode) || sendAnchorRef.current?.contains(targetNode)) {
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

  const sorted = [...items].sort((a, b) => {
    if (a.sortOrder !== undefined || b.sortOrder !== undefined) {
      return (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER);
    }
    if (a.status === 'done' && b.status !== 'done') return 1;
    if (a.status !== 'done' && b.status === 'done') return -1;
    return (a.dueAt ?? a.createdAt).localeCompare(b.dueAt ?? b.createdAt);
  });

  const handleSchedule = async (overrideDate?: Date) => {
    const cleanTitle = title.trim() || 'Quick Reminder';
    const targetDate = overrideDate ?? (dueLocal ? new Date(dueLocal) : getQuickDate('5m'));
    setSubmitting(true);
    setScheduleError(null);
    try {
      await onCreateReminder(cleanTitle, targetDate.toISOString(), target);
      setTitle('');
      userToggledSchedulerRef.current = true;
      setSchedulerOpen(false);
    } catch (err) {
      // The title and time stay in the form.
      setScheduleError(err instanceof Error ? err.message : 'Reminder not saved.');
    } finally {
      setSubmitting(false);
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
    const ids = sorted.map((it) => it.id);
    const fromIdx = ids.indexOf(sourceId);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx === -1 || toIdx === -1) return;
    const nextIds = [...ids];
    const [moved] = nextIds.splice(fromIdx, 1);
    nextIds.splice(toIdx, 0, moved);
    void onReorderItems?.('reminder', nextIds);
  };

  const activeContacts = contacts.filter((c) => !c.blocked);
  const activeAgents = localAgents.filter((a) => !a.blocked);
  const actorDirectory = new Map<string, ActorIdentity>();
  for (const actor of [...activeContacts, ...activeAgents]) {
    actorDirectory.set(actor.actorId, actor);
  }

  const handleMiniSend = async (itemId: string, sendTarget: TeamRecipientPickerValue) => {
    if (sendingId) return;
    setSendError(null);
    setSendingId(itemId);
    try {
      await onSendReminder?.(itemId, sendTarget);
      setSendMenuItemId(null);
      setSentItemId(itemId);
      setTimeout(() => {
        setSentItemId((cur) => (cur === itemId ? null : cur));
      }, 1800);
    } catch (err) {
      setSendError(
        err instanceof Error ? err.message : 'Unable to send reminder right now.',
      );
    } finally {
      setSendingId(null);
    }
  };

  const activeSendItem = sendMenuItemId
    ? sorted.find((r) => r.id === sendMenuItemId) ?? null
    : null;

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {/* Collapsible Quick Scheduler Card */}
      <div
        className="rounded-2xl p-2.5"
        style={{
          background: 'var(--surface-card)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              userToggledSchedulerRef.current = true;
              setSchedulerOpen((open) => !open);
            }}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-xl px-1 py-0.5 text-left transition hover:opacity-95"
          >
            <span
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-lg"
              style={{ background: theme.softTintRgba, color: theme.accentHex }}
            >
              <Plus size={12} />
            </span>
            <span className="text-xs font-bold text-[var(--text-primary)]">
              New Reminder
            </span>
            {schedulerOpen ? (
              <ChevronUp size={13} className="text-[var(--text-muted)]" />
            ) : (
              <ChevronDown size={13} className="text-[var(--text-muted)]" />
            )}
          </button>

          <button
            type="button"
            onClick={() => playReminderAlarm()}
            title="Test reminder alarm sound"
            className="font-mono-axiom inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-[var(--surface-chip)] px-2 py-1 text-[9px] font-semibold text-[var(--text-secondary)] hover:text-white"
            style={{ border: '1px solid var(--border-subtle)' }}
          >
            <Volume2 size={10} style={{ color: theme.accentHex }} />
            <span>Test Sound</span>
          </button>
        </div>

        <AnimatePresence initial={false}>
          {schedulerOpen && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              className="overflow-hidden"
            >
              <div className="mt-2.5 border-t border-white/[0.08] pt-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <AlarmClock size={14} style={{ color: theme.accentHex }} className="shrink-0" />
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleSchedule();
                      }
                    }}
                    placeholder="Reminder title…"
                    className="w-full rounded-xl border border-white/10 bg-[var(--surface-input)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition focus:border-amber-400/55 focus:outline-none focus:ring-1 focus:ring-amber-400/35"
                  />
                </div>

                {/* Quick Time Chips */}
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  {[
                    { id: '1m' as const, label: 'In 1m' },
                    { id: '5m' as const, label: 'In 5m' },
                    { id: '15m' as const, label: 'In 15m' },
                    { id: '1h' as const, label: 'In 1h' },
                    { id: 'tomorrow10' as const, label: 'Tomorrow 10:00' },
                  ].map((chip) => (
                    <button
                      key={chip.id}
                      type="button"
                      onClick={() => {
                        const d = getQuickDate(chip.id);
                        setDueLocal(toLocalDatetimeInputValue(d));
                      }}
                      className="font-mono-axiom cursor-pointer rounded-full px-2 py-0.5 text-[10px] font-semibold transition hover:opacity-90"
                      style={{
                        background: theme.softTintRgba,
                        color: theme.accentHex,
                        border: `1px solid ${theme.accentHex}40`,
                      }}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>

                {/* Date-time input + Schedule button */}
                <div className="mt-2 flex items-center gap-2">
                  <input
                    type="datetime-local"
                    value={dueLocal}
                    onChange={(e) => setDueLocal(e.target.value)}
                    className="font-mono-axiom flex-1 rounded-xl border border-white/10 bg-[var(--surface-input)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] scheme-dark [color-scheme:dark] focus:border-amber-400/55 focus:outline-none focus:ring-1 focus:ring-amber-400/35"
                  />
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleSchedule()}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-45"
                    style={{
                      background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})`,
                    }}
                  >
                    <Plus size={12} />
                    <span>Set</span>
                  </button>
                </div>

                {scheduleError && (
                  <p
                    role="alert"
                    className="mt-2 rounded-lg border border-amber-400/45 bg-amber-400/12 px-2 py-1.5 text-[11px] text-amber-200"
                  >
                    {scheduleError}
                  </p>
                )}

                {/* Team SWM Multi-Select Target */}
                <div className="mt-2 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-2">
                  <span className="font-mono-axiom text-[9px] uppercase tracking-[0.12em] text-[var(--text-muted)]">
                    Notify / Sync To
                  </span>
                  <TeamRecipientPicker
                    mode="reminder"
                    selfIdentity={selfIdentity}
                    contacts={activeContacts}
                    localAgents={activeAgents}
                    teams={teams}
                    value={target}
                    onChange={setTarget}
                    onPopoverOpenChange={onPopoverOpenChange}
                  />
                </div>

                {/* AI Smart Reminder (English natural language parser) */}
                <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2">
                  <AiAssistBar
                    mode="reminder"
                    daemonOnline={daemonOnline}
                    compact
                    showTone={false}
                    triggerLabel="AI Smart Reminder"
                    placeholder="e.g. Remind me tomorrow at 10:00 to review PR or in 15m…"
                    defaultAction="reminder"
                    currentTitle={title}
                    onApply={(res) => {
                      setTitle(res.title || res.text);
                      if (res.dueAt) {
                        const parsedDate = new Date(res.dueAt);
                        if (!Number.isNaN(parsedDate.getTime())) {
                          setDueLocal(toLocalDatetimeInputValue(parsedDate));
                        }
                      }
                    }}
                  />
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Anti-spam / Send Error Banner */}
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

      {/* Reminders List */}
      {sorted.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-7 text-center">
          <p className="text-xs font-semibold text-[var(--text-primary)]">No scheduled reminders</p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Pick a quick chip above or type “Remind me in 1m to check build…”
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          {sorted.map((item) => {
            const done = item.status === 'done';
            const dueDate = item.dueAt ? new Date(item.dueAt) : null;
            const dueValid = Boolean(dueDate && !Number.isNaN(dueDate.getTime()));
            const dueUnreadable = Boolean(item.dueAt && !dueValid);
            const overdue = Boolean(!done && dueValid && dueDate!.getTime() <= nowMs);
            const isEditingDue = editingDueId === item.id;
            const isExpanded = Boolean(expandedIds[item.id]);
            const isMenuOpen = sendMenuItemId === item.id;
            const justSent = sentItemId === item.id;
            const itemRecipients =
              item.recipients && item.recipients.length > 0
                ? item.recipients
                : item.recipient
                  ? [item.recipient]
                  : [];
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
                  isDragTarget && 'ring-2 ring-amber-400/70',
                )}
              >
                <motion.div
                  layout
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={SPRING_COZY}
                  className="group min-w-0 rounded-2xl p-3"
                  style={{
                    background: 'var(--surface-card)',
                    border: `1px solid ${
                      isMenuOpen || overdue
                        ? 'rgba(251, 191, 36, 0.55)'
                        : isExpanded
                          ? `${theme.accentHex}45`
                          : 'var(--border-subtle)'
                    }`,
                  }}
                >
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        title="Drag to reorder reminders"
                        onPointerDown={() => setArmedDragId(item.id)}
                        onMouseDown={() => setArmedDragId(item.id)}
                        className="select-none-chrome shrink-0 cursor-grab text-[var(--text-muted)] opacity-55 transition hover:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
                      >
                        <GripVertical size={13} />
                      </span>
                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() => void onToggleDone(item)}
                        aria-label={done ? 'Mark reminder active' : 'Mark reminder done'}
                        title={done ? 'Mark active' : 'Mark done'}
                        className={cn(
                          'flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border transition',
                          done
                            ? 'border-emerald-400 bg-emerald-400 text-slate-950'
                            : 'border-amber-400/60 hover:border-amber-400',
                        )}
                      >
                        {done && <Check size={12} strokeWidth={3} />}
                      </button>

                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() =>
                          setExpandedIds((prev) => ({
                            ...prev,
                            [item.id]: !isExpanded,
                          }))
                        }
                        className="min-w-0 flex-1 cursor-pointer text-left focus:outline-none"
                      >
                        <p
                          className={cn(
                            'text-xs font-semibold',
                            isExpanded ? 'break-words' : 'truncate',
                            done
                              ? 'line-through text-[var(--text-muted)]'
                              : 'text-[var(--text-primary)]',
                          )}
                        >
                          {item.title}
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                          {dueValid && dueDate && (
                            <span className="inline-flex items-center gap-1">
                              <Clock
                                size={10}
                                style={{ color: overdue ? '#fbbf24' : 'var(--text-muted)' }}
                              />
                              <span
                                className="font-mono-axiom text-[10px]"
                                style={{ color: overdue ? '#fbbf24' : 'var(--text-muted)' }}
                              >
                                {dueDate.toLocaleString([], {
                                  month: 'short',
                                  day: 'numeric',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                                {!done ? ` · ${formatCountdown(dueDate.getTime(), nowMs)}` : ''}
                              </span>
                            </span>
                          )}
                          {dueUnreadable && (
                            <span
                              title={`Stored value: ${item.dueAt}`}
                              className="font-mono-axiom inline-flex items-center gap-1 rounded-md border border-amber-400/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200"
                            >
                              Time not understood — set it again
                            </span>
                          )}
                          {item.visibility !== 'private' && (
                            <DeliveryBadge
                              state={deliveryState(item, ownActorKeys(selfIdentity, localAgents))}
                              onRetry={onRetrySync && (() => onRetrySync(item.id))}
                            />
                          )}
                          {justSent ? (
                            <span className="font-mono-axiom inline-flex items-center gap-0.5 rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                              <Check size={9} />
                              <span>Saved</span>
                            </span>
                          ) : (
                            item.visibility !== 'private' && (
                              <span className="font-mono-axiom inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-amber-300">
                                <Users size={9} />
                                <span>
                                  For {formatRecipientSummary(item.visibility, itemRecipients)}
                                </span>
                              </span>
                            )
                          )}
                        </div>
                      </button>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      {dueUnreadable && onUpdateDueAt && (
                        <button
                          type="button"
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDraftDueLocal(toLocalDatetimeInputValue(getQuickDate('5m')));
                            setEditingDueId((cur) => (cur === item.id ? null : item.id));
                          }}
                          className="cursor-pointer rounded-lg border border-amber-400/50 bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-200 hover:bg-amber-500/30"
                        >
                          Set time
                        </button>
                      )}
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
                        aria-label="Send reminder"
                        title="Send reminder to teammate or team"
                        className={cn(
                          'cursor-pointer rounded-lg p-1 transition hover:bg-white/[0.08]',
                          isMenuOpen
                            ? 'bg-white/[0.12] text-amber-300 opacity-100'
                            : 'text-[var(--text-muted)] opacity-75 hover:text-amber-300 group-hover:opacity-100',
                        )}
                        style={justSent ? { color: '#34d399' } : undefined}
                      >
                        {justSent ? <Check size={13} /> : <Send size={13} />}
                      </button>

                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() =>
                          setExpandedIds((prev) => ({
                            ...prev,
                            [item.id]: !isExpanded,
                          }))
                        }
                        aria-label="Toggle reminder details"
                        title={isExpanded ? 'Collapse details' : 'Expand details'}
                        className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-75 transition hover:bg-white/[0.08] hover:text-white group-hover:opacity-100"
                      >
                        {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      </button>

                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() => void onDelete(item.id)}
                        aria-label="Delete reminder"
                        title="Delete reminder"
                        className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-65 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {isEditingDue && onUpdateDueAt && (
                    <div
                      className="mt-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-amber-400/35 bg-black/25 p-2"
                      onPointerDown={() => setDragDisabled(true)}
                    >
                      <input
                        type="datetime-local"
                        aria-label="Set reminder time"
                        value={draftDueLocal}
                        onChange={(e) => setDraftDueLocal(e.target.value)}
                        className="font-mono-axiom min-w-0 flex-1 rounded-lg border border-white/15 bg-[#111216] px-2 py-1 text-[11px] text-white"
                      />
                      <button
                        type="button"
                        disabled={savingDueId === item.id || !draftDueLocal}
                        onClick={async () => {
                          const parsed = new Date(draftDueLocal);
                          if (Number.isNaN(parsed.getTime())) return;
                          setSavingDueId(item.id);
                          try {
                            await onUpdateDueAt(item.id, parsed.toISOString());
                            setEditingDueId(null);
                          } catch (err) {
                            setScheduleError(
                              err instanceof Error ? err.message : 'Failed to update reminder time.',
                            );
                          } finally {
                            setSavingDueId(null);
                          }
                        }}
                        className="cursor-pointer rounded-lg bg-amber-400 px-2 py-1 text-[10px] font-bold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
                      >
                        {savingDueId === item.id ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingDueId(null)}
                        className="cursor-pointer rounded-lg bg-white/10 px-2 py-1 text-[10px] font-semibold text-slate-200 hover:bg-white/20"
                      >
                        Cancel
                      </button>
                    </div>
                  )}

                  {/* Expanded Reminder Details */}
                  <AnimatePresence initial={false}>
                    {isExpanded && (
                      <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: 'auto' }}
                        exit={{ opacity: 0, height: 0 }}
                        className="overflow-hidden"
                      >
                        <div className="mt-2.5 space-y-2 border-t border-white/[0.08] pt-2.5 text-[11px]">
                          {item.body.trim() && (
                            <p className="whitespace-pre-wrap break-words leading-relaxed text-[var(--text-secondary)]">
                              {item.body}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-[var(--text-muted)]">
                            <span>
                              Status:{' '}
                              <strong className="font-semibold text-[var(--text-primary)]">
                                {done ? 'Done' : overdue ? 'Overdue' : 'Scheduled'}
                              </strong>
                            </span>
                            {dueValid && dueDate && (
                              <span className="font-mono-axiom">
                                Due: {dueDate.toLocaleString()}
                              </span>
                            )}
                            {dueUnreadable && (
                              <span className="font-mono-axiom text-amber-200">
                                Unreadable time: {item.dueAt}
                              </span>
                            )}
                          </div>
                          {item.visibility !== 'private' && itemRecipients.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="font-mono-axiom text-[9px] uppercase tracking-[0.12em] text-[var(--text-muted)]">
                                Shared with:
                              </span>
                              {itemRecipients.map((rec, idx) => (
                                <span
                                  key={`${rec.actorId ?? rec.handle}-${idx}`}
                                  className="font-mono-axiom rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-amber-200"
                                >
                                  {rec.displayName || rec.handle}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </motion.div>
              </div>
            );
          })}
        </div>
      )}

      {/* Portaled Mini Send Reminder Popup */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {activeSendItem && (
              <motion.div
                ref={sendMenuRef}
                initial={{ opacity: 0, y: 4, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 4, scale: 0.96 }}
                transition={SPRING_COZY}
                onClick={(e) => e.stopPropagation()}
                className="cozy-scroll fixed z-[9999] max-h-[280px] overflow-y-auto rounded-2xl p-1.5 shadow-2xl backdrop-blur-2xl"
                style={{
                  ...(sendMenuPos.top !== undefined ? { top: sendMenuPos.top } : {}),
                  ...(sendMenuPos.bottom !== undefined ? { bottom: sendMenuPos.bottom } : {}),
                  left: sendMenuPos.left,
                  width: sendMenuPos.width,
                  background: '#111216',
                  border: `1px solid ${theme.accentHex}55`,
                  boxShadow: `0 20px 48px -10px rgba(0,0,0,0.9), 0 0 22px -6px ${theme.glowRgba}`,
                }}
              >
                <div className="font-mono-axiom px-2 py-1 text-[9px] font-bold uppercase tracking-[0.15em] text-slate-400">
                  Remind Teammate / Team via SWM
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
