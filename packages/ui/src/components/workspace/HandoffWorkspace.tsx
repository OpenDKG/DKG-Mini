// SPDX-License-Identifier: GPL-3.0-or-later
import { usePersistedDraft } from '../../lib/drafts';
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Globe,
  GripVertical,
  Lock,
  Maximize2,
  Minimize2,
  Play,
  Plus,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  User,
  Users,
  XCircle,
} from 'lucide-react';
import {
  type ActorIdentity,
  type AgentRuntime,
  type GuardMode,
  type GuardScanResult,
  type GuardVerdictAction,
  type HandoffRun,
  type RecipientRef,
  type TeamGroup,
  type UiCustomization,
  type Visibility,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { daemonApi } from '../../lib/api';
import { writeTauriClipboardText } from '../../lib/tauri';
import { SPRING_COZY } from '../../lib/theme';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { cn } from '../../lib/cn';
import { AiAssistBar } from './AiAssistBar';
import {
  TeamRecipientPicker,
  classifyActorRole,
  type TeamRecipientPickerValue,
} from './TeamRecipientPicker';

export interface HandoffLogLine {
  runId: string;
  itemId: string;
  level: 'info' | 'warn' | 'error';
  line: string;
  timestamp: string;
}

const NO_ACTORS: ActorIdentity[] = [];
const NO_TEAMS: TeamGroup[] = [];

function teamSlug(name: string, fallbackId: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || fallbackId;
}

function selectionKey(value: TeamRecipientPickerValue): string {
  return `${value.visibility}|${value.recipients
    .map((r) => `${r.kind}:${(r.actorId ?? '').toLowerCase()}:${r.handle.toLowerCase()}`)
    .join(',')}`;
}

interface HandoffWorkspaceProps {
  items: WorkspaceItem[];
  runs: HandoffRun[];
  logsByRun: Record<string, HandoffLogLine[]>;
  selfIdentity: ActorIdentity;
  localAgents: ActorIdentity[];
  contacts: ActorIdentity[];
  /** Optional legacy fallback, only used when `localAgents` is empty. */
  agents?: ActorIdentity[];
  teams?: TeamGroup[];
  guardMode?: GuardMode;
  daemonOnline?: boolean;
  customization?: UiCustomization;
  onCreateHandoff: (payload: {
    instructions: string;
    targetHandle: string;
    targetActorId?: string;
    targetRuntime: AgentRuntime;
    recipients: RecipientRef[];
    visibility: Visibility;
    hasLocalTarget: boolean;
    hasRemoteTarget: boolean;
    maxSteps: number;
    requireApproval: boolean;
  }) => Promise<void>;
  onRunHandoff: (itemId: string) => Promise<void>;
  onApproveRun: (runId: string) => Promise<void>;
  onRejectRun: (runId: string) => Promise<void>;
  onReorderItems?: (mode: WorkspaceMode, orderedIds: string[]) => Promise<void>;
  onDeleteItem: (itemId: string) => Promise<void>;
}

const GUARD_MODE_LABELS: Record<GuardMode, string> = {
  strict: 'Strict',
  hitl: 'HITL',
  audit: 'Audit',
};

const SCAN_VERDICT_BADGES: Record<
  GuardVerdictAction,
  { label: string; bg: string; fg: string; border: string }
> = {
  allow: {
    label: 'ALLOW',
    bg: 'rgba(52,211,153,0.16)',
    fg: '#34d399',
    border: 'rgba(52,211,153,0.40)',
  },
  flag: {
    label: 'FLAG',
    bg: 'rgba(56,189,248,0.16)',
    fg: '#38bdf8',
    border: 'rgba(56,189,248,0.40)',
  },
  quarantine: {
    label: 'QUARANTINE',
    bg: 'rgba(251,191,36,0.18)',
    fg: '#fbbf24',
    border: 'rgba(251,191,36,0.45)',
  },
  block: {
    label: 'BLOCK',
    bg: 'rgba(251,113,133,0.18)',
    fg: '#fb7185',
    border: 'rgba(251,113,133,0.48)',
  },
};

const STATUS_BADGES: Record<
  HandoffRun['status'],
  { label: string; bg: string; fg: string }
> = {
  queued: { label: 'Queued', bg: 'rgba(148,163,184,0.18)', fg: '#cbd5e1' },
  awaiting_approval: { label: 'HITL Approval', bg: 'rgba(251,191,36,0.22)', fg: '#fbbf24' },
  accepted: { label: 'Accepted', bg: 'rgba(56,189,248,0.20)', fg: '#38bdf8' },
  running: { label: 'Running', bg: 'rgba(167,139,250,0.24)', fg: '#a78bfa' },
  completed: { label: 'Completed', bg: 'rgba(52,211,153,0.22)', fg: '#34d399' },
  failed: { label: 'Failed', bg: 'rgba(251,113,133,0.22)', fg: '#fb7185' },
  circuit_broken: { label: 'Circuit Broken', bg: 'rgba(251,113,133,0.26)', fg: '#fb7185' },
  rejected: { label: 'Rejected', bg: 'rgba(148,163,184,0.16)', fg: '#94a3b8' },
};

/** Finished runs say why they ended (timed out, cancelled, interrupted by a restart, ...). */
const END_REASON_BADGES: Partial<
  Record<NonNullable<HandoffRun['endReason']>, { label: string; bg: string; fg: string }>
> = {
  timed_out: { label: 'Timed Out', bg: 'rgba(251,113,133,0.22)', fg: '#fb7185' },
  cancelled: { label: 'Cancelled', bg: 'rgba(148,163,184,0.16)', fg: '#94a3b8' },
  interrupted: { label: 'Interrupted', bg: 'rgba(251,191,36,0.18)', fg: '#fbbf24' },
  max_steps: { label: 'Step Limit', bg: 'rgba(251,113,133,0.22)', fg: '#fb7185' },
  denied: { label: 'Refused', bg: 'rgba(251,113,133,0.26)', fg: '#fb7185' },
  executor_unavailable: { label: 'Agent Offline', bg: 'rgba(251,113,133,0.22)', fg: '#fb7185' },
};

export function HandoffWorkspace({
  items,
  runs,
  logsByRun,
  selfIdentity,
  localAgents,
  contacts,
  agents,
  teams,
  guardMode = 'strict',
  daemonOnline = true,
  customization,
  onCreateHandoff,
  onRunHandoff,
  onApproveRun,
  onRejectRun,
  onReorderItems,
  onDeleteItem,
}: HandoffWorkspaceProps) {
  const [instructions, setInstructions] = usePersistedDraft('handoff:instructions', '');
  const [maxSteps, setMaxSteps] = usePersistedDraft('handoff:maxSteps', 15);
  const [requireApproval, setRequireApproval] = usePersistedDraft('handoff:requireApproval', true);
  const [composerOpen, setComposerOpen] = usePersistedDraft('handoff:composerOpen', items.length === 0);
  const userToggledComposerRef = useRef(false);

  const [expandedItemIds, setExpandedItemIds] = useState<Record<string, boolean>>({});
  const [expandedOutputIds, setExpandedOutputIds] = useState<Record<string, boolean>>({});
  const [copiedOutputId, setCopiedOutputId] = useState<string | null>(null);
  const [copiedErrorId, setCopiedErrorId] = useState<string | null>(null);
  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [retryingItemId, setRetryingItemId] = useState<string | null>(null);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<GuardScanResult | null>(null);

  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dragDisabled, setDragDisabled] = useState(false);
  const [armedDragId, setArmedDragId] = useState<string | null>(null);

  const theme = useResolvedModeTheme('handoff', customization);

  const legacyAgents = agents ?? NO_ACTORS;
  const teamList = teams ?? NO_TEAMS;

  /** Local agents only — `agents` is a legacy fallback for callers that haven't split them out. */
  const effectiveLocalAgents = useMemo(
    () => (localAgents.length > 0 ? localAgents : legacyAgents),
    [localAgents, legacyAgents],
  );

  const defaultSelection = useMemo<TeamRecipientPickerValue>(() => {
    const firstLocal = effectiveLocalAgents.find((a) => a.blocked !== true);
    if (firstLocal) {
      return {
        visibility: 'private',
        recipients: [
          {
            kind: 'agent',
            actorId: firstLocal.actorId,
            handle: firstLocal.handle,
            displayName: firstLocal.displayName,
          },
        ],
      };
    }
    const firstContact = contacts.find((c) => c.blocked !== true);
    if (firstContact) {
      return {
        visibility: 'team_swm',
        recipients: [
          {
            kind: firstContact.kind,
            actorId: firstContact.actorId,
            handle: firstContact.handle,
            displayName: firstContact.displayName,
          },
        ],
      };
    }
    const firstTeam = teamList[0];
    if (firstTeam) {
      return {
        visibility: 'team_swm',
        recipients: [
          {
            kind: 'team',
            actorId: firstTeam.id,
            handle: `@${teamSlug(firstTeam.name, firstTeam.id)}`,
            displayName: `${firstTeam.name} (${firstTeam.memberActorIds.length})`,
          },
        ],
      };
    }
    return {
      visibility: 'team_swm',
      recipients: [{ kind: 'agent', handle: '@owner/opencode', displayName: 'opencode' }],
    };
  }, [effectiveLocalAgents, contacts, teamList]);

  const [selection, setSelection] = useState<TeamRecipientPickerValue>(defaultSelection);
  const selectionTouchedRef = useRef(false);
  const lastDefaultKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const key = selectionKey(defaultSelection);
    if (lastDefaultKeyRef.current === key) return;
    lastDefaultKeyRef.current = key;
    if (selectionTouchedRef.current) return;
    setSelection(defaultSelection);
  }, [defaultSelection]);

  const handleSelectionChange = (next: TeamRecipientPickerValue) => {
    selectionTouchedRef.current = true;
    setSelection(next);
  };

  const localAgentIds = useMemo(
    () => new Set(effectiveLocalAgents.map((a) => a.actorId)),
    [effectiveLocalAgents],
  );

  const findActor = (ref: RecipientRef): ActorIdentity | undefined => {
    if (ref.kind === 'team' || ref.kind === 'self') return undefined;
    const lowerHandle = ref.handle.toLowerCase();
    if (ref.actorId) {
      const inLocal = effectiveLocalAgents.find((a) => a.actorId === ref.actorId);
      if (inLocal) return inLocal;
      const inContacts = contacts.find((c) => c.actorId === ref.actorId);
      if (inContacts) return inContacts;
    }
    return (
      effectiveLocalAgents.find((a) => a.handle.toLowerCase() === lowerHandle) ??
      contacts.find((c) => c.handle.toLowerCase() === lowerHandle)
    );
  };

  const isLocalRecipient = (ref: RecipientRef): boolean => {
    if (ref.kind !== 'agent') return false;
    if (ref.actorId && localAgentIds.has(ref.actorId)) return true;
    const actor = findActor(ref);
    if (actor) return localAgentIds.has(actor.actorId);
    return effectiveLocalAgents.some((a) => a.handle.toLowerCase() === ref.handle.toLowerCase());
  };

  const isRemoteRecipient = (ref: RecipientRef): boolean => {
    if (ref.kind === 'team' || ref.kind === 'human') return true;
    if (ref.kind === 'self') return false;
    return !isLocalRecipient(ref);
  };

  type RecipientRole = {
    label: string;
    category: 'human' | 'my_agent' | 'remote_agent' | 'team' | 'self';
    runtime?: string;
  };

  const roleForRecipient = (ref: RecipientRef): RecipientRole => {
    if (ref.kind === 'team') return { label: 'Team', category: 'team' };
    if (ref.kind === 'self') return { label: 'Only Me', category: 'self' };
    const actor = findActor(ref);
    if (actor) {
      const role = classifyActorRole(actor, localAgentIds);
      return { label: role.label, category: role.category, runtime: role.runtime };
    }
    return ref.kind === 'agent'
      ? { label: 'Registered Agent', category: 'remote_agent' }
      : { label: 'Human', category: 'human' };
  };

  /** Team refs expand to resolvable members so routing + SWM recipient ids stay accurate. */
  const expandedRecipients = useMemo<RecipientRef[]>(() => {
    const out: RecipientRef[] = [];
    const seen = new Set<string>();
    const push = (ref: RecipientRef) => {
      const key = (ref.actorId ?? ref.handle).toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(ref);
    };
    for (const ref of selection.recipients) {
      if (ref.kind === 'team' && ref.actorId) {
        const team = teamList.find((t) => t.id === ref.actorId);
        if (team) {
          for (const actorId of team.memberActorIds) {
            const member =
              effectiveLocalAgents.find((a) => a.actorId === actorId) ??
              contacts.find((c) => c.actorId === actorId);
            if (!member || member.blocked === true) continue;
            push({
              kind: member.kind,
              actorId: member.actorId,
              handle: member.handle,
              displayName: member.displayName,
            });
          }
        }
      }
      push(ref);
    }
    return out;
  }, [selection.recipients, teamList, effectiveLocalAgents, contacts]);

  const hasLocalTarget = expandedRecipients.some(isLocalRecipient);
  const hasRemoteTarget = expandedRecipients.some(isRemoteRecipient);

  const hasOnlyLocalTargets =
    expandedRecipients.length > 0 &&
    expandedRecipients.every(
      (ref) => ref.kind !== 'team' && ref.kind !== 'self' && isLocalRecipient(ref),
    );

  const primaryAgentRef = expandedRecipients.find((r) => r.kind === 'agent');
  const primaryAgentActor = primaryAgentRef ? findActor(primaryAgentRef) : undefined;

  const targetHandle =
    primaryAgentActor?.handle ?? primaryAgentRef?.handle ?? expandedRecipients[0]?.handle ?? '@team';
  const targetActorId =
    primaryAgentActor?.actorId ?? primaryAgentRef?.actorId ?? expandedRecipients[0]?.actorId;
  const targetRuntime: AgentRuntime = primaryAgentActor?.agentRuntime ?? 'opencode';

  /** `private` only survives for own-agent-only handoffs; any remote target needs SWM. */
  const effectiveVisibility: Visibility = hasOnlyLocalTargets
    ? selection.visibility === 'team_swm' || selection.visibility === 'private'
      ? 'private'
      : selection.visibility
    : selection.visibility === 'private'
      ? expandedRecipients.some((ref) => ref.kind !== 'self' && !isLocalRecipient(ref))
        ? 'team_swm'
        : 'private'
      : selection.visibility;

  const routingLabel =
    hasLocalTarget && hasRemoteTarget
      ? 'Local + Remote SWM'
      : hasLocalTarget
        ? 'Local Agent Run'
        : 'Remote SWM Handoff';

  const previewRecipients = expandedRecipients.slice(0, 3);
  const hiddenRecipientCount = Math.max(0, expandedRecipients.length - previewRecipients.length);

  const targetSummary =
    expandedRecipients.length === 0
      ? 'No target'
      : expandedRecipients.length === 1
        ? expandedRecipients[0].displayName || expandedRecipients[0].handle
        : `${expandedRecipients[0].displayName || expandedRecipients[0].handle} +${
            expandedRecipients.length - 1
          }`;

  useEffect(() => {
    if (!userToggledComposerRef.current) {
      setComposerOpen(items.length === 0);
    }
  }, [items.length]);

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

  const firstActivePriorityId = orderedItems.find((item) => {
    const run = runs.find((r) => r.itemId === item.id);
    return run?.status === 'running' || run?.status === 'awaiting_approval';
  })?.id;

  const isCardExpanded = (item: WorkspaceItem): boolean => {
    if (item.id in expandedItemIds) {
      return Boolean(expandedItemIds[item.id]);
    }
    return orderedItems.length === 1 || item.id === firstActivePriorityId;
  };

  const handleQuickScan = async () => {
    const trimmed = instructions.trim();
    if (!trimmed) return;
    if (!daemonOnline) {
      setDispatchError('Daemon offline — start the local sidecar daemon to scan with Blackbox Guard.');
      return;
    }
    setScanning(true);
    setDispatchError(null);
    try {
      const result = await daemonApi.scanWithBlackbox({
        text: trimmed,
        source: 'handoff_input',
      });
      setScanResult(result);
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : 'Blackbox scan failed');
    } finally {
      setScanning(false);
    }
  };

  const handleDispatch = async () => {
    if (!instructions.trim()) return;
    if (expandedRecipients.length === 0) {
      setDispatchError('Pick at least one handoff target: your agent, a teammate, or a team.');
      return;
    }
    setSubmitting(true);
    setDispatchError(null);
    try {
      await onCreateHandoff({
        instructions: instructions.trim(),
        targetHandle,
        targetActorId,
        targetRuntime,
        recipients: expandedRecipients,
        visibility: effectiveVisibility,
        hasLocalTarget,
        hasRemoteTarget,
        maxSteps,
        requireApproval,
      });
      setInstructions('');
      setScanResult(null);
      userToggledComposerRef.current = true;
      setComposerOpen(false);
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : 'Failed to dispatch handoff');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyOutput = async (itemId: string, outputText: string) => {
    await navigator.clipboard?.writeText(outputText).catch(() => {});
    setCopiedOutputId(itemId);
    setTimeout(() => setCopiedOutputId((cur) => (cur === itemId ? null : cur)), 1600);
  };

  const handleRetryHandoff = async (itemId: string) => {
    if (retryingItemId === itemId) return;
    setRetryingItemId(itemId);
    try {
      await onRunHandoff(itemId);
    } finally {
      setRetryingItemId((cur) => (cur === itemId ? null : cur));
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
    void onReorderItems?.('handoff', nextIds);
  };

  const scanVerdictBadge = scanResult ? SCAN_VERDICT_BADGES[scanResult.action] : null;

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {/* Collapsible Quick Delegation Composer */}
      <div
        className="rounded-2xl p-2.5"
        style={{
          background: 'var(--surface-card)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <button
          type="button"
          onClick={() => {
            userToggledComposerRef.current = true;
            setComposerOpen((open) => !open);
          }}
          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-1 py-0.5 text-left transition hover:opacity-95"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-lg"
              style={{ background: theme.softTintRgba, color: theme.accentHex }}
            >
              <Plus size={12} />
            </span>
            <span className="text-xs font-bold text-[var(--text-primary)]">
              New Handoff
            </span>
            <span className="font-mono-axiom max-w-[170px] truncate rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
              {targetSummary}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span
              className="font-mono-axiom inline-flex items-center gap-1 rounded-full border border-emerald-400/35 bg-emerald-500/12 px-2 py-0.5 text-[9px] font-semibold text-emerald-300"
              title="Active Umanitek Blackbox Guard mode"
            >
              <ShieldCheck size={9} />
              <span>{GUARD_MODE_LABELS[guardMode]}</span>
            </span>
            {composerOpen ? (
              <ChevronUp size={14} className="text-[var(--text-muted)]" />
            ) : (
              <ChevronDown size={14} className="text-[var(--text-muted)]" />
            )}
          </div>
        </button>

        <AnimatePresence initial={false}>
          {composerOpen && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              className="overflow-hidden"
            >
              <div className="mt-2.5 border-t border-white/[0.08] pt-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Bot size={14} style={{ color: theme.accentHex }} className="shrink-0" />
                    <TeamRecipientPicker
                      mode="handoff"
                      allowPrivate={false}
                      selfIdentity={selfIdentity}
                      contacts={contacts}
                      localAgents={effectiveLocalAgents}
                      teams={teamList}
                      value={selection}
                      onChange={handleSelectionChange}
                      compact
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!instructions.trim() || scanning}
                      onClick={() => void handleQuickScan()}
                      title="Scan instructions with Umanitek Blackbox Guard"
                      className="font-mono-axiom inline-flex cursor-pointer items-center gap-1 rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-slate-200 transition hover:bg-white/[0.12] hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
                      style={{ border: '1px solid var(--border-subtle)' }}
                    >
                      <ScanSearch size={10} />
                      <span>{scanning ? 'Scanning…' : 'Scan'}</span>
                    </button>

                    <label className="font-mono-axiom flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
                      <span>maxSteps:</span>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={maxSteps}
                        onChange={(e) =>
                          setMaxSteps(Math.max(1, Math.min(50, Number(e.target.value) || 15)))
                        }
                        className="w-11 rounded-md bg-[var(--surface-input)] px-1.5 py-0.5 text-center text-[var(--text-primary)] focus:outline-none"
                        style={{ border: '1px solid var(--border-subtle)' }}
                      />
                    </label>

                    <button
                      type="button"
                      onClick={() => setRequireApproval((v) => !v)}
                      className="font-mono-axiom cursor-pointer rounded-full px-2 py-0.5 text-[10px] font-semibold"
                      style={{
                        background: requireApproval ? theme.softTintRgba : 'var(--surface-chip)',
                        color: requireApproval ? theme.accentHex : 'var(--text-muted)',
                        border: `1px solid ${requireApproval ? `${theme.accentHex}55` : 'var(--border-subtle)'}`,
                      }}
                    >
                      {requireApproval ? 'Ask receiver to approve' : 'Receiver decides'}
                    </button>
                  </div>
                </div>

                {/* Target & Routing Preview Bar */}
                <div
                  className="mt-2 flex flex-wrap items-center gap-1.5 rounded-xl px-2 py-1.5"
                  style={{
                    background: 'rgba(255,255,255,0.03)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <span
                    className="font-mono-axiom inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider"
                    style={
                      hasRemoteTarget
                        ? {
                            background: 'rgba(167,139,250,0.18)',
                            color: '#c4b5fd',
                            border: '1px solid rgba(167,139,250,0.45)',
                          }
                        : {
                            background: 'rgba(52,211,153,0.16)',
                            color: '#34d399',
                            border: '1px solid rgba(52,211,153,0.42)',
                          }
                    }
                    title={routingLabel}
                  >
                    {hasRemoteTarget ? <Globe size={9} /> : <Lock size={9} />}
                    <span>{hasRemoteTarget ? 'Encrypted Team SWM' : 'Local Only'}</span>
                  </span>

                  {previewRecipients.map((ref, idx) => {
                    const role = roleForRecipient(ref);
                    const localRun = isLocalRecipient(ref);
                    return (
                      <span
                        key={`${ref.kind}-${ref.actorId ?? ref.handle}-${idx}`}
                        className="inline-flex min-w-0 items-center gap-1 rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold text-slate-200"
                        title={`${ref.displayName || ref.handle} · ${role.label}`}
                      >
                        {ref.kind === 'team' ? (
                          <Users size={9} style={{ color: theme.accentHex }} className="shrink-0" />
                        ) : ref.kind === 'agent' ? (
                          <Bot size={9} style={{ color: theme.accentHex }} className="shrink-0" />
                        ) : (
                          <User size={9} style={{ color: theme.accentHex }} className="shrink-0" />
                        )}
                        <span className="max-w-[110px] truncate">
                          {ref.displayName || ref.handle}
                        </span>
                        <span className="font-mono-axiom shrink-0 rounded bg-white/[0.08] px-1 py-0.5 text-[8px] font-bold uppercase tracking-wide text-slate-400">
                          {role.label}
                          {role.runtime ? ` · ${role.runtime}` : ''}
                        </span>
                        {ref.kind === 'agent' && (
                          <span
                            className="font-mono-axiom shrink-0 rounded px-1 py-0.5 text-[8px] font-semibold"
                            style={
                              localRun
                                ? { background: 'rgba(52,211,153,0.16)', color: '#34d399' }
                                : { background: 'rgba(167,139,250,0.18)', color: '#c4b5fd' }
                            }
                          >
                            {localRun ? 'Runs Locally on This PC' : 'Remote Encrypted SWM Handoff'}
                          </span>
                        )}
                      </span>
                    );
                  })}

                  {hiddenRecipientCount > 0 && (
                    <span className="font-mono-axiom shrink-0 rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                      +{hiddenRecipientCount} more
                    </span>
                  )}

                  <span className="font-mono-axiom ml-auto shrink-0 text-[9px] font-semibold text-[var(--text-muted)]">
                    {routingLabel}
                  </span>
                </div>

                <textarea
                  rows={2}
                  value={instructions}
                  onChange={(e) => {
                    setInstructions(e.target.value);
                    if (dispatchError) setDispatchError(null);
                    if (scanResult) setScanResult(null);
                  }}
                  placeholder="Delegate instructions (e.g. Run unit tests & summarize failures)…"
                  className="mt-2 w-full resize-none rounded-xl bg-[var(--surface-input)] p-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                  style={{ border: '1px solid var(--border-subtle)' }}
                />

                {scanResult && scanVerdictBadge && (
                  <div
                    className="mt-2 rounded-xl p-2"
                    style={{
                      background: '#111216',
                      border: `1px solid ${scanVerdictBadge.border}`,
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span
                          className="font-mono-axiom rounded-full px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider"
                          style={{ background: scanVerdictBadge.bg, color: scanVerdictBadge.fg }}
                        >
                          {scanVerdictBadge.label}
                        </span>
                        <span className="font-mono-axiom text-[10px] font-semibold text-slate-300">
                          Risk {scanResult.riskScore}/100
                        </span>
                      </div>
                      <span className="font-mono-axiom text-[9px] text-slate-400">
                        {scanResult.engineUsed}
                      </span>
                    </div>
                    {scanResult.findings.length === 0 ? (
                      <p className="font-mono-axiom mt-1 text-[10px] text-emerald-400">
                        Blackbox scan passed with no findings.
                      </p>
                    ) : (
                      <div className="mt-1 space-y-1">
                        {scanResult.findings.map((finding, idx) => (
                          <div
                            key={`${finding.ruleId}-${idx}`}
                            className="rounded-lg bg-white/[0.03] px-2 py-1 text-[10px] text-slate-300"
                          >
                            <span className="font-mono-axiom font-semibold text-amber-300">
                              [{finding.severity}] {finding.ruleId}:
                            </span>{' '}
                            {finding.message}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {dispatchError && (
                  <div className="mt-2 flex items-start gap-1.5 rounded-xl border border-rose-400/45 bg-rose-500/15 p-2 text-[11px] text-rose-200">
                    <ShieldAlert size={14} className="mt-0.5 shrink-0 text-rose-400" />
                    <div className="min-w-0 flex-1">
                      {dispatchError.includes('BLACKBOX_BLOCKED') && (
                        <span className="font-mono-axiom mr-1.5 inline-block rounded bg-rose-500/25 px-1.5 py-0.5 text-[9px] font-bold uppercase text-rose-200">
                          Blackbox Guard Blocked
                        </span>
                      )}
                      <span>{dispatchError}</span>
                    </div>
                  </div>
                )}

                <div className="mt-2">
                  <AiAssistBar
                    mode="handoff"
                    daemonOnline={daemonOnline}
                    compact
                    triggerLabel="AI Write Handoff Spec"
                    placeholder="Describe task goal or ask AI to refine guardrails & acceptance criteria…"
                    defaultAction="handoff"
                    currentBody={instructions}
                    context={`Target agent: ${targetHandle}, maxSteps: ${maxSteps}, requireApproval: ${requireApproval}`}
                    onApply={(res) => {
                      setInstructions(res.text);
                    }}
                  />
                </div>

                <div className="mt-2 flex items-center justify-between">
                  <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                    Safety limit: pauses after 3 repeat errors
                  </span>
                  <button
                    type="button"
                    disabled={!instructions.trim() || submitting}
                    onClick={() => void handleDispatch()}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-3 py-1 text-[11px] font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-40 disabled:grayscale-[40%]"
                    style={{
                      background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})`,
                    }}
                  >
                    <Play size={11} />
                    <span>{submitting ? 'Dispatching…' : 'Dispatch'}</span>
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Handoff Feed */}
      {orderedItems.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-7 text-center">
          <p className="text-xs font-semibold text-[var(--text-primary)]">
            No agent handoffs yet
          </p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Dispatch a guarded task above to stream live agent execution logs & HITL approvals.
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          {orderedItems.map((item) => {
            const run = runs.find((r) => r.itemId === item.id);
            const logs = run ? (logsByRun[run.runId] ?? []) : [];
            const logsOpen = run ? Boolean(expandedLogs[run.runId]) : false;
            const cardExpanded = isCardExpanded(item);
            const outputExpanded = Boolean(expandedOutputIds[item.id]);
            const badge = run
              ? ((run.endReason && END_REASON_BADGES[run.endReason]) ?? STATUS_BADGES[run.status])
              : null;
            const target = item.handoff?.targetHandle ?? item.recipient?.handle ?? '@agent';
            const stepCap = run?.maxSteps ?? item.handoff?.maxSteps ?? 15;
            const fullInstructions = item.handoff?.instructions ?? item.body;
            const isDragging = draggedId === item.id;
            const isDragTarget = dragOverId === item.id && draggedId !== item.id;

            return (
              <div
                key={item.id}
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
                  isDragTarget && 'ring-2 ring-violet-400/70',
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
                    border: `1px solid ${
                      run?.status === 'awaiting_approval'
                        ? 'rgba(251,191,36,0.55)'
                        : cardExpanded
                          ? `${theme.accentHex}45`
                          : 'var(--border-subtle)'
                    }`,
                  }}
                >
                  {/* Compact Card Header */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-1.5">
                      <span
                        title="Drag to reorder handoffs"
                        onPointerDown={() => setArmedDragId(item.id)}
                        onMouseDown={() => setArmedDragId(item.id)}
                        className="select-none-chrome mt-0.5 shrink-0 cursor-grab text-[var(--text-muted)] opacity-55 transition hover:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
                      >
                        <GripVertical size={13} />
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="font-mono-axiom inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                            style={{ background: theme.softTintRgba, color: theme.accentHex }}
                          >
                            <Bot size={10} />
                            <span>{target}</span>
                          </span>
                          {badge && (
                            <span
                              className="font-mono-axiom rounded-full px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider"
                              style={{ background: badge.bg, color: badge.fg }}
                            >
                              {badge.label}
                            </span>
                          )}
                          <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                            {run?.stepsUsed ?? 0}/{stepCap}
                          </span>
                        </div>

                        <h4 className="mt-1.5 truncate text-xs font-bold text-[var(--text-primary)]">
                          {item.title}
                        </h4>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() =>
                          setExpandedItemIds((prev) => ({
                            ...prev,
                            [item.id]: !cardExpanded,
                          }))
                        }
                        aria-label={cardExpanded ? 'Collapse handoff' : 'Expand handoff'}
                        title={cardExpanded ? 'Collapse handoff' : 'Expand handoff'}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-1.5 py-1 text-[10px] font-semibold text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
                      >
                        {cardExpanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
                        <span>{cardExpanded ? 'Collapse' : 'Expand'}</span>
                      </button>
                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() => void onDeleteItem(item.id)}
                        aria-label="Delete handoff"
                        title="Delete handoff"
                        className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-65 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  {/* Expanded Instructions & Output */}
                  {cardExpanded && (
                    <div className="mt-2.5 space-y-2.5">
                      {fullInstructions && (
                        <div
                          className="rounded-xl bg-[#111216] p-2.5"
                          style={{ border: '1px solid rgba(255,255,255,0.08)' }}
                        >
                          <div className="font-mono-axiom mb-1 text-[9px] font-bold uppercase tracking-[0.14em] text-slate-400">
                            Instructions
                          </div>
                          <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[var(--text-secondary)]">
                            {fullInstructions}
                          </p>
                        </div>
                      )}

                      {run?.output && (
                        <div
                          className="rounded-xl bg-[#111216] p-2.5"
                          style={{ border: '1px solid rgba(52,211,153,0.32)' }}
                        >
                          <div className="mb-1.5 flex items-center justify-between gap-2">
                            <span className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.14em] text-emerald-400">
                              Agent Response / Output
                            </span>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onPointerDown={() => setDragDisabled(true)}
                                onClick={() => void handleCopyOutput(item.id, run.output!)}
                                aria-label="Copy agent output"
                                title="Copy agent output"
                                className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
                              >
                                {copiedOutputId === item.id ? (
                                  <>
                                    <Check size={10} className="text-emerald-400" />
                                    <span className="text-emerald-300">Copied</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy size={10} />
                                    <span>Copy</span>
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onPointerDown={() => setDragDisabled(true)}
                                onClick={() =>
                                  setExpandedOutputIds((prev) => ({
                                    ...prev,
                                    [item.id]: !outputExpanded,
                                  }))
                                }
                                className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold text-slate-300 transition hover:bg-white/[0.12] hover:text-white"
                              >
                                {outputExpanded ? (
                                  <>
                                    <ChevronUp size={10} />
                                    <span>Compact</span>
                                  </>
                                ) : (
                                  <>
                                    <ChevronDown size={10} />
                                    <span>Expand Output</span>
                                  </>
                                )}
                              </button>
                            </div>
                          </div>
                          <div
                            className={cn(
                              'select-text cursor-text whitespace-pre-wrap break-words text-[11px] leading-relaxed text-emerald-100/90',
                              !outputExpanded && 'cozy-scroll max-h-32 overflow-y-auto',
                            )}
                          >
                            {run.output}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Cancel a running run (stops the agent) */}
                  {run?.status === 'running' && (
                    <div className="mt-2 flex items-center gap-2">
                      <button
                        type="button"
                        onPointerDown={() => setDragDisabled(true)}
                        onClick={() => void onRejectRun(run.runId)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-rose-500/20 px-2.5 py-1 text-[11px] font-bold text-rose-300 transition hover:bg-rose-500/30"
                      >
                        <XCircle size={12} />
                        <span>Cancel run</span>
                      </button>
                      {run.workspaceDir && (
                        <span className="font-mono-axiom truncate text-[10px] text-[var(--text-muted)]">in {run.workspaceDir}</span>
                      )}
                    </div>
                  )}

                  {/* HITL Approval Prompt */}
                  {run?.status === 'awaiting_approval' && (
                    <div className="mt-2.5 rounded-xl border border-amber-400/40 bg-amber-400/10 p-2.5">
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold text-amber-300">
                        <ShieldAlert size={13} />
                        <span>Human Approval Required</span>
                        {run.requiresApprovalReason?.toLowerCase().includes('blackbox guard') && (
                          <span className="font-mono-axiom rounded bg-amber-400/20 px-1.5 py-0.5 text-[9px] font-bold uppercase text-amber-200">
                            Blackbox Guard
                          </span>
                        )}
                      </div>
                      {run.pendingApproval?.risk === 'destructive' && (
                        <span className="font-mono-axiom mt-1 inline-block rounded bg-rose-500/25 px-1.5 py-0.5 text-[9px] font-bold uppercase text-rose-200">
                          Destructive
                        </span>
                      )}
                      {run.pendingApproval?.kind === 'tool' && (
                        <div className="mt-1 text-[11px] text-[var(--text-secondary)]">
                          <span className="font-semibold">
                            {run.pendingApproval.tool === 'bash' ? 'Shell command' : `Tool: ${run.pendingApproval.tool ?? 'step'}`}
                          </span>
                          {(run.pendingApproval.command ?? run.pendingApproval.target) && (
                            <pre className="font-mono-axiom mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-md bg-black/30 p-1.5 text-[10px] text-amber-100">
                              {run.pendingApproval.command ?? run.pendingApproval.target}
                            </pre>
                          )}
                        </div>
                      )}
                      {run.requiresApprovalReason && (
                        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] text-[var(--text-secondary)]">
                          {run.requiresApprovalReason}
                        </p>
                      )}
                      {(run.pendingApproval?.workspaceDir ?? run.workspaceDir) && (
                        <p className="font-mono-axiom mt-1 break-all text-[10px] text-[var(--text-muted)]">
                          Works in: {run.pendingApproval?.workspaceDir ?? run.workspaceDir}
                          {(run.pendingApproval?.runtime ?? run.executor) ? ` · via ${run.pendingApproval?.runtime ?? run.executor}` : ''}
                          {run.pendingApproval?.senderTrust ? ` · sender: ${run.pendingApproval.senderTrust}` : ''}
                        </p>
                      )}
                      <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                        Approve allows only this {run.pendingApproval?.kind === 'tool' ? 'step' : 'start'}; later shell, edit and web steps ask again.
                      </p>
                      <div className="mt-2 flex items-center gap-2">
                        <button
                          type="button"
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={() => void onApproveRun(run.runId)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-emerald-400 px-2.5 py-1 text-[11px] font-bold text-slate-950 transition hover:bg-emerald-300"
                        >
                          <CheckCircle2 size={12} />
                          <span>Approve</span>
                        </button>
                        <button
                          type="button"
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={() => void onRejectRun(run.runId)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-rose-500/20 px-2.5 py-1 text-[11px] font-bold text-rose-300 transition hover:bg-rose-500/30"
                        >
                          <XCircle size={12} />
                          <span>Reject</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {(run?.status === 'circuit_broken' ||
                    run?.status === 'failed' ||
                    Boolean(run?.lastError)) &&
                    (() => {
                      const errText = run?.lastError ?? '';
                      const isCircuitBroken = run?.status === 'circuit_broken';
                      const isFailedOrBroken = isCircuitBroken || run?.status === 'failed';
                      const isBlackboxError =
                        errText.includes('BLACKBOX_BLOCKED') ||
                        errText.toLowerCase().includes('blackbox guard');
                      return (
                        <div
                          className={
                            isBlackboxError
                              ? 'mt-2 rounded-xl border border-rose-400/45 bg-rose-500/15 p-2.5 text-[11px] text-rose-200'
                              : 'mt-2 rounded-xl border border-rose-400/30 bg-rose-500/12 p-2.5 text-[11px] text-rose-200'
                          }
                        >
                          <div className="flex items-start gap-1.5">
                            {isBlackboxError ? (
                              <ShieldAlert size={13} className="mt-0.5 shrink-0 text-rose-400" />
                            ) : (
                              <AlertTriangle size={13} className="mt-0.5 shrink-0 text-rose-400" />
                            )}
                            <div className="min-w-0 flex-1 select-text cursor-text break-words">
                              {isBlackboxError && (
                                <span className="font-mono-axiom mr-1.5 inline-block rounded bg-rose-500/25 px-1.5 py-0.5 text-[9px] font-bold uppercase text-rose-200">
                                  Blackbox Guard
                                </span>
                              )}
                              <span>
                                {errText ||
                                  (isCircuitBroken
                                    ? 'Handoff auto-stopped by circuit breaker.'
                                    : 'Handoff run failed.')}
                              </span>
                              {isCircuitBroken && (
                                <p className="mt-1 text-[10px] leading-relaxed text-amber-200/90">
                                  Safety fuse stopped this run after 3 identical errors (e.g.
                                  offline AI server). Click Retry to run again.
                                </p>
                              )}
                            </div>
                            <button
                              type="button"
                              onPointerDown={() => setDragDisabled(true)}
                              onClick={() => {
                                const toCopy =
                                  errText ||
                                  (isCircuitBroken
                                    ? 'Handoff auto-stopped by circuit breaker.'
                                    : 'Handoff run failed.');
                                void writeTauriClipboardText(toCopy).then(() => {
                                  setCopiedErrorId(item.id);
                                  setTimeout(
                                    () => setCopiedErrorId((cur) => (cur === item.id ? null : cur)),
                                    1600,
                                  );
                                });
                              }}
                              title="Copy error message"
                              aria-label="Copy error message"
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-200 transition hover:bg-rose-500/35"
                            >
                              {copiedErrorId === item.id ? <Check size={10} /> : <Copy size={10} />}
                              <span>{copiedErrorId === item.id ? 'Copied' : 'Copy'}</span>
                            </button>
                          </div>

                          {isFailedOrBroken && (
                            <div className="mt-2 flex items-center justify-end">
                              <button
                                type="button"
                                disabled={retryingItemId === item.id}
                                onPointerDown={() => setDragDisabled(true)}
                                onClick={() => void handleRetryHandoff(item.id)}
                                className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-bold text-slate-950 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
                                style={{
                                  background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})`,
                                }}
                              >
                                <RotateCcw
                                  size={11}
                                  className={retryingItemId === item.id ? 'animate-spin' : ''}
                                />
                                <span>
                                  {retryingItemId === item.id ? 'Retrying…' : 'Retry Handoff'}
                                </span>
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })()}

                  {/* Run / Logs footer */}
                  {(cardExpanded ||
                    !run ||
                    run.status === 'queued' ||
                    run.status === 'failed' ||
                    run.status === 'circuit_broken' ||
                    Boolean(run.output)) && (
                    <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
                      {!run || run.status === 'queued' ? (
                        <button
                          type="button"
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={() => void onRunHandoff(item.id)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-bold text-slate-950"
                          style={{
                            background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})`,
                          }}
                        >
                          <Play size={10} />
                          <span>Run Agent</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onPointerDown={() => setDragDisabled(true)}
                          onClick={() => {
                            if (!cardExpanded) {
                              setExpandedItemIds((prev) => ({ ...prev, [item.id]: true }));
                            }
                            setExpandedLogs((prev) => ({
                              ...prev,
                              [run.runId]: !prev[run.runId],
                            }));
                          }}
                          className="font-mono-axiom inline-flex cursor-pointer items-center gap-1 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          <Terminal size={11} style={{ color: theme.accentHex }} />
                          <span>Logs ({logs.length})</span>
                          {logsOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                        </button>
                      )}

                      <div className="flex items-center gap-2">
                        {(run?.status === 'circuit_broken' || run?.status === 'failed') && (
                          <button
                            type="button"
                            disabled={retryingItemId === item.id}
                            onPointerDown={() => setDragDisabled(true)}
                            onClick={() => void handleRetryHandoff(item.id)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.08] px-2 py-0.5 text-[10px] font-semibold text-white transition hover:bg-white/[0.14] disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <RotateCcw
                              size={10}
                              className={retryingItemId === item.id ? 'animate-spin' : ''}
                            />
                            <span>{retryingItemId === item.id ? 'Retrying…' : 'Retry'}</span>
                          </button>
                        )}
                        {!cardExpanded && run?.output && (
                          <button
                            type="button"
                            onPointerDown={() => setDragDisabled(true)}
                            onClick={() =>
                              setExpandedItemIds((prev) => ({ ...prev, [item.id]: true }))
                            }
                            className="font-mono-axiom cursor-pointer text-[10px] font-semibold text-emerald-400 hover:underline"
                          >
                            View Output →
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Live streamed logs */}
                  {cardExpanded && run && logsOpen && (
                    <div
                      className="cozy-scroll select-text cursor-text mt-2 max-h-56 overflow-y-auto rounded-xl p-2 font-mono-axiom text-[10px] leading-relaxed"
                      style={{
                        background: 'rgba(8, 10, 18, 0.85)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      {logs.length === 0 ? (
                        <span className="text-slate-400">Waiting for agent log stream…</span>
                      ) : (
                        logs.map((entry, i) => (
                          <div
                            key={`${entry.timestamp}-${i}`}
                            className={cn(
                              'break-words',
                              entry.level === 'error'
                                ? 'text-rose-400'
                                : entry.level === 'warn'
                                  ? 'text-amber-300'
                                  : 'text-slate-300',
                            )}
                          >
                            <span className="opacity-50">
                              [{new Date(entry.timestamp).toLocaleTimeString([], { hour12: false })}]
                            </span>{' '}
                            {entry.line}
                          </div>
                        ))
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
