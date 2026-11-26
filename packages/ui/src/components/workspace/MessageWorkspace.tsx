import { useState } from 'react';
import { motion } from 'motion/react';
import { Bot, CheckCheck, Reply, Trash2, User } from 'lucide-react';
import {
  MODE_THEMES,
  type ActorIdentity,
  type RecipientRef,
  type WorkspaceItem,
} from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';

interface MessageWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  onAckItem: (itemId: string) => Promise<void>;
  onReplyTo: (recipient: RecipientRef) => void;
  onDelete: (itemId: string) => Promise<void>;
}

type MailFilter = 'all' | 'inbox' | 'sent';

export function MessageWorkspace({
  items,
  selfIdentity,
  onAckItem,
  onReplyTo,
  onDelete,
}: MessageWorkspaceProps) {
  const [filter, setFilter] = useState<MailFilter>('all');
  const theme = MODE_THEMES.message;

  const filtered = items.filter((item) => {
    const isSentByMe =
      item.senderId === selfIdentity.actorId || item.senderHandle === selfIdentity.handle;
    if (filter === 'sent') return isSentByMe;
    if (filter === 'inbox') return !isSentByMe;
    return true;
  });

  return (
    <div className="flex flex-col gap-2.5">
      {/* Filter tabs */}
      <div className="flex items-center justify-between gap-2">
        <div
          className="inline-flex rounded-xl p-0.5"
          style={{
            background: 'var(--surface-card)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          {(['all', 'inbox', 'sent'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={cn(
                'cursor-pointer rounded-lg px-2.5 py-1 text-[11px] font-semibold capitalize transition',
                filter === tab
                  ? 'text-slate-950'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
              )}
              style={
                filter === tab
                  ? { background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})` }
                  : undefined
              }
            >
              {tab}
            </button>
          ))}
        </div>

        <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
          SWM E2E Encrypted
        </span>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
          <p className="text-xs font-semibold text-[var(--text-primary)]">
            No {filter === 'all' ? '' : filter} messages yet
          </p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Pick a @human or @agent recipient in Magic Input to send encrypted SWM mail.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {filtered.map((item) => {
            const isSentByMe =
              item.senderId === selfIdentity.actorId || item.senderHandle === selfIdentity.handle;
            const recipientLabel = item.recipient?.handle ?? '@team';
            const replyTarget: RecipientRef = isSentByMe
              ? item.recipient ?? { kind: 'team', handle: '@team', displayName: 'Team SWM' }
              : {
                  kind: item.senderKind === 'agent' ? 'agent' : 'human',
                  actorId: item.senderId,
                  handle: item.senderHandle,
                };

            return (
              <motion.div
                key={item.id}
                layout
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={SPRING_COZY}
                className="group rounded-2xl p-3"
                style={{
                  background: 'var(--surface-card)',
                  border: `1px solid ${!isSentByMe && item.status === 'active' ? `${theme.accentHex}55` : 'var(--border-subtle)'}`,
                }}
              >
                {/* Sender -> Recipient handle chips */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span
                      className="font-mono-axiom inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                      style={{ background: theme.softTintRgba, color: theme.accentHex }}
                    >
                      {item.senderKind === 'agent' ? <Bot size={10} /> : <User size={10} />}
                      <span>{item.senderHandle}</span>
                    </span>
                    <span className="text-[10px] text-[var(--text-muted)]">→</span>
                    <span className="font-mono-axiom inline-flex items-center gap-1 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
                      {item.recipient?.kind === 'agent' ? <Bot size={10} /> : <User size={10} />}
                      <span>{recipientLabel}</span>
                    </span>
                  </div>

                  <span className="font-mono-axiom shrink-0 text-[9px] text-[var(--text-muted)]">
                    {new Date(item.createdAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>

                <h4 className="mt-1.5 text-xs font-bold text-[var(--text-primary)]">
                  {item.title}
                </h4>
                {item.body && item.body !== item.title && (
                  <p className="mt-1 whitespace-pre-wrap text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    {item.body}
                  </p>
                )}

                <div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onReplyTo(replyTarget)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Reply size={11} />
                      <span>Reply</span>
                    </button>

                    {item.status !== 'done' && (
                      <button
                        type="button"
                        onClick={() => void onAckItem(item.id)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold"
                        style={{ background: theme.softTintRgba, color: theme.accentHex }}
                      >
                        <CheckCheck size={11} />
                        <span>Ack</span>
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => void onDelete(item.id)}
                    className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-0 transition hover:text-rose-400 group-hover:opacity-100"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </motion.div>
            );
          })}
        </div>
      )}
    </div>
  );
}
