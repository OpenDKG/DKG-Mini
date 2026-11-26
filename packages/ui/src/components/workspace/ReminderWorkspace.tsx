import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlarmClock, BellRing, Check, Clock, Plus, Trash2 } from 'lucide-react';
import { MODE_THEMES, type WorkspaceItem } from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';

interface ReminderWorkspaceProps {
  items: WorkspaceItem[];
  activeAlerts: WorkspaceItem[];
  onCreateReminder: (title: string, dueAt: string) => Promise<void>;
  onDismissAlert: (itemId: string) => Promise<void>;
  onToggleDone: (item: WorkspaceItem) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

function toLocalDatetimeInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function getQuickDate(kind: '15m' | '1h' | 'tomorrow10'): Date {
  const now = new Date();
  if (kind === '15m') return new Date(now.getTime() + 15 * 60_000);
  if (kind === '1h') return new Date(now.getTime() + 60 * 60_000);
  const t = new Date(now);
  t.setDate(t.getDate() + 1);
  t.setHours(10, 0, 0, 0);
  return t;
}

export function ReminderWorkspace({
  items,
  activeAlerts,
  onCreateReminder,
  onDismissAlert,
  onToggleDone,
  onDelete,
}: ReminderWorkspaceProps) {
  const [title, setTitle] = useState('');
  const [dueLocal, setDueLocal] = useState(() => toLocalDatetimeInputValue(getQuickDate('1h')));
  const [submitting, setSubmitting] = useState(false);
  const theme = MODE_THEMES.reminder;

  const sorted = [...items].sort((a, b) => {
    if (a.status === 'done' && b.status !== 'done') return 1;
    if (a.status !== 'done' && b.status === 'done') return -1;
    return (a.dueAt ?? a.createdAt).localeCompare(b.dueAt ?? b.createdAt);
  });

  const handleSchedule = async (overrideDate?: Date) => {
    const cleanTitle = title.trim() || 'Quick Reminder';
    const targetDate = overrideDate ?? (dueLocal ? new Date(dueLocal) : getQuickDate('1h'));
    setSubmitting(true);
    try {
      await onCreateReminder(cleanTitle, targetDate.toISOString());
      setTitle('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* Active Alert Banner */}
      <AnimatePresence>
        {activeAlerts.map((alertItem) => (
          <motion.div
            key={`alert-${alertItem.id}`}
            initial={{ opacity: 0, y: -10, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.95 }}
            transition={SPRING_COZY}
            className="flex items-center justify-between gap-2 rounded-2xl p-3"
            style={{
              background: 'linear-gradient(135deg, rgba(251, 191, 36, 0.24), rgba(249, 115, 22, 0.16))',
              border: '1px solid rgba(251, 191, 36, 0.6)',
              boxShadow: '0 0 22px -6px rgba(251, 191, 36, 0.45)',
            }}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <BellRing size={17} className="shrink-0 animate-bounce text-amber-400" />
              <div className="min-w-0">
                <p className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.16em] text-amber-300">
                  Reminder Triggered
                </p>
                <p className="truncate text-xs font-bold text-[var(--text-primary)]">
                  {alertItem.title}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void onDismissAlert(alertItem.id)}
              className="shrink-0 cursor-pointer rounded-xl bg-amber-400 px-2.5 py-1 text-[11px] font-bold text-slate-950 transition hover:bg-amber-300"
            >
              Acknowledge
            </button>
          </motion.div>
        ))}
      </AnimatePresence>

      {/* Quick Scheduler Card */}
      <div
        className="rounded-2xl p-3"
        style={{
          background: 'var(--surface-card)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <div className="flex items-center gap-2">
          <AlarmClock size={14} style={{ color: theme.accentHex }} />
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Reminder title…"
            className="w-full bg-transparent text-xs font-medium text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
        </div>

        {/* Quick Time Chips */}
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {[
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
              className="font-mono-axiom cursor-pointer rounded-full px-2.5 py-1 text-[10px] font-semibold transition hover:opacity-90"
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
            className="font-mono-axiom flex-1 rounded-xl px-2.5 py-1 text-[11px] text-[var(--text-primary)] focus:outline-none"
            style={{
              background: 'var(--surface-input)',
              border: '1px solid var(--border-subtle)',
            }}
          />
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleSchedule()}
            className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] font-bold text-slate-950 transition disabled:opacity-50"
            style={{
              background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})`,
            }}
          >
            <Plus size={12} />
            <span>Set</span>
          </button>
        </div>
      </div>

      {/* Reminders List */}
      {sorted.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-7 text-center">
          <p className="text-xs font-semibold text-[var(--text-primary)]">No scheduled reminders</p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Pick a quick chip above or type “Remind me tomorrow at 10am…”
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {sorted.map((item) => {
            const done = item.status === 'done';
            const dueDate = item.dueAt ? new Date(item.dueAt) : null;
            const overdue = Boolean(!done && dueDate && dueDate.getTime() <= Date.now());

            return (
              <motion.div
                key={item.id}
                layout
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={SPRING_COZY}
                className="group flex items-center justify-between gap-2.5 rounded-2xl p-3"
                style={{
                  background: 'var(--surface-card)',
                  border: `1px solid ${overdue ? 'rgba(251, 191, 36, 0.5)' : 'var(--border-subtle)'}`,
                }}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => void onToggleDone(item)}
                    className={cn(
                      'flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border transition',
                      done ? 'border-emerald-400 bg-emerald-400 text-slate-950' : 'border-amber-400/60 hover:border-amber-400',
                    )}
                  >
                    {done && <Check size={12} strokeWidth={3} />}
                  </button>
                  <div className="min-w-0">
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
                        <Clock size={10} style={{ color: overdue ? '#fbbf24' : 'var(--text-muted)' }} />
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
                          {overdue ? ' · Due!' : ''}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void onDelete(item.id)}
                  className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-0 transition hover:text-rose-400 group-hover:opacity-100"
                >
                  <Trash2 size={13} />
                </button>
              </motion.div>
            );
          })}
        </div>
      )}
    </div>
  );
}
