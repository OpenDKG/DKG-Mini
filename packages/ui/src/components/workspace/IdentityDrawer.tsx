import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  BadgeCheck,
  Ban,
  Bot,
  Check,
  Copy,
  Download,
  KeyRound,
  Mail,
  Plus,
  Send,
  Shield,
  ShieldCheck,
  Trash2,
  User,
  UserPlus,
  X,
} from 'lucide-react';
import {
  decodeInviteCard,
  encodeInviteCard,
  normalizeHandle,
  parseRawDkgActorId,
  validateHandle,
  type ActorIdentity,
  type ActorKind,
  type AddContactRequest,
  type AgentRuntime,
  type OtpRequestResponse,
  type RecipientRef,
  type RegisterAgentRequest,
  type UiCustomization,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { daemonApi } from '../../lib/api';
import { usePersistedDraft } from '../../lib/drafts';
import { resolveModeTheme } from '../../lib/theme';
import { cn } from '../../lib/cn';

interface IdentityDrawerProps {
  open: boolean;
  activeMode: WorkspaceMode;
  daemonOnline: boolean;
  customization: UiCustomization;
  selfIdentity: ActorIdentity;
  localAgents: ActorIdentity[];
  contacts: ActorIdentity[];
  onClose: () => void;
  onUpdateSelf: (payload: { handle: string; displayName: string; email?: string }) => Promise<void>;
  onOtpVerified: (self: ActorIdentity) => void;
  onOpenRealEmailTab: () => void;
  onRegisterAgent: (payload: RegisterAgentRequest) => Promise<void>;
  onDeleteAgent: (actorId: string) => Promise<void>;
  onAddContact: (payload: AddContactRequest) => Promise<void>;
  onImportInviteCard: (
    uri: string,
    options?: { handle?: string; displayName?: string },
  ) => Promise<void>;
  onDeleteContact: (actorId: string) => Promise<void>;
  onRouteToRecipient: (recipient: RecipientRef, mode: WorkspaceMode) => void;
}

type AddFriendMode = 'email' | 'handle' | 'card';

interface SelfDraft {
  handle?: string;
  displayName?: string;
  email?: string;
  dirty: boolean;
}

export function IdentityDrawer({
  activeMode,
  daemonOnline,
  customization,
  selfIdentity,
  localAgents,
  contacts,
  onClose,
  onUpdateSelf,
  onOtpVerified,
  onOpenRealEmailTab,
  onRegisterAgent,
  onDeleteAgent,
  onAddContact,
  onImportInviteCard,
  onDeleteContact,
  onRouteToRecipient,
}: IdentityDrawerProps) {
  // Unsaved identity edits persist across Tablet/Pill collapse; with no unsaved
  // edits (dirty=false) the fields always mirror the saved selfIdentity.
  const [selfDraft, setSelfDraft, clearSelfDraft] = usePersistedDraft<SelfDraft>('identity:self', {
    dirty: false,
  });
  const selfHandle = selfDraft.dirty && selfDraft.handle !== undefined ? selfDraft.handle : selfIdentity.handle;
  const selfName =
    selfDraft.dirty && selfDraft.displayName !== undefined ? selfDraft.displayName : selfIdentity.displayName;
  const otpEmail =
    selfDraft.dirty && selfDraft.email !== undefined ? selfDraft.email : (selfIdentity.email ?? '');
  const setSelfHandle = (v: string) => setSelfDraft((d) => ({ ...d, handle: v, dirty: true }));
  const setSelfName = (v: string) => setSelfDraft((d) => ({ ...d, displayName: v, dirty: true }));
  const setOtpEmail = (v: string) => setSelfDraft((d) => ({ ...d, email: v, dirty: true }));
  const [copiedCard, setCopiedCard] = useState(false);

  // Email OTP Verification states
  const [otpHandle, setOtpHandle] = useState(selfIdentity.handle);
  const [otpDisplayName, setOtpDisplayName] = useState(selfIdentity.displayName);
  const [otpChallenge, setOtpChallenge] = useState<OtpRequestResponse | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [otpRequestBusy, setOtpRequestBusy] = useState(false);
  const [otpVerifyBusy, setOtpVerifyBusy] = useState(false);
  const [otpSuccessMsg, setOtpSuccessMsg] = useState<string | null>(null);

  // Local Agent states
  const [agentHandle, setAgentHandle] = usePersistedDraft('identity:agent-handle', () => {
    const owner = selfIdentity.handle.replace(/^@/, '');
    return `@${owner}/opencode`;
  });
  const [agentRuntime, setAgentRuntime] = useState<AgentRuntime>('opencode');
  const [autoAccept, setAutoAccept] = useState(true);

  // Friend / Agent add states (Email, @handle, or Invite Card)
  const [addMode, setAddMode] = useState<AddFriendMode>('email');
  const [friendEmail, setFriendEmail, clearFriendEmail] = usePersistedDraft('identity:friend-email', '');
  const [friendHandle, setFriendHandle] = useState('');
  const [friendName, setFriendName, clearFriendName] = usePersistedDraft('identity:friend-name', '');
  const [inviteUri, setInviteUri, clearInviteUri] = usePersistedDraft('identity:card-input', '');
  const [rawIdHandle, setRawIdHandle, clearRawIdHandle] = usePersistedDraft('identity:raw-id-handle', '');
  const [rawIdDisplayName, setRawIdDisplayName, clearRawIdDisplayName] = usePersistedDraft(
    'identity:raw-id-display-name',
    '',
  );
  const [copiedId, setCopiedId] = useState(false);
  const [otpOpen, setOtpOpen] = useState(() => Boolean(selfIdentity.email) || selfIdentity.emailVerified === true);
  const [emailConnected, setEmailConnected] = useState(false);

  useEffect(() => {
    if (!daemonOnline) {
      setEmailConnected(false);
      return;
    }
    let cancelled = false;
    void daemonApi
      .getMailAccount()
      .then((acc) => {
        if (!cancelled) setEmailConnected(Boolean(acc.connected));
      })
      .catch(() => {
        if (!cancelled) setEmailConnected(false);
      });
    return () => {
      cancelled = true;
    };
  }, [daemonOnline]);
  const [manualHandle, setManualHandle] = useState('');
  const [manualName, setManualName] = useState('');
  const [manualKind, setManualKind] = useState<ActorKind>('human');

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyIdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (copyIdTimerRef.current) clearTimeout(copyIdTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setOtpHandle(selfIdentity.handle);
    setOtpDisplayName(selfIdentity.displayName);
  }, [selfIdentity.handle, selfIdentity.displayName]);

  const modeTheme = resolveModeTheme(activeMode, customization);

  const myInviteCard = useMemo(() => {
    try {
      return encodeInviteCard(selfIdentity);
    } catch {
      return '';
    }
  }, [selfIdentity]);

  const rawIdParsed = useMemo(() => parseRawDkgActorId(inviteUri), [inviteUri]);

  const decodedPreview = useMemo(() => {
    if (!inviteUri.trim() || rawIdParsed.valid) return null;
    try {
      return { ok: true as const, payload: decodeInviteCard(inviteUri) };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : 'Invalid card' };
    }
  }, [inviteUri, rawIdParsed.valid]);

  const handleCopyId = async () => {
    await navigator.clipboard?.writeText(selfIdentity.actorId).catch(() => {});
    setCopiedId(true);
    if (copyIdTimerRef.current) clearTimeout(copyIdTimerRef.current);
    copyIdTimerRef.current = setTimeout(() => setCopiedId(false), 1800);
  };

  const handleCopyInvite = async () => {
    if (!myInviteCard) return;
    await navigator.clipboard?.writeText(myInviteCard).catch(() => {});
    setCopiedCard(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedCard(false), 1800);
  };

  const handleRequestOtp = async () => {
    setErrorMsg(null);
    setOtpSuccessMsg(null);
    if (!daemonOnline) {
      setErrorMsg('Local daemon is offline — start the daemon to verify via Email OTP.');
      return;
    }
    const emailTrimmed = otpEmail.trim();
    if (!emailTrimmed || !emailTrimmed.includes('@')) {
      setErrorMsg('Enter a valid email address.');
      return;
    }
    const normalized = normalizeHandle(otpHandle || emailTrimmed.split('@')[0], 'human');
    const check = validateHandle(normalized, 'human');
    if (!check.valid) {
      setErrorMsg(check.reason ?? 'Invalid desired handle');
      return;
    }
    setOtpRequestBusy(true);
    try {
      const res = await daemonApi.requestIdentityOtp({
        email: emailTrimmed,
        desiredHandle: normalized,
        displayName: otpDisplayName.trim() || normalized.replace(/^@/, ''),
      });
      setOtpChallenge(res);
      setOtpCode('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to request Email OTP');
    } finally {
      setOtpRequestBusy(false);
    }
  };

  const handleVerifyOtp = async () => {
    if (!otpChallenge) return;
    setErrorMsg(null);
    const cleaned = otpCode.replace(/\s+/g, '').trim();
    if (cleaned.length !== 6) {
      setErrorMsg('Enter the 6-digit verification code sent to your email.');
      return;
    }
    setOtpVerifyBusy(true);
    try {
      const res = await daemonApi.verifyIdentityOtp({
        challengeId: otpChallenge.challengeId,
        code: cleaned,
      });
      if (res.verified && res.self) {
        onOtpVerified(res.self);
        setOtpChallenge(null);
        setOtpCode('');
        setOtpSuccessMsg(`Verified ${res.self.handle} (${res.self.email}) · ${res.self.actorId}`);
      } else {
        setErrorMsg('Verification failed — invalid or expired 6-digit code.');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'OTP verification failed');
    } finally {
      setOtpVerifyBusy(false);
    }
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
      clearSelfDraft();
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
        displayName: normalized,
        agentRuntime,
        capabilities: ['code', 'test', 'handoff'],
        autoAcceptHandoffs: autoAccept,
      });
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
      await onImportInviteCard(inviteUri.trim(), rawIdParsed.valid ? {
        handle: rawIdHandle.trim() || undefined,
        displayName: rawIdDisplayName.trim() || undefined,
      } : undefined);
      clearInviteUri();
      clearRawIdHandle();
      clearRawIdDisplayName();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to import invite card');
    } finally {
      setSaving(false);
    }
  };

  const handleAddByEmail = async () => {
    setErrorMsg(null);
    const emailTrimmed = friendEmail.trim();
    if (!emailTrimmed || !emailTrimmed.includes('@')) {
      setErrorMsg('Enter a valid email address for your friend.');
      return;
    }
    const rawHandle = friendHandle.trim() || emailTrimmed.split('@')[0];
    const normalized = normalizeHandle(rawHandle, 'human');
    const check = validateHandle(normalized, 'human');
    if (!check.valid) {
      setErrorMsg(check.reason ?? 'Invalid @handle derived for friend');
      return;
    }
    setSaving(true);
    try {
      await onAddContact({
        kind: 'human',
        handle: normalized,
        displayName: friendName.trim() || normalized.replace(/^@/, ''),
        email: emailTrimmed,
        capabilities: [],
        trustLevel: 'known',
        autoAcceptHandoffs: false,
      });
      setFriendEmail('');
      clearFriendEmail();
      clearFriendName();
      setFriendHandle('');
      setFriendName('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to add friend');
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
      className="absolute inset-0 z-40 flex flex-col"
      style={{
        background: '#111216',
      }}
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
        <div>
          <p
            className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.18em]"
            style={{ color: modeTheme.accentHex }}
          >
            ACTOR DIRECTORY
          </p>
          <h2 className="text-sm font-bold text-white">
            Identity, Email OTP & Friends
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close identity drawer"
          title="Close identity drawer"
          className="cursor-pointer rounded-full p-1.5 text-slate-400 transition hover:bg-white/[0.08] hover:text-white"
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

        {otpSuccessMsg && (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500/15 px-3 py-2 text-xs text-emerald-300">
            <BadgeCheck size={14} className="shrink-0" />
            <span>{otpSuccessMsg}</span>
          </div>
        )}

        {/* Own Identity + Invite Card */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: '#17181f',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span
              className="font-mono-axiom rounded-full border px-2 py-0.5 text-[9px] font-bold uppercase tracking-[0.14em]"
              style={{ color: modeTheme.accentHex, borderColor: `${modeTheme.accentHex}55` }}
            >
              NO EMAIL REQUIRED · LOCAL DKG IDENTITY
            </span>
            {selfIdentity.emailVerified && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-300">
                <BadgeCheck size={11} />
                <span>Verified</span>
              </span>
            )}
          </div>
          <h3 className="mt-1.5 text-xs font-bold text-white">Your DKG Identity</h3>

          <div className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-[#111216] px-2.5 py-1.5">
            <div className="min-w-0">
              <p className="text-[9px] font-semibold uppercase tracking-wider text-slate-500">
                Your DKG ID
              </p>
              <p className="font-mono-axiom truncate text-[11px] text-slate-100">
                {selfIdentity.actorId}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleCopyId()}
              aria-label="Copy DKG ID"
              title="Copy DKG ID"
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-white/[0.08] px-2 py-1 text-[10px] font-bold text-slate-200 hover:text-white"
            >
              {copiedId ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
              <span>{copiedId ? 'Copied!' : 'Copy ID'}</span>
            </button>
          </div>

          <div className="mt-2 grid grid-cols-2 gap-2">
            <input
              type="text"
              value={selfHandle}
              onChange={(e) => setSelfHandle(e.target.value)}
              placeholder="@owner"
              className="font-mono-axiom rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white focus:outline-none"
              style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
            />
            <input
              type="text"
              value={selfName}
              onChange={(e) => setSelfName(e.target.value)}
              placeholder="Display name"
              className="rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white focus:outline-none"
              style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
            />
          </div>

          <div className="mt-2 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => void handleCopyInvite()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-white/[0.06] px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 hover:text-white"
            >
              {copiedCard ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
              <span>{copiedCard ? 'Copied dkgmini://actor/...' : 'Copy Invite Card'}</span>
            </button>

            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveSelf()}
              className="cursor-pointer rounded-xl px-3 py-1.5 text-[11px] font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-40"
              style={{
                background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
              }}
            >
              Save DKG Identity
            </button>
          </div>
        </section>

        {/* Top Card: Verify Handle via Email OTP */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: '#17181f',
            border: `1px solid ${selfIdentity.emailVerified ? 'rgba(52, 211, 153, 0.35)' : `${modeTheme.accentHex}45`}`,
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <ShieldCheck
                size={14}
                className={selfIdentity.emailVerified ? 'text-emerald-400' : undefined}
                style={!selfIdentity.emailVerified ? { color: modeTheme.accentHex } : undefined}
              />
              <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-white">
                Optional: Verify Email for Verified Badge
              </span>
            </div>
            <button
              type="button"
              onClick={() => setOtpOpen((o) => !o)}
              aria-expanded={otpOpen}
              aria-label={otpOpen ? 'Collapse email verification' : 'Expand email verification'}
              className="cursor-pointer rounded-lg px-2 py-0.5 text-[10px] font-semibold text-slate-300 hover:text-white"
            >
              {otpOpen ? 'Hide' : 'Show'}
            </button>
          </div>

          {otpOpen && (
            <div>
          <p className="mt-2 text-[10px] leading-relaxed text-slate-400">
            Your DKG Identity works fully without email. Email is only needed for the optional
            Verified badge.
          </p>
          {!emailConnected && (
            <div className="mt-2 rounded-xl border border-amber-400/35 bg-amber-500/12 p-2.5">
              <p className="text-[10px] text-amber-200/90">
                No email account is connected yet, so a 6-digit code cannot be delivered. You can
                skip this entirely.
              </p>
              <button
                type="button"
                onClick={onOpenRealEmailTab}
                className="mt-2 inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-white px-3 py-1.5 text-[11px] font-bold text-slate-950 hover:bg-slate-100"
              >
                <Mail size={12} />
                <span>Connect Google / Microsoft / SMTP in Mail Tab</span>
              </button>
            </div>
          )}
          {selfIdentity.emailVerified && selfIdentity.email && (
            <div className="mt-2 rounded-xl bg-emerald-500/10 px-2.5 py-2 text-[11px] text-emerald-200 border border-emerald-500/20">
              <p className="font-semibold">
                {selfIdentity.handle} · {selfIdentity.email}
              </p>
              <p className="font-mono-axiom text-[9px] text-emerald-300/80">
                App ID: {selfIdentity.actorId}
              </p>
            </div>
          )}

          {/* Step 1: Email + @handle + Display Name */}
          <div className="mt-2.5 space-y-1.5">
            <input
              type="email"
              value={otpEmail}
              onChange={(e) => setOtpEmail(e.target.value)}
              placeholder="your@email.com"
              className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
              style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
            />
            <div className="grid grid-cols-2 gap-1.5">
              <input
                type="text"
                value={otpHandle}
                onChange={(e) => setOtpHandle(e.target.value)}
                placeholder="@handle"
                className="font-mono-axiom rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
              />
              <input
                type="text"
                value={otpDisplayName}
                onChange={(e) => setOtpDisplayName(e.target.value)}
                placeholder="Display Name"
                className="rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
              />
            </div>

            <button
              type="button"
              disabled={otpRequestBusy || otpVerifyBusy || !otpEmail.trim()}
              onClick={() => void handleRequestOtp()}
              className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-white py-1.5 text-[11px] font-bold text-slate-950 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Mail size={12} />
              <span>{otpRequestBusy ? 'Sending…' : 'Send Code to Email'}</span>
            </button>
          </div>

          {/* SMTP Required Callout */}
          {otpChallenge?.delivery === 'smtp_required' && (
            <div className="mt-2.5 rounded-xl border border-amber-400/35 bg-amber-500/12 p-2.5">
              <p className="text-[11px] font-semibold text-amber-200">
                Email account needed to deliver your 6-digit code
              </p>
              <p className="mt-0.5 text-[10px] text-amber-200/80">
                {otpChallenge.message}
              </p>
              <button
                type="button"
                onClick={onOpenRealEmailTab}
                className="mt-2 inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-white px-3 py-1.5 text-[11px] font-bold text-slate-950 hover:bg-slate-100"
              >
                <Mail size={12} />
                <span>Connect Email in Mail Tab</span>
              </button>
            </div>
          )}

          {/* Step 2: Enter 6-digit code */}
          {otpChallenge?.delivery === 'smtp' && (
            <div className="mt-2.5 rounded-xl border border-white/[0.1] bg-[#111216] p-2.5">
              <p className="text-[11px] font-semibold text-white">
                Code sent to {otpChallenge.email}
              </p>
              <p className="mt-0.5 text-[10px] text-slate-400">
                {otpChallenge.message}
              </p>
              <div className="mt-2 flex items-center gap-1.5">
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                  placeholder="6-digit code"
                  className="font-mono-axiom flex-1 rounded-xl bg-[#17181f] px-3 py-1.5 text-center text-sm font-bold tracking-[0.35em] text-white placeholder:text-xs placeholder:tracking-normal placeholder:font-normal placeholder:text-slate-500 focus:outline-none"
                  style={{ border: `1px solid ${modeTheme.accentHex}66` }}
                />
                <button
                  type="button"
                  disabled={otpVerifyBusy || otpCode.length !== 6}
                  onClick={() => void handleVerifyOtp()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-emerald-400 px-3 py-1.5 text-[11px] font-bold text-slate-950 transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <KeyRound size={12} />
                  <span>{otpVerifyBusy ? 'Verifying…' : 'Confirm Code'}</span>
                </button>
              </div>
            </div>
          )}
            </div>
          )}
        </section>

        {/* Register Local AI Agent */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: '#17181f',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Local AI Agents ({localAgents.length})
            </span>
          </div>

          {localAgents.length > 0 && (
            <div className="mt-2 flex flex-col gap-1.5">
              {localAgents.map((agent) => (
                <div
                  key={agent.actorId}
                  className="flex items-center justify-between rounded-xl bg-[#111216] px-2.5 py-1.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Bot size={13} style={{ color: modeTheme.accentHex }} />
                    <div className="min-w-0">
                      <p className="font-mono-axiom truncate text-[11px] font-semibold text-white">
                        {agent.handle}
                      </p>
                      <p className="text-[10px] text-slate-400">
                        {agent.agentRuntime} · {agent.autoAcceptHandoffs ? 'auto-accept' : 'HITL'}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      title="Delegate handoff"
                      aria-label={`Delegate handoff to ${agent.handle}`}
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
                      className="cursor-pointer rounded-lg p-1 text-slate-400 hover:text-white"
                    >
                      <Send size={12} />
                    </button>
                    <button
                      type="button"
                      title="Remove agent"
                      aria-label="Remove agent"
                      onClick={() => void onDeleteAgent(agent.actorId)}
                      className="cursor-pointer rounded-lg p-1 text-slate-400 hover:text-rose-400"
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
              className="font-mono-axiom rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white focus:outline-none"
              style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
            />
            <select
              value={agentRuntime}
              onChange={(e) => {
                const rt = e.target.value as AgentRuntime;
                setAgentRuntime(rt);
                const owner = selfIdentity.handle.replace(/^@/, '');
                setAgentHandle(`@${owner}/${rt}`);
              }}
              className="font-mono-axiom rounded-xl bg-[#111216] px-2 py-1.5 text-[11px] text-white focus:outline-none"
              style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
            >
              <option value="opencode">opencode</option>
              <option value="antigravity">antigravity</option>
              <option value="claude-code">claude-code</option>
              <option value="ollama">ollama</option>
              <option value="custom">custom</option>
            </select>
          </div>

          <div className="mt-1.5 flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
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
              className="inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] font-bold text-slate-950 transition disabled:cursor-not-allowed disabled:opacity-40"
              style={{
                background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
              }}
            >
              <Plus size={12} />
              <span>Register Agent</span>
            </button>
          </div>
        </section>

        {/* Add Friend / Agent by Email, @handle, or Invite Card */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: '#17181f',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Add Friend / Agent ({contacts.length})
            </span>
          </div>

          {/* Method selector pills */}
          <div className="mt-2 grid grid-cols-3 gap-1 rounded-xl bg-[#111216] p-1 border border-white/[0.08]">
            {(
              [
                { id: 'email', label: 'By Email' },
                { id: 'handle', label: 'By @handle' },
                { id: 'card', label: 'Invite Card / DKG ID' },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setAddMode(m.id)}
                className={cn(
                  'cursor-pointer rounded-lg py-1 text-[10px] font-semibold transition',
                  addMode === m.id ? 'bg-white text-slate-950' : 'text-slate-400 hover:text-white',
                )}
              >
                {m.label}
              </button>
            ))}
          </div>

          {addMode === 'email' && (
            <div className="mt-2 space-y-1.5">
              <input
                type="email"
                value={friendEmail}
                onChange={(e) => setFriendEmail(e.target.value)}
                placeholder="friend@example.com"
                className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
              />
              <div className="grid grid-cols-2 gap-1.5">
                <input
                  type="text"
                  value={friendHandle}
                  onChange={(e) => setFriendHandle(e.target.value)}
                  placeholder="@handle (optional)"
                  className="font-mono-axiom rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                  style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                />
                <input
                  type="text"
                  value={friendName}
                  onChange={(e) => setFriendName(e.target.value)}
                  placeholder="Name (optional)"
                  className="rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                  style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                />
              </div>
              <button
                type="button"
                disabled={!friendEmail.trim() || saving}
                onClick={() => void handleAddByEmail()}
                className="inline-flex w-full cursor-pointer items-center justify-center gap-1 rounded-xl bg-white py-1.5 text-[11px] font-bold text-slate-950 hover:bg-slate-100 disabled:cursor-not-allowed disabled:bg-white/25 disabled:text-slate-400"
              >
                <UserPlus size={12} />
                <span>Add Friend by Email</span>
              </button>
            </div>
          )}

          {addMode === 'handle' && (
            <div className="mt-2 space-y-1.5">
              <div className="flex items-center gap-1.5">
                <select
                  value={manualKind}
                  onChange={(e) => setManualKind(e.target.value as ActorKind)}
                  className="rounded-xl bg-[#111216] px-2 py-1.5 text-[11px] text-white focus:outline-none"
                  style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                >
                  <option value="human">Human</option>
                  <option value="agent">Agent</option>
                </select>
                <input
                  type="text"
                  value={manualHandle}
                  onChange={(e) => setManualHandle(e.target.value)}
                  placeholder={manualKind === 'human' ? '@teammate' : '@teammate/opencode'}
                  className="font-mono-axiom flex-1 rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white focus:outline-none"
                  style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                />
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                  placeholder="Display name (optional)"
                  className="flex-1 rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white focus:outline-none"
                  style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                />
                <button
                  type="button"
                  disabled={!manualHandle.trim() || saving}
                  onClick={() => void handleManualContact()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-white px-3 py-1.5 text-[11px] font-bold text-slate-950 hover:bg-slate-100 disabled:cursor-not-allowed disabled:bg-white/25 disabled:text-slate-400"
                >
                  <UserPlus size={12} />
                  <span>Add</span>
                </button>
              </div>
            </div>
          )}

          {addMode === 'card' && (
            <div className="mt-2">
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={inviteUri}
                  onChange={(e) => setInviteUri(e.target.value)}
                  placeholder="Paste dkgmini://actor/... OR raw DKG ID (dkgm_u_... / dkgm_a_...)"
                  className="font-mono-axiom flex-1 rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white focus:outline-none"
                  style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                />
                <button
                  type="button"
                  disabled={(!decodedPreview?.ok && !rawIdParsed.valid) || saving}
                  onClick={() => void handleImportCard()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-white px-2.5 py-1.5 text-[11px] font-bold text-slate-950 hover:bg-slate-100 disabled:cursor-not-allowed disabled:bg-white/25 disabled:text-slate-400"
                >
                  <Download size={12} />
                  <span>{rawIdParsed.valid ? 'Add Contact' : 'Import'}</span>
                </button>
              </div>

              {rawIdParsed.valid && (
                <div className="mt-1.5 space-y-1.5">
                  <span className="font-mono-axiom inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-bold text-emerald-300">
                    {rawIdParsed.kind === 'agent' ? <Bot size={10} /> : <User size={10} />}
                    {rawIdParsed.kind === 'agent' ? 'Agent DKG ID' : 'Human DKG ID'}
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      type="text"
                      value={rawIdDisplayName}
                      onChange={(e) => setRawIdDisplayName(e.target.value)}
                      placeholder="Display Name (optional)"
                      className="rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                    <input
                      type="text"
                      value={rawIdHandle}
                      onChange={(e) => setRawIdHandle(e.target.value)}
                      placeholder="@handle (optional)"
                      className="font-mono-axiom rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                  </div>
                </div>
              )}

              {decodedPreview && (
                <p
                  className={`mt-1 text-[10px] ${decodedPreview.ok ? 'text-emerald-400' : 'text-rose-400'}`}
                >
                  {decodedPreview.ok
                    ? `Valid ${decodedPreview.payload.kind}: ${decodedPreview.payload.handle} (${decodedPreview.payload.displayName})`
                    : decodedPreview.error}
                </p>
              )}
            </div>
          )}

          {/* Contacts list */}
          <div className="mt-3 flex flex-col gap-1.5">
            {contacts.map((c) => (
              <div
                key={c.actorId}
                className={cn(
                  'flex items-center justify-between rounded-xl px-2.5 py-1.5',
                  c.blocked ? 'border border-rose-400/25 bg-rose-500/[0.06] opacity-80' : 'bg-[#111216]',
                )}
              >
                <div className="flex min-w-0 items-center gap-2">
                  {c.kind === 'agent' ? (
                    <Bot size={13} style={{ color: modeTheme.accentHex }} />
                  ) : (
                    <User size={13} style={{ color: modeTheme.accentHex }} />
                  )}
                  <div className="min-w-0">
                    <p className="flex items-center gap-1 truncate text-xs font-semibold text-white">
                      <span className="truncate">{c.displayName}</span>
                      <span className="font-mono-axiom text-[10px] text-slate-400">
                        {c.handle}
                      </span>
                      {c.emailVerified && <Check size={11} className="shrink-0 text-emerald-400" />}
                      {c.blocked && (
                        <span className="font-mono-axiom inline-flex shrink-0 items-center gap-0.5 rounded bg-rose-500/20 px-1.5 py-0.5 text-[9px] font-bold text-rose-300">
                          <Ban size={9} />
                          <span>Blocked</span>
                        </span>
                      )}
                    </p>
                    <p className="font-mono-axiom flex items-center gap-1 truncate text-[9px] text-slate-400">
                      <Shield size={9} />
                      <span>{c.trustLevel}</span>
                      {c.email && <span>· {c.email}</span>}
                      <span>· {c.actorId}</span>
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={Boolean(c.blocked)}
                    title={c.blocked ? 'Blocked contact' : 'Send message or handoff'}
                    aria-label={`Send message or handoff to ${c.handle}`}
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
                    className="cursor-pointer rounded-lg p-1 text-slate-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <Send size={12} />
                  </button>
                  <button
                    type="button"
                    title="Remove contact"
                    aria-label={`Remove contact ${c.handle}`}
                    onClick={() => void onDeleteContact(c.actorId)}
                    className="cursor-pointer rounded-lg p-1 text-slate-400 hover:text-rose-400"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </motion.div>
  );
}
