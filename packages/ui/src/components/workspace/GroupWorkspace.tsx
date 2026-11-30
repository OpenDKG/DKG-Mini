// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Ban,
  Bot,
  Check,
  Copy,
  Crown,
  Loader2,
  Pin,
  PinOff,
  Play,
  Plus,
  Send,
  Settings2,
  Shield,
  ShieldOff,
  Sparkles,
  Square,
  Trash2,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  ActorIdentity,
  ChatGroup,
  GroupJoinRequest,
  GroupMessage,
  HandoffRun,
  UiCustomization,
} from '@dkg-mini/shared';
import { daemonApi } from '../../lib/api';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { writeTauriClipboardText } from '../../lib/tauri';
import { cn } from '../../lib/cn';

export interface GroupDiscussionState {
  running: boolean;
  activeAgentHandle?: string;
  turn?: number;
  maxTurns?: number;
}

interface GroupWorkspaceProps {
  groups: ChatGroup[];
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  runs: HandoffRun[];
  discussionByGroup: Record<string, GroupDiscussionState>;
  wsEventTick?: number;
  daemonOnline?: boolean;
  customization?: UiCustomization;
  onGroupsChanged: () => Promise<void> | void;
  onFocusHandoff?: (itemId: string) => void;
}

type GroupSubView = 'chat' | 'members' | 'requests' | 'settings';

