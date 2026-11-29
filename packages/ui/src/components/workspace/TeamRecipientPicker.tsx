// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Bot, Check, ChevronDown, Lock, Plus, Search, User, Users } from 'lucide-react';
import {
  type ActorIdentity,
  type RecipientRef,
  type TeamGroup,
  type Visibility,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { cn } from '../../lib/cn';

export interface TeamRecipientPickerValue {
  visibility: Visibility;
  recipients: RecipientRef[];
}

export interface ActorRoleInfo {
  label: string;
  category: 'human' | 'my_agent' | 'remote_agent';
  runtime?: string;
}

interface TeamRecipientPickerProps {
  mode: WorkspaceMode;
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  teams?: TeamGroup[];
  value: TeamRecipientPickerValue;
  onChange: (next: TeamRecipientPickerValue) => void;
  onPopoverOpenChange?: (open: boolean) => void;
  compact?: boolean;
  allowPrivate?: boolean;
}

const MENU_WIDTH = 300;
const PREVIEW_LIMIT = 8;
const TEAM_CHIP_LIMIT = 12;
const SEARCH_THRESHOLD = 4;

export function formatRecipientSummary(
  visibility: Visibility,
  recipients: RecipientRef[],
): string {
  if (visibility === 'private' || recipients.length === 0) {
    return 'Only Me';
  }
  const hasAllTeam = recipients.some((r) => r.kind === 'team' || r.handle.toLowerCase() === '@team');
  if (hasAllTeam) return 'All Team (@team)';
  if (recipients.length === 1) return recipients[0].displayName || recipients[0].handle;
  return `${recipients[0].displayName || recipients[0].handle} +${recipients.length - 1}`;
}

export function classifyActorRole(
  actor: ActorIdentity,
  localAgentIds: Set<string>,
): ActorRoleInfo {
  if (actor.actorId && localAgentIds.has(actor.actorId)) {
    return { label: 'My Agent', category: 'my_agent', runtime: actor.agentRuntime };
  }
  if (actor.kind === 'agent') {
    return { label: 'Registered Agent', category: 'remote_agent', runtime: actor.agentRuntime };
  }
  return { label: 'Human', category: 'human' };
}

function roleBadgeLabel(role: ActorRoleInfo): string {
  if (role.category === 'human') return 'Human';
  return role.runtime ? `${role.label} · ${role.runtime}` : role.label;
}

function slugifyTeam(team: TeamGroup): string {
  const explicit = (team as TeamGroup & { slug?: string }).slug;
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return explicit.trim().replace(/^@+/, '').toLowerCase();
  }
  const base = (team.name || team.id || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || (team.id || 'team').toLowerCase();
}

interface SelectableRow {
  key: string;
  ref: RecipientRef;
  role: ActorRoleInfo;
}

export function TeamRecipientPicker({
  mode,
  selfIdentity,
  contacts,
  localAgents,
  teams = [],
  value,
  onChange,
  onPopoverOpenChange,
  compact = true,
  allowPrivate = true,
}: TeamRecipientPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [draftHandle, setDraftHandle] = useState('');
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top?: number; bottom?: number; left: number; width: number }>({
    top: 120,
    left: 24,
    width: MENU_WIDTH,
  });

  const theme = useResolvedModeTheme(mode);

  useEffect(() => {
    onPopoverOpenChange?.(open);
  }, [open, onPopoverOpenChange]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current || typeof window === 'undefined') return;
    const rect = btnRef.current.getBoundingClientRect();
    const width = MENU_WIDTH;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;

    if (spaceBelow >= 200 || spaceBelow >= spaceAbove) {
      setCoords({ top: rect.bottom + 6, left, width });
    } else {
      setCoords({ bottom: window.innerHeight - rect.top + 6, left, width });
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const localAgentIds = new Set(localAgents.map((a) => a.actorId));

  const selfRef: RecipientRef = {
    kind: 'self',
    actorId: selfIdentity.actorId,
    handle: selfIdentity.handle,
    displayName: selfIdentity.displayName || 'Only Me',
  };

  const activeContacts = contacts.filter(
    (c) => c.blocked !== true && c.actorId !== selfIdentity.actorId,
  );
  const humanContacts = activeContacts.filter((c) => c.kind !== 'agent');
  const remoteAgents = activeContacts.filter((c) => c.kind === 'agent');

  const refFromContact = (c: ActorIdentity): RecipientRef => ({
    kind: c.kind,
    actorId: c.actorId,
    handle: c.handle,
    displayName: c.displayName,
  });

  const refFromLocalAgent = (a: ActorIdentity): RecipientRef => ({
    kind: 'agent',
    actorId: a.actorId,
    handle: a.handle,
    displayName: a.displayName,
  });

  const findActor = (idOrHandle: string): ActorIdentity | undefined => {
    const needle = (idOrHandle || '').trim();
    if (!needle) return undefined;
    const lower = needle.toLowerCase();
    return (
      localAgents.find((a) => a.actorId === needle) ??
      activeContacts.find((c) => c.actorId === needle) ??
      (selfIdentity.actorId === needle ? selfIdentity : undefined) ??
      localAgents.find((a) => a.handle.toLowerCase() === lower) ??
      activeContacts.find((c) => c.handle.toLowerCase() === lower) ??
      (selfIdentity.handle.toLowerCase() === lower ? selfIdentity : undefined)
    );
  };

  const refFromActor = (actor: ActorIdentity): RecipientRef => {
    if (actor.actorId === selfIdentity.actorId) return selfRef;
    if (localAgentIds.has(actor.actorId)) return refFromLocalAgent(actor);
    return refFromContact(actor);
  };

  const resolveTeamActors = (team: TeamGroup): ActorIdentity[] => {
    const out: ActorIdentity[] = [];
    const seen = new Set<string>();
    for (const memberId of team.memberActorIds ?? []) {
      const actor = findActor(memberId);
      if (!actor) continue;
      const key = actor.actorId || actor.handle.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(actor);
    }
    return out;
  };

  const humanRefs = humanContacts.map(refFromContact);
  const agentRefs = [...localAgents.map(refFromLocalAgent), ...remoteAgents.map(refFromContact)];

  const selectableRows: SelectableRow[] = [
    ...localAgents.map((a) => ({
      key: `my-${a.actorId || a.handle}`,
      ref: refFromLocalAgent(a),
      role: classifyActorRole(a, localAgentIds),
    })),
    ...remoteAgents.map((c) => ({
      key: `remote-${c.actorId || c.handle}`,
      ref: refFromContact(c),
      role: classifyActorRole(c, localAgentIds),
    })),
    ...humanContacts.map((c) => ({
      key: `human-${c.actorId || c.handle}`,
      ref: refFromContact(c),
      role: classifyActorRole(c, localAgentIds),
    })),
  ];

  const showSearch = selectableRows.length >= SEARCH_THRESHOLD;
  const queryLower = query.trim().toLowerCase();
  const visibleRows = queryLower
    ? selectableRows.filter(
        (row) =>
          (row.ref.displayName || '').toLowerCase().includes(queryLower) ||
          row.ref.handle.toLowerCase().includes(queryLower),
      )
    : selectableRows;

  const isOnlyMe = value.visibility === 'private' || value.recipients.length === 0;
  const isAllTeam =
    !isOnlyMe &&
    value.recipients.some(
      (r) => r.kind === 'team' && !r.actorId && r.handle.toLowerCase() === '@team',
    );

  const promote = (): Visibility =>
    value.visibility === 'verifiable_vm' ? 'verifiable_vm' : 'team_swm';

  const sameRef = (a: RecipientRef, b: RecipientRef) =>
    (!!a.actorId && !!b.actorId && a.actorId === b.actorId) ||
    a.handle.toLowerCase() === b.handle.toLowerCase();

  const selectedMembers = (): RecipientRef[] =>
    value.recipients.filter((r) => r.kind !== 'team' && r.kind !== 'self');

  const isMemberSelected = (ref: RecipientRef) =>
    !isOnlyMe && selectedMembers().some((r) => sameRef(r, ref));

  const isTeamSelected = (team: TeamGroup) => {
    if (isOnlyMe) return false;
    const slug = `@${slugifyTeam(team)}`;
    return value.recipients.some(
      (r) =>
        r.kind === 'team' &&
        (r.actorId === team.id || r.handle.toLowerCase() === slug.toLowerCase()),
    );
  };

  const selectOnlyMe = () => {
    onChange({ visibility: 'private', recipients: [selfRef] });
  };

  const selectWholeTeam = () => {
    onChange({
      visibility: 'team_swm',
      recipients: [{ kind: 'team', handle: '@team', displayName: 'Whole Team' }],
    });
  };

  const selectAllHumans = () => {
    if (humanRefs.length === 0) return;
    onChange({ visibility: promote(), recipients: humanRefs });
  };

  const selectAllAgents = () => {
    if (agentRefs.length === 0) return;
    onChange({ visibility: promote(), recipients: agentRefs });
  };

  const addRecipient = (ref: RecipientRef) => {
    const base = selectedMembers();
    if (base.some((r) => sameRef(r, ref))) return;
    onChange({ visibility: promote(), recipients: [...base, ref] });
  };

  const toggleMember = (ref: RecipientRef) => {
    const base = selectedMembers();
    const exists = base.some((r) => sameRef(r, ref));
    const nextList = exists ? base.filter((r) => !sameRef(r, ref)) : [...base, ref];

    if (nextList.length === 0) {
      onChange({ visibility: 'private', recipients: [selfRef] });
      return;
    }
    onChange({ visibility: promote(), recipients: nextList });
  };

  const addCustomAgent = () => {
    const raw = draftHandle.trim().replace(/^@+/, '').toLowerCase();
    if (!raw) return;
    const handle = `@${raw}`;
    addRecipient({ kind: 'agent', handle, displayName: handle });
    setDraftHandle('');
  };

  const selectTeamAll = (team: TeamGroup, actors: ActorIdentity[]) => {
    const teamRef: RecipientRef = {
      kind: 'team',
      actorId: team.id,
      handle: `@${slugifyTeam(team)}`,
      displayName: team.name,
    };
    const memberRefs = actors.map(refFromActor);
    onChange({
      visibility: promote(),
      recipients: memberRefs.length > 0 ? [teamRef, ...memberRefs] : [teamRef],
    });
  };

  const selectTeamFiltered = (actors: ActorIdentity[], category: 'human' | 'agent') => {
    const refs = actors
      .filter((a) => {
        const role = classifyActorRole(a, localAgentIds);
        return category === 'human' ? role.category === 'human' : role.category !== 'human';
      })
      .map(refFromActor);
    if (refs.length === 0) return;
    onChange({ visibility: promote(), recipients: refs });
  };

  const label = formatRecipientSummary(value.visibility, value.recipients);

  const presetClass = (active: boolean) =>
    cn(
      'flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition disabled:cursor-not-allowed disabled:opacity-40',
      active ? 'font-semibold' : 'text-slate-300 hover:bg-white/[0.06]',
    );

  const presetStyle = (active: boolean) =>
    active ? { background: theme.softTintRgba, color: theme.accentHex } : undefined;

  const quickBtnClass =
    'flex-1 cursor-pointer rounded-lg border border-white/[0.08] bg-white/[0.04] px-1.5 py-1 text-[9px] font-medium text-slate-300 transition hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-40';

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        title="Choose Only Me, Team SWM, or specific people & agents"
        className={cn(
          'inline-flex cursor-pointer items-center gap-1 rounded-full font-medium transition hover:opacity-95',
          compact ? 'h-6 px-2 text-[10px]' : 'h-7 px-2.5 text-[11px]',
        )}
        style={{
          background: isOnlyMe ? 'var(--surface-chip)' : theme.softTintRgba,
          color: isOnlyMe ? 'var(--text-secondary)' : theme.accentHex,
          border: `1px solid ${isOnlyMe ? 'var(--border-subtle)' : `${theme.accentHex}66`}`,
        }}
      >
        {isOnlyMe ? <Lock size={10} /> : <Users size={10} />}
        <span className="max-w-[120px] truncate">{label}</span>
        <ChevronDown size={10} className={cn('opacity-70 transition-transform', open && 'rotate-180')} />
      </button>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {open && (
              <motion.div
                ref={menuRef}
                initial={{ opacity: 0, y: 4, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 4, scale: 0.96 }}
                transition={SPRING_COZY}
                onClick={(e) => e.stopPropagation()}
                className="cozy-scroll fixed z-[9999] max-h-[440px] overflow-y-auto rounded-2xl p-1.5 shadow-2xl backdrop-blur-2xl"
                style={{
                  ...(coords.top !== undefined ? { top: coords.top } : {}),
                  ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
                  left: coords.left,
                  width: coords.width,
                  background: '#111216',
                  border: `1px solid ${theme.accentHex}55`,
                  boxShadow: `0 20px 48px -10px rgba(0,0,0,0.9), 0 0 22px -6px ${theme.glowRgba}`,
                }}
              >
                <div className="font-mono-axiom px-2 py-1 text-[9px] font-bold uppercase tracking-[0.16em] text-slate-400">
                  Share & Route (DKG SWM)
                </div>

                {allowPrivate !== false && (
                  <button
                    type="button"
                    onClick={selectOnlyMe}
                    className={presetClass(isOnlyMe)}
                    style={presetStyle(isOnlyMe)}
                  >
                    <span className="flex items-center gap-2">
                      <Lock size={12} />
                      <span>Only Me (Private)</span>
                      {isOnlyMe && <Check size={12} strokeWidth={2.75} />}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={selectWholeTeam}
                  className={cn(presetClass(isAllTeam), 'mt-0.5')}
                  style={presetStyle(isAllTeam)}
                >
                  <span className="flex items-center gap-2">
                    <Users size={12} />
                    <span>Whole Team (@team)</span>
                    {isAllTeam && <Check size={12} strokeWidth={2.75} />}
                  </span>
                  <span className="font-mono-axiom rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                    {selectableRows.length}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={selectAllHumans}
                  disabled={humanRefs.length === 0}
                  className={cn(presetClass(false), 'mt-0.5')}
                >
                  <span className="flex items-center gap-2">
                    <User size={12} />
                    <span>All Humans ({humanRefs.length})</span>
                  </span>
                </button>

                <button
                  type="button"
                  onClick={selectAllAgents}
                  disabled={agentRefs.length === 0}
                  className={cn(presetClass(false), 'mt-0.5')}
                >
                  <span className="flex items-center gap-2">
                    <Bot size={12} />
                    <span>All Agents ({agentRefs.length})</span>
                  </span>
                </button>

                {teams.length > 0 && (
                  <>
                    <div className="my-1.5 border-t border-white/[0.08]" />
                    <div className="font-mono-axiom px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                      Named Teams
                    </div>
                    {teams.map((team) => {
                      const actors = resolveTeamActors(team);
                      const roles = actors.map((a) => classifyActorRole(a, localAgentIds));
                      const humanCount = roles.filter((r) => r.category === 'human').length;
                      const agentCount = roles.length - humanCount;

                      const teamChecked = isTeamSelected(team);
                      return (
                        <div
                          key={team.id}
                          className="mb-1 rounded-xl border border-white/[0.07] bg-white/[0.02] px-2 py-1.5"
                          style={
                            teamChecked
                              ? { borderColor: `${theme.accentHex}55`, background: theme.softTintRgba }
                              : undefined
                          }
                        >
                          <div className="flex items-center justify-between">
                            <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-slate-200">
                              <Users
                                size={11}
                                style={{ color: theme.accentHex }}
                                className="shrink-0"
                              />
                              <span className="truncate">{team.name}</span>
                              {teamChecked && (
                                <Check size={11} strokeWidth={2.75} style={{ color: theme.accentHex }} className="shrink-0" />
                              )}
                            </span>
                            <span className="font-mono-axiom ml-2 shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                              {actors.length}
                            </span>
                          </div>

                          {actors.length > 0 ? (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {actors.slice(0, TEAM_CHIP_LIMIT).map((actor) => {
                                const role = classifyActorRole(actor, localAgentIds);
                                const actorRef = refFromActor(actor);
                                const memberChecked = isMemberSelected(actorRef);
                                return (
                                  <button
                                    key={actor.actorId || actor.handle}
                                    type="button"
                                    onClick={() => toggleMember(actorRef)}
                                    className={cn(
                                      'inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[9px] transition',
                                      memberChecked
                                        ? 'font-semibold text-white'
                                        : 'bg-white/[0.05] text-slate-300 hover:bg-white/[0.1]',
                                    )}
                                    style={
                                      memberChecked
                                        ? {
                                            background: theme.softTintRgba,
                                            border: `1px solid ${theme.accentHex}55`,
                                          }
                                        : undefined
                                    }
                                  >
                                    <span className="max-w-[92px] truncate">
                                      {actor.displayName || actor.handle}
                                    </span>
                                    {memberChecked && (
                                      <Check
                                        size={9}
                                        strokeWidth={3}
                                        style={{ color: theme.accentHex }}
                                        className="shrink-0"
                                      />
                                    )}
                                    <span
                                      className="text-[8px] uppercase tracking-wide"
                                      style={{ color: theme.accentHex }}
                                    >
                                      {role.label}
                                    </span>
                                  </button>
                                );
                              })}
                              {actors.length > TEAM_CHIP_LIMIT && (
                                <span className="text-[9px] text-slate-500">
                                  +{actors.length - TEAM_CHIP_LIMIT}
                                </span>
                              )}
                            </div>
                          ) : (
                            <p className="mt-1 text-[10px] text-slate-500">
                              No resolved members yet.
                            </p>
                          )}

                          <div className="mt-1.5 flex gap-1">
                            <button
                              type="button"
                              onClick={() => selectTeamAll(team, actors)}
                              className={quickBtnClass}
                            >
                              Whole Team
                            </button>
                            <button
                              type="button"
                              disabled={humanCount === 0}
                              onClick={() => selectTeamFiltered(actors, 'human')}
                              className={quickBtnClass}
                            >
                              Humans Only
                            </button>
                            <button
                              type="button"
                              disabled={agentCount === 0}
                              onClick={() => selectTeamFiltered(actors, 'agent')}
                              className={quickBtnClass}
                            >
                              Agents Only
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}

                <div className="my-1.5 border-t border-white/[0.08]" />
                <div className="font-mono-axiom px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                  Pick Specific People & Agents
                </div>

                {showSearch && (
                  <div className="relative mb-1 mt-1 px-1">
                    <Search
                      size={10}
                      className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500"
                    />
                    <input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Search people & agents"
                      className="w-full rounded-lg border border-white/[0.08] bg-black/40 py-1 pl-6 pr-2 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-white/20 focus:outline-none"
                    />
                  </div>
                )}

                {selectableRows.length === 0 ? (
                  <p className="px-2.5 py-2 text-[11px] text-slate-400">
                    No contacts added yet — add friends in Identity & Friends.
                  </p>
                ) : visibleRows.length === 0 ? (
                  <p className="px-2.5 py-2 text-[11px] text-slate-400">No matches.</p>
                ) : (
                  visibleRows.map(({ key, ref, role }) => {
                    const checked = isMemberSelected(ref);
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => toggleMember(ref)}
                        className={cn(
                          'flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition',
                          checked
                            ? 'bg-white/[0.06] font-semibold text-white'
                            : 'text-slate-300 hover:bg-white/[0.05] hover:text-white',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          {role.category === 'human' ? (
                            <User size={11} style={{ color: theme.accentHex }} className="shrink-0" />
                          ) : (
                            <Bot size={11} style={{ color: theme.accentHex }} className="shrink-0" />
                          )}
                          <span className="truncate">{ref.displayName || ref.handle}</span>
                          {checked && (
                            <Check size={11} strokeWidth={3} style={{ color: theme.accentHex }} className="shrink-0" />
                          )}
                        </span>
                        <span className="font-mono-axiom ml-2 shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                          {roleBadgeLabel(role)}
                        </span>
                      </button>
                    );
                  })
                )}

                <div className="my-1 border-t border-white/[0.08]" />
                <div className="mb-1 flex items-center gap-1 px-1">
                  <input
                    value={draftHandle}
                    onChange={(e) => setDraftHandle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addCustomAgent();
                      }
                    }}
                    placeholder="@user/agent"
                    className="min-w-0 flex-1 rounded-lg border border-white/[0.08] bg-black/40 px-2 py-1 text-[11px] text-slate-200 placeholder:text-slate-500 focus:border-white/20 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={addCustomAgent}
                    disabled={draftHandle.trim().length === 0}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-40"
                    style={{
                      background: theme.softTintRgba,
                      color: theme.accentHex,
                      border: `1px solid ${theme.accentHex}55`,
                    }}
                  >
                    <Plus size={10} />
                    Add
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
}
