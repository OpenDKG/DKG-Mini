import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Check, Copy, Loader2, Search, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import {
  MODE_THEMES,
  type ActorIdentity,
  type AiAssistAction,
  type RecipientRef,
  type Visibility,
  type WorkspaceItem,
} from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { AiAssistBar, invokeAiAssist } from './AiAssistBar';
import { TeamRecipientPicker, type TeamRecipientPickerValue } from './TeamRecipientPicker';

interface NoteWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  daemonOnline?: boolean;
  onCreateNote?: (
    title: string,
    body: string,
    target?: TeamRecipientPickerValue,
  ) => Promise<void>;
  onUpdateNote?: (
    id: string,
    patch: { title?: string; body?: string; recipient?: RecipientRef; recipients?: RecipientRef[]; visibility?: Visibility },
  ) => Promise<void>;
  onAnchorVm: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onPopoverOpenChange?: (open: boolean) => void;
}

const NOTE_INLINE_AI_ACTIONS: Array<{
  id: string;
  label: string;
  action: AiAssistAction;
  prompt: string;
}> = [
  { id: 'improve', label: 'Polish', action: 'improve', prompt: 'Polish clarity, grammar, and structure of this note.' },
  { id: 'shorten', label: 'Summarize', action: 'shorten', prompt: 'Summarize this note into concise key takeaways.' },
  { id: 'expand', label: 'Expand', action: 'expand', prompt: 'Expand this note with structured details and next steps.' },
];