export function GroupWorkspace({
  groups,
  selfIdentity,
  contacts,
  localAgents,
  runs,
  discussionByGroup,
  wsEventTick = 0,
  daemonOnline = true,
  customization,
  onGroupsChanged,
  onFocusHandoff,
}: GroupWorkspaceProps) {
  const theme = useResolvedModeTheme('group', customization);

  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(() => groups[0]?.id ?? null);
  const [subView, setSubView] = useState<GroupSubView>('chat');
  const [createOpen, setCreateOpen] = useState(() => groups.length === 0);
  const [joinOpen, setJoinOpen] = useState(false);

  // Selected group detail state
  const [messages, setMessages] = useState<GroupMessage[]>([]);
  const [joinRequests, setJoinRequests] = useState<GroupJoinRequest[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);

  // Create group form
  const [newName, setNewName] = useState('');
  const [newTopic, setNewTopic] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newRequireApproval, setNewRequireApproval] = useState(true);
  const [newAllowAgentDiscussion, setNewAllowAgentDiscussion] = useState(true);
  const [newMaxAgentTurns, setNewMaxAgentTurns] = useState(3);
  const [newMemberIds, setNewMemberIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);

  // Join-with-intro form
  const [joinCode, setJoinCode] = useState('');
  const [joinHandle, setJoinHandle] = useState('');
  const [joinIntro, setJoinIntro] = useState('');
  const [joinReason, setJoinReason] = useState('');
  const [joining, setJoining] = useState(false);

  // Composer + handoff drawer
  const [chatText, setChatText] = useState('');
  const [replyTo, setReplyTo] = useState<GroupMessage | null>(null);
  const [sendingMsg, setSendingMsg] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffTargetId, setHandoffTargetId] = useState('');
  const [handoffText, setHandoffText] = useState('');
  const [dispatchingHandoff, setDispatchingHandoff] = useState(false);

  // Add member picker
  const [addActorId, setAddActorId] = useState('');
  const [addingMember, setAddingMember] = useState(false);

  // Simulated / external join request form inside Requests tab
  const [reqOpen, setReqOpen] = useState(false);
  const [reqHandle, setReqHandle] = useState('');
  const [reqIntro, setReqIntro] = useState('');
  const [reqReason, setReqReason] = useState('');

  // Settings form
  const [editName, setEditName] = useState('');
  const [editTopic, setEditTopic] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editRequireApproval, setEditRequireApproval] = useState(true);
  const [editAllowAgentDiscussion, setEditAllowAgentDiscussion] = useState(true);
  const [editMaxAgentTurns, setEditMaxAgentTurns] = useState(3);
  const [savingSettings, setSavingSettings] = useState(false);

  const activeGroup = useMemo(
    () => groups.find((g) => g.id === selectedGroupId) ?? groups[0] ?? null,
    [groups, selectedGroupId],
  );

  useEffect(() => {
    if (!selectedGroupId && groups.length > 0) {
      setSelectedGroupId(groups[0].id);
      setCreateOpen(false);
    } else if (selectedGroupId && !groups.some((g) => g.id === selectedGroupId)) {
      setSelectedGroupId(groups[0]?.id ?? null);
    }
  }, [groups, selectedGroupId]);

  const loadGroupDetail = useCallback(async (groupId: string) => {
    if (!daemonOnline) return;
    setLoadingDetail(true);
    try {
      const detail = await daemonApi.getGroup(groupId);
      setMessages(detail.messages);
      setJoinRequests(detail.joinRequests);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load group');
    } finally {
      setLoadingDetail(false);
    }
  }, [daemonOnline]);

  useEffect(() => {
    if (!activeGroup) {
      setMessages([]);
      setJoinRequests([]);
      return;
    }
    setEditName(activeGroup.name);
    setEditTopic(activeGroup.topic ?? '');
    setEditDesc(activeGroup.description ?? '');
    setEditRequireApproval(activeGroup.requireJoinApproval);
    setEditAllowAgentDiscussion(activeGroup.allowAgentDiscussion);
    setEditMaxAgentTurns(activeGroup.maxAgentTurns);
    void loadGroupDetail(activeGroup.id);
  }, [activeGroup?.id, wsEventTick, loadGroupDetail]);

  const myMember = useMemo(
    () => activeGroup?.members.find((m) => m.actorId === selfIdentity.actorId) ?? null,
    [activeGroup, selfIdentity.actorId],
  );
  const isOwner = myMember?.role === 'owner' || activeGroup?.ownerActorId === selfIdentity.actorId;
  const isAdmin = isOwner || myMember?.role === 'admin';

  const groupAgents = useMemo(
    () => (activeGroup?.members ?? []).filter((m) => m.kind === 'agent'),
    [activeGroup],
  );

  useEffect(() => {
    if (groupAgents.length > 0 && !groupAgents.some((a) => a.actorId === handoffTargetId)) {
      setHandoffTargetId(groupAgents[0].actorId);
    }
  }, [groupAgents, handoffTargetId]);

  const allCandidates = useMemo(() => {
    const map = new Map<string, ActorIdentity>();
    for (const a of [...contacts.filter((c) => !c.blocked), ...localAgents.filter((a) => !a.blocked)]) {
      if (a.actorId !== selfIdentity.actorId) {
        map.set(a.actorId, a);
      }
    }
    return Array.from(map.values());
  }, [contacts, localAgents, selfIdentity.actorId]);

  const addableCandidates = useMemo(() => {
    if (!activeGroup) return allCandidates;
    const memberIds = new Set(activeGroup.members.map((m) => m.actorId));
    return allCandidates.filter((c) => !memberIds.has(c.actorId));
  }, [activeGroup, allCandidates]);

  useEffect(() => {
    if (addableCandidates.length > 0 && !addableCandidates.some((c) => c.actorId === addActorId)) {
      setAddActorId(addableCandidates[0].actorId);
    }
  }, [addableCandidates, addActorId]);

  const pinnedMessage = useMemo(() => {
    if (!activeGroup?.pinnedMessageId) return null;
    return messages.find((m) => m.id === activeGroup.pinnedMessageId) ?? null;
  }, [activeGroup?.pinnedMessageId, messages]);

  const discussionState = activeGroup ? discussionByGroup[activeGroup.id] : undefined;

  const handleCreateGroup = async () => {
    if (!newName.trim() || creating) return;
    setCreating(true);
    setErrorMsg(null);
    try {
      const { group } = await daemonApi.createGroup({
        name: newName.trim(),
        description: newDesc.trim() || undefined,
        topic: newTopic.trim() || undefined,
        requireJoinApproval: newRequireApproval,
        allowAgentDiscussion: newAllowAgentDiscussion,
        maxAgentTurns: newMaxAgentTurns,
        memberActorIds: newMemberIds,
      });
      setNewName('');
      setNewTopic('');
      setNewDesc('');
      setNewMemberIds([]);
      setCreateOpen(false);
      setSelectedGroupId(group.id);
      setSubView('chat');
      await onGroupsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create group');
    } finally {
      setCreating(false);
    }
  };

  const handleJoinByCode = async () => {
    if (!joinCode.trim() || !joinIntro.trim() || !joinReason.trim() || joining) return;
    setJoining(true);
    setErrorMsg(null);
    try {
      const res = await daemonApi.joinGroupByCode({
        inviteCode: joinCode.trim(),
        requesterHandle: joinHandle.trim() || selfIdentity.handle,
        requesterDisplayName: joinHandle.trim() || selfIdentity.displayName,
        intro: joinIntro.trim(),
        reason: joinReason.trim(),
      });
      setJoinCode('');
      setJoinIntro('');
      setJoinReason('');
      setJoinOpen(false);
      setSelectedGroupId(res.group.id);
      setSubView(res.request.status === 'pending' ? 'requests' : 'chat');
      await onGroupsChanged();
      await loadGroupDetail(res.group.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to submit join request');
    } finally {
      setJoining(false);
    }
  };

  const handleSendMessage = async () => {
    if (!activeGroup || !chatText.trim() || sendingMsg) return;
    setSendingMsg(true);
    setErrorMsg(null);
    try {
      const res = await daemonApi.sendGroupMessage(activeGroup.id, {
        body: chatText.trim(),
        replyToMessageId: replyTo?.id,
      });
      setChatText('');
      setReplyTo(null);
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
      );
      await onGroupsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to send message');
    } finally {
      setSendingMsg(false);
    }
  };

  const handleDispatchGroupHandoff = async () => {
    if (!activeGroup || !handoffTargetId || !handoffText.trim() || dispatchingHandoff) return;
    setDispatchingHandoff(true);
    setErrorMsg(null);
    try {
      const res = await daemonApi.dispatchGroupHandoff(activeGroup.id, {
        targetActorId: handoffTargetId,
        instructions: handoffText.trim(),
      });
      setHandoffText('');
      setHandoffOpen(false);
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
      );
      await onGroupsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to dispatch handoff');
    } finally {
      setDispatchingHandoff(false);
    }
  };

  const handleSubmitLocalRequest = async () => {
    if (!activeGroup || !reqIntro.trim() || !reqReason.trim()) return;
    setErrorMsg(null);
    try {
      await daemonApi.submitGroupJoinRequest(activeGroup.id, {
        requesterHandle: reqHandle.trim() || '@applicant',
        requesterDisplayName: reqHandle.trim() || 'Applicant',
        intro: reqIntro.trim(),
        reason: reqReason.trim(),
      });
      setReqHandle('');
      setReqIntro('');
      setReqReason('');
      setReqOpen(false);
      await onGroupsChanged();
      await loadGroupDetail(activeGroup.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to submit request');
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-2.5 select-text">
      {/* Top Group Selector & Quick Actions */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {groups.map((grp) => {
            const active = grp.id === activeGroup?.id;
            return (
              <button
                key={grp.id}
                type="button"
                onClick={() => {
                  setSelectedGroupId(grp.id);
                  setCreateOpen(false);
                  setJoinOpen(false);
                }}
                className={cn(
                  'inline-flex max-w-[160px] cursor-pointer items-center gap-1.5 rounded-xl px-2.5 py-1 text-[11px] font-semibold transition',
                  active ? 'text-slate-950' : 'bg-white/[0.06] text-slate-300 hover:bg-white/[0.1]',
                )}
                style={
                  active
                    ? { background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})` }
                    : undefined
                }
              >
                <Users size={11} className="shrink-0" />
                <span className="truncate">{grp.name}</span>
                {grp.pendingRequestCount > 0 && (
                  <span className="rounded-full bg-amber-400 px-1 text-[9px] font-bold text-slate-950">
                    {grp.pendingRequestCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setJoinOpen((v) => !v);
              setCreateOpen(false);
            }}
            className="inline-flex cursor-pointer items-center gap-1 rounded-xl border border-white/10 bg-white/[0.05] px-2 py-1 text-[10px] font-semibold text-slate-200 hover:bg-white/[0.1]"
          >
            <UserCheck size={11} />
            <span>Join</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setCreateOpen((v) => !v);
              setJoinOpen(false);
            }}
            className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1 text-[10px] font-bold text-slate-950"
            style={{ background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})` }}
          >
            <Plus size={11} />
            <span>New Group</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="select-text cursor-text flex items-center justify-between gap-2 rounded-xl border border-rose-400/35 bg-rose-500/12 px-2.5 py-1.5 text-[11px] text-rose-200">
          <span className="min-w-0 flex-1 break-words">{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="shrink-0 cursor-pointer text-[10px] font-semibold text-rose-300 hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Join Group via Invite Code + Intro + Reason */}
      {joinOpen && (
        <div
          className="rounded-2xl p-3 space-y-2"
          style={{ background: 'var(--surface-card)', border: '1px solid var(--border-subtle)' }}
        >
          <p className="text-xs font-bold text-[var(--text-primary)]">
            Request to Join a Group
          </p>
          <div className="grid grid-cols-2 gap-1.5">
            <input
              type="text"
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value)}
              placeholder="Invite code (GRP-...)"
              className="rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10 focus:outline-none"
            />
            <input
              type="text"
              value={joinHandle}
              onChange={(e) => setJoinHandle(e.target.value)}
              placeholder={`Handle (${selfIdentity.handle})`}
              className="rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10 focus:outline-none"
            />
          </div>
          <input
            type="text"
            value={joinIntro}
            onChange={(e) => setJoinIntro(e.target.value)}
            placeholder="Who you are & background (required)…"
            className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10 focus:outline-none"
          />
          <textarea
            rows={2}
            value={joinReason}
            onChange={(e) => setJoinReason(e.target.value)}
            placeholder="Why you want to join this group (required)…"
            className="w-full resize-none rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10 focus:outline-none"
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setJoinOpen(false)}
              className="cursor-pointer rounded-xl px-2.5 py-1 text-[11px] text-slate-300 hover:bg-white/[0.06]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={joining || !joinCode.trim() || !joinIntro.trim() || !joinReason.trim()}
              onClick={() => void handleJoinByCode()}
              className="cursor-pointer rounded-xl px-3 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-40"
              style={{ background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})` }}
            >
              {joining ? 'Sending…' : 'Send Join Request'}
            </button>
          </div>
        </div>
      )}

      {/* Create Group Form */}
      {createOpen && (
        <div
          className="rounded-2xl p-3 space-y-2"
          style={{ background: 'var(--surface-card)', border: `1px solid ${theme.accentHex}44` }}
        >
          <p className="text-xs font-bold text-[var(--text-primary)]">Create Telegram-Style Group</p>
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Group name (e.g. Core Builders)…"
            className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10 focus:outline-none"
          />
          <input
            type="text"
            value={newTopic}
            onChange={(e) => setNewTopic(e.target.value)}
            placeholder="Topic / focus (optional)…"
            className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10 focus:outline-none"
          />
          <input
            type="text"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            placeholder="Short description (optional)…"
            className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10 focus:outline-none"
          />

          {allCandidates.length > 0 && (
            <div className="space-y-1">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Include people & AI agents
              </p>
              <div className="flex flex-wrap gap-1">
                {allCandidates.map((actor) => {
                  const selected = newMemberIds.includes(actor.actorId);
                  return (
                    <button
                      key={actor.actorId}
                      type="button"
                      onClick={() =>
                        setNewMemberIds((prev) =>
                          prev.includes(actor.actorId)
                            ? prev.filter((id) => id !== actor.actorId)
                            : [...prev, actor.actorId],
                        )
                      }
                      className={cn(
                        'inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold border transition',
                        selected
                          ? 'border-teal-400/60 bg-teal-400/20 text-teal-200'
                          : 'border-white/10 bg-white/[0.04] text-slate-300',
                      )}
                    >
                      {actor.kind === 'agent' && <Bot size={10} />}
                      <span>{actor.handle}</span>
                      {selected && <Check size={9} />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-300">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={newRequireApproval}
                onChange={(e) => setNewRequireApproval(e.target.checked)}
              />
              <span>Require join request approval</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={newAllowAgentDiscussion}
                onChange={(e) => setNewAllowAgentDiscussion(e.target.checked)}
              />
              <span>Agents can discuss together</span>
            </label>
            <label className="inline-flex items-center gap-1">
              <span>Max turns:</span>
              <select
                value={newMaxAgentTurns}
                onChange={(e) => setNewMaxAgentTurns(Number(e.target.value))}
                className="rounded bg-[#111216] px-1.5 py-0.5 text-white border border-white/10"
              >
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex justify-end gap-1.5">
            {groups.length > 0 && (
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="cursor-pointer rounded-xl px-2.5 py-1 text-[11px] text-slate-300 hover:bg-white/[0.06]"
              >
                Cancel
              </button>
            )}
            <button
              type="button"
              disabled={!newName.trim() || creating}
              onClick={() => void handleCreateGroup()}
              className="cursor-pointer rounded-xl px-3 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-40"
              style={{ background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})` }}
            >
              {creating ? 'Creating…' : 'Create Group'}
            </button>
          </div>
        </div>
      )}

      {/* Active Group Header + Sub-views */}
      {activeGroup && (
        <div
          className="rounded-2xl p-2.5 space-y-2"
          style={{ background: 'var(--surface-card)', border: '1px solid var(--border-subtle)' }}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h3 className="text-xs font-bold text-[var(--text-primary)]">{activeGroup.name}</h3>
                {isOwner ? (
                  <span className="inline-flex items-center gap-0.5 rounded-md bg-amber-400/20 px-1.5 py-0.5 text-[9px] font-bold text-amber-300">
                    <Crown size={9} /> Owner
                  </span>
                ) : isAdmin ? (
                  <span className="inline-flex items-center gap-0.5 rounded-md bg-sky-400/20 px-1.5 py-0.5 text-[9px] font-bold text-sky-300">
                    <Shield size={9} /> Admin
                  </span>
                ) : null}
                <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                  {activeGroup.members.length} members ({groupAgents.length} AI)
                </span>
              </div>
              {activeGroup.topic && (
                <p className="select-text cursor-text text-[11px] text-[var(--text-secondary)]">
                  Topic: {activeGroup.topic}
                </p>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                void writeTauriClipboardText(activeGroup.inviteCode).then(() => {
                  setCopiedInvite(true);
                  setTimeout(() => setCopiedInvite(false), 1600);
                });
              }}
              className="font-mono-axiom inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-2 py-0.5 text-[10px] text-slate-200 hover:bg-white/[0.12]"
              title="Copy group invite code"
            >
              {copiedInvite ? <Check size={10} /> : <Copy size={10} />}
              <span>{activeGroup.inviteCode}</span>
            </button>
          </div>

          {pinnedMessage && (
            <div className="select-text cursor-text flex items-center justify-between gap-2 rounded-xl border border-teal-400/30 bg-teal-500/10 px-2.5 py-1 text-[10px] text-teal-100">
              <span className="truncate">
                <Pin size={10} className="mr-1 inline" />
                <strong>{pinnedMessage.senderHandle}:</strong> {pinnedMessage.body}
              </span>
              {isAdmin && (
                <button
                  type="button"
                  onClick={() =>
                    void daemonApi
                      .togglePinGroupMessage(activeGroup.id, pinnedMessage.id)
                      .then(() => loadGroupDetail(activeGroup.id))
                  }
                  className="shrink-0 cursor-pointer text-[9px] text-teal-300 hover:text-white"
                >
                  Unpin
                </button>
              )}
            </div>
          )}

          {/* Sub-navigation */}
          <div className="grid grid-cols-4 gap-1 rounded-xl bg-[#111216] p-1 border border-white/[0.06]">
            {(
              [
                ['chat', `Chat (${activeGroup.messageCount})`],
                ['members', `Members (${activeGroup.members.length})`],
                ['requests', `Requests (${activeGroup.pendingRequestCount})`],
                ['settings', 'Settings'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setSubView(key)}
                className={cn(
                  'cursor-pointer rounded-lg px-2 py-1 text-[10px] font-semibold transition',
                  subView === key
                    ? 'bg-white/[0.14] text-white'
                    : 'text-slate-400 hover:text-slate-200',
                )}
              >
                {label}
              </button>
            ))}
          </div>

          {/* CHAT VIEW */}
          {subView === 'chat' && (
            <div className="space-y-2">
              <div className="cozy-scroll select-text cursor-text max-h-[260px] space-y-1.5 overflow-y-auto rounded-xl bg-[#0d0f16] p-2 border border-white/[0.06]">
                {loadingDetail && messages.length === 0 ? (
                  <p className="text-[11px] text-slate-400">Loading group messages…</p>
                ) : messages.length === 0 ? (
                  <p className="text-[11px] text-slate-400">
                    No messages yet. Say hello, mention an @agent, or dispatch a handoff.
                  </p>
                ) : (
                  messages.map((msg) => {
                    const senderMember = activeGroup.members.find(
                      (m) => m.actorId === msg.senderActorId,
                    );
                    const linkedRun = msg.handoffItemId
                      ? runs.find((r) => r.itemId === msg.handoffItemId)
                      : undefined;
                    const replyParent = msg.replyToMessageId
                      ? messages.find((m) => m.id === msg.replyToMessageId)
                      : undefined;

                    if (msg.kind === 'system') {
                      return (
                        <div
                          key={msg.id}
                          className="select-text cursor-text text-center text-[10px] italic text-slate-400 py-0.5"
                        >
                          {msg.body}
                        </div>
                      );
                    }

                    return (
                      <div
                        key={msg.id}
                        className="group rounded-xl border border-white/[0.06] bg-white/[0.03] px-2.5 py-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] font-bold text-white">
                              {msg.senderHandle}
                            </span>
                            {senderMember?.role === 'owner' && (
                              <span className="rounded bg-amber-400/20 px-1 text-[9px] font-bold text-amber-300">
                                Owner
                              </span>
                            )}
                            {senderMember?.role === 'admin' && (
                              <span className="rounded bg-sky-400/20 px-1 text-[9px] font-bold text-sky-300">
                                Admin
                              </span>
                            )}
                            {msg.senderKind === 'agent' && (
                              <span className="inline-flex items-center gap-0.5 rounded bg-violet-400/20 px-1 text-[9px] font-bold text-violet-300">
                                <Bot size={9} /> AI Agent
                              </span>
                            )}
                            {msg.kind === 'handoff' && (
                              <span className="rounded bg-teal-400/20 px-1 text-[9px] font-bold text-teal-300">
                                Handoff
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1 opacity-80 group-hover:opacity-100">
                            <button
                              type="button"
                              onClick={() => setReplyTo(msg)}
                              className="cursor-pointer rounded px-1 py-0.5 text-[9px] text-slate-400 hover:bg-white/[0.08] hover:text-white"
                            >
                              Reply
                            </button>
                            {isAdmin && (
                              <button
                                type="button"
                                onClick={() =>
                                  void daemonApi
                                    .togglePinGroupMessage(activeGroup.id, msg.id)
                                    .then(async () => {
                                      await onGroupsChanged();
                                      await loadGroupDetail(activeGroup.id);
                                    })
                                }
                                title={msg.pinned ? 'Unpin' : 'Pin'}
                                className="cursor-pointer rounded p-0.5 text-slate-400 hover:bg-white/[0.08] hover:text-white"
                              >
                                {msg.pinned ? <PinOff size={10} /> : <Pin size={10} />}
                              </button>
                            )}
                          </div>
                        </div>

                        {replyParent && (
                          <div className="mt-1 border-l-2 border-teal-400/50 pl-2 text-[10px] text-slate-400">
                            Replying to {replyParent.senderHandle}: {replyParent.body.slice(0, 80)}
                          </div>
                        )}

                        <p className="select-text cursor-text mt-1 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-100">
                          {msg.body}
                        </p>

                        {linkedRun && (
                          <div className="mt-1.5 flex items-center justify-between rounded-lg bg-black/30 px-2 py-1 text-[10px] text-slate-300">
                            <span>
                              Run: <strong>{linkedRun.status}</strong> ({linkedRun.stepsUsed}/
                              {linkedRun.maxSteps})
                              {linkedRun.lastError ? ` · ${linkedRun.lastError}` : ''}
                            </span>
                            {onFocusHandoff && msg.handoffItemId && (
                              <button
                                type="button"
                                onClick={() => onFocusHandoff(msg.handoffItemId!)}
                                className="cursor-pointer font-semibold text-teal-300 hover:underline"
                              >
                                Open Handoff
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {discussionState?.running && (
                <div className="flex items-center justify-between rounded-xl border border-teal-400/35 bg-teal-500/10 px-2.5 py-1.5 text-[11px] text-teal-200">
                  <span className="inline-flex items-center gap-1.5">
                    <Loader2 size={12} className="animate-spin" />
                    <span>
                      {discussionState.activeAgentHandle ?? 'AI Agent'} discussing (turn{' '}
                      {discussionState.turn ?? 1}/{discussionState.maxTurns ?? activeGroup.maxAgentTurns})…
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void daemonApi.stopGroupDiscussion(activeGroup.id)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-rose-500/20 px-2 py-0.5 text-[10px] font-bold text-rose-200 hover:bg-rose-500/30"
                  >
                    <Square size={9} /> Stop
                  </button>
                </div>
              )}

              {/* Quick @agent mention chips + Discuss + Handoff toggles */}
              {groupAgents.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1">
                    {groupAgents.map((agent) => (
                      <button
                        key={agent.actorId}
                        type="button"
                        onClick={() =>
                          setChatText((prev) =>
                            prev.includes(agent.handle)
                              ? prev
                              : `${prev ? `${prev.trimEnd()} ` : ''}${agent.handle} `,
                          )
                        }
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-violet-400/30 bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-200 hover:bg-violet-500/25"
                      >
                        <Bot size={10} />
                        <span>{agent.handle}</span>
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={Boolean(discussionState?.running)}
                      onClick={() =>
                        void daemonApi.startGroupDiscussion(activeGroup.id, {
                          topic: chatText.trim() || activeGroup.topic || activeGroup.name,
                        })
                      }
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-teal-400/35 bg-teal-500/15 px-2 py-0.5 text-[10px] font-semibold text-teal-200 hover:bg-teal-500/25 disabled:opacity-40"
                    >
                      <Sparkles size={10} />
                      <span>Agents Discuss</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setHandoffOpen((v) => !v)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-slate-200 hover:bg-white/[0.12]"
                    >
                      <Play size={10} />
                      <span>Handoff</span>
                    </button>
                  </div>
                </div>
              )}

              {handoffOpen && groupAgents.length > 0 && (
                <div className="space-y-1.5 rounded-xl border border-violet-400/30 bg-violet-500/10 p-2">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[10px] font-semibold text-violet-200">Target agent:</span>
                    <select
                      value={handoffTargetId}
                      onChange={(e) => setHandoffTargetId(e.target.value)}
                      className="rounded-lg bg-[#111216] px-2 py-0.5 text-[11px] text-white border border-white/10"
                    >
                      {groupAgents.map((a) => (
                        <option key={a.actorId} value={a.actorId}>
                          {a.handle}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={handoffText}
                      onChange={(e) => setHandoffText(e.target.value)}
                      placeholder="Handoff instructions for this group task…"
                      className="flex-1 rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={dispatchingHandoff || !handoffText.trim()}
                      onClick={() => void handleDispatchGroupHandoff()}
                      className="cursor-pointer rounded-xl bg-violet-400 px-2.5 py-1.5 text-[10px] font-bold text-slate-950 disabled:opacity-40"
                    >
                      {dispatchingHandoff ? 'Sending…' : 'Dispatch'}
                    </button>
                  </div>
                </div>
              )}

              {replyTo && (
                <div className="flex items-center justify-between rounded-lg bg-white/[0.05] px-2 py-1 text-[10px] text-slate-300">
                  <span className="truncate">
                    Replying to <strong>{replyTo.senderHandle}</strong>: {replyTo.body}
                  </span>
                  <button
                    type="button"
                    onClick={() => setReplyTo(null)}
                    className="cursor-pointer text-[10px] text-slate-400 hover:text-white"
                  >
                    Clear
                  </button>
                </div>
              )}

              {/* Message input row */}
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  disabled={Boolean(myMember?.muted)}
                  value={chatText}
                  onChange={(e) => setChatText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendMessage();
                    }
                  }}
                  placeholder={
                    myMember?.muted
                      ? 'You are muted in this group'
                      : 'Message group or @mention an AI agent…'
                  }
                  className="flex-1 rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={sendingMsg || !chatText.trim() || Boolean(myMember?.muted)}
                  onClick={() => void handleSendMessage()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-3 py-1.5 text-[11px] font-bold text-slate-950 disabled:opacity-40"
                  style={{ background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})` }}
                >
                  <Send size={11} />
                  <span>Send</span>
                </button>
              </div>
            </div>
          )}

          {/* MEMBERS & ROLES VIEW */}
          {subView === 'members' && (
            <div className="space-y-2">
              {isAdmin && addableCandidates.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <select
                    value={addActorId}
                    onChange={(e) => setAddActorId(e.target.value)}
                    className="flex-1 rounded-xl bg-[#111216] px-2 py-1.5 text-[11px] text-white border border-white/10"
                  >
                    {addableCandidates.map((c) => (
                      <option key={c.actorId} value={c.actorId}>
                        {c.kind === 'agent' ? '[AI Agent] ' : ''}
                        {c.handle} ({c.displayName})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={addingMember || !addActorId}
                    onClick={() => {
                      if (!addActorId) return;
                      setAddingMember(true);
                      void daemonApi
                        .addGroupMember(activeGroup.id, { actorId: addActorId })
                        .then(() => onGroupsChanged())
                        .catch((err) =>
                          setErrorMsg(err instanceof Error ? err.message : 'Failed to add member'),
                        )
                        .finally(() => setAddingMember(false));
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] font-bold text-slate-950"
                    style={{ background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})` }}
                  >
                    <UserPlus size={11} />
                    <span>Add</span>
                  </button>
                </div>
              )}

              <div className="space-y-1">
                {activeGroup.members.map((member) => {
                  const canModerate =
                    member.role !== 'owner' &&
                    (isOwner || (isAdmin && member.role !== 'admin'));
                  return (
                    <div
                      key={member.actorId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.03] px-2.5 py-1.5"
                    >
                      <div className="flex items-center gap-1.5">
                        {member.kind === 'agent' && <Bot size={12} className="text-violet-300" />}
                        <span className="text-[11px] font-semibold text-white">{member.handle}</span>
                        <span className="rounded bg-white/[0.08] px-1.5 py-0.5 text-[9px] font-bold uppercase text-slate-300">
                          {member.role}
                        </span>
                        {member.muted && (
                          <span className="rounded bg-rose-500/20 px-1 py-0.5 text-[9px] text-rose-300">
                            Muted
                          </span>
                        )}
                      </div>

                      {canModerate && (
                        <div className="flex flex-wrap items-center gap-1">
                          {isOwner && member.kind === 'human' && (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  void daemonApi
                                    .updateGroupMember(activeGroup.id, member.actorId, {
                                      role: member.role === 'admin' ? 'member' : 'admin',
                                    })
                                    .then(() => onGroupsChanged())
                                }
                                title={member.role === 'admin' ? 'Demote to Member' : 'Make Admin'}
                                className="inline-flex cursor-pointer items-center gap-0.5 rounded bg-sky-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-sky-200 hover:bg-sky-500/30"
                              >
                                {member.role === 'admin' ? (
                                  <>
                                    <ShieldOff size={9} /> Demote
                                  </>
                                ) : (
                                  <>
                                    <Shield size={9} /> Make Admin
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void daemonApi
                                    .transferGroupOwner(activeGroup.id, member.actorId)
                                    .then(() => onGroupsChanged())
                                }
                                title="Transfer Ownership"
                                className="inline-flex cursor-pointer items-center gap-0.5 rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-amber-200 hover:bg-amber-500/30"
                              >
                                <Crown size={9} /> Transfer
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              void daemonApi
                                .updateGroupMember(activeGroup.id, member.actorId, {
                                  muted: !member.muted,
                                })
                                .then(() => onGroupsChanged())
                            }
                            title={member.muted ? 'Unmute' : 'Mute'}
                            className="inline-flex cursor-pointer items-center gap-0.5 rounded bg-white/[0.08] px-1.5 py-0.5 text-[9px] text-slate-200 hover:bg-white/[0.14]"
                          >
                            {member.muted ? <Volume2 size={9} /> : <VolumeX size={9} />}
                            <span>{member.muted ? 'Unmute' : 'Mute'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void daemonApi
                                .kickGroupMember(activeGroup.id, member.actorId)
                                .then(() => onGroupsChanged())
                            }
                            className="inline-flex cursor-pointer items-center gap-0.5 rounded bg-rose-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-rose-200 hover:bg-rose-500/30"
                          >
                            <UserMinus size={9} /> Kick
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void daemonApi
                                .banGroupMember(activeGroup.id, member.actorId)
                                .then(() => onGroupsChanged())
                            }
                            className="inline-flex cursor-pointer items-center gap-0.5 rounded bg-rose-600/30 px-1.5 py-0.5 text-[9px] font-semibold text-rose-100 hover:bg-rose-600/45"
                          >
                            <Ban size={9} /> Ban
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {activeGroup.bannedActorIds.length > 0 && isAdmin && (
                <div className="space-y-1 pt-1">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-rose-300">
                    Banned ({activeGroup.bannedActorIds.length})
                  </p>
                  {activeGroup.bannedActorIds.map((bannedId) => (
                    <div
                      key={bannedId}
                      className="flex items-center justify-between rounded-lg bg-rose-500/10 px-2 py-1 text-[10px] text-rose-200"
                    >
                      <span className="font-mono-axiom">{bannedId}</span>
                      <button
                        type="button"
                        onClick={() =>
                          void daemonApi
                            .unbanGroupMember(activeGroup.id, bannedId)
                            .then(() => onGroupsChanged())
                        }
                        className="cursor-pointer rounded bg-white/10 px-1.5 py-0.5 text-[9px] text-white hover:bg-white/20"
                      >
                        Unban
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* JOIN REQUESTS VIEW */}
          {subView === 'requests' && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Membership Applications
                </span>
                <button
                  type="button"
                  onClick={() => setReqOpen((v) => !v)}
                  className="cursor-pointer rounded-lg border border-white/10 bg-white/[0.05] px-2 py-0.5 text-[10px] text-slate-200 hover:bg-white/[0.1]"
                >
                  + Submit Request
                </button>
              </div>

              {reqOpen && (
                <div className="space-y-1.5 rounded-xl border border-white/10 bg-[#111216] p-2">
                  <input
                    type="text"
                    value={reqHandle}
                    onChange={(e) => setReqHandle(e.target.value)}
                    placeholder="Applicant @handle"
                    className="w-full rounded-lg bg-white/[0.04] px-2 py-1 text-[11px] text-white border border-white/10"
                  />
                  <input
                    type="text"
                    value={reqIntro}
                    onChange={(e) => setReqIntro(e.target.value)}
                    placeholder="Who are they? (intro)"
                    className="w-full rounded-lg bg-white/[0.04] px-2 py-1 text-[11px] text-white border border-white/10"
                  />
                  <textarea
                    rows={2}
                    value={reqReason}
                    onChange={(e) => setReqReason(e.target.value)}
                    placeholder="Why do they want to join?"
                    className="w-full resize-none rounded-lg bg-white/[0.04] px-2 py-1 text-[11px] text-white border border-white/10"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={!reqIntro.trim() || !reqReason.trim()}
                      onClick={() => void handleSubmitLocalRequest()}
                      className="cursor-pointer rounded-lg px-2.5 py-1 text-[10px] font-bold text-slate-950 disabled:opacity-40"
                      style={{ background: theme.accentHex }}
                    >
                      Submit
                    </button>
                  </div>
                </div>
              )}

              {joinRequests.length === 0 ? (
                <p className="text-[11px] text-slate-400">No join requests yet.</p>
              ) : (
                <div className="space-y-1.5">
                  {joinRequests.map((req) => (
                    <div
                      key={req.id}
                      className="select-text cursor-text rounded-xl border border-white/[0.08] bg-white/[0.03] p-2.5 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-bold text-white">
                          {req.requesterHandle}{' '}
                          <span className="font-normal text-slate-400">({req.requesterDisplayName})</span>
                        </span>
                        <span
                          className={cn(
                            'rounded px-1.5 py-0.5 text-[9px] font-bold uppercase',
                            req.status === 'approved'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : req.status === 'rejected'
                                ? 'bg-rose-500/20 text-rose-300'
                                : 'bg-amber-400/20 text-amber-300',
                          )}
                        >
                          {req.status}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-200">
                        <strong className="text-slate-400">Who:</strong> {req.intro}
                      </p>
                      <p className="text-[11px] text-slate-200">
                        <strong className="text-slate-400">Why join:</strong> {req.reason}
                      </p>
                      {req.status === 'pending' && isAdmin && (
                        <div className="flex justify-end gap-1.5 pt-1">
                          <button
                            type="button"
                            onClick={() =>
                              void daemonApi
                                .reviewGroupJoinRequest(activeGroup.id, req.id, {
                                  decision: 'approve',
                                })
                                .then(async () => {
                                  await onGroupsChanged();
                                  await loadGroupDetail(activeGroup.id);
                                })
                            }
                            className="cursor-pointer rounded-lg bg-emerald-400 px-2.5 py-1 text-[10px] font-bold text-slate-950 hover:bg-emerald-300"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void daemonApi
                                .reviewGroupJoinRequest(activeGroup.id, req.id, {
                                  decision: 'reject',
                                })
                                .then(async () => {
                                  await onGroupsChanged();
                                  await loadGroupDetail(activeGroup.id);
                                })
                            }
                            className="cursor-pointer rounded-lg bg-rose-500/20 px-2.5 py-1 text-[10px] font-bold text-rose-200 hover:bg-rose-500/35"
                          >
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* SETTINGS VIEW */}
          {subView === 'settings' && (
            <div className="space-y-2">
              <input
                type="text"
                disabled={!isAdmin}
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                placeholder="Group name"
                className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10"
              />
              <input
                type="text"
                disabled={!isAdmin}
                value={editTopic}
                onChange={(e) => setEditTopic(e.target.value)}
                placeholder="Group topic"
                className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10"
              />
              <input
                type="text"
                disabled={!isAdmin}
                value={editDesc}
                onChange={(e) => setEditDesc(e.target.value)}
                placeholder="Description"
                className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white border border-white/10"
              />
              <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-300">
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={editRequireApproval}
                    onChange={(e) => setEditRequireApproval(e.target.checked)}
                  />
                  <span>Require Join Approval</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    disabled={!isAdmin}
                    checked={editAllowAgentDiscussion}
                    onChange={(e) => setEditAllowAgentDiscussion(e.target.checked)}
                  />
                  <span>Allow Multi-Agent Discussion</span>
                </label>
                <label className="inline-flex items-center gap-1">
                  <span>Max Agent Turns:</span>
                  <select
                    disabled={!isAdmin}
                    value={editMaxAgentTurns}
                    onChange={(e) => setEditMaxAgentTurns(Number(e.target.value))}
                    className="rounded bg-[#111216] px-1.5 py-0.5 text-white border border-white/10"
                  >
                    {[1, 2, 3, 4, 5, 6].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="flex items-center justify-between pt-1">
                {isOwner ? (
                  <button
                    type="button"
                    onClick={() =>
                      void daemonApi
                        .deleteGroup(activeGroup.id)
                        .then(() => onGroupsChanged())
                    }
                    className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-rose-500/20 px-2.5 py-1 text-[10px] font-bold text-rose-200 hover:bg-rose-500/35"
                  >
                    <Trash2 size={10} /> Delete Group
                  </button>
                ) : (
                  <span />
                )}
                {isAdmin && (
                  <button
                    type="button"
                    disabled={savingSettings || !editName.trim()}
                    onClick={() => {
                      setSavingSettings(true);
                      void daemonApi
                        .updateGroup(activeGroup.id, {
                          name: editName.trim(),
                          topic: editTopic.trim(),
                          description: editDesc.trim(),
                          requireJoinApproval: editRequireApproval,
                          allowAgentDiscussion: editAllowAgentDiscussion,
                          maxAgentTurns: editMaxAgentTurns,
                        })
                        .then(() => onGroupsChanged())
                        .finally(() => setSavingSettings(false));
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-3 py-1 text-[10px] font-bold text-slate-950"
                    style={{ background: theme.accentHex }}
                  >
                    <Settings2 size={10} />
                    <span>{savingSettings ? 'Saving…' : 'Save Settings'}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
