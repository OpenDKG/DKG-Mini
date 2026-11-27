import { useEffect, useRef, useState, type DragEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlarmClock,
  BellRing,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  GripVertical,
  Plus,
  Trash2,
  Volume2,
} from 'lucide-react';
import {
  MODE_THEMES,
  type ActorIdentity,
  type TeamGroup,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { playReminderAlarm } from '../../lib/sound';
import { cn } from '../../lib/cn';
import { AiAssistBar } from './AiAssistBar';
import { TeamRecipientPicker, type TeamRecipientPickerValue } from './TeamRecipientPicker';

interface ReminderWorkspaceProps {
  items: WorkspaceItem[];
  activeAlerts: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  teams?: TeamGroup[];
  daemonOnline?: boolean;
  onCreateReminder: (
    title: string,
    dueAt: string,
    target?: TeamRecipientPickerValue,
  ) => Promise<void>;
  onDismissAlert: (itemId: string) => Promise<void>;
  onSnoozeAlert: (itemId: string, minutes?: number) => Promise<void>;
  onToggleDone: (item: WorkspaceItem) => Promise<void>;
  onReorderItems?: (mode: WorkspaceMode, orderedIds: string[]) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onPopoverOpenChange?: (open: boolean) => void;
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
  activeAlerts,
  selfIdentity,
  contacts,
  localAgents,
  teams = [],
  daemonOnline = true,
  onCreateReminder,
  onDismissAlert,
  onSnoozeAlert,
  onToggleDone,
  onReorderItems,
  onDelete,
  onPopoverOpenChange,
}: ReminderWorkspaceProps) {
  const [title, setTitle] = useState('');
  const [dueLocal, setDueLocal] = useState(() => toLocalDatetimeInputValue(getQuickDate('5m')));
  const [submitting, setSubmitting] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [schedulerOpen, setSchedulerOpen] = useState(items.length === 0);
  const userToggledSchedulerRef = useRef(false);
  const [target, setTarget] = useState<TeamRecipientPickerValue>({
    visibility: 'private',
    recipients: [
      { kind: 'self', actorId: selfIdentity.actorId, handle: selfIdentity.handle, displayName: 'Only Me' },
    ],
  });

  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dragDisabled, setDragDisabled] = useState(false);

  const theme = MODE_THEMES.reminder;

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!userToggledSchedulerRef.current) {
      setSchedulerOpen(items.length === 0);
    }
  }, [items.length]);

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
    try {
      await onCreateReminder(cleanTitle, targetDate.toISOString(), target);
      setTitle('');
      userToggledSchedulerRef.current = true;
      setSchedulerOpen(false);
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

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {/* Active Alert Banner */}
      <AnimatePresence>
        {activeAlerts.map((alertItem) => (
          <motion.div
            key={`alert-${alertItem.id}`}
            initial={{ opacity: 0, y: -10, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.95 }}
            transition={SPRING_COZY}
            className="flex flex-col gap-2 rounded-2xl p-3"
            style={{
              background:
                'linear-gradient(135deg, rgba(251, 191, 36, 0.24), rgba(249, 115, 22, 0.16))',
              border: '1px solid rgba(251, 191, 36, 0.65)',
              boxShadow: '0 0 22px -6px rgba(251, 191, 36, 0.45)',
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-2.5">
                <BellRing size={17} className="mt-0.5 shrink-0 animate-bounce text-amber-400" />
                <div className="min-w-0">
                  <p className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.16em] text-amber-300">
                    Reminder Alarm Triggered
                  </p>
                  <p className="break-words text-xs font-bold text-[var(--text-primary)]">
                    {alertItem.title}
                  </p>
                  {alertItem.body && alertItem.body !== alertItem.title && (
                    <p className="mt-0.5 break-words text-[11px] text-[var(--text-secondary)]">
                      {alertItem.body}
                    </p>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => void onSnoozeAlert(alertItem.id, 5)}
                className="cursor-pointer rounded-xl bg-black/35 px-2.5 py-1 text-[11px] font-semibold text-amber-200 transition hover:bg-black/55"
                style={{ border: '1px solid rgba(251, 191, 36, 0.35)' }}
              >
                Snooze 5m
              </button>
              <button
                type="button"
                onClick={() => void onDismissAlert(alertItem.id)}
                className="cursor-pointer rounded-xl bg-amber-400 px-2.5 py-1 text-[11px] font-bold text-slate-950 transition hover:bg-amber-300"
              >
                Acknowledge
              </button>
            </div>
          </motion.div>
        ))}
      </AnimatePresence>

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
            const overdue = Boolean(!done && dueDate && dueDate.getTime() <= nowMs);
            const isDragging = draggedId === item.id;
            const isDragTarget = dragOverId === item.id && draggedId !== item.id;

            return (
              <div
                key={item.id}
                draggable={!dragDisabled}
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
                  className="group flex min-w-0 items-center justify-between gap-2 rounded-2xl p-3"
                  style={{
                    background: 'var(--surface-card)',
                    border: `1px solid ${overdue ? 'rgba(251, 191, 36, 0.55)' : 'var(--border-subtle)'}`,
                  }}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span
                      title="Drag to reorder reminders"
                      className="shrink-0 cursor-grab text-[var(--text-muted)] opacity-55 transition hover:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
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
                    <div className="min-w-0 flex-1">
                      <p
                        className={cn(
                          'truncate text-xs font-semibold',
                          done ? 'line-through text-[var(--text-muted)]' : 'text-[var(--text-primary)]',
                        )}
                      >
                        {item.title}
                      </p>
                      {dueDate && (
                        <div className="mt-0.5 flex items-center gap-1.5">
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
                        </div>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onPointerDown={() => setDragDisabled(true)}
                    onClick={() => void onDelete(item.id)}
                    aria-label="Delete reminder"
                    title="Delete reminder"
                    className="shrink-0 cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-65 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
                  >
                    <Trash2 size={13} />
                  </button>
                </motion.div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
