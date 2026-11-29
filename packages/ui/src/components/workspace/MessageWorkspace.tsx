// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  Bot,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Loader2,
  MessageSquare,
  Reply,
  Sparkles,
  Trash2,
  User,
  Users,
} from 'lucide-react';
import {
  type ActorIdentity,
  type RecipientRef,
  type UiCustomization,
  type WorkspaceItem,
} from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { cn } from '../../lib/cn';
import { DeliveryBadge } from './DeliveryBadge';
import { deliveryState, ownActorKeys } from '../../lib/itemState';
import { AiAssistBar, invokeAiAssist } from './AiAssistBar';

interface MessageWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  localAgents?: ActorIdentity[];
  daemonOnline?: boolean;
  customization?: UiCustomization;
  onRetrySync?: (itemId: string) => Promise<void>;
  onAckItem: (itemId: string) => Promise<void>;
  onReplyTo: (recipient: RecipientRef) => void;
  onDraftToMagicInput?: (text: string) => void;
  onDelete: (itemId: string) => Promise<void>;
}

type ChatFilter = 'all' | 'inbox' | 'sent';

function renderRecipientIcon(kind: RecipientRef['kind']) {
  if (kind === 'agent') return <Bot size={10} className="shrink-0" />;
  if (kind === 'team') return <Users size={10} className="shrink-0" />;
  return <User size={10} className="shrink-0" />;
}

