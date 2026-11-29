// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useState } from 'react';
import {
  Ban,
  Bot,
  Check,
  Eye,
  EyeOff,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  User,
  UserMinus,
  Users,
  X,
} from 'lucide-react';
import type { ActorIdentity, TeamGroup } from '@dkg-mini/shared';
import { daemonApi } from '../../lib/api';
import { cn } from '../../lib/cn';

interface TeamsAndMembersSectionProps {
  daemonOnline: boolean;
  accentHex: string;
  softTintRgba: string;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  teams: TeamGroup[];
  onChanged: () => Promise<void> | void;
}

type SubTab = 'members' | 'teams' | 'keys';

function generateRandomPassphrase(length = 32): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_!@#';
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function TeamsAndMembersSection({
  daemonOnline,
  accentHex,
  softTintRgba,
  contacts,
  localAgents,
  teams,
  onChanged,
}: TeamsAndMembersSectionProps) {
  const [subTab, setSubTab] = useState<SubTab>('members');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Members sub-tab confirmations
  const [confirmOffboardId, setConfirmOffboardId] = useState<string | null>(null);
  const [confirmDeleteContactId, setConfirmDeleteContactId] = useState<string | null>(null);

  // Teams sub-tab states
  const [newTeamName, setNewTeamName] = useState('');
  const [newTeamDesc, setNewTeamDesc] = useState('');
  const [newTeamMemberIds, setNewTeamMemberIds] = useState<string[]>([]);
  const [addMemberSelection, setAddMemberSelection] = useState<Record<string, string>>({});
  const [confirmDeleteTeamId, setConfirmDeleteTeamId] = useState<string | null>(null);

  // Offboarding & Keys sub-tab states
  const [hasCustomSwmPassphrase, setHasCustomSwmPassphrase] = useState(false);
  const [swmPassphrase, setSwmPassphrase] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);

  useEffect(() => {
    if (!daemonOnline) return;
    let cancelled = false;
    void daemonApi
      .getSettings()
      .then((s) => {
        if (cancelled) return;
        setHasCustomSwmPassphrase(Boolean(s.hasCustomSwmPassphrase));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [daemonOnline]);

  const actorLookup = useMemo(() => {
    const map = new Map<string, ActorIdentity>();
    for (const c of contacts) map.set(c.actorId, c);
    for (const a of localAgents) map.set(a.actorId, a);
    return map;
  }, [contacts, localAgents]);

  const teamsByActor = useMemo(() => {
    const map = new Map<string, TeamGroup[]>();
    for (const team of teams) {
      for (const actorId of team.memberActorIds) {
        const list = map.get(actorId) ?? [];
        list.push(team);
        map.set(actorId, list);
      }
    }
    return map;
  }, [teams]);

  const nonBlockedContacts = useMemo(
    () => contacts.filter((c) => !c.blocked),
    [contacts],
  );

  const flashStatus = (msg: string) => {
    setErrorMsg(null);
    setStatusMsg(msg);
    setTimeout(() => {
      setStatusMsg((cur) => (cur === msg ? null : cur));
    }, 2800);
  };

  const runAction = async (key: string, fn: () => Promise<void>, successMessage: string) => {
    if (!daemonOnline) {
      setErrorMsg('Daemon is offline — start the daemon to manage members, teams, or keys.');
      return;
    }
    setBusyKey(key);
    setErrorMsg(null);
    try {
      await fn();
      await onChanged();
      flashStatus(successMessage);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Operation failed');
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleBlock = (contact: ActorIdentity) => {
    const nextBlocked = !contact.blocked;
    void runAction(
      `block:${contact.actorId}`,
      async () => {
        await daemonApi.updateContact(contact.actorId, { blocked: nextBlocked });
      },
      nextBlocked ? `Blocked ${contact.handle}` : `Unblocked ${contact.handle}`,
    );
  };

  const handleOffboard = (contact: ActorIdentity) => {
    setConfirmOffboardId(null);
    void runAction(
      `offboard:${contact.actorId}`,
      async () => {
        await daemonApi.offboardContact(contact.actorId, { block: true });
      },
      `Offboarded ${contact.handle}: removed from teams & blocked`,
    );
  };

  const handleDeleteContact = (contact: ActorIdentity) => {
    setConfirmDeleteContactId(null);
    void runAction(
      `delete-contact:${contact.actorId}`,
      async () => {
        await daemonApi.deleteContact(contact.actorId);
      },
      `Deleted ${contact.handle}`,
    );
  };

  const handleCreateTeam = () => {
    const trimmed = newTeamName.trim();
    if (!trimmed) return;
    void runAction(
      'create-team',
      async () => {
        await daemonApi.createTeam({
          name: trimmed,
          description: newTeamDesc.trim() || undefined,
          memberActorIds: newTeamMemberIds,
        });
        setNewTeamName('');
        setNewTeamDesc('');
        setNewTeamMemberIds([]);
      },
      `Created team "${trimmed}"`,
    );
  };

  const handleAddTeamMember = (team: TeamGroup) => {
    const selectedActorId = addMemberSelection[team.id];
    if (!selectedActorId) return;
    void runAction(
      `add-member:${team.id}`,
      async () => {
        await daemonApi.addTeamMember(team.id, selectedActorId);
        setAddMemberSelection((prev) => ({ ...prev, [team.id]: '' }));
      },
      `Added member to ${team.name}`,
    );
  };

  const handleRemoveTeamMember = (team: TeamGroup, actorId: string) => {
    void runAction(
      `remove-member:${team.id}:${actorId}`,
      async () => {
        await daemonApi.removeTeamMember(team.id, actorId);
      },
      `Removed member from ${team.name}`,
    );
  };

  const handleDeleteTeam = (team: TeamGroup) => {
    setConfirmDeleteTeamId(null);
    void runAction(
      `delete-team:${team.id}`,
      async () => {
        await daemonApi.deleteTeam(team.id);
      },
      `Deleted team "${team.name}"`,
    );
  };

  const handleSavePassphrase = (clear = false) => {
    const nextVal = clear ? '' : swmPassphrase.trim();
    if (!clear && nextVal.length < 8) {
      setErrorMsg('Team SWM passphrase must be at least 8 characters.');
      return;
    }
    void runAction(
      'save-swm-key',
      async () => {
        const updated = await daemonApi.updateSettings({ teamSwmPassphrase: nextVal });
        setHasCustomSwmPassphrase(Boolean(updated.hasCustomSwmPassphrase));
        setSwmPassphrase('');
      },
      clear
        ? 'Reset to default environment SWM key'
        : 'Rotated Team SWM encryption passphrase',
    );
  };

  return (
    <div
      className="rounded-2xl p-3"
      style={{
        background: 'var(--surface-card)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)]">
          <Users size={13} style={{ color: accentHex }} />
          <span>Teams, Members & Offboarding</span>
        </span>
        <div className="flex items-center gap-1">
          <span className="font-mono-axiom rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-300">
            {contacts.length} contacts
          </span>
          <span className="font-mono-axiom rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-300">
            {localAgents.length} local agents
          </span>
          <span className="font-mono-axiom rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-300">
            {teams.length} teams
          </span>
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="mt-2.5 grid grid-cols-3 gap-1 rounded-xl border border-white/[0.08] bg-[var(--surface-input)] p-1">
        {(
          [
            { id: 'members', label: 'Members' },
            { id: 'teams', label: 'Teams' },
            { id: 'keys', label: 'Offboarding & Keys' },
          ] as const
        ).map((tab) => {
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setSubTab(tab.id);
                setErrorMsg(null);
              }}
              className={cn(
                'cursor-pointer rounded-lg px-2 py-1 text-[10px] font-bold transition',
                active
                  ? 'text-slate-950'
                  : 'text-slate-400 hover:bg-white/[0.05] hover:text-white',
              )}
              style={active ? { backgroundColor: accentHex } : undefined}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {!daemonOnline && (
        <p className="mt-2 rounded-xl border border-amber-400/25 bg-amber-500/10 px-2.5 py-1.5 text-[10px] text-amber-200">
          Offline preview — connect the daemon to modify teams, block members, or rotate SWM keys.
        </p>
      )}

      {errorMsg && (
        <p className="mt-2 rounded-xl border border-rose-400/35 bg-rose-500/15 px-2.5 py-1.5 text-[10px] text-rose-300">
          {errorMsg}
        </p>
      )}

      {statusMsg && (
        <p className="mt-2 flex items-center gap-1 rounded-xl border border-emerald-400/35 bg-emerald-500/15 px-2.5 py-1.5 text-[10px] text-emerald-300">
          <Check size={11} className="shrink-0" />
          <span>{statusMsg}</span>
        </p>
      )}

      {/* Sub-tab 1: Members */}
      {subTab === 'members' && (
        <div className="mt-2.5 space-y-2">
          {localAgents.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-white/[0.06] bg-[var(--surface-input)] px-2.5 py-1.5">
              <span className="font-mono-axiom text-[9px] font-bold uppercase tracking-wider text-slate-400">
                Local Agents:
              </span>
              {localAgents.map((a) => (
                <span
                  key={a.actorId}
                  className="font-mono-axiom inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-200"
                >
                  <Bot size={10} style={{ color: accentHex }} />
                  <span>{a.handle}</span>
                </span>
              ))}
            </div>
          )}

          {contacts.length === 0 ? (
            <p className="rounded-xl bg-[var(--surface-input)] px-3 py-2.5 text-[11px] text-slate-400">
              No contacts added yet. Add teammates or agents in Identity &amp; Friends.
            </p>
          ) : (
            <div className="space-y-1.5">
              {contacts.map((c) => {
                const memberTeams = teamsByActor.get(c.actorId) ?? [];
                const isBlocked = Boolean(c.blocked);
                const isConfirmingOffboard = confirmOffboardId === c.actorId;
                const isConfirmingDelete = confirmDeleteContactId === c.actorId;
                const rowBusy = busyKey !== null;

                return (
                  <div
                    key={c.actorId}
                    className={cn(
                      'rounded-xl border px-2.5 py-2 transition',
                      isBlocked
                        ? 'border-rose-400/30 bg-rose-500/[0.06]'
                        : 'border-white/[0.07] bg-[var(--surface-input)]',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {c.kind === 'agent' ? (
                            <Bot size={12} style={{ color: accentHex }} className="shrink-0" />
                          ) : (
                            <User size={12} style={{ color: accentHex }} className="shrink-0" />
                          )}
                          <span className="truncate text-xs font-semibold text-white">
                            {c.displayName}
                          </span>
                          <span className="font-mono-axiom text-[10px] text-slate-400">
                            {c.handle}
                          </span>
                          <span className="font-mono-axiom rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-300">
                            {c.trustLevel}
                          </span>
                          {isBlocked && (
                            <span className="font-mono-axiom inline-flex items-center gap-0.5 rounded bg-rose-500/20 px-1.5 py-0.5 text-[9px] font-bold text-rose-300">
                              <Ban size={9} />
                              <span>Blocked</span>
                            </span>
                          )}
                        </div>

                        {memberTeams.length > 0 && (
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            {memberTeams.map((t) => (
                              <span
                                key={t.id}
                                className="font-mono-axiom rounded-md px-1.5 py-0.5 text-[9px] font-semibold"
                                style={{ background: softTintRgba, color: accentHex }}
                              >
                                {t.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                        <button
                          type="button"
                          disabled={!daemonOnline || rowBusy}
                          onClick={() => handleToggleBlock(c)}
                          title={isBlocked ? 'Unblock contact' : 'Block contact from sending SWM items'}
                          className={cn(
                            'cursor-pointer rounded-lg px-2 py-1 text-[10px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-40',
                            isBlocked
                              ? 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                              : 'bg-white/[0.06] text-slate-300 hover:bg-white/[0.12] hover:text-white',
                          )}
                        >
                          {isBlocked ? 'Unblock' : 'Block'}
                        </button>

                        {!isConfirmingOffboard ? (
                          <button
                            type="button"
                            disabled={!daemonOnline || rowBusy}
                            onClick={() => {
                              setConfirmDeleteContactId(null);
                              setConfirmOffboardId(c.actorId);
                            }}
                            title="Offboard: remove from all teams and block"
                            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-200 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <UserMinus size={10} />
                            <span>Offboard</span>
                          </button>
                        ) : (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={!daemonOnline || rowBusy}
                              onClick={() => handleOffboard(c)}
                              className="cursor-pointer rounded-lg bg-rose-500 px-2 py-1 text-[10px] font-bold text-white transition hover:bg-rose-400 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              Confirm Offboard
                            </button>
                            <button
                              type="button"
                              aria-label="Cancel offboard"
                              onClick={() => setConfirmOffboardId(null)}
                              className="cursor-pointer rounded-lg bg-white/[0.06] p-1 text-slate-400 hover:text-white"
                            >
                              <X size={11} />
                            </button>
                          </div>
                        )}

                        {!isConfirmingDelete ? (
                          <button
                            type="button"
                            disabled={!daemonOnline || rowBusy}
                            onClick={() => {
                              setConfirmOffboardId(null);
                              setConfirmDeleteContactId(c.actorId);
                            }}
                            aria-label={`Delete ${c.handle}`}
                            title="Delete contact"
                            className="cursor-pointer rounded-lg p-1 text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Trash2 size={12} />
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={!daemonOnline || rowBusy}
                            onClick={() => handleDeleteContact(c)}
                            className="cursor-pointer rounded-lg bg-rose-500 px-2 py-1 text-[10px] font-bold text-white transition hover:bg-rose-400 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Sub-tab 2: Teams */}
      {subTab === 'teams' && (
        <div className="mt-2.5 space-y-2.5">
          {/* Create Team Form */}
          <div className="rounded-xl border border-white/[0.08] bg-[var(--surface-input)] p-2.5">
            <p className="font-mono-axiom text-[9px] font-bold uppercase tracking-wider text-slate-400">
              Create Team Group
            </p>
            <div className="mt-1.5 grid grid-cols-2 gap-1.5">
              <input
                type="text"
                value={newTeamName}
                onChange={(e) => setNewTeamName(e.target.value)}
                placeholder="Team name (e.g. Core Engineering)"
                className="rounded-xl border border-white/[0.08] bg-[#17181f] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
              />
              <input
                type="text"
                value={newTeamDesc}
                onChange={(e) => setNewTeamDesc(e.target.value)}
                placeholder="Description (optional)"
                className="rounded-xl border border-white/[0.08] bg-[#17181f] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
              />
            </div>

            {nonBlockedContacts.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {nonBlockedContacts.map((c) => {
                  const checked = newTeamMemberIds.includes(c.actorId);
                  return (
                    <label
                      key={c.actorId}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2 py-0.5 text-[10px] transition"
                      style={{
                        borderColor: checked ? `${accentHex}70` : 'rgba(255,255,255,0.1)',
                        background: checked ? softTintRgba : 'rgba(255,255,255,0.03)',
                        color: checked ? accentHex : '#cbd5e1',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setNewTeamMemberIds((prev) =>
                            e.target.checked
                              ? [...prev, c.actorId]
                              : prev.filter((id) => id !== c.actorId),
                          )
                        }
                        className="h-3 w-3 cursor-pointer"
                      />
                      <span>{c.displayName || c.handle}</span>
                    </label>
                  );
                })}
              </div>
            )}

            <button
              type="button"
              disabled={!daemonOnline || !newTeamName.trim() || busyKey !== null}
              onClick={handleCreateTeam}
              className="mt-2 inline-flex w-full cursor-pointer items-center justify-center gap-1 rounded-xl py-1.5 text-[11px] font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-40"
              style={{ backgroundColor: accentHex }}
            >
              <Plus size={12} />
              <span>{busyKey === 'create-team' ? 'Creating…' : 'Create Team'}</span>
            </button>
          </div>

          {/* Existing Teams */}
          {teams.length === 0 ? (
            <p className="rounded-xl bg-[var(--surface-input)] px-3 py-2.5 text-[11px] text-slate-400">
              No teams created yet. Group contacts into teams for one-click routing.
            </p>
          ) : (
            <div className="space-y-2">
              {teams.map((team) => {
                const availableToAdd = nonBlockedContacts.filter(
                  (c) => !team.memberActorIds.includes(c.actorId),
                );
                const selectedToAdd = addMemberSelection[team.id] ?? '';
                const isConfirmingDelete = confirmDeleteTeamId === team.id;

                return (
                  <div
                    key={team.id}
                    className="rounded-xl border border-white/[0.08] bg-[var(--surface-input)] p-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-bold text-white">{team.name}</span>
                          <span className="font-mono-axiom rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-400">
                            {team.memberActorIds.length} member{team.memberActorIds.length === 1 ? '' : 's'}
                          </span>
                        </div>
                        {team.description && (
                          <p className="mt-0.5 text-[10px] text-slate-400">{team.description}</p>
                        )}
                      </div>

                      {!isConfirmingDelete ? (
                        <button
                          type="button"
                          disabled={!daemonOnline || busyKey !== null}
                          onClick={() => setConfirmDeleteTeamId(team.id)}
                          aria-label={`Delete team ${team.name}`}
                          title="Delete team"
                          className="cursor-pointer rounded-lg p-1 text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Trash2 size={12} />
                        </button>
                      ) : (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={!daemonOnline || busyKey !== null}
                            onClick={() => handleDeleteTeam(team)}
                            className="cursor-pointer rounded-lg bg-rose-500 px-2 py-1 text-[10px] font-bold text-white hover:bg-rose-400 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            Confirm Delete
                          </button>
                          <button
                            type="button"
                            aria-label="Cancel delete team"
                            onClick={() => setConfirmDeleteTeamId(null)}
                            className="cursor-pointer rounded-lg bg-white/[0.06] p-1 text-slate-400 hover:text-white"
                          >
                            <X size={11} />
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Member Chips */}
                    <div className="mt-2 flex flex-wrap gap-1">
                      {team.memberActorIds.length === 0 ? (
                        <span className="text-[10px] text-slate-500">No members yet</span>
                      ) : (
                        team.memberActorIds.map((actorId) => {
                          const actor = actorLookup.get(actorId);
                          const label = actor ? `${actor.displayName} (${actor.handle})` : actorId;
                          return (
                            <span
                              key={actorId}
                              className="inline-flex items-center gap-1 rounded-full border border-white/[0.1] bg-[#17181f] px-2 py-0.5 text-[10px] text-slate-200"
                            >
                              <span className="max-w-[160px] truncate">{label}</span>
                              <button
                                type="button"
                                disabled={!daemonOnline || busyKey !== null}
                                onClick={() => handleRemoveTeamMember(team, actorId)}
                                aria-label={`Remove ${label} from ${team.name}`}
                                title="Remove member from team"
                                className="cursor-pointer rounded-full p-0.5 text-slate-400 hover:bg-rose-500/20 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
                              >
                                <X size={10} />
                              </button>
                            </span>
                          );
                        })
                      )}
                    </div>

                    {/* Inline + Add member */}
                    {availableToAdd.length > 0 && (
                      <div className="mt-2 flex items-center gap-1.5">
                        <select
                          aria-label={`Select member to add to ${team.name}`}
                          value={selectedToAdd}
                          onChange={(e) =>
                            setAddMemberSelection((prev) => ({
                              ...prev,
                              [team.id]: e.target.value,
                            }))
                          }
                          className="font-mono-axiom flex-1 cursor-pointer rounded-xl border border-white/[0.08] bg-[#17181f] px-2 py-1 text-[10px] text-white focus:outline-none"
                        >
                          <option value="">+ Add member to {team.name}…</option>
                          {availableToAdd.map((c) => (
                            <option key={c.actorId} value={c.actorId}>
                              {c.displayName} ({c.handle})
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={!daemonOnline || !selectedToAdd || busyKey !== null}
                          onClick={() => handleAddTeamMember(team)}
                          className="cursor-pointer rounded-xl bg-white/[0.1] px-2.5 py-1 text-[10px] font-bold text-white transition hover:bg-white/[0.18] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Add
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Sub-tab 3: Offboarding & Keys */}
      {subTab === 'keys' && (
        <div className="mt-2.5 space-y-2.5">
          <div className="rounded-xl border border-white/[0.08] bg-[var(--surface-input)] p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-bold text-white">
                <KeyRound size={13} style={{ color: accentHex }} />
                <span>Team SWM Passphrase Rotation</span>
              </span>
              <span
                className={cn(
                  'font-mono-axiom inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[9px] font-bold',
                  hasCustomSwmPassphrase
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-amber-500/15 text-amber-300',
                )}
              >
                {hasCustomSwmPassphrase ? <ShieldCheck size={10} /> : <ShieldAlert size={10} />}
                <span>
                  {hasCustomSwmPassphrase ? 'Custom Encrypted Key Active' : 'Default Env Key'}
                </span>
              </span>
            </div>

            <p className="mt-1.5 text-[10px] leading-relaxed text-slate-400">
              When a teammate leaves or is offboarded, rotate the Team SWM passphrase and share the new key only with active members so former keys cannot decrypt new SWM traffic.
            </p>

            <div className="mt-2 flex items-center gap-1.5">
              <div className="relative flex-1">
                <input
                  type={showPassphrase ? 'text' : 'password'}
                  value={swmPassphrase}
                  onChange={(e) => setSwmPassphrase(e.target.value)}
                  placeholder={
                    hasCustomSwmPassphrase
                      ? '•••••••• (enter new passphrase to rotate)'
                      : 'Enter new Team SWM passphrase (min 8 chars)'
                  }
                  className="font-mono-axiom w-full rounded-xl border border-white/[0.08] bg-[#17181f] py-1.5 pr-8 pl-2.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowPassphrase((v) => !v)}
                  aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                  title={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                  className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-slate-400 hover:text-white"
                >
                  {showPassphrase ? <EyeOff size={12} /> : <Eye size={12} />}
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSwmPassphrase(generateRandomPassphrase(32));
                  setShowPassphrase(true);
                }}
                title="Generate random 32-character passphrase"
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl bg-white/[0.08] px-2.5 py-1.5 text-[10px] font-semibold text-slate-200 transition hover:bg-white/[0.15] hover:text-white"
              >
                <RefreshCw size={11} />
                <span>Generate</span>
              </button>
            </div>

            <div className="mt-2 flex items-center gap-1.5">
              <button
                type="button"
                disabled={!daemonOnline || swmPassphrase.trim().length < 8 || busyKey !== null}
                onClick={() => handleSavePassphrase(false)}
                className="flex-1 cursor-pointer rounded-xl py-1.5 text-[11px] font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-40"
                style={{ backgroundColor: accentHex }}
              >
                {busyKey === 'save-swm-key' ? 'Rotating…' : 'Rotate & Save Key'}
              </button>
              {hasCustomSwmPassphrase && (
                <button
                  type="button"
                  disabled={!daemonOnline || busyKey !== null}
                  onClick={() => handleSavePassphrase(true)}
                  className="cursor-pointer rounded-xl bg-rose-500/15 px-2.5 py-1.5 text-[10px] font-semibold text-rose-300 transition hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Revert to Env Key
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
