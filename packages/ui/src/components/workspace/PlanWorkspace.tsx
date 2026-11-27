import { useEffect, useState, type DragEvent } from 'react';
import { motion } from 'motion/react';
import {
  GripVertical,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import {
  MODE_THEMES,
  type ActorIdentity,
  type ChecklistStep,
  type RecipientRef,
  type TeamGroup,
  type Visibility,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { playClickTick } from '../../lib/sound';
import { cn } from '../../lib/cn';
import { AiAssistBar, invokeAiAssist } from './AiAssistBar';
import { TeamRecipientPicker, type TeamRecipientPickerValue } from './TeamRecipientPicker';

interface PlanWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  teams?: TeamGroup[];
  daemonOnline?: boolean;
  onCreatePlan?: (
    title: string,
    body: string,
    checklist: ChecklistStep[],
    target?: TeamRecipientPickerValue,
  ) => Promise<void>;
  onUpdatePlan?: (
    itemId: string,
    patch: {
      title?: string;
      body?: string;
      checklist?: ChecklistStep[];
      recipient?: RecipientRef;
      recipients?: RecipientRef[];
      visibility?: Visibility;
    },
  ) => Promise<void>;
  onUpdateChecklist: (itemId: string, checklist: ChecklistStep[]) => Promise<void>;
  onAnchorVm: (itemId: string) => Promise<void>;
  onReorderItems?: (mode: WorkspaceMode, orderedIds: string[]) => Promise<void>;
  onDelete: (itemId: string) => Promise<void>;
  onPopoverOpenChange?: (open: boolean) => void;
}

export function PlanWorkspace({
  items,
  selfIdentity,
  contacts,
  localAgents,
  teams = [],
  daemonOnline = true,
  onCreatePlan,
  onUpdatePlan,
  onUpdateChecklist,
  onAnchorVm,
  onReorderItems,
  onDelete,
  onPopoverOpenChange,
}: PlanWorkspaceProps) {
  const [newSteps, setNewSteps] = useState<Record<string, string>>({});
  const [generatingStepsId, setGeneratingStepsId] = useState<string | null>(null);
  const [aiStepsError, setAiStepsError] = useState<string | null>(null);
  const [expandedPlanIds, setExpandedPlanIds] = useState<Record<string, boolean>>({});
  const [editDetailsOpenIds, setEditDetailsOpenIds] = useState<Record<string, boolean>>({});
  const [editingBodies, setEditingBodies] = useState<Record<string, string>>({});
  const [editingTitles, setEditingTitles] = useState<Record<string, string>>({});
  const [savingMetaId, setSavingMetaId] = useState<string | null>(null);
  const [planTarget, setPlanTarget] = useState<TeamRecipientPickerValue>({
    visibility: 'private',
    recipients: [
      { kind: 'self', actorId: selfIdentity.actorId, handle: selfIdentity.handle, displayName: 'Only Me' },
    ],
  });

  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dragDisabled, setDragDisabled] = useState(false);

  const theme = MODE_THEMES.plan;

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

  const isPlanExpanded = (item: WorkspaceItem): boolean => {
    if (item.id in expandedPlanIds) {
      return Boolean(expandedPlanIds[item.id]);
    }
    return orderedItems.length === 1;
  };

  const normalizeStepsFromText = (text: string, prefix: string): ChecklistStep[] => {
    const lines = text
      .split(/\n|;|•/)
      .map((s) => s.replace(/^\s*(?:\d+[.)]|[-*])\s*/, '').trim())
      .filter((s) => s.length > 0);
    return lines.map((line, idx) => ({
      id: `${prefix}_${Date.now().toString(36)}_${idx}`,
      text: line,
      done: false,
    }));
  };

  const handleAiStepsForPlan = async (item: WorkspaceItem) => {
    if (generatingStepsId) return;
    setAiStepsError(null);
    setGeneratingStepsId(item.id);
    try {
      const existingSteps = item.checklist ?? [];
      const customHint = (newSteps[item.id] ?? '').trim();
      const res = await invokeAiAssist(
        {
          mode: 'plan',
          action: 'checklist',
          prompt: (
            customHint ||
            `Generate 3-5 additional actionable checklist steps for "${item.title}" without repeating existing steps.`
          ).slice(0, 4000),
          currentTitle: item.title.slice(0, 300),
          currentBody: existingSteps
            .map((s, i) => `${i + 1}. ${s.text}`)
            .join('\n')
            .slice(0, 8000),
          context: item.body?.slice(0, 4000),
          tone: 'concise',
        },
        daemonOnline,
      );

      const generated: ChecklistStep[] =
        res.checklist && res.checklist.length > 0
          ? res.checklist.map((s, idx) => ({
              id: `step_${Date.now().toString(36)}_${idx}`,
              text: s.text,
              done: false,
            }))
          : normalizeStepsFromText(res.text, 'step');

      if (generated.length > 0) {
        const existingLower = new Set(existingSteps.map((s) => s.text.trim().toLowerCase()));
        const uniqueNew = generated.filter((s) => !existingLower.has(s.text.trim().toLowerCase()));
        const toAppend = uniqueNew.length > 0 ? uniqueNew : generated;
        setNewSteps((prev) => ({ ...prev, [item.id]: '' }));
        await onUpdateChecklist(item.id, [...existingSteps, ...toAppend]);
      }
    } catch (err) {
      setAiStepsError(err instanceof Error ? err.message : 'AI step generation failed');
    } finally {
      setGeneratingStepsId(null);
    }
  };

  const toggleStep = async (item: WorkspaceItem, stepId: string) => {
    playClickTick();
    const steps = item.checklist ?? [];
    const nowIso = new Date().toISOString();
    const updated = steps.map((s) => {
      if (s.id !== stepId) return s;
      const nextDone = !s.done;
      return {
        ...s,
        done: nextDone,
        completedBy: nextDone ? selfIdentity.handle : undefined,
        completedAt: nextDone ? nowIso : undefined,
      };
    });
    await onUpdateChecklist(item.id, updated);
  };

  const toggleExpandCard = (item: WorkspaceItem) => {
    const currentlyExpanded = isPlanExpanded(item);
    const next = !currentlyExpanded;
    if (next) {
      setEditingTitles((t) => ({ ...t, [item.id]: item.title }));
      setEditingBodies((b) => ({ ...b, [item.id]: item.body ?? '' }));
    }
    setExpandedPlanIds((prev) => ({ ...prev, [item.id]: next }));
  };

  const toggleEditDetails = (item: WorkspaceItem) => {
    const next = !editDetailsOpenIds[item.id];
    if (next) {
      setEditingTitles((t) => ({ ...t, [item.id]: item.title }));
      setEditingBodies((b) => ({ ...b, [item.id]: item.body ?? '' }));
    }
    setEditDetailsOpenIds((prev) => ({ ...prev, [item.id]: next }));
  };

  const saveExpandedDetails = async (item: WorkspaceItem) => {
    if (!onUpdatePlan) return;
    const nextTitle = (editingTitles[item.id] ?? item.title).trim() || item.title;
    const nextBody = editingBodies[item.id] ?? item.body;
    setSavingMetaId(item.id);
    try {
      await onUpdatePlan(item.id, { title: nextTitle, body: nextBody });
      setEditDetailsOpenIds((prev) => ({ ...prev, [item.id]: false }));
    } finally {
      setSavingMetaId(null);
    }
  };

  const addStep = async (item: WorkspaceItem) => {
    const label = (newSteps[item.id] ?? '').trim();
    if (!label) return;
    const steps = item.checklist ?? [];
    const next: ChecklistStep[] = [
      ...steps,
      { id: `step_${Date.now().toString(36)}`, text: label, done: false },
    ];
    setNewSteps((prev) => ({ ...prev, [item.id]: '' }));
    await onUpdateChecklist(item.id, next);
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
    const ids = orderedItems.map((it) => it.id);
    const fromIdx = ids.indexOf(sourceId);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx === -1 || toIdx === -1) return;
    const nextIds = [...ids];
    const [moved] = nextIds.splice(fromIdx, 1);
    nextIds.splice(toIdx, 0, moved);
    void onReorderItems?.('plan', nextIds);
  };

  const activeContacts = contacts.filter((c) => !c.blocked);
  const activeAgents = localAgents.filter((a) => !a.blocked);

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {/* Team SWM Target + AI Generate Plan bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono-axiom text-[10px] uppercase tracking-[0.14em] text-[var(--text-muted)]">
          New Plan Sync Target
        </span>
        <TeamRecipientPicker
          mode="plan"
          selfIdentity={selfIdentity}
          contacts={activeContacts}
          localAgents={activeAgents}
          teams={teams}
          value={planTarget}
          onChange={setPlanTarget}
          onPopoverOpenChange={onPopoverOpenChange}
        />
      </div>

      <AiAssistBar
        mode="plan"
        daemonOnline={daemonOnline}
        compact
        triggerLabel="AI Generate Plan"
        placeholder="Describe a goal or project to break into checklist steps…"
        defaultAction="checklist"
        onApply={async (res) => {
          if (!onCreatePlan) return;
          const steps =
            res.checklist && res.checklist.length > 0
              ? res.checklist.map((s, idx) => ({
                  id: s.id || `step_${Date.now().toString(36)}_${idx}`,
                  text: s.text,
                  done: Boolean(s.done),
                }))
              : normalizeStepsFromText(res.text, 'step');
          await onCreatePlan(res.title || 'AI Action Plan', res.text, steps, planTarget);
        }}
      />

      {aiStepsError && (
        <p className="rounded-xl border border-rose-400/35 bg-rose-500/12 px-2.5 py-1.5 text-[11px] text-rose-300">
          {aiStepsError}
        </p>
      )}

      {orderedItems.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
          <p className="text-xs font-semibold text-[var(--text-primary)]">No active plans yet</p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Use AI Generate Plan above or type a multi-step plan in Magic Input.
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          {orderedItems.map((item) => {
            const steps = item.checklist ?? [];
            const completedCount = steps.filter((s) => s.done).length;
            const pct = steps.length > 0 ? Math.round((completedCount / steps.length) * 100) : 0;
            const isExpanded = isPlanExpanded(item);
            const isEditOpen = Boolean(editDetailsOpenIds[item.id]);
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
                  isDragTarget && 'ring-2 ring-sky-400/70',
                )}
              >
                <motion.div
                  layout
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={SPRING_COZY}
                  className="group min-w-0 rounded-2xl p-3"
                  style={{
                    background: 'var(--surface-card)',
                    border: `1px solid ${isExpanded ? `${theme.accentHex}55` : 'var(--border-subtle)'}`,
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-1.5">
                      <span
                        title="Drag to reorder plans"
                        className="mt-0.5 shrink-0 cursor-grab text-[var(--text-muted)] opacity-55 transition hover:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
                      >
                        <GripVertical size={13} />
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="font-mono-axiom rounded-md px-1.5 py-0.5 text-[9px] font-bold"
                            style={{ background: theme.softTintRgba, color: theme.accentHex }}
                          >
                            {completedCount}/{steps.length} · {pct}%
                          </span>
                          {item.visibility !== 'private' && (
                            <span className="font-mono-axiom inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-sky-300">
                              <Users size={9} />
                              <span>
                                {itemRecipients.length > 0
                                  ? itemRecipients.map((r) => r.handle).slice(0, 2).join(', ') +
                                    (itemRecipients.length > 2 ? ` +${itemRecipients.length - 2}` : '')
                                  : 'Team SWM'}
                              </span>
                            </span>
                          )}
                          {item.dkgUal && (
                            <span className="font-mono-axiom text-[9px] text-emerald-400">
                              ● VM Anchored
                            </span>
                          )}
                        </div>
                        <h3 className="mt-1 break-words text-[13px] font-bold text-[var(--text-primary)]">
                          {item.title}
                        </h3>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        aria-label={isExpanded ? 'Collapse plan' : 'Expand plan'}
                        title={isExpanded ? 'Collapse plan' : 'Expand plan steps & details'}
                        onClick={() => toggleExpandCard(item)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-1.5 py-1 text-[10px] font-semibold text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
                      >
                        {isExpanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
                        <span>{isExpanded ? 'Collapse' : 'Expand'}</span>
                      </button>
                      {!item.dkgUal && (
                        <button
                          type="button"
                          onPointerDown={() => setDragDisabled(true)}
                          aria-label="Anchor plan to Verifiable Memory"
                          title="Anchor plan to Verifiable Memory"
                          onClick={() => void onAnchorVm(item.id)}
                          className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-65 transition hover:text-sky-400 group-hover:opacity-100"
                        >
                          <ShieldCheck size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        aria-label="Delete plan"
                        title="Delete plan"
                        onClick={() => void onDelete(item.id)}
                        className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-65 transition hover:text-rose-400 group-hover:opacity-100"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {/* Slim progress bar (always visible) */}
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-chip)]">
                    <motion.div
                      className="h-full rounded-full"
                      initial={false}
                      animate={{ width: `${pct}%` }}
                      transition={SPRING_COZY}
                      style={{
                        background: `linear-gradient(90deg, ${theme.accentHex}, ${theme.secondaryHex})`,
                      }}
                    />
                  </div>

                  {/* Expanded Content: Checklist Steps FIRST, then optional Edit Details drawer */}
                  {isExpanded && (
                    <div className="mt-2.5 flex flex-col gap-2">
                      {item.body.trim() &&
                        item.body.trim() !== item.title.trim() &&
                        !isEditOpen && (
                          <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[var(--text-secondary)]">
                            {item.body}
                          </p>
                        )}

                      {/* Interactive checklist with animated SVG pathLength checkmarks */}
                      <div className="flex flex-col gap-1">
                        {steps.length === 0 ? (
                          <p className="px-1 py-1 text-[11px] text-[var(--text-muted)]">
                            No checklist steps yet — add one below or generate with AI.
                          </p>
                        ) : (
                          steps.map((step) => (
                            <button
                              key={step.id}
                              type="button"
                              onPointerDown={() => setDragDisabled(true)}
                              onClick={() => void toggleStep(item, step.id)}
                              className="flex cursor-pointer items-start gap-2 rounded-xl px-2 py-1 text-left transition hover:bg-[var(--surface-chip)]"
                            >
                              <span
                                className="mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md border transition"
                                style={{
                                  borderColor: step.done ? theme.accentHex : 'var(--border-strong)',
                                  backgroundColor: step.done ? `${theme.accentHex}24` : 'transparent',
                                }}
                              >
                                <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                                  <motion.path
                                    d="M2.5 7.2L5.6 10.3L11.5 3.8"
                                    stroke={theme.accentHex}
                                    strokeWidth="2.1"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    initial={false}
                                    animate={{
                                      pathLength: step.done ? 1 : 0,
                                      opacity: step.done ? 1 : 0,
                                    }}
                                    transition={{ duration: 0.25, ease: 'easeOut' }}
                                  />
                                </svg>
                              </span>
                              <div className="min-w-0 flex-1">
                                <span
                                  className={cn(
                                    'block whitespace-pre-wrap break-words text-xs transition',
                                    step.done
                                      ? 'line-through text-[var(--text-muted)]'
                                      : 'text-[var(--text-primary)]',
                                  )}
                                >
                                  {step.text}
                                </span>
                                {step.done && step.completedBy && (
                                  <span className="font-mono-axiom text-[9px] text-emerald-400">
                                    completed by {step.completedBy}
                                  </span>
                                )}
                              </div>
                            </button>
                          ))
                        )}
                      </div>

                      {/* Inline add step + Edit Details toggle */}
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2">
                        <input
                          type="text"
                          value={newSteps[item.id] ?? ''}
                          onChange={(e) =>
                            setNewSteps((p) => ({ ...p, [item.id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void addStep(item);
                            }
                          }}
                          placeholder="Add step…"
                          className="min-w-[110px] flex-1 bg-transparent text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={generatingStepsId === item.id}
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={() => void handleAiStepsForPlan(item)}
                          title="Generate additional steps with AI"
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                          style={{
                            background: 'rgba(255,255,255,0.06)',
                            color: theme.accentHex,
                            border: `1px solid ${theme.accentHex}44`,
                          }}
                        >
                          {generatingStepsId === item.id ? (
                            <Loader2 size={10} className="animate-spin" />
                          ) : (
                            <Sparkles size={10} />
                          )}
                          <span>AI Steps</span>
                        </button>
                        <button
                          type="button"
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={() => void addStep(item)}
                          className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg px-2 py-0.5 text-[10px] font-semibold"
                          style={{ background: theme.softTintRgba, color: theme.accentHex }}
                        >
                          <Plus size={11} />
                          <span>Add</span>
                        </button>
                        {onUpdatePlan && (
                          <button
                            type="button"
                            onPointerDown={() => setDragDisabled(true)}
                            onClick={() => toggleEditDetails(item)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
                          >
                            <Pencil size={10} />
                            <span>{isEditOpen ? 'Hide Details' : 'Edit Details'}</span>
                          </button>
                        )}
                      </div>

                      {/* Optional Edit Details & Team Sync Drawer (below checklist) */}
                      {isEditOpen && (
                        <div
                          className="space-y-2 rounded-xl bg-[#111216] p-2.5"
                          style={{ border: `1px solid ${theme.accentHex}38` }}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.14em] text-slate-400">
                              Plan Details & Team Sync
                            </span>
                            {onUpdatePlan && (
                              <TeamRecipientPicker
                                mode="plan"
                                selfIdentity={selfIdentity}
                                contacts={activeContacts}
                                localAgents={activeAgents}
                                teams={teams}
                                value={{
                                  visibility: item.visibility,
                                  recipients: itemRecipients,
                                }}
                                onChange={(nextTarget) => {
                                  void onUpdatePlan(item.id, {
                                    visibility: nextTarget.visibility,
                                    recipient: nextTarget.recipients[0],
                                    recipients: nextTarget.recipients,
                                  });
                                }}
                                onPopoverOpenChange={onPopoverOpenChange}
                              />
                            )}
                          </div>
                          <input
                            type="text"
                            value={editingTitles[item.id] ?? item.title}
                            onChange={(e) =>
                              setEditingTitles((prev) => ({
                                ...prev,
                                [item.id]: e.target.value,
                              }))
                            }
                            placeholder="Plan title…"
                            className="w-full rounded-lg bg-[#17181f] px-2.5 py-1.5 text-xs font-semibold text-white focus:outline-none"
                            style={{ border: '1px solid rgba(255,255,255,0.08)' }}
                          />
                          <textarea
                            rows={3}
                            value={editingBodies[item.id] ?? item.body}
                            onChange={(e) =>
                              setEditingBodies((prev) => ({
                                ...prev,
                                [item.id]: e.target.value,
                              }))
                            }
                            placeholder="Detailed plan notes, milestones, or context for teammates…"
                            className="w-full resize-y rounded-lg bg-[#17181f] px-2.5 py-1.5 text-xs leading-relaxed text-slate-200 focus:outline-none"
                            style={{ border: '1px solid rgba(255,255,255,0.08)' }}
                          />
                          {onUpdatePlan && (
                            <div className="flex justify-end">
                              <button
                                type="button"
                                disabled={savingMetaId === item.id}
                                onPointerDown={() => setDragDisabled(true)}
                                onClick={() => void saveExpandedDetails(item)}
                                className="cursor-pointer rounded-lg px-2.5 py-1 text-[10px] font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-45"
                                style={{
                                  background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})`,
                                }}
                              >
                                {savingMetaId === item.id ? 'Syncing…' : 'Save & Sync Details'}
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </motion.div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
