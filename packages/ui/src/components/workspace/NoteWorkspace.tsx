// SPDX-License-Identifier: GPL-3.0-or-later
import { usePersistedDraft } from '../../lib/drafts';
import { useEffect, useState, type DragEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  Copy,
  GripVertical,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  type ActorIdentity,
  type AiAssistAction,
  type RecipientRef,
  type TeamGroup,
  type UiCustomization,
  type Visibility,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { cn } from '../../lib/cn';
import { DeliveryBadge } from './DeliveryBadge';
import { NoteEditor } from './NoteEditor';
import { deliveryState, ownActorKeys } from '../../lib/itemState';
import { noteEditPatch, type NoteEdit } from '../../lib/noteEdit';
import { AiAssistBar, invokeAiAssist } from './AiAssistBar';
import {
  formatRecipientSummary,
  TeamRecipientPicker,
  type TeamRecipientPickerValue,
} from './TeamRecipientPicker';

interface NoteWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  teams?: TeamGroup[];
  daemonOnline?: boolean;
  customization?: UiCustomization;
  onCreateNote?: (
    title: string,
    body: string,
    target?: TeamRecipientPickerValue,
  ) => Promise<void>;
  onUpdateNote?: (
    id: string,
    patch: {
      title?: string;
      body?: string;
      recipient?: RecipientRef;
      recipients?: RecipientRef[];
      visibility?: Visibility;
    },
  ) => Promise<void>;
  onAnchorVm: (id: string) => Promise<void>;
  onRetrySync?: (itemId: string) => Promise<void>;
  onReorderItems?: (mode: WorkspaceMode, orderedIds: string[]) => Promise<void>;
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
  teams = [],
  daemonOnline = true,
  customization,
  onCreateNote,
  onUpdateNote,
  onAnchorVm,
  onRetrySync,
  onReorderItems,
  onDelete,
  onPopoverOpenChange,
}: NoteWorkspaceProps) {
  const [query, setQuery] = usePersistedDraft('note:query', '');
  // Unsaved edits survive reloads; a note leaves this map only after a confirmed save or Cancel.
  const [edits, setEdits] = usePersistedDraft<Record<string, NoteEdit>>('note:edits', {});
  const [savingEditId, setSavingEditId] = useState<string | null>(null);
  const [editError, setEditError] = useState<{ itemId: string; message: string } | null>(null);
  const [anchoringId, setAnchoringId] = useState<string | null>(null);
  const [copiedUalId, setCopiedUalId] = useState<string | null>(null);
  const [expandedNoteIds, setExpandedNoteIds] = useState<Record<string, boolean>>({});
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
  const [pendingAiDraft, setPendingAiDraft] = usePersistedDraft<{ title: string; body: string } | null>(
    'note:pendingAiDraft',
    null,
  );
  const [aiDraftTarget, setAiDraftTarget] = useState<TeamRecipientPickerValue>({
    visibility: 'private',
    recipients: [
      { kind: 'self', actorId: selfIdentity.actorId, handle: selfIdentity.handle, displayName: 'Only Me' },
    ],
  });
  const [savingAiDraft, setSavingAiDraft] = useState(false);
  const [sharingNoteId, setSharingNoteId] = useState<string | null>(null);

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

  const theme = useResolvedModeTheme('note', customization);
  const ownKeys = ownActorKeys(selfIdentity, localAgents);

  const closeEdit = (id: string) => {
    setEdits((prev) => {
      const { [id]: _closed, ...rest } = prev;
      return rest;
    });
    setEditError((current) => (current?.itemId === id ? null : current));
  };

  const saveEdit = async (item: WorkspaceItem) => {
    const edit = edits[item.id];
    if (!edit || !onUpdateNote || savingEditId) return;
    const result = noteEditPatch(item, edit);
    if (result.kind === 'invalid') {
      setEditError({ itemId: item.id, message: result.reason });
      return;
    }
    if (result.kind === 'unchanged') {
      closeEdit(item.id);
      return;
    }
    setSavingEditId(item.id);
    setEditError(null);
    try {
      await onUpdateNote(item.id, result.patch);
      closeEdit(item.id);
    } catch (err) {
      setEditError({
        itemId: item.id,
        message: `${err instanceof Error ? err.message : 'Change not saved.'} Your edit is kept here.`,
      });
    } finally {
      setSavingEditId(null);
    }
  };

  useEffect(() => {
    const resetDragLock = () => setDragDisabled(false);
    window.addEventListener('pointerup', resetDragLock);
    return () => window.removeEventListener('pointerup', resetDragLock);
  }, []);

  const orderedItems = [...items].sort((a, b) => {
    if (a.sortOrder !== undefined || b.sortOrder !== undefined) {
      return (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER);
    }
    return 0;
  });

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

  const filtered = orderedItems.filter((item) => {
    if (!query.trim()) return true;
    const q = query.toLowerCase();
    return (
      item.title.toLowerCase().includes(q) ||
      item.body.toLowerCase().includes(q) ||
      (item.dkgUal?.toLowerCase().includes(q) ?? false)
    );
  });

  const isNoteExpanded = (item: WorkspaceItem): boolean => {
    if (item.id in edits) return true;
    if (item.id in expandedNoteIds) {
      return Boolean(expandedNoteIds[item.id]);
    }
    return filtered.length === 1;
  };

  const handleCopyUal = async (id: string, ual: string) => {
    await navigator.clipboard?.writeText(ual).catch(() => {});
    setCopiedUalId(id);
    setTimeout(() => setCopiedUalId((c) => (c === id ? null : c)), 1600);
  };

  const canReorder = !query.trim();

  const handleDragStart = (e: DragEvent<HTMLDivElement>, id: string) => {
    if (!canReorder) {
      e.preventDefault();
      return;
    }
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
    if (!canReorder || !sourceId || sourceId === targetId) return;
    const ids = orderedItems.map((it) => it.id);
    const fromIdx = ids.indexOf(sourceId);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx === -1 || toIdx === -1) return;
    const nextIds = [...ids];
    const [moved] = nextIds.splice(fromIdx, 1);
    nextIds.splice(toIdx, 0, moved);
    void onReorderItems?.('note', nextIds);
  };

  const activeContacts = contacts.filter((c) => !c.blocked);
  const activeAgents = localAgents.filter((a) => !a.blocked);

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {/* Search glass bar */}
      <div
        className="flex items-center gap-2 rounded-xl px-3 py-1.5"
        style={{
          background: 'var(--surface-card)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <Search size={13} className="shrink-0 text-[var(--text-muted)]" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search notes…"
          className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
      </div>

      {/* AI Write Note + Sharing Target */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono-axiom text-[10px] uppercase tracking-[0.14em] text-[var(--text-muted)]">
          Share with
        </span>
        <TeamRecipientPicker
          mode="note"
          selfIdentity={selfIdentity}
          contacts={activeContacts}
          localAgents={activeAgents}
          teams={teams}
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
        onApply={(res) => {
          setAiNoteError(null);
          setAiDraftTarget(createTarget);
          setPendingAiDraft({
            title: res.title || res.text.slice(0, 64),
            body: res.text,
          });
        }}
      />

      {pendingAiDraft && (
        <div
          className="rounded-2xl p-2.5"
          style={{
            background: 'var(--surface-card)',
            border: `1px solid ${theme.accentHex}55`,
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span
              className="font-mono-axiom text-[10px] font-bold uppercase tracking-[0.12em]"
              style={{ color: theme.accentHex }}
            >
              AI Note Draft — Keep Private or Send
            </span>
            <button
              type="button"
              onClick={() => setPendingAiDraft(null)}
              aria-label="Discard AI note draft"
              className="cursor-pointer rounded-md p-1 text-slate-400 hover:bg-white/[0.08] hover:text-white"
            >
              <X size={12} />
            </button>
          </div>
          <input
            type="text"
            value={pendingAiDraft.title}
            onChange={(e) =>
              setPendingAiDraft((cur) => (cur ? { ...cur, title: e.target.value } : null))
            }
            placeholder="Note title…"
            className="mt-2 w-full rounded-xl border border-white/[0.08] bg-[var(--surface-input)] px-2.5 py-1.5 text-xs font-semibold text-white placeholder:text-slate-500 focus:outline-none"
          />
          <textarea
            rows={4}
            value={pendingAiDraft.body}
            onChange={(e) =>
              setPendingAiDraft((cur) => (cur ? { ...cur, body: e.target.value } : null))
            }
            className="mt-1.5 w-full resize-y rounded-xl border border-white/[0.08] bg-[var(--surface-input)] px-2.5 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none"
          />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <TeamRecipientPicker
              mode="note"
              selfIdentity={selfIdentity}
              contacts={activeContacts}
              localAgents={activeAgents}
              teams={teams}
              value={aiDraftTarget}
              onChange={setAiDraftTarget}
              onPopoverOpenChange={onPopoverOpenChange}
            />
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={!onCreateNote || savingAiDraft || !pendingAiDraft.body.trim()}
                onClick={async () => {
                  if (!onCreateNote || !pendingAiDraft) return;
                  setSavingAiDraft(true);
                  setAiNoteError(null);
                  try {
                    await onCreateNote(
                      pendingAiDraft.title.trim() || pendingAiDraft.body.trim().slice(0, 64),
                      pendingAiDraft.body,
                      {
                        visibility: 'private',
                        recipients: [
                          {
                            kind: 'self',
                            actorId: selfIdentity.actorId,
                            handle: selfIdentity.handle,
                            displayName: 'Only Me',
                          },
                        ],
                      },
                    );
                    setPendingAiDraft(null);
                  } catch (err) {
                    setAiNoteError(err instanceof Error ? err.message : 'Failed to save AI note');
                  } finally {
                    setSavingAiDraft(false);
                  }
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-xl border border-white/[0.12] bg-white/[0.06] px-2.5 py-1 text-[10px] font-semibold text-slate-200 transition hover:bg-white/[0.12] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span>{savingAiDraft ? 'Saving…' : 'Save (Only Me)'}</span>
              </button>
              <button
                type="button"
                disabled={
                  !onCreateNote ||
                  savingAiDraft ||
                  !pendingAiDraft.body.trim() ||
                  aiDraftTarget.visibility === 'private'
                }
                title={
                  aiDraftTarget.visibility === 'private'
                    ? 'Choose a person, team, or agent beside "Only Me" to send'
                    : `Send note to ${formatRecipientSummary(aiDraftTarget.visibility, aiDraftTarget.recipients)}`
                }
                onClick={async () => {
                  if (!onCreateNote || !pendingAiDraft || aiDraftTarget.visibility === 'private') return;
                  setSavingAiDraft(true);
                  setAiNoteError(null);
                  try {
                    await onCreateNote(
                      pendingAiDraft.title.trim() || pendingAiDraft.body.trim().slice(0, 64),
                      pendingAiDraft.body,
                      aiDraftTarget,
                    );
                    setPendingAiDraft(null);
                  } catch (err) {
                    setAiNoteError(err instanceof Error ? err.message : 'Failed to send AI note');
                  } finally {
                    setSavingAiDraft(false);
                  }
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1 text-[10px] font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-40"
                style={{
                  background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})`,
                }}
              >
                <Send size={10} />
                <span>
                  {aiDraftTarget.visibility === 'private'
                    ? 'Pick recipient to Send'
                    : `Send to ${formatRecipientSummary(aiDraftTarget.visibility, aiDraftTarget.recipients)}`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {aiNoteError && (
        <p className="rounded-xl border border-rose-400/35 bg-rose-500/12 px-2.5 py-1.5 text-[11px] text-rose-300">
          {aiNoteError}
        </p>
      )}

      {filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
          <Sparkles size={20} style={{ color: theme.accentHex }} className="mb-2 opacity-80" />
          <p className="text-xs font-semibold text-[var(--text-primary)]">
            {query ? 'No matching notes' : 'No notes yet'}
          </p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Type a note in the box below. It appears here once it is saved on this device.
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          {filtered.map((item) => {
            const expanded = isNoteExpanded(item);
            const itemRecipients =
              item.recipients && item.recipients.length > 0
                ? item.recipients
                : item.recipient
                  ? [item.recipient]
                  : [];
            const isDragging = draggedId === item.id;
            const edit = edits[item.id];
            const isDragTarget = dragOverId === item.id && draggedId !== item.id;

            return (
              <div
                key={item.id}
                data-item-id={item.id}
                draggable={canReorder && armedDragId === item.id && !dragDisabled && !edit}
                onDragStart={(e) => handleDragStart(e, item.id)}
                onDragOver={(e) => {
                  if (!canReorder) return;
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
                  isDragTarget && 'ring-2 ring-emerald-400/70',
                )}
              >
                <motion.article
                  layout
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={SPRING_COZY}
                  className="group min-w-0 rounded-2xl p-3 cozy-morph"
                  style={{
                    background: 'var(--surface-card)',
                    border: `1px solid ${expanded ? `${theme.accentHex}45` : 'var(--border-subtle)'}`,
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-1.5">
                      {canReorder && (
                        <span
                          title="Drag to reorder notes"
                          onPointerDown={() => setArmedDragId(item.id)}
                          onMouseDown={() => setArmedDragId(item.id)}
                          className="select-none-chrome mt-0.5 shrink-0 cursor-grab text-[var(--text-muted)] opacity-55 transition hover:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
                        >
                          <GripVertical size={13} />
                        </span>
                      )}

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="font-mono-axiom rounded-md px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider"
                            style={{ background: theme.softTintRgba, color: theme.accentHex }}
                          >
                            {item.visibility === 'private' ? 'Private' : 'Shared'}
                          </span>
                          <DeliveryBadge
                            state={deliveryState(item, ownKeys)}
                            onRetry={onRetrySync && (() => onRetrySync(item.id))}
                          />
                          {item.visibility !== 'private' && (
                            <span className="font-mono-axiom inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-emerald-300">
                              <Users size={9} />
                              <span>{formatRecipientSummary(item.visibility, itemRecipients)}</span>
                            </span>
                          )}
                          <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                            {new Date(item.createdAt).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                        </div>
                        {edit ? (
                          <NoteEditor
                            edit={edit}
                            saving={savingEditId === item.id}
                            error={editError?.itemId === item.id ? editError.message : null}
                            accentHex={theme.accentHex}
                            onChange={(next) => setEdits((prev) => ({ ...prev, [item.id]: next }))}
                            onSave={() => void saveEdit(item)}
                            onCancel={() => closeEdit(item.id)}
                          />
                        ) : (
                          <>
                          <h3 className="mt-1 break-words [overflow-wrap:anywhere] text-[13px] font-semibold text-[var(--text-primary)]">
                            {item.title}
                          </h3>
                          {item.body.trim() && item.body.trim() !== item.title.trim() && (
                            <p
                              className={cn(
                                'mt-1 break-words [overflow-wrap:anywhere] text-xs leading-relaxed text-[var(--text-secondary)]',
                                expanded ? 'whitespace-pre-wrap' : 'line-clamp-2',
                              )}
                            >
                              {item.body}
                            </p>
                          )}
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() =>
                          setExpandedNoteIds((prev) => ({
                            ...prev,
                            [item.id]: !expanded,
                          }))
                        }
                        aria-label={expanded ? 'Collapse note' : 'Expand note'}
                        title={expanded ? 'Collapse note' : 'Expand note'}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-1.5 py-1 text-[10px] font-semibold text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
                      >
                        {expanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
                        <span>{expanded ? 'Collapse' : 'Expand'}</span>
                      </button>
                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() => void onDelete(item.id)}
                        aria-label="Delete note"
                        title="Delete note"
                        className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-65 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {/* Expanded footer: DKG UAL / AI / Anchor VM row */}
                  {expanded && (
                    <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        {item.dkgUal ? (
                          <button
                            type="button"
                            onPointerDown={() => setDragDisabled(true)}
                            onClick={() => void handleCopyUal(item.id, item.dkgUal!)}
                            className="font-mono-axiom inline-flex max-w-[200px] cursor-pointer items-center gap-1.5 truncate rounded-lg bg-[var(--surface-chip)] px-2 py-1 text-[10px] text-emerald-400 transition hover:opacity-90"
                            title={item.dkgUal}
                          >
                            {copiedUalId === item.id ? <Check size={11} /> : <Copy size={11} />}
                            <span className="truncate">{item.dkgUal}</span>
                          </button>
                        ) : (
                          <span className="font-mono-axiom min-w-0 text-[10px] text-[var(--text-muted)]">
                            {deliveryState(item, ownKeys).detail}
                          </span>
                        )}

                        <div className="flex items-center gap-1.5">
                          {onUpdateNote && !edit && (
                            <button
                              type="button"
                              onPointerDown={() => setDragDisabled(true)}
                              onClick={() => {
                                setAiMenuNoteId(null);
                                setEdits((prev) => ({
                                  ...prev,
                                  [item.id]: {
                                    title: item.title,
                                    body: item.body,
                                    fromTitle: item.title,
                                    fromBody: item.body,
                                  },
                                }));
                              }}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-2 py-1 text-[10px] font-semibold text-slate-200 transition hover:bg-white/[0.12] hover:text-white"
                            >
                              <Pencil size={10} />
                              <span>Edit</span>
                            </button>
                          )}
                          {/* AI rewrites the saved note, so it waits until the hand edit is done. */}
                          {onUpdateNote && !edit && (
                            <button
                              type="button"
                              onPointerDown={() => setDragDisabled(true)}
                              onClick={() =>
                                setAiMenuNoteId((cur) => (cur === item.id ? null : item.id))
                              }
                              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold transition hover:brightness-110"
                              style={{
                                background:
                                  aiMenuNoteId === item.id
                                    ? theme.softTintRgba
                                    : 'rgba(255,255,255,0.06)',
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

                          {onUpdateNote && !edit && (
                            <button
                              type="button"
                              onPointerDown={() => setDragDisabled(true)}
                              onClick={() =>
                                setSharingNoteId((cur) => (cur === item.id ? null : item.id))
                              }
                              className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-2 py-1 text-[10px] font-semibold text-slate-200 transition hover:bg-white/[0.12] hover:text-white"
                            >
                              <Send size={10} style={{ color: theme.accentHex }} />
                              <span>Send</span>
                            </button>
                          )}

                          {!item.dkgUal && (
                            <button
                              type="button"
                              disabled={anchoringId === item.id}
                              onPointerDown={() => setDragDisabled(true)}
                              onClick={async () => {
                                setAnchoringId(item.id);
                                try {
                                  await onAnchorVm(item.id);
                                } finally {
                                  setAnchoringId(null);
                                }
                              }}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-45"
                              style={{
                                background: theme.softTintRgba,
                                color: theme.accentHex,
                                border: `1px solid ${theme.accentHex}44`,
                              }}
                            >
                              <ShieldCheck size={11} />
                              <span>{anchoringId === item.id ? 'Saving…' : 'Save on-chain'}</span>
                            </button>
                          )}
                        </div>
                      </div>

                      <AnimatePresence>
                        {sharingNoteId === item.id && onUpdateNote && (
                          <div
                            onPointerDown={() => setDragDisabled(true)}
                            className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-black/25 p-2"
                          >
                            <span className="font-mono-axiom text-[10px] text-slate-400">
                              Share note with:
                            </span>
                            <TeamRecipientPicker
                              mode="note"
                              selfIdentity={selfIdentity}
                              contacts={activeContacts}
                              localAgents={activeAgents}
                              teams={teams}
                              value={{
                                visibility: item.visibility,
                                recipients: item.recipients ?? [],
                              }}
                              onChange={async (nextTarget) => {
                                await onUpdateNote(item.id, {
                                  visibility: nextTarget.visibility,
                                  recipients: nextTarget.recipients,
                                });
                              }}
                              onPopoverOpenChange={onPopoverOpenChange}
                            />
                          </div>
                        )}
                      </AnimatePresence>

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
                                  onPointerDown={() => setDragDisabled(true)}
                                  onClick={() => void handleNoteAiAction(item, opt)}
                                  className="cursor-pointer rounded-lg px-2 py-0.5 text-[10px] font-semibold text-slate-200 transition hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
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
                  )}
                </motion.article>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
