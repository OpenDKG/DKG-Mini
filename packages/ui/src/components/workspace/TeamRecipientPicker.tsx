import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Bot, Check, ChevronDown, Lock, User, Users } from 'lucide-react';
import {
  MODE_THEMES,
  type ActorIdentity,
  type RecipientRef,
  type TeamGroup,
  type Visibility,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';

export interface TeamRecipientPickerValue {
  visibility: Visibility;
  recipients: RecipientRef[];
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
}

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
}: TeamRecipientPickerProps) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ top?: number; bottom?: number; left: number; width: number }>({
    top: 120,
    left: 24,
    width: 268,
  });

  const theme = MODE_THEMES[mode];

  useEffect(() => {
    onPopoverOpenChange?.(open);
  }, [open, onPopoverOpenChange]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current || typeof window === 'undefined') return;
    const rect = btnRef.current.getBoundingClientRect();
    const width = 268;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;

    if (spaceBelow >= 180 || spaceBelow >= spaceAbove) {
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

  const activeContacts = contacts.filter((c) => c.blocked !== true);

  const members: Array<{ ref: RecipientRef; badge: string }> = [
    ...activeContacts.map((c) => ({
      ref: {
        kind: c.kind,
        actorId: c.actorId,
        handle: c.handle,
        displayName: c.displayName,
      },
      badge: c.kind === 'agent' ? (c.agentRuntime ?? 'agent') : 'member',
    })),
    ...localAgents.map((a) => ({
      ref: {
        kind: 'agent' as const,
        actorId: a.actorId,
        handle: a.handle,
        displayName: a.displayName,
      },
      badge: a.agentRuntime ?? 'agent',
    })),
  ];

  const resolveTeamRecipients = (team: TeamGroup): RecipientRef[] => {
    const out: RecipientRef[] = [];
    for (const actorId of team.memberActorIds) {
      const contact = activeContacts.find((c) => c.actorId === actorId);
      if (contact) {
        out.push({
          kind: contact.kind,
          actorId: contact.actorId,
          handle: contact.handle,
          displayName: contact.displayName,
        });
        continue;
      }
      const agent = localAgents.find((a) => a.actorId === actorId);
      if (agent) {
        out.push({
          kind: 'agent',
          actorId: agent.actorId,
          handle: agent.handle,
          displayName: agent.displayName,
        });
      }
    }
    return out;
  };

  const isOnlyMe = value.visibility === 'private' || value.recipients.length === 0;
  const isAllTeam =
    !isOnlyMe &&
    value.recipients.some((r) => r.kind === 'team' || r.handle.toLowerCase() === '@team');

  const isMemberSelected = (ref: RecipientRef) =>
    !isOnlyMe &&
    !isAllTeam &&
    value.recipients.some(
      (r) =>
        (ref.actorId && r.actorId === ref.actorId) ||
        r.handle.toLowerCase() === ref.handle.toLowerCase(),
    );

  const toggleMember = (ref: RecipientRef) => {
    const base = isAllTeam ? [] : value.recipients.filter((r) => r.kind !== 'team' && r.kind !== 'self');
    const exists = base.some(
      (r) =>
        (ref.actorId && r.actorId === ref.actorId) ||
        r.handle.toLowerCase() === ref.handle.toLowerCase(),
    );
    const nextList = exists
      ? base.filter(
          (r) =>
            !(
              (ref.actorId && r.actorId === ref.actorId) ||
              r.handle.toLowerCase() === ref.handle.toLowerCase()
            ),
        )
      : [...base, ref];

    if (nextList.length === 0) {
      onChange({
        visibility: 'private',
        recipients: [
          {
            kind: 'self',
            actorId: selfIdentity.actorId,
            handle: selfIdentity.handle,
            displayName: 'Only Me',
          },
        ],
      });
    } else {
      onChange({
        visibility: 'team_swm',
        recipients: nextList,
      });
    }
  };

  const label = formatRecipientSummary(value.visibility, value.recipients);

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
        title="Choose Only Me or Team SWM recipients"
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
                className="cozy-scroll fixed z-[9999] max-h-[260px] overflow-y-auto rounded-2xl p-1.5 shadow-2xl backdrop-blur-2xl"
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

                <button
                  type="button"
                  onClick={() => {
                    onChange({
                      visibility: 'private',
                      recipients: [
                        {
                          kind: 'self',
                          actorId: selfIdentity.actorId,
                          handle: selfIdentity.handle,
                          displayName: 'Only Me',
                        },
                      ],
                    });
                    setOpen(false);
                  }}
                  className={cn(
                    'flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition',
                    isOnlyMe ? 'font-semibold' : 'text-slate-300 hover:bg-white/[0.06]',
                  )}
                  style={isOnlyMe ? { background: theme.softTintRgba, color: theme.accentHex } : undefined}
                >
                  <span className="flex items-center gap-2">
                    <Lock size={12} />
                    <span>Only Me (Private)</span>
                  </span>
                  {isOnlyMe && <Check size={12} />}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onChange({
                      visibility: 'team_swm',
                      recipients: [{ kind: 'team', handle: '@team', displayName: 'Team SWM' }],
                    });
                    setOpen(false);
                  }}
                  className={cn(
                    'mt-0.5 flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition',
                    isAllTeam ? 'font-semibold' : 'text-slate-300 hover:bg-white/[0.06]',
                  )}
                  style={isAllTeam ? { background: theme.softTintRgba, color: theme.accentHex } : undefined}
                >
                  <span>All Team (@team)</span>
                  {isAllTeam && <Check size={12} />}
                </button>

                {teams.length > 0 && (
                  <>
                    <div className="my-1.5 border-t border-white/[0.08]" />
                    <div className="font-mono-axiom px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                      Teams
                    </div>
                    {teams.map((team) => {
                      const teamRefs = resolveTeamRecipients(team);
                      const isTeamActive =
                        !isOnlyMe &&
                        !isAllTeam &&
                        teamRefs.length > 0 &&
                        teamRefs.every((tr) =>
                          value.recipients.some(
                            (vr) =>
                              (tr.actorId && vr.actorId === tr.actorId) ||
                              vr.handle.toLowerCase() === tr.handle.toLowerCase(),
                          ),
                        );

                      return (
                        <button
                          key={team.id}
                          type="button"
                          disabled={teamRefs.length === 0}
                          onClick={() => {
                            if (teamRefs.length === 0) return;
                            onChange({
                              visibility: 'team_swm',
                              recipients: teamRefs,
                            });
                            setOpen(false);
                          }}
                          className={cn(
                            'flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition disabled:cursor-not-allowed disabled:opacity-40',
                            isTeamActive
                              ? 'bg-white/[0.06] font-semibold text-white'
                              : 'text-slate-300 hover:bg-white/[0.05] hover:text-white',
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Users size={11} style={{ color: theme.accentHex }} className="shrink-0" />
                            <span className="truncate">{team.name}</span>
                          </span>
                          <span className="font-mono-axiom ml-2 shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                            {teamRefs.length}
                          </span>
                        </button>
                      );
                    })}
                  </>
                )}

                <div className="my-1.5 border-t border-white/[0.08]" />
                <div className="font-mono-axiom px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                  Pick Specific Members (Multi-Select)
                </div>

                {members.length === 0 ? (
                  <p className="px-2.5 py-2 text-[11px] text-slate-400">
                    No contacts added yet — add friends in Identity & Friends.
                  </p>
                ) : (
                  members.map(({ ref, badge }) => {
                    const checked = isMemberSelected(ref);
                    return (
                      <button
                        key={`${ref.kind}:${ref.handle}`}
                        type="button"
                        onClick={() => toggleMember(ref)}
                        className={cn(
                          'flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition',
                          checked
                            ? 'bg-white/[0.06] font-semibold text-white'
                            : 'text-slate-300 hover:bg-white/[0.05] hover:text-white',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border"
                            style={{
                              borderColor: checked ? theme.accentHex : 'rgba(255,255,255,0.28)',
                              backgroundColor: checked ? theme.accentHex : 'transparent',
                            }}
                          >
                            {checked && <Check size={10} className="text-slate-950" strokeWidth={3} />}
                          </span>
                          {ref.kind === 'agent' ? (
                            <Bot size={11} style={{ color: theme.accentHex }} className="shrink-0" />
                          ) : (
                            <User size={11} style={{ color: theme.accentHex }} className="shrink-0" />
                          )}
                          <span className="truncate">{ref.displayName || ref.handle}</span>
                        </span>
                        <span className="font-mono-axiom ml-2 shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                          {badge}
                        </span>
                      </button>
                    );
                  })
                )}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
}