export function MessageWorkspace({
  items,
  selfIdentity,
  localAgents = [],
  daemonOnline = false,
  customization,
  onRetrySync,
  onAckItem,
  onReplyTo,
  onDraftToMagicInput,
  onDelete,
}: MessageWorkspaceProps) {
  const [filter, setFilter] = useState<ChatFilter>('all');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [aiReplyingId, setAiReplyingId] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);

  const theme = useResolvedModeTheme('message', customization);
  const ownKeys = ownActorKeys(selfIdentity, localAgents);
  // #226 motion polish: keep the feed calm for users who ask for reduced motion.
  const prefersReducedMotion = useReducedMotion();

  const isSentItem = (item: WorkspaceItem) =>
    item.senderId === selfIdentity.actorId || item.senderHandle === selfIdentity.handle;

  const unreadCount = items.filter((item) => !isSentItem(item) && item.status === 'active').length;

  const filteredMessages = items.filter((item) => {
    const sentByMe = isSentItem(item);
    if (filter === 'sent') return sentByMe;
    if (filter === 'inbox') return !sentByMe;
    return true;
  });

  const handleAiReply = async (item: WorkspaceItem, replyTarget: RecipientRef) => {
    setAiError(null);
    onReplyTo(replyTarget);
    setAiReplyingId(item.id);
    try {
      const res = await invokeAiAssist(
        {
          mode: 'message',
          action: 'reply',
          prompt: `Draft a concise DKG Chat reply to ${replyTarget.handle} regarding "${item.title}".`.slice(
            0,
            4000,
          ),
          currentTitle: item.title.slice(0, 300),
          context: `Sender: ${item.senderHandle}\nTitle: ${item.title}\n${item.body}`.slice(0, 4000),
          tone: 'concise',
        },
        daemonOnline,
      );
      onDraftToMagicInput?.(res.text);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI reply draft failed');
    } finally {
      setAiReplyingId(null);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {/* Header: Filter Pills + Active/Unread counts */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex rounded-xl p-0.5"
          style={{
            background: '#111216',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          {(['all', 'inbox', 'sent'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={cn(
                'cursor-pointer rounded-lg px-2.5 py-1 text-[11px] font-semibold capitalize transition',
                filter === tab ? 'text-slate-950' : 'text-slate-400 hover:text-white',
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

        <div className="flex items-center gap-1.5">
          {unreadCount > 0 && (
            <span
              className="font-mono-axiom inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold"
              style={{
                background: theme.softTintRgba,
                color: theme.accentHex,
                border: `1px solid ${theme.accentHex}45`,
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: theme.accentHex }}
              />
              <span>{unreadCount} active</span>
            </span>
          )}
          <span className="font-mono-axiom text-[10px] text-slate-400">
            {filteredMessages.length} chat{filteredMessages.length === 1 ? '' : 's'}
          </span>
        </div>
      </div>

      {aiError && (
        <div className="rounded-xl border border-rose-400/35 bg-rose-500/12 px-3 py-2 text-[11px] text-rose-300">
          {aiError}
        </div>
      )}

      {/* AI Draft Bar -> MagicInput */}
      <AiAssistBar
        mode="message"
        daemonOnline={daemonOnline}
        compact
        triggerLabel="AI Draft Chat"
        placeholder="Describe a message to draft; you send it from the box below…"
        onApply={(res) => {
          onDraftToMagicInput?.(res.text);
        }}
      />

      {/* Empty State or Message Feed */}
      {filteredMessages.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-white/[0.1] bg-[#17181f]/50 px-4 py-8 text-center">
          <div
            className="mx-auto mb-2.5 flex h-9 w-9 items-center justify-center rounded-xl"
            style={{ background: theme.softTintRgba, color: theme.accentHex }}
          >
            <MessageSquare size={17} />
          </div>
          <p className="text-xs font-semibold text-white">
            {filter === 'all' ? 'DKG Chat (Humans & Bots)' : `No ${filter} messages yet`}
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-300">
            Messages for others are shared through your DKG node. Each one shows whether it has left
            this device.
          </p>
          <p className="mt-1.5 text-[10px] text-slate-400">
            Pick a @human, @agent, or @team recipient in Magic Input below to start chatting.
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-1.5">
          {filteredMessages.map((item) => {
            const sentByMe = isSentItem(item);
            const recipients: RecipientRef[] =
              item.recipients && item.recipients.length > 0
                ? item.recipients
                : item.recipient
                  ? [item.recipient]
                  : [{ kind: 'team', handle: '@team', displayName: 'Team SWM' }];
            const replyTarget: RecipientRef = sentByMe
              ? recipients[0]
              : {
                  kind: item.senderKind === 'agent' ? 'agent' : 'human',
                  actorId: item.senderId,
                  handle: item.senderHandle,
                };
            const hasDistinctBody =
              item.body.trim().length > 0 && item.body.trim() !== item.title.trim();
            const isExpanded = Boolean(expandedIds[item.id]);
            const toggleExpand = () =>
              setExpandedIds((prev) => ({ ...prev, [item.id]: !isExpanded }));
            const previewLine = hasDistinctBody
              ? `${item.title} — ${item.body}`
              : item.title || item.body;
            const isAgentSender = item.senderKind === 'agent';

            return (
              <motion.div
                key={item.id}
                data-item-id={item.id}
                layout={!prefersReducedMotion}
                initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={prefersReducedMotion ? { duration: 0 } : SPRING_COZY}
                className="group min-w-0 rounded-2xl px-3 py-2.5"
                style={{
                  background: '#17181f',
                  border: `1px solid ${
                    !sentByMe && item.status === 'active'
                      ? `${theme.accentHex}55`
                      : isExpanded
                        ? `${theme.accentHex}40`
                        : 'rgba(255, 255, 255, 0.08)'
                  }`,
                }}
              >
                {/* Header Row */}
                <div className="flex min-w-0 items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={toggleExpand}
                    className="flex min-w-0 flex-1 cursor-pointer flex-col text-left focus:outline-none"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      {!sentByMe && item.status === 'active' && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: theme.accentHex }}
                        />
                      )}
                      <span
                        className="font-mono-axiom inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                        style={{ background: theme.softTintRgba, color: theme.accentHex }}
                      >
                        {isAgentSender ? <Bot size={10} /> : <User size={10} />}
                        <span className="text-[9px] uppercase tracking-wider opacity-80">
                          {isAgentSender ? 'Agent' : 'Human'}
                        </span>
                        <span className="max-w-[105px] truncate">{item.senderHandle}</span>
                      </span>

                      <span className="shrink-0 text-[10px] text-slate-500">→</span>

                      {recipients.slice(0, 2).map((rec, idx) => (
                        <span
                          key={`${rec.handle}-${idx}`}
                          className="font-mono-axiom inline-flex min-w-0 items-center gap-1 rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-slate-300"
                        >
                          {renderRecipientIcon(rec.kind)}
                          <span className="max-w-[96px] truncate">{rec.handle}</span>
                        </span>
                      ))}
                      {recipients.length > 2 && (
                        <span className="font-mono-axiom rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                          +{recipients.length - 2}
                        </span>
                      )}

                      <DeliveryBadge
                        state={deliveryState(item, ownKeys)}
                        onRetry={onRetrySync && (() => onRetrySync(item.id))}
                      />

                      {item.status === 'done' && (
                        <span className="font-mono-axiom shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-300">
                          Done
                        </span>
                      )}
                    </div>

                    {!isExpanded && (
                      <p className="mt-1.5 truncate text-xs font-semibold text-white">
                        {previewLine}
                      </p>
                    )}
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5">
                    <span className="font-mono-axiom pr-1 text-[9px] text-slate-400">
                      {new Date(item.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleExpand();
                      }}
                      aria-label={isExpanded ? 'Collapse message' : 'Expand message'}
                      title={isExpanded ? 'Collapse message' : 'Expand message'}
                      className="cursor-pointer rounded-lg p-1 text-slate-400 transition hover:bg-white/[0.08] hover:text-white"
                    >
                      {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void onDelete(item.id);
                      }}
                      aria-label="Delete message"
                      title="Delete message"
                      className="cursor-pointer rounded-lg p-1 text-slate-400 opacity-65 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>

                {/* Expanded Body + Actions */}
                <AnimatePresence initial={false}>
                  {isExpanded && (
                    <motion.div
                      initial={prefersReducedMotion ? false : { opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
                      transition={prefersReducedMotion ? { duration: 0 } : SPRING_COZY}
                      className="overflow-hidden"
                    >
                      <div className="mt-2 border-t border-white/[0.08] pt-2">
                        <h4 className="break-words [overflow-wrap:anywhere] text-xs font-bold text-white">
                          {item.title}
                        </h4>
                        {hasDistinctBody && (
                          <p className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[11px] leading-relaxed text-slate-300">
                            {item.body}
                          </p>
                        )}

                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-white/[0.06] pt-2">
                          <button
                            type="button"
                            onClick={() => onReplyTo(replyTarget)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
                          >
                            <Reply size={11} />
                            <span>Reply</span>
                          </button>

                          <button
                            type="button"
                            disabled={aiReplyingId === item.id}
                            onClick={() => void handleAiReply(item, replyTarget)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                            style={{
                              background: theme.softTintRgba,
                              color: theme.accentHex,
                              border: `1px solid ${theme.accentHex}45`,
                            }}
                          >
                            {aiReplyingId === item.id ? (
                              <Loader2 size={10} className="animate-spin" />
                            ) : (
                              <Sparkles size={10} />
                            )}
                            <span>AI Reply</span>
                          </button>

                          {item.status !== 'done' && (
                            <button
                              type="button"
                              onClick={() => void onAckItem(item.id)}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold transition hover:brightness-110"
                              style={{ background: theme.softTintRgba, color: theme.accentHex }}
                            >
                              <CheckCheck size={11} />
                              <span>Done</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </motion.div>
            );
          })}
        </div>
      )}
    </div>
  );
}
