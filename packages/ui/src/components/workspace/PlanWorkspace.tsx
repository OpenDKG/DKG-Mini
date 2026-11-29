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
  AlertTriangle,
  Bot,
  Check,
  GripVertical,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  User,
  Users,
} from 'lucide-react';
import {
  type ActorIdentity,
  type ChecklistStep,
  type RecipientRef,
  type TeamGroup,
  type UiCustomization,
  type Visibility,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { playClickTick } from '../../lib/sound';
import { cn } from '../../lib/cn';
import { DeliveryBadge } from './DeliveryBadge';
import { deliveryState, ownActorKeys } from '../../lib/itemState';
import { AiAssistBar, invokeAiAssist } from './AiAssistBar';
import {
  formatRecipientSummary,
  TeamRecipientPicker,
  type TeamRecipientPickerValue,
} from './TeamRecipientPicker';
import { PlanCompleteCheck } from './PlanCompleteCheck';

function actorToRecipientRef(actor: ActorIdentity): RecipientRef {
  return {
    kind: actor.kind === 'agent' ? 'agent' : 'human',
    actorId: actor.actorId,
    handle: actor.handle,
    displayName: actor.displayName,
  };
}

interface PlanWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  teams?: TeamGroup[];
  daemonOnline?: boolean;
  customization?: UiCustomization;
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
  onRetrySync?: (itemId: string) => Promise<void>;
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
  customization,
  onCreatePlan,
  onUpdatePlan,
  onUpdateChecklist,
  onRetrySync,
  onAnchorVm,
  onReorderItems,
  onDelete,
  onPopoverOpenChange,
}: PlanWorkspaceProps) {
  const [newSteps, setNewSteps] = usePersistedDraft<Record<string, string>>('plan:newSteps', {});
  const [generatingStepsId, setGeneratingStepsId] = useState<string | null>(null);
  const [aiStepsError, setAiStepsError] = useState<string | null>(null);
  const [expandedPlanIds, setExpandedPlanIds] = useState<Record<string, boolean>>({});
  const [editDetailsOpenIds, setEditDetailsOpenIds] = useState<Record<string, boolean>>({});
  const [editingBodies, setEditingBodies] = usePersistedDraft<Record<string, string>>('plan:editingBodies', {});
  const [editingTitles, setEditingTitles] = usePersistedDraft<Record<string, string>>('plan:editingTitles', {});
  const [savingMetaId, setSavingMetaId] = useState<string | null>(null);
  // One step change at a time per plan, so a second click cannot undo the first.
  const [savingStepsId, setSavingStepsId] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<{ itemId: string; message: string } | null>(null);
  const [planTarget, setPlanTarget] = useState<TeamRecipientPickerValue>({
    visibility: 'private',
    recipients: [
      { kind: 'self', actorId: selfIdentity.actorId, handle: selfIdentity.handle, displayName: 'Only Me' },
    ],
  });

  // Mini DKG share popup state
  const [shareMenuItemId, setShareMenuItemId] = useState<string | null>(null);
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [sharedFeedbackId, setSharedFeedbackId] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const shareMenuRef = useRef<HTMLDivElement | null>(null);
  const shareAnchorRef = useRef<HTMLButtonElement | null>(null);
  const prevShareOpenRef = useRef(false);
  const [shareMenuPos, setShareMenuPos] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
  }>({ top: 120, left: 24, width: 256 });

  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dragDisabled, setDragDisabled] = useState(false);
  const [armedDragId, setArmedDragId] = useState<string | null>(null);

  const theme = useResolvedModeTheme('plan', customization);

  useEffect(() => {
    const isOpen = shareMenuItemId !== null;
    if (prevShareOpenRef.current !== isOpen) {
      prevShareOpenRef.current = isOpen;
      onPopoverOpenChange?.(isOpen);
    }
  }, [shareMenuItemId, onPopoverOpenChange]);

  useLayoutEffect(() => {
    if (!shareMenuItemId || !shareAnchorRef.current || typeof window === 'undefined') return;
    const rect = shareAnchorRef.current.getBoundingClientRect();
    const width = 256;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    if (spaceBelow >= 210 || spaceBelow >= spaceAbove) {
      setShareMenuPos({ top: rect.bottom + 6, left, width });
    } else {
      setShareMenuPos({ bottom: window.innerHeight - rect.top + 6, left, width });
    }
  }, [shareMenuItemId]);

  useEffect(() => {
    if (!shareMenuItemId) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node;
      if (shareMenuRef.current?.contains(target) || shareAnchorRef.current?.contains(target)) {
        return;
      }
      setShareMenuItemId(null);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setShareMenuItemId(null);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [shareMenuItemId]);

  useEffect(() => {
    const resetDragLock = () => setDragDisabled(false);
    window.addEventListener('pointerup', resetDragLock);
    return () => window.removeEventListener('pointerup', resetDragLock);
  }, []);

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
        await onUpdateChecklist(item.id, [...existingSteps, ...toAppend]);
        setNewSteps((prev) => ({ ...prev, [item.id]: '' }));
      }
    } catch (err) {
      setAiStepsError(err instanceof Error ? err.message : 'AI step generation failed');
    } finally {
      setGeneratingStepsId(null);
    }
  };

  /** Resolves true only when the daemon stored the new checklist. */
  const saveSteps = async (itemId: string, checklist: ChecklistStep[]): Promise<boolean> => {
    setSavingStepsId(itemId);
    setSaveError(null);
    try {
      await onUpdateChecklist(itemId, checklist);
      return true;
    } catch (err) {
      setSaveError({ itemId, message: err instanceof Error ? err.message : 'Step not saved.' });
      return false;
    } finally {
      setSavingStepsId(null);
    }
  };

  const toggleStep = async (item: WorkspaceItem, stepId: string) => {
    if (savingStepsId) return;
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
    await saveSteps(item.id, updated);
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
    setSaveError(null);
    try {
      await onUpdatePlan(item.id, { title: nextTitle, body: nextBody });
      setEditDetailsOpenIds((prev) => ({ ...prev, [item.id]: false }));
    } catch (err) {
      setSaveError({
        itemId: item.id,
        message: err instanceof Error ? err.message : 'Plan not saved.',
      });
    } finally {
      setSavingMetaId(null);
    }
  };

  const addStep = async (item: WorkspaceItem) => {
    const label = (newSteps[item.id] ?? '').trim();
    if (!label || savingStepsId) return;
    const steps = item.checklist ?? [];
    const next: ChecklistStep[] = [
      ...steps,
      { id: `step_${Date.now().toString(36)}`, text: label, done: false },
    ];
    if (await saveSteps(item.id, next)) {
      setNewSteps((prev) => ({ ...prev, [item.id]: '' }));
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
  const actorDirectory = new Map<string, ActorIdentity>();
  for (const actor of [...activeContacts, ...activeAgents]) {
    actorDirectory.set(actor.actorId, actor);
  }

  const handleSharePlan = async (itemId: string, nextTarget: TeamRecipientPickerValue) => {
    if (!onUpdatePlan || sharingId) return;
    setShareError(null);
    setSharingId(itemId);
    try {
      await onUpdatePlan(itemId, {
        visibility: nextTarget.visibility,
        recipient: nextTarget.recipients[0],
        recipients: nextTarget.recipients,
      });
      setShareMenuItemId(null);
      setSharedFeedbackId(itemId);
      setTimeout(() => {
        setSharedFeedbackId((cur) => (cur === itemId ? null : cur));
      }, 2000);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : 'Unable to share plan right now.');
    } finally {
      setSharingId(null);
    }
  };

  const activeShareItem = shareMenuItemId
    ? orderedItems.find((p) => p.id === shareMenuItemId) ?? null
    : null;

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

      {shareError && (
        <div className="flex items-start justify-between gap-2 rounded-xl border border-amber-400/45 bg-amber-400/12 px-2.5 py-2 text-[11px] text-amber-200">
          <div className="flex min-w-0 items-start gap-1.5">
            <AlertTriangle size={13} className="mt-0.5 shrink-0 text-amber-400" />
            <span className="break-words">{shareError}</span>
          </div>
          <button
            type="button"
            onClick={() => setShareError(null)}
            className="shrink-0 cursor-pointer text-[10px] font-semibold text-amber-300 hover:text-white"
          >
            Dismiss
          </button>
        </div>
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
            const isShareMenuOpen = shareMenuItemId === item.id;
            const justShared = sharedFeedbackId === item.id;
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
                        onPointerDown={() => setArmedDragId(item.id)}
                        onMouseDown={() => setArmedDragId(item.id)}
                        className="select-none-chrome mt-0.5 shrink-0 cursor-grab text-[var(--text-muted)] opacity-55 transition hover:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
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
                            <DeliveryBadge
                              state={deliveryState(item, ownActorKeys(selfIdentity, localAgents))}
                              onRetry={onRetrySync && (() => onRetrySync(item.id))}
                            />
                          )}
                          <PlanCompleteCheck
                            complete={steps.length > 0 && completedCount === steps.length}
                            color={theme.accentHex}
                          />
                          {justShared ? (
                            <span className="font-mono-axiom inline-flex items-center gap-1 rounded-md bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                              <Check size={9} />
                              <span>Saved</span>
                            </span>
                          ) : (
                            item.visibility !== 'private' && (
                              <span className="font-mono-axiom inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-sky-300">
                                <Users size={9} />
                                <span>
                                  {formatRecipientSummary(item.visibility, itemRecipients)}
                                </span>
                              </span>
                            )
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
                      {onUpdatePlan && (
                        <button
                          type="button"
                          ref={isShareMenuOpen ? shareAnchorRef : undefined}
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={(e) => {
                            e.stopPropagation();
                            setShareError(null);
                            shareAnchorRef.current = e.currentTarget;
                            setShareMenuItemId((cur) => (cur === item.id ? null : item.id));
                          }}
                          aria-label="Share plan via DKG"
                          title="Share plan with teammate or team over DKG node"
                          className={cn(
                            'cursor-pointer rounded-lg p-1 transition hover:bg-white/[0.12]',
                            isShareMenuOpen
                              ? 'bg-white/[0.14] text-sky-300 opacity-100'
                              : 'text-[var(--text-muted)] opacity-75 hover:text-sky-300 group-hover:opacity-100',
                          )}
                          style={justShared ? { color: '#34d399' } : undefined}
                        >
                          {justShared ? <Check size={12} /> : <Send size={12} />}
                        </button>
                      )}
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
                              disabled={savingStepsId === item.id}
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

                      {saveError?.itemId === item.id && (
                        <p
                          role="alert"
                          className="rounded-lg border border-amber-400/45 bg-amber-400/12 px-2 py-1.5 text-[11px] text-amber-200"
                        >
                          {saveError.message}
                        </p>
                      )}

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
                                  void handleSharePlan(item.id, nextTarget);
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
                                {savingMetaId === item.id ? 'Saving…' : 'Save Details'}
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

      {/* Portaled Share Plan via DKG Node Popup */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {activeShareItem && (
              <motion.div
                ref={shareMenuRef}
                initial={{ opacity: 0, y: 4, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 4, scale: 0.96 }}
                transition={SPRING_COZY}
                onClick={(e) => e.stopPropagation()}
                className="cozy-scroll fixed z-[9999] max-h-[290px] overflow-y-auto rounded-2xl p-1.5 shadow-2xl backdrop-blur-2xl"
                style={{
                  ...(shareMenuPos.top !== undefined ? { top: shareMenuPos.top } : {}),
                  ...(shareMenuPos.bottom !== undefined ? { bottom: shareMenuPos.bottom } : {}),
                  left: shareMenuPos.left,
                  width: shareMenuPos.width,
                  background: '#111216',
                  border: `1px solid ${theme.accentHex}55`,
                  boxShadow: `0 20px 48px -10px rgba(0,0,0,0.9), 0 0 22px -6px ${theme.glowRgba}`,
                }}
              >
                <div className="px-2 py-1">
                  <div className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.15em] text-slate-300">
                    Share Plan via DKG Node
                  </div>
                  <div className="mt-0.5 text-[10px] text-slate-400">
                    Selected teammates can cross off steps live
                  </div>
                </div>

                {shareError && (
                  <div className="mx-1 mb-1.5 flex items-start gap-1.5 rounded-xl border border-amber-400/45 bg-amber-400/12 px-2 py-1.5 text-[10px] text-amber-200">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-400" />
                    <span className="break-words">{shareError}</span>
                  </div>
                )}

                <button
                  type="button"
                  disabled={sharingId === activeShareItem.id}
                  onClick={() =>
                    void handleSharePlan(activeShareItem.id, {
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
                          disabled={memberRefs.length === 0 || sharingId === activeShareItem.id}
                          onClick={() =>
                            void handleSharePlan(activeShareItem.id, {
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
                      disabled={sharingId === activeShareItem.id}
                      onClick={() =>
                        void handleSharePlan(activeShareItem.id, {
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
