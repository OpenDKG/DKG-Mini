import { useMemo, useState } from 'react';
import { motion } from 'motion/react';
import {
  Bot,
  Check,
  Copy,
  Download,
  Plus,
  Send,
  Shield,
  Trash2,
  User,
  UserPlus,
  X,
} from 'lucide-react';
import {
  decodeInviteCard,
  encodeInviteCard,
  MODE_THEMES,
  normalizeHandle,
  validateHandle,
  type ActorIdentity,
  type ActorKind,
  type AddContactRequest,
  type AgentRuntime,
  type RecipientRef,
  type RegisterAgentRequest,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { SPRING_COZY, type ThemeVariant } from '../../lib/theme';

interface IdentityDrawerProps {
  open: boolean;
  activeMode: WorkspaceMode;
  themeVariant: ThemeVariant;
  selfIdentity: ActorIdentity;
  localAgents: ActorIdentity[];
  contacts: ActorIdentity[];
  onClose: () => void;
  onUpdateSelf: (payload: { handle: string; displayName: string }) => Promise<void>;
  onRegisterAgent: (payload: RegisterAgentRequest) => Promise<void>;
  onDeleteAgent: (actorId: string) => Promise<void>;
  onAddContact: (payload: AddContactRequest) => Promise<void>;
  onImportInviteCard: (uri: string) => Promise<void>;
  onDeleteContact: (actorId: string) => Promise<void>;
  onRouteToRecipient: (recipient: RecipientRef, mode: WorkspaceMode) => void;
}

export function IdentityDrawer({
  open,
  activeMode,
  themeVariant,
  selfIdentity,
  localAgents,
  contacts,
  onClose,
  onUpdateSelf,
  onRegisterAgent,
  onDeleteAgent,
  onAddContact,
  onImportInviteCard,
  onDeleteContact,
  onRouteToRecipient,
}: IdentityDrawerProps) {
  const [selfHandle, setSelfHandle] = useState(selfIdentity.handle);
  const [selfName, setSelfName] = useState(selfIdentity.displayName);
  const [copiedCard, setCopiedCard] = useState(false);

  const [agentHandle, setAgentHandle] = useState(() => {
    const owner = selfIdentity.handle.replace(/^@/, '');
    return `@${owner}/opencode`;
  });
  const [agentName, setAgentName] = useState('OpenCode Local');
  const [agentRuntime, setAgentRuntime] = useState<AgentRuntime>('opencode');
  const [autoAccept, setAutoAccept] = useState(true);

  const [inviteUri, setInviteUri] = useState('');
  const [manualHandle, setManualHandle] = useState('');
  const [manualName, setManualName] = useState('');
  const [manualKind, setManualKind] = useState<ActorKind>('human');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const modeTheme = MODE_THEMES[activeMode];

  const myInviteCard = useMemo(() => {
    try {
      return encodeInviteCard(selfIdentity);
    } catch {
      return '';
    }
  }, [selfIdentity]);

  const decodedPreview = useMemo(() => {
    if (!inviteUri.trim()) return null;
    try {
      return { ok: true as const, payload: decodeInviteCard(inviteUri) };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'Invalid card' };
    }
  }, [inviteUri]);

  if (!open) return null;

  const handleCopyInvite = async () => {
    if (!myInviteCard) return;
    await navigator.clipboard?.writeText(myInviteCard).catch(() => {});
    setCopiedCard(true);
    setTimeout(() => setCopiedCard(false), 1800);
  };

  const handleSaveSelf = async () => {
    setErrorMsg(null);
    const normalized = normalizeHandle(selfHandle, 'human');
    const check = validateHandle(normalized, 'human');
    if (!check.valid) {
      setErrorMsg(check.reason ?? 'Invalid handle');
      return;
    }
    setSaving(true);
    try {
      await onUpdateSelf({ handle: normalized, displayName: selfName.trim() || normalized });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update identity');
    } finally {
      setSaving(false);
    }
  };

  const handleAddLocalAgent = async () => {
    setErrorMsg(null);
    const normalized = normalizeHandle(agentHandle, 'agent');
    const check = validateHandle(normalized, 'agent');
    if (!check.valid) {
      setErrorMsg(check.reason ?? 'Invalid agent handle');
      return;
    }
    setSaving(true);
    try {
      await onRegisterAgent({
        handle: normalized,
        displayName: agentName.trim() || normalized,
        agentRuntime,
        capabilities: ['code', 'test', 'handoff'],
        autoAcceptHandoffs: autoAccept,
      });
      setAgentName('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to register agent');
    } finally {
      setSaving(false);
    }
  };

  const handleImportCard = async () => {
    if (!inviteUri.trim()) return;
    setErrorMsg(null);
    setSaving(true);
    try {
      await onImportInviteCard(inviteUri.trim());
      setInviteUri('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to import invite card');
    } finally {
      setSaving(false);
    }
  };

  const handleManualContact = async () => {
    setErrorMsg(null);
    const normalized = normalizeHandle(manualHandle, manualKind);
    const check = validateHandle(normalized, manualKind);
    if (!check.valid) {
      setErrorMsg(check.reason ?? 'Invalid contact handle');
      return;
    }
    setSaving(true);
    try {
      await onAddContact({
        kind: manualKind,
        handle: normalized,
        displayName: manualName.trim() || normalized,
        capabilities: [],
        trustLevel: 'known',
        autoAcceptHandoffs: false,
      });
      setManualHandle('');
      setManualName('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to add contact');
    } finally {
      setSaving(false);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="absolute inset-0 z-40 flex flex-col backdrop-blur-2xl"
      style={{
        background:
          themeVariant === 'dark' ? 'rgba(10, 12, 22, 0.94)' : 'rgba(250, 248, 243, 0.96)',
      }}
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
        <div>
          <p
            className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.18em]"
            style={{ color: modeTheme.accentHex }}
          >
            ACTOR DIRECTORY
          </p>
          <h2 className="text-sm font-bold text-[var(--text-primary)]">
            Identity, Agents & Invite Cards
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="cursor-pointer rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
        >
          <X size={16} />
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="cozy-scroll flex-1 space-y-3 overflow-y-auto p-3.5">
        {errorMsg && (
          <div className="rounded-xl border border-rose-400/40 bg-rose-500/15 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </div>
        )}

        {/* Own Identity + Invite Card */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: 'var(--surface-card)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
              Your Identity
            </span>
            <span className="font-mono-axiom rounded-md bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
              {selfIdentity.actorId}
            </span>
          </div>

          <div className="mt-2 grid grid-cols-2 gap-2">
            <input
              type="text"
              value={selfHandle}
              onChange={(e) => setSelfHandle(e.target.value)}
              placeholder="@owner"
              className="font-mono-axiom rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
              style={{ border: '1px solid var(--border-subtle)' }}
            />
            <input
              type="text"
              value={selfName}
              onChange={(e) => setSelfName(e.target.value)}
              placeholder="Display name"
              className="rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
              style={{ border: '1px solid var(--border-subtle)' }}
            />
          </div>

          <div className="mt-2 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => void handleCopyInvite()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-[var(--surface-chip)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {copiedCard ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
              <span>{copiedCard ? 'Copied dkgmini://actor/...' : 'Copy Invite Card'}</span>
            </button>

            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveSelf()}
              className="cursor-pointer rounded-xl px-3 py-1.5 text-[11px] font-bold text-slate-950 transition disabled:opacity-50"
              style={{
                background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
              }}
            >
              Save Identity
            </button>
          </div>
        </section>

        {/* Register Local AI Agent */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: 'var(--surface-card)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
              Local AI Agents ({localAgents.length})
            </span>
          </div>

          {localAgents.length > 0 && (
            <div className="mt-2 flex flex-col gap-1.5">
              {localAgents.map((agent) => (
                <div
                  key={agent.actorId}
                  className="flex items-center justify-between rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Bot size={13} style={{ color: modeTheme.accentHex }} />
                    <div className="min-w-0">
                      <p className="font-mono-axiom truncate text-[11px] font-semibold text-[var(--text-primary)]">
                        {agent.handle}
                      </p>
                      <p className="text-[10px] text-[var(--text-muted)]">
                        {agent.agentRuntime} · {agent.autoAcceptHandoffs ? 'auto-accept' : 'HITL'}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      title="Delegate handoff"
                      onClick={() =>
                        onRouteToRecipient(
                          {
                            kind: 'agent',
                            actorId: agent.actorId,
                            handle: agent.handle,
                            displayName: agent.displayName,
                          },
                          'handoff',
                        )
                      }
                      className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <Send size={12} />
                    </button>
                    <button
                      type="button"
                      onClick={() => void onDeleteAgent(agent.actorId)}
                      className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:text-rose-400"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="mt-2.5 grid grid-cols-2 gap-1.5">
            <input
              type="text"
              value={agentHandle}
              onChange={(e) => setAgentHandle(e.target.value)}
              placeholder="@owner/opencode"
              className="font-mono-axiom rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
              style={{ border: '1px solid var(--border-subtle)' }}
            />
            <select
              value={agentRuntime}
              onChange={(e) => {
                const rt = e.target.value as AgentRuntime;
                setAgentRuntime(rt);
                const owner = selfIdentity.handle.replace(/^@/, '');
                setAgentHandle(`@${owner}/${rt}`);
              }}
              className="font-mono-axiom rounded-xl bg-[var(--surface-input)] px-2 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
              style={{ border: '1px solid var(--border-subtle)' }}
            >
              <option value="opencode">opencode</option>
              <option value="antigravity">antigravity</option>
              <option value="claude-code">claude-code</option>
              <option value="ollama">ollama</option>
              <option value="custom">custom</option>
            </select>
          </div>

          <div className="mt-1.5 flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={autoAccept}
                onChange={(e) => setAutoAccept(e.target.checked)}
                className="rounded"
              />
              <span>Auto-accept trusted handoffs</span>
            </label>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleAddLocalAgent()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] font-bold text-slate-950"
              style={{
                background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
              }}
            >
              <Plus size={12} />
              <span>Register Agent</span>
            </button>
          </div>
        </section>

        {/* Import Invite Card + Manual Contact */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: 'var(--surface-card)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Import Invite Card (`dkgmini://actor/...`)
          </span>

          <div className="mt-2 flex items-center gap-1.5">
            <input
              type="text"
              value={inviteUri}
              onChange={(e) => setInviteUri(e.target.value)}
              placeholder="Paste dkgmini://actor/..."
              className="font-mono-axiom flex-1 rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
              style={{ border: '1px solid var(--border-subtle)' }}
            />
            <button
              type="button"
              disabled={!decodedPreview?.ok || saving}
              onClick={() => void handleImportCard()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] font-bold text-slate-950 disabled:opacity-40"
              style={{
                background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
              }}
            >
              <Download size={12} />
              <span>Import</span>
            </button>
          </div>

          {decodedPreview && (
            <p
              className={`mt-1 text-[10px] ${decodedPreview.ok ? 'text-emerald-400' : 'text-rose-400'}`}
            >
              {decodedPreview.ok
                ? `Valid ${decodedPreview.payload.kind}: ${decodedPreview.payload.handle} (${decodedPreview.payload.displayName})`
                : decodedPreview.error}
            </p>
          )}

          {/* Manual quick contact */}
          <div className="mt-3 border-t border-[var(--border-subtle)] pt-2.5">
            <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
              Add Contact Manually
            </span>
            <div className="mt-1.5 flex items-center gap-1.5">
              <select
                value={manualKind}
                onChange={(e) => setManualKind(e.target.value as ActorKind)}
                className="rounded-xl bg-[var(--surface-input)] px-2 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                style={{ border: '1px solid var(--border-subtle)' }}
              >
                <option value="human">Human</option>
                <option value="agent">Agent</option>
              </select>
              <input
                type="text"
                value={manualHandle}
                onChange={(e) => setManualHandle(e.target.value)}
                placeholder={manualKind === 'human' ? '@teammate' : '@teammate/opencode'}
                className="font-mono-axiom flex-1 rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:outline-none"
                style={{ border: '1px solid var(--border-subtle)' }}
              />
              <button
                type="button"
                disabled={!manualHandle.trim() || saving}
                onClick={() => void handleManualContact()}
                className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-[var(--surface-chip)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] hover:opacity-90 disabled:opacity-40"
              >
                <UserPlus size={12} />
              </button>
            </div>
          </div>

          {/* Contacts list */}
          <div className="mt-3 flex flex-col gap-1.5">
            {contacts.map((c) => (
              <motion.div
                key={c.actorId}
                layout
                transition={SPRING_COZY}
                className="flex items-center justify-between rounded-xl bg-[var(--surface-input)] px-2.5 py-1.5"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {c.kind === 'agent' ? (
                    <Bot size={13} style={{ color: modeTheme.accentHex }} />
                  ) : (
                    <User size={13} style={{ color: modeTheme.accentHex }} />
                  )}
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {c.displayName}{' '}
                      <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                        {c.handle}
                      </span>
                    </p>
                    <p className="font-mono-axiom flex items-center gap-1 text-[9px] text-[var(--text-muted)]">
                      <Shield size={9} />
                      <span>{c.trustLevel}</span>
                      <span>· {c.actorId}</span>
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    title="Send message or handoff"
                    onClick={() =>
                      onRouteToRecipient(
                        {
                          kind: c.kind,
                          actorId: c.actorId,
                          handle: c.handle,
                          displayName: c.displayName,
                        },
                        c.kind === 'agent' ? 'handoff' : 'message',
                      )
                    }
                    className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <Send size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void onDeleteContact(c.actorId)}
                    className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:text-rose-400"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </motion.div>
            ))}
          </div>
        </section>
      </div>
    </motion.div>
  );
}