export function NoteWorkspace({
  items,
  selfIdentity,
  contacts,
  localAgents,
  daemonOnline = true,
  onCreateNote,
  onUpdateNote,
  onAnchorVm,
  onDelete,
  onPopoverOpenChange,
}: NoteWorkspaceProps) {
  const [query, setQuery] = useState('');
  const [anchoringId, setAnchoringId] = useState<string | null>(null);
  const [copiedUalId, setCopiedUalId] = useState<string | null>(null);
  const [aiMenuNoteId, setAiMenuNoteId] = useState<string | null>(null);
  const [aiBusyNoteId, setAiBusyNoteId] = useState<string | null>(null);
  const [aiNoteProvider, setAiNoteProvider] = useState<Record<string, string>>({});
  const [aiNoteError, setAiNoteError] = useState<string | null>(null);
  const [createTarget, setCreateTarget] = useState<TeamRecipientPickerValue>({
    visibility: 'private',
    recipients: [
      { kind: 'self', actorId: selfIdentity.actorId, handle: selfIdentity.handle, displayName: 'Only Me' },
    ],
  });
  const theme = MODE_THEMES.note;

  const handleNoteAiAction = async (
    item: WorkspaceItem,
    opt: (typeof NOTE_INLINE_AI_ACTIONS)[number],
  ) => {
    if (!onUpdateNote || aiBusyNoteId) return;
    setAiNoteError(null);
    setAiBusyNoteId(item.id);
    try {
      const res = await invokeAiAssist(
        {
          mode: 'note',
          action: opt.action,
          prompt: opt.prompt,
          currentTitle: item.title.slice(0, 300),
          currentBody: item.body.slice(0, 8000),
          tone: 'concise',
        },
        daemonOnline,
      );
      await onUpdateNote(item.id, {
        title: res.title || item.title,
        body: res.text,
      });
      setAiNoteProvider((prev) => ({ ...prev, [item.id]: res.providerUsed }));
    } catch (err) {
      setAiNoteError(err instanceof Error ? err.message : 'AI note update failed');
    } finally {
      setAiBusyNoteId(null);
    }
  };

  const filtered = items.filter((item) => {
    if (!query.trim()) return true;
    const q = query.toLowerCase();
    return (
      item.title.toLowerCase().includes(q) ||
      item.body.toLowerCase().includes(q) ||
      (item.dkgUal?.toLowerCase().includes(q) ?? false)
    );
  });

  const handleCopyUal = async (id: string, ual: string) => {
    await navigator.clipboard?.writeText(ual).catch(() => {});
    setCopiedUalId(id);
    setTimeout(() => setCopiedUalId((c) => (c === id ? null : c)), 1600);
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* Search glass bar */}
      <div
        className="flex items-center gap-2 rounded-xl px-3 py-1.5"
        style={{
          background: 'var(--surface-card)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <Search size={13} className="text-[var(--text-muted)]" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search Working Memory & notes…"
          className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
      </div>

      {/* AI Write Note + Team SWM Target */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono-axiom text-[10px] uppercase tracking-[0.14em] text-[var(--text-muted)]">
          New Note Target
        </span>
        <TeamRecipientPicker
          mode="note"
          selfIdentity={selfIdentity}
          contacts={contacts}
          localAgents={localAgents}
          value={createTarget}
          onChange={setCreateTarget}
          onPopoverOpenChange={onPopoverOpenChange}
        />
      </div>

      <AiAssistBar
        mode="note"
        daemonOnline={daemonOnline}
        compact
        triggerLabel="AI Write Note"
        placeholder="Describe a note, meeting summary, or thought to create…"
        onApply={async (res) => {
          if (onCreateNote) {
            await onCreateNote(res.title || res.text.slice(0, 64), res.text, createTarget);
          }
        }}
      />

      {aiNoteError && (
        <p className="rounded-xl border border-rose-400/35 bg-rose-500/12 px-2.5 py-1.5 text-[11px] text-rose-300">
          {aiNoteError}
        </p>
      )}

      {filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
          <Sparkles size={20} style={{ color: theme.accentHex }} className="mb-2 opacity-80" />
          <p className="text-xs font-semibold text-[var(--text-primary)]">
            {query ? 'No matching notes' : 'Working Memory is quiet'}
          </p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Type any note in Magic Input below to store in SQLite + DKG Working Memory.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {filtered.map((item) => (
            <motion.article
              key={item.id}
              layout
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={SPRING_COZY}
              className="group rounded-2xl p-3 cozy-morph"
              style={{
                background: 'var(--surface-card)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className="font-mono-axiom rounded-md px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider"
                      style={{ background: theme.softTintRgba, color: theme.accentHex }}
                    >
                      {item.visibility === 'verifiable_vm'
                        ? 'VM'
                        : item.visibility === 'team_swm'
                          ? 'SWM'
                          : 'WM'}
                    </span>
                    {item.swmSynced && (
                      <span className="font-mono-axiom text-[9px] text-emerald-400">
                        ● synced
                      </span>
                    )}
                    <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                      {new Date(item.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                  <h3 className="mt-1 text-[13px] font-semibold text-[var(--text-primary)]">
                    {item.title}
                  </h3>
                  {item.body && (
                    <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
                      {item.body}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => void onDelete(item.id)}
                  title="Delete note"
                  className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
                >
                  <Trash2 size={13} />
                </button>
              </div>

              {/* DKG UAL / AI / Anchor VM row */}
              <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2">
                <div className="flex items-center justify-between gap-2">
                  {item.dkgUal ? (
                    <button
                      type="button"
                      onClick={() => void handleCopyUal(item.id, item.dkgUal!)}
                      className="font-mono-axiom inline-flex max-w-[180px] cursor-pointer items-center gap-1.5 truncate rounded-lg bg-[var(--surface-chip)] px-2 py-1 text-[10px] text-emerald-400 transition hover:opacity-90"
                      title={item.dkgUal}
                    >
                      {copiedUalId === item.id ? <Check size={11} /> : <Copy size={11} />}
                      <span className="truncate">{item.dkgUal}</span>
                    </button>
                  ) : (
                    <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                      Local SQLite + WM
                    </span>
                  )}

                  <div className="flex items-center gap-1.5">
                    {onUpdateNote && (
                      <button
                        type="button"
                        onClick={() =>
                          setAiMenuNoteId((cur) => (cur === item.id ? null : item.id))
                        }
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold transition hover:brightness-110"
                        style={{
                          background:
                            aiMenuNoteId === item.id ? theme.softTintRgba : 'rgba(255,255,255,0.06)',
                          color: aiMenuNoteId === item.id ? theme.accentHex : '#cbd5e1',
                          border: `1px solid ${aiMenuNoteId === item.id ? `${theme.accentHex}55` : 'rgba(255,255,255,0.08)'}`,
                        }}
                      >
                        {aiBusyNoteId === item.id ? (
                          <Loader2 size={10} className="animate-spin" />
                        ) : (
                          <Sparkles size={10} style={{ color: theme.accentHex }} />
                        )}
                        <span>AI</span>
                      </button>
                    )}

                    {!item.dkgUal && (
                      <button
                        type="button"
                        disabled={anchoringId === item.id}
                        onClick={async () => {
                          setAnchoringId(item.id);
                          try {
                            await onAnchorVm(item.id);
                          } finally {
                            setAnchoringId(null);
                          }
                        }}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold transition disabled:opacity-50"
                        style={{
                          background: theme.softTintRgba,
                          color: theme.accentHex,
                          border: `1px solid ${theme.accentHex}44`,
                        }}
                      >
                        <ShieldCheck size={11} />
                        <span>{anchoringId === item.id ? 'Anchoring…' : 'Anchor VM'}</span>
                      </button>
                    )}
                  </div>
                </div>

                <AnimatePresence>
                  {aiMenuNoteId === item.id && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      className="mt-2 flex flex-wrap items-center justify-between gap-1.5 overflow-hidden rounded-xl bg-[#111216] p-1.5"
                      style={{ border: `1px solid ${theme.accentHex}45` }}
                    >
                      <div className="flex flex-wrap items-center gap-1">
                        {NOTE_INLINE_AI_ACTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={aiBusyNoteId === item.id}
                            onClick={() => void handleNoteAiAction(item, opt)}
                            className="cursor-pointer rounded-lg px-2 py-0.5 text-[10px] font-semibold text-slate-200 transition hover:text-white disabled:opacity-50"
                            style={{
                              background: theme.softTintRgba,
                              border: `1px solid ${theme.accentHex}40`,
                              color: theme.accentHex,
                            }}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      {aiNoteProvider[item.id] && (
                        <span className="font-mono-axiom rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-300">
                          {aiNoteProvider[item.id]}
                        </span>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </motion.article>
          ))}
        </div>
      )}
    </div>
  );
}
