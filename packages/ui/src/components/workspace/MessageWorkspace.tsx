import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Bot,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Inbox,
  KeyRound,
  Loader2,
  LogOut,
  Mail,
  PenSquare,
  RefreshCw,
  Reply,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  User,
} from 'lucide-react';
import {
  MODE_THEMES,
  type ActorIdentity,
  type EmailAccountStatus,
  type EmailMessage,
  type EmailProviderPreset,
  type RecipientRef,
  type WorkspaceItem,
} from '@dkg-mini/shared';
import { daemonApi } from '../../lib/api';
import { usePersistedDraft, useSessionSecretDraft } from '../../lib/drafts';
import { SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';
import { AiAssistBar, invokeAiAssist } from './AiAssistBar';

export type MessageWorkspaceTab = 'email' | 'swm';

interface MessageWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  daemonOnline: boolean;
  activeTab?: MessageWorkspaceTab;
  mailSyncNonce?: number;
  onTabChange?: (tab: MessageWorkspaceTab) => void;
  onAckItem: (itemId: string) => Promise<void>;
  onReplyTo: (recipient: RecipientRef) => void;
  onDraftToMagicInput?: (text: string) => void;
  onDelete: (itemId: string) => Promise<void>;
  onMailAccountChange?: (status: EmailAccountStatus) => void;
}

type MailFilter = 'all' | 'inbox' | 'sent';

const PROVIDER_DEFAULTS: Record<
  EmailProviderPreset,
  { label: string; imapHost: string; imapPort: string; smtpHost: string; smtpPort: string; hint: string }
> = {
  gmail: {
    label: 'Gmail',
    imapHost: 'imap.gmail.com',
    imapPort: '993',
    smtpHost: 'smtp.gmail.com',
    smtpPort: '465',
    hint: 'Use a 16-character Google App Password (myaccount.google.com/apppasswords).',
  },
  outlook: {
    label: 'Outlook',
    imapHost: 'outlook.office365.com',
    imapPort: '993',
    smtpHost: 'smtp.office365.com',
    smtpPort: '587',
    hint: 'Microsoft 365 / Outlook IMAP & STARTTLS SMTP.',
  },
  icloud: {
    label: 'iCloud',
    imapHost: 'imap.mail.me.com',
    imapPort: '993',
    smtpHost: 'smtp.mail.me.com',
    smtpPort: '587',
    hint: 'Use an Apple ID app-specific password.',
  },
  custom: {
    label: 'Custom',
    imapHost: '',
    imapPort: '993',
    smtpHost: '',
    smtpPort: '465',
    hint: 'Enter your IMAP & SMTP server hosts and ports below.',
  },
};

export function MessageWorkspace({
  items,
  selfIdentity,
  daemonOnline,
  activeTab: controlledTab,
  mailSyncNonce = 0,
  onTabChange,
  onAckItem,
  onReplyTo,
  onDraftToMagicInput,
  onDelete,
  onMailAccountChange,
}: MessageWorkspaceProps) {
  const [uncontrolledTab, setUncontrolledTab] = useState<MessageWorkspaceTab>('swm');
  const userPickedTabRef = useRef(false);
  const initialMountResolvedRef = useRef(false);
  const controlledTabRef = useRef(controlledTab);
  controlledTabRef.current = controlledTab;

  // SWM Mail state
  const [filter, setFilter] = useState<MailFilter>('all');
  const [expandedSwmIds, setExpandedSwmIds] = useState<Record<string, boolean>>({});

  // Real Email state
  const [account, setAccount] = useState<EmailAccountStatus>({ connected: false });
  const [emails, setEmails] = useState<EmailMessage[]>([]);
  const [emailFolderFilter, setEmailFolderFilter] = useState<'all' | 'inbox' | 'sent'>('all');
  const [loadingMail, setLoadingMail] = useState(false);
  const [syncingMail, setSyncingMail] = useState(false);
  const [expandedEmailId, setExpandedEmailId] = useState<string | null>(null);
  const [mailError, setMailError] = useState<string | null>(null);
  const [mailNotice, setMailNotice] = useState<string | null>(null);

  // Login form state
  const [provider, setProvider] = usePersistedDraft<EmailProviderPreset>('mail:provider', 'gmail');
  const [loginEmail, setLoginEmail] = usePersistedDraft('mail:login-email', '');
  const [loginPassword, setLoginPassword] = useSessionSecretDraft('mail:login-password');
  const [showPassword, setShowPassword] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [imapHost, setImapHost] = usePersistedDraft('mail:imap-host', PROVIDER_DEFAULTS.gmail.imapHost);
  const [imapPort, setImapPort] = usePersistedDraft('mail:imap-port', PROVIDER_DEFAULTS.gmail.imapPort);
  const [smtpHost, setSmtpHost] = usePersistedDraft('mail:smtp-host', PROVIDER_DEFAULTS.gmail.smtpHost);
  const [smtpPort, setSmtpPort] = usePersistedDraft('mail:smtp-port', PROVIDER_DEFAULTS.gmail.smtpPort);
  const [connecting, setConnecting] = useState(false);

  // Compose state
  const [composeOpen, setComposeOpen] = usePersistedDraft('mail:compose-open', false);
  const [composeTo, setComposeTo] = usePersistedDraft('mail:compose-to', '');
  const [composeSubject, setComposeSubject] = usePersistedDraft('mail:compose-subject', '');
  const [composeBody, setComposeBody] = usePersistedDraft('mail:compose-body', '');
  const [sendingMail, setSendingMail] = useState(false);
  const [replyContext, setReplyContext] = useState<string | undefined>(undefined);
  const [composeAiProvider, setComposeAiProvider] = useState<string | null>(null);
  const [composeAiLoading, setComposeAiLoading] = useState(false);
  const [composeAiError, setComposeAiError] = useState<string | null>(null);
  const [composeGuardWarning, setComposeGuardWarning] = useState<string | null>(null);
  const [swmAiReplyingId, setSwmAiReplyingId] = useState<string | null>(null);

  const theme = MODE_THEMES.message;

  const setActiveTab = useCallback(
    (next: MessageWorkspaceTab, userInitiated = false) => {
      if (userInitiated) {
        userPickedTabRef.current = true;
      }
      setUncontrolledTab(next);
      onTabChange?.(next);
    },
    [onTabChange],
  );

  const activeTab: MessageWorkspaceTab = controlledTab ?? uncontrolledTab;

  const loadMailState = useCallback(async () => {
    if (!daemonOnline) {
      return;
    }
    setLoadingMail(true);
    try {
      const acc = await daemonApi.getMailAccount();
      setAccount(acc);
      onMailAccountChange?.(acc);
      if (!initialMountResolvedRef.current) {
        initialMountResolvedRef.current = true;
        if (!controlledTabRef.current && !userPickedTabRef.current && acc.connected) {
          setActiveTab('email');
        }
      }
      if (acc.connected) {
        const msgs = await daemonApi.getMailMessages();
        setEmails(msgs);
      } else {
        setEmails([]);
      }
    } catch {
      // Leave active tab unchanged on transient fetch errors
    } finally {
      setLoadingMail(false);
    }
  }, [daemonOnline, onMailAccountChange, setActiveTab]);

  useEffect(() => {
    void loadMailState();
  }, [loadMailState, mailSyncNonce]);

  const handleSelectPreset = (next: EmailProviderPreset) => {
    setProvider(next);
    const preset = PROVIDER_DEFAULTS[next];
    if (next !== 'custom') {
      setImapHost(preset.imapHost);
      setImapPort(preset.imapPort);
      setSmtpHost(preset.smtpHost);
      setSmtpPort(preset.smtpPort);
    } else {
      setShowAdvanced(true);
    }
  };

  const handleConnectEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (!daemonOnline) {
      setMailError('Start the local daemon to connect IMAP / SMTP.');
      return;
    }
    setMailError(null);
    setMailNotice(null);
    setConnecting(true);
    try {
      const status = await daemonApi.connectMailAccount({
        email: loginEmail.trim(),
        password: loginPassword,
        provider,
        ...(imapHost.trim() ? { imapHost: imapHost.trim() } : {}),
        ...(imapPort.trim() ? { imapPort: Number.parseInt(imapPort, 10) } : {}),
        ...(smtpHost.trim() ? { smtpHost: smtpHost.trim() } : {}),
        ...(smtpPort.trim() ? { smtpPort: Number.parseInt(smtpPort, 10) } : {}),
      });
      setAccount(status);
      onMailAccountChange?.(status);
      setLoginPassword('');
      const msgs = await daemonApi.getMailMessages().catch(() => []);
      setEmails(msgs);
      setMailNotice(`Connected ${status.email ?? loginEmail.trim()} & synced inbox.`);
    } catch (err) {
      setMailError(err instanceof Error ? err.message : 'Failed to connect IMAP / SMTP');
    } finally {
      setConnecting(false);
    }
  };

  const handleSyncMail = async () => {
    if (!daemonOnline || syncingMail) return;
    setMailError(null);
    setSyncingMail(true);
    try {
      const res = await daemonApi.syncMail();
      setEmails(res.messages);
      setMailNotice(`Synced ${res.messages.length} email(s).`);
      setTimeout(() => setMailNotice(null), 2600);
    } catch (err) {
      setMailError(err instanceof Error ? err.message : 'Inbox sync failed');
    } finally {
      setSyncingMail(false);
    }
  };

  const handleDisconnectMail = async () => {
    if (!daemonOnline) return;
    setMailError(null);
    try {
      await daemonApi.disconnectMailAccount();
      const next: EmailAccountStatus = { connected: false };
      setAccount(next);
      onMailAccountChange?.(next);
      setEmails([]);
      setComposeOpen(false);
      setComposeGuardWarning(null);
      setMailNotice('Disconnected email account.');
    } catch (err) {
      setMailError(err instanceof Error ? err.message : 'Failed to disconnect account');
    }
  };

  const handleSendRealEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (!composeTo.trim() || !composeSubject.trim() || !composeBody.trim()) return;
    setMailError(null);
    setSendingMail(true);
    try {
      const sent = await daemonApi.sendMail({
        to: composeTo.trim(),
        subject: composeSubject.trim(),
        text: composeBody,
      });
      setEmails((prev) => [sent, ...prev.filter((m) => m.id !== sent.id)]);
      setComposeOpen(false);
      setComposeTo('');
      setComposeSubject('');
      setComposeBody('');
      setReplyContext(undefined);
      setComposeAiProvider(null);
      setComposeAiError(null);
      setComposeGuardWarning(null);
      setMailNotice(`Sent email to ${sent.to}`);
      setTimeout(() => setMailNotice(null), 2800);
    } catch (err) {
      setMailError(err instanceof Error ? err.message : 'Failed to send email');
    } finally {
      setSendingMail(false);
    }
  };

  const handleQuickReplyEmail = (msg: EmailMessage) => {
    setComposeTo(msg.folder === 'sent' ? msg.to : msg.from);
    setComposeSubject(
      msg.subject.toLowerCase().startsWith('re:') ? msg.subject : `Re: ${msg.subject}`,
    );
    setComposeBody('');
    setReplyContext(
      `From: ${msg.from}\nTo: ${msg.to}\nSubject: ${msg.subject}\n\n${msg.body || msg.snippet}`.slice(
        0,
        4000,
      ),
    );
    setComposeAiError(null);
    setComposeGuardWarning(null);
    setComposeOpen(true);
  };

  const handleAiReplyEmail = async (msg: EmailMessage) => {
    const targetTo = msg.folder === 'sent' ? msg.to : msg.from;
    const nextSubject = msg.subject.toLowerCase().startsWith('re:')
      ? msg.subject
      : `Re: ${msg.subject}`;
    const ctx = `From: ${msg.from}\nTo: ${msg.to}\nSubject: ${msg.subject}\n\n${msg.body || msg.snippet}`.slice(
      0,
      4000,
    );

    setComposeTo(targetTo);
    setComposeSubject(nextSubject);
    setComposeBody('');
    setReplyContext(ctx);
    setComposeAiError(null);
    setComposeGuardWarning(null);
    setComposeAiLoading(true);
    setComposeOpen(true);

    try {
      const res = await invokeAiAssist(
        {
          mode: 'message',
          action: 'reply',
          prompt: `Draft a clear, ready-to-send reply to ${targetTo} regarding "${msg.subject || 'their message'}".`.slice(
            0,
            4000,
          ),
          currentTitle: nextSubject.slice(0, 300),
          context: ctx,
          tone: 'professional',
        },
        daemonOnline,
      );
      if (res.subject || res.title) {
        setComposeSubject(res.subject || res.title || nextSubject);
      }
      setComposeBody(res.text);
      setComposeAiProvider(res.providerUsed);
      setComposeGuardWarning(res.guardWarning ?? null);
    } catch (err) {
      setComposeAiError(err instanceof Error ? err.message : 'AI Reply failed');
    } finally {
      setComposeAiLoading(false);
    }
  };

  const handleAiReplySwm = async (item: WorkspaceItem, replyTarget: RecipientRef) => {
    onReplyTo(replyTarget);
    setSwmAiReplyingId(item.id);
    try {
      const res = await invokeAiAssist(
        {
          mode: 'message',
          action: 'reply',
          prompt: `Draft a concise SWM reply to ${replyTarget.handle} regarding "${item.title}".`.slice(
            0,
            4000,
          ),
          currentTitle: item.title.slice(0, 300),
          context: `Sender: ${item.senderHandle}\nTitle: ${item.title}\n${item.body}`.slice(0, 4000),
          tone: 'concise',
        },
        daemonOnline,
      );
      onDraftToMagicInput?.(res.text);
    } catch (err) {
      setMailError(err instanceof Error ? err.message : 'AI SWM Reply failed');
    } finally {
      setSwmAiReplyingId(null);
    }
  };

  const filteredSwm = items.filter((item) => {
    const isSentByMe =
      item.senderId === selfIdentity.actorId || item.senderHandle === selfIdentity.handle;
    if (filter === 'sent') return isSentByMe;
    if (filter === 'inbox') return !isSentByMe;
    return true;
  });

  const filteredEmails = emails.filter((m) =>
    emailFolderFilter === 'all' ? true : m.folder === emailFolderFilter,
  );

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Top 2-Tab Pill Switcher: DKG SWM Mail & Real Email */}
      <div className="flex items-center justify-between gap-2">
        <div
          className="inline-flex rounded-xl p-1"
          style={{
            background: '#111216',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <button
            type="button"
            onClick={() => setActiveTab('swm', true)}
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1 text-[11px] font-semibold transition',
              activeTab === 'swm'
                ? 'bg-white text-slate-950 shadow-sm'
                : 'text-slate-400 hover:text-white',
            )}
          >
            <ShieldCheck size={12} />
            <span>DKG SWM Mail</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('email', true)}
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1 text-[11px] font-semibold transition',
              activeTab === 'email'
                ? 'bg-white text-slate-950 shadow-sm'
                : 'text-slate-400 hover:text-white',
            )}
          >
            <Mail size={12} />
            <span>Real Email</span>
            {account.connected && (
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
            )}
          </button>
        </div>

        <span className="font-mono-axiom rounded-full border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 text-[10px] text-slate-300">
          {activeTab === 'email'
            ? account.connected
              ? 'IMAP / SMTP'
              : 'Vault'
            : 'E2E'}
        </span>
      </div>

      {activeTab === 'email' ? (
        <div className="flex flex-col gap-2.5">
          {mailError && (
            <div className="rounded-xl border border-rose-400/35 bg-rose-500/12 px-3 py-2 text-[11px] text-rose-300">
              {mailError}
            </div>
          )}
          {mailNotice && (
            <div className="rounded-xl border border-emerald-400/35 bg-emerald-500/12 px-3 py-1.5 text-[11px] text-emerald-300">
              {mailNotice}
            </div>
          )}

          {!account.connected ? (
            <form
              onSubmit={(e) => void handleConnectEmail(e)}
              className="rounded-2xl p-3.5"
              style={{
                background: '#17181f',
                border: '1px solid rgba(255, 255, 255, 0.08)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p
                    className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.16em]"
                    style={{ color: theme.accentHex }}
                  >
                    IMAP & SMTP BRIDGE
                  </p>
                  <h3 className="text-xs font-bold text-white">
                    Sign in to Email (IMAP / SMTP)
                  </h3>
                </div>
                <KeyRound size={15} style={{ color: theme.accentHex }} />
              </div>

              {/* Preset pills */}
              <div className="mt-2.5 grid grid-cols-4 gap-1">
                {(['gmail', 'outlook', 'icloud', 'custom'] as const).map((p) => {
                  const selected = provider === p;
                  return (
                    <button
                      key={p}
                      type="button"
                      onClick={() => handleSelectPreset(p)}
                      className={cn(
                        'cursor-pointer rounded-xl py-1.5 text-[11px] font-semibold transition',
                        selected
                          ? 'bg-white text-slate-950'
                          : 'bg-white/[0.05] text-slate-300 hover:bg-white/[0.09] hover:text-white',
                      )}
                    >
                      {PROVIDER_DEFAULTS[p].label}
                    </button>
                  );
                })}
              </div>

              <p className="mt-2 text-[10px] leading-relaxed text-slate-400">
                {PROVIDER_DEFAULTS[provider].hint}
              </p>

              <div className="mt-2.5 space-y-2">
                <input
                  type="email"
                  required
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  placeholder="you@gmail.com"
                  className="w-full rounded-xl bg-[#111216] px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                  style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                />

                <div
                  className="flex items-center rounded-xl bg-[#111216] pr-2"
                  style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                >
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="App Password / Password"
                    className="w-full bg-transparent px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((s) => !s)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    title={showPassword ? 'Hide password' : 'Show password'}
                    className="cursor-pointer p-1 text-slate-400 hover:text-white"
                  >
                    {showPassword ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                </div>
              </div>

              {/* Collapsible Advanced Host / Port */}
              <button
                type="button"
                onClick={() => setShowAdvanced((s) => !s)}
                className="mt-2 inline-flex cursor-pointer items-center gap-1 text-[10px] font-semibold text-slate-400 hover:text-white"
              >
                {showAdvanced ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                <span>Advanced IMAP / SMTP Hosts & Ports</span>
              </button>

              <AnimatePresence>
                {showAdvanced && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    className="mt-2 grid grid-cols-3 gap-1.5 overflow-hidden"
                  >
                    <input
                      type="text"
                      value={imapHost}
                      onChange={(e) => setImapHost(e.target.value)}
                      placeholder="IMAP host"
                      className="font-mono-axiom col-span-2 rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                    <input
                      type="number"
                      value={imapPort}
                      onChange={(e) => setImapPort(e.target.value)}
                      placeholder="993"
                      className="font-mono-axiom rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                    <input
                      type="text"
                      value={smtpHost}
                      onChange={(e) => setSmtpHost(e.target.value)}
                      placeholder="SMTP host"
                      className="font-mono-axiom col-span-2 rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                    <input
                      type="number"
                      value={smtpPort}
                      onChange={(e) => setSmtpPort(e.target.value)}
                      placeholder="465"
                      className="font-mono-axiom rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                  </motion.div>
                )}
              </AnimatePresence>

              <button
                type="submit"
                disabled={connecting || !loginEmail.trim() || !loginPassword || !daemonOnline}
                className="mt-3 flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-white py-2 text-xs font-bold text-slate-950 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-slate-500 disabled:hover:bg-white/10"
              >
                {connecting ? (
                  <>
                    <RefreshCw size={13} className="animate-spin" />
                    <span>Verifying & Syncing…</span>
                  </>
                ) : (
                  <>
                    <Inbox size={13} />
                    <span>Connect & Sync Inbox</span>
                  </>
                )}
              </button>
              {!daemonOnline && (
                <p className="mt-1.5 text-center text-[10px] text-amber-300">
                  Daemon offline — start the local sidecar daemon to connect real email.
                </p>
              )}
            </form>
          ) : (
            <>
              {/* Connected Email Header */}
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-2xl p-2.5"
                style={{
                  background: '#17181f',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
                    <span className="truncate text-xs font-bold text-white">
                      {account.email}
                    </span>
                  </div>
                  <p className="font-mono-axiom truncate text-[9px] text-slate-400">
                    {account.provider ?? 'imap'}
                    {account.lastSyncAt
                      ? ` · synced ${new Date(account.lastSyncAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                      : ''}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleSyncMail()}
                    disabled={syncingMail}
                    aria-label="Sync Inbox"
                    title="Sync Inbox"
                    className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-white/[0.06] px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 transition hover:bg-white/[0.12] hover:text-white disabled:cursor-not-allowed disabled:bg-white/[0.03] disabled:text-slate-500"
                  >
                    <RefreshCw size={11} className={syncingMail ? 'animate-spin' : ''} />
                    <span>Sync</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (!composeOpen) {
                        setReplyContext(undefined);
                        setComposeAiError(null);
                      }
                      setComposeGuardWarning(null);
                      setComposeOpen((o) => !o);
                    }}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] font-bold transition',
                      composeOpen
                        ? 'bg-white text-slate-950'
                        : 'bg-white/[0.08] text-white hover:bg-white/[0.14]',
                    )}
                  >
                    <PenSquare size={11} />
                    <span>Compose</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDisconnectMail()}
                    aria-label="Disconnect email account"
                    title="Disconnect email account"
                    className="inline-flex cursor-pointer items-center justify-center rounded-xl bg-rose-500/12 p-1.5 text-rose-300 transition hover:bg-rose-500/20"
                  >
                    <LogOut size={12} />
                  </button>
                </div>
              </div>

              {/* Compose Email Drawer */}
              <AnimatePresence>
                {composeOpen && (
                  <motion.form
                    initial={{ opacity: 0, y: -6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    transition={SPRING_COZY}
                    onSubmit={(e) => void handleSendRealEmail(e)}
                    className="space-y-2 rounded-2xl p-3"
                    style={{
                      background: '#17181f',
                      border: `1px solid ${theme.accentHex}55`,
                    }}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-slate-300">
                        New Email (SMTP)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setComposeOpen(false);
                          setReplyContext(undefined);
                          setComposeAiError(null);
                          setComposeGuardWarning(null);
                        }}
                        className="cursor-pointer text-[10px] text-slate-400 hover:text-white"
                      >
                        Cancel
                      </button>
                    </div>
                    <AiAssistBar
                      mode="message"
                      daemonOnline={daemonOnline}
                      compact={false}
                      triggerLabel="AI Compose"
                      placeholder="Ask AI to draft, reply, polish, or translate this email…"
                      currentTitle={composeSubject}
                      currentBody={composeBody}
                      context={replyContext}
                      externalProviderUsed={composeAiProvider}
                      externalLoading={composeAiLoading}
                      externalError={composeAiError}
                      onApply={(res) => {
                        if (res.subject || res.title) {
                          setComposeSubject(res.subject || res.title || composeSubject);
                        }
                        setComposeBody(res.text);
                        setComposeGuardWarning(res.guardWarning ?? null);
                      }}
                    />
                    {composeGuardWarning && (
                      <div className="flex items-start gap-1.5 rounded-xl border border-amber-400/40 bg-amber-400/12 px-2.5 py-2 text-[10px] text-amber-200">
                        <ShieldAlert size={13} className="mt-0.5 shrink-0 text-amber-400" />
                        <div className="min-w-0 flex-1">
                          <span className="font-mono-axiom mr-1.5 inline-block rounded bg-amber-400/20 px-1.5 py-0.5 text-[9px] font-bold uppercase text-amber-200">
                            Guard Warning
                          </span>
                          <span>{composeGuardWarning}</span>
                        </div>
                      </div>
                    )}
                    <input
                      type="email"
                      required
                      value={composeTo}
                      onChange={(e) => setComposeTo(e.target.value)}
                      placeholder="To (recipient@example.com)"
                      className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                    <input
                      type="text"
                      required
                      value={composeSubject}
                      onChange={(e) => setComposeSubject(e.target.value)}
                      placeholder="Subject"
                      className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                    <textarea
                      rows={4}
                      required
                      value={composeBody}
                      onChange={(e) => setComposeBody(e.target.value)}
                      placeholder="Write your email message…"
                      className="w-full resize-none rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={
                          sendingMail ||
                          !composeTo.trim() ||
                          !composeSubject.trim() ||
                          !composeBody.trim()
                        }
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-white px-3.5 py-1.5 text-xs font-bold text-slate-950 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-slate-500 disabled:hover:bg-white/10"
                      >
                        <Send size={12} />
                        <span>{sendingMail ? 'Sending…' : 'Send Email'}</span>
                      </button>
                    </div>
                  </motion.form>
                )}
              </AnimatePresence>

              {/* Folder Filter */}
              <div className="flex items-center justify-between">
                <div className="inline-flex rounded-xl border border-white/[0.08] bg-[#111216] p-0.5">
                  {(['all', 'inbox', 'sent'] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setEmailFolderFilter(tab)}
                      className={cn(
                        'cursor-pointer rounded-lg px-2.5 py-1 text-[10px] font-semibold capitalize transition',
                        emailFolderFilter === tab
                          ? 'bg-white/[0.12] text-white'
                          : 'text-slate-400 hover:text-white',
                      )}
                    >
                      {tab}
                    </button>
                  ))}
                </div>
                <span className="font-mono-axiom text-[10px] text-slate-400">
                  {filteredEmails.length} message{filteredEmails.length === 1 ? '' : 's'}
                </span>
              </div>

              {/* Email List */}
              {loadingMail ? (
                <div className="rounded-2xl border border-white/[0.08] bg-[#17181f] px-4 py-8 text-center text-xs text-slate-400">
                  Loading inbox…
                </div>
              ) : filteredEmails.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-white/[0.1] px-4 py-8 text-center">
                  <p className="text-xs font-semibold text-white">No emails cached yet</p>
                  <p className="mt-1 text-[11px] text-slate-400">
                    Click Sync to fetch the latest messages from your inbox.
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {filteredEmails.map((msg) => {
                    const expanded = expandedEmailId === msg.id;
                    return (
                      <motion.div
                        key={msg.id}
                        layout
                        transition={SPRING_COZY}
                        className="rounded-2xl p-3"
                        style={{
                          background: '#17181f',
                          border: `1px solid ${msg.unread ? `${theme.accentHex}55` : 'rgba(255, 255, 255, 0.08)'}`,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedEmailId((cur) => (cur === msg.id ? null : msg.id))
                          }
                          className="w-full cursor-pointer text-left focus:outline-none"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5">
                              {msg.unread && (
                                <span
                                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                                  style={{ backgroundColor: theme.accentHex }}
                                />
                              )}
                              <span className="truncate text-[11px] font-semibold text-slate-200">
                                {msg.folder === 'sent' ? `To: ${msg.to}` : msg.from}
                              </span>
                            </div>
                            <span className="font-mono-axiom shrink-0 text-[9px] text-slate-400">
                              {new Date(msg.date).toLocaleString([], {
                                month: 'short',
                                day: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </span>
                          </div>
                          <h4 className="mt-1 truncate text-xs font-bold text-white">
                            {msg.subject || '(No Subject)'}
                          </h4>
                          {!expanded && (
                            <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">
                              {msg.snippet}
                            </p>
                          )}
                        </button>

                        <AnimatePresence>
                          {expanded && (
                            <motion.div
                              initial={{ opacity: 0, height: 0 }}
                              animate={{ opacity: 1, height: 'auto' }}
                              exit={{ opacity: 0, height: 0 }}
                              className="mt-2 overflow-hidden border-t border-white/[0.08] pt-2"
                            >
                              <div className="font-mono-axiom mb-2 space-y-0.5 text-[10px] text-slate-400">
                                <p className="truncate">From: {msg.from}</p>
                                <p className="truncate">To: {msg.to}</p>
                              </div>
                              <p className="cozy-scroll max-h-56 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-200">
                                {msg.body || msg.snippet}
                              </p>
                              <div className="mt-2.5 flex items-center justify-end gap-1.5 border-t border-white/[0.06] pt-2">
                                <button
                                  type="button"
                                  onClick={() => void handleAiReplyEmail(msg)}
                                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-semibold transition hover:brightness-110"
                                  style={{
                                    background: theme.softTintRgba,
                                    color: theme.accentHex,
                                    border: `1px solid ${theme.accentHex}55`,
                                  }}
                                >
                                  <Sparkles size={11} />
                                  <span>AI Reply</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleQuickReplyEmail(msg)}
                                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.08] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-white/[0.14]"
                                >
                                  <Reply size={11} />
                                  <span>Quick Reply</span>
                                </button>
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </motion.div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        /* DKG SWM Mail Tab */
        <div className="flex min-w-0 flex-col gap-2.5">
          {mailError && (
            <div className="rounded-xl border border-rose-400/35 bg-rose-500/12 px-3 py-2 text-[11px] text-rose-300">
              {mailError}
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <div
              className="inline-flex rounded-xl p-0.5"
              style={{
                background: '#111216',
                border: '1px solid rgba(255, 255, 255, 0.08)',
              }}
            >
              {(['all', 'inbox', 'sent'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setFilter(tab)}
                  className={cn(
                    'cursor-pointer rounded-lg px-2.5 py-1 text-[11px] font-semibold capitalize transition',
                    filter === tab
                      ? 'text-slate-950'
                      : 'text-slate-400 hover:text-white',
                  )}
                  style={
                    filter === tab
                      ? { background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})` }
                      : undefined
                  }
                >
                  {tab}
                </button>
              ))}
            </div>

            <span className="font-mono-axiom text-[10px] text-slate-400">
              {filteredSwm.length} message{filteredSwm.length === 1 ? '' : 's'}
            </span>
          </div>

          <AiAssistBar
            mode="message"
            daemonOnline={daemonOnline}
            compact
            triggerLabel="AI Draft SWM"
            placeholder="Draft an encrypted SWM message to send via Magic Input…"
            onApply={(res) => {
              onDraftToMagicInput?.(res.text);
            }}
          />

          {filteredSwm.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/[0.1] px-4 py-8 text-center">
              <p className="text-xs font-semibold text-white">
                No {filter === 'all' ? '' : filter} SWM messages yet
              </p>
              <p className="mt-1 text-[11px] text-slate-400">
                Pick a @human or @agent recipient in Magic Input below to send encrypted SWM mail.
              </p>
            </div>
          ) : (
            <div className="flex min-w-0 flex-col gap-1.5">
              {filteredSwm.map((item) => {
                const isSentByMe =
                  item.senderId === selfIdentity.actorId ||
                  item.senderHandle === selfIdentity.handle;
                const recipientLabel = item.recipient?.handle ?? '@team';
                const replyTarget: RecipientRef = isSentByMe
                  ? item.recipient ?? { kind: 'team', handle: '@team', displayName: 'Team SWM' }
                  : {
                      kind: item.senderKind === 'agent' ? 'agent' : 'human',
                      actorId: item.senderId,
                      handle: item.senderHandle,
                    };
                const hasDistinctBody =
                  item.body.trim().length > 0 && item.body.trim() !== item.title.trim();
                const isExpanded = Boolean(expandedSwmIds[item.id]);
                const toggleSwmExpand = () =>
                  setExpandedSwmIds((prev) => ({ ...prev, [item.id]: !isExpanded }));
                const previewLine = hasDistinctBody
                  ? `${item.title} — ${item.body}`
                  : item.title || item.body;

                return (
                  <motion.div
                    key={item.id}
                    layout
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={SPRING_COZY}
                    className="group min-w-0 rounded-2xl px-3 py-2.5"
                    style={{
                      background: '#17181f',
                      border: `1px solid ${
                        !isSentByMe && item.status === 'active'
                          ? `${theme.accentHex}55`
                          : isExpanded
                            ? `${theme.accentHex}40`
                            : 'rgba(255, 255, 255, 0.08)'
                      }`,
                    }}
                  >
                    {/* Compact Header Row */}
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={toggleSwmExpand}
                        className="flex min-w-0 flex-1 cursor-pointer flex-col text-left focus:outline-none"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          {!isSentByMe && item.status === 'active' && (
                            <span
                              className="h-1.5 w-1.5 shrink-0 rounded-full"
                              style={{ backgroundColor: theme.accentHex }}
                            />
                          )}
                          <span
                            className="font-mono-axiom inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
                            style={{ background: theme.softTintRgba, color: theme.accentHex }}
                          >
                            {item.senderKind === 'agent' ? <Bot size={10} /> : <User size={10} />}
                            <span className="max-w-[110px] truncate">{item.senderHandle}</span>
                          </span>
                          <span className="shrink-0 text-[10px] text-slate-500">→</span>
                          <span className="font-mono-axiom inline-flex min-w-0 items-center gap-1 rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-slate-300">
                            {item.recipient?.kind === 'agent' ? (
                              <Bot size={10} className="shrink-0" />
                            ) : (
                              <User size={10} className="shrink-0" />
                            )}
                            <span className="truncate">{recipientLabel}</span>
                          </span>
                          {item.status === 'done' && (
                            <span className="font-mono-axiom shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-300">
                              Ack
                            </span>
                          )}
                        </div>

                        {!isExpanded && (
                          <p className="mt-1 truncate text-xs font-semibold text-white">
                            {previewLine}
                          </p>
                        )}
                      </button>

                      <div className="flex shrink-0 items-center gap-1">
                        <span className="font-mono-axiom text-[9px] text-slate-400">
                          {new Date(item.createdAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleSwmExpand();
                          }}
                          aria-label="Toggle message"
                          title={isExpanded ? 'Collapse message' : 'Expand message'}
                          className="cursor-pointer rounded-lg p-1 text-slate-400 transition hover:bg-white/[0.08] hover:text-white"
                        >
                          {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onDelete(item.id);
                          }}
                          aria-label="Delete message"
                          title="Delete message"
                          className="cursor-pointer rounded-lg p-1 text-slate-400 opacity-65 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>

                    {/* Expanded Full Body + Reply / AI Reply / Ack */}
                    <AnimatePresence initial={false}>
                      {isExpanded && (
                        <motion.div
                          initial={{ opacity: 0, height: 0 }}
                          animate={{ opacity: 1, height: 'auto' }}
                          exit={{ opacity: 0, height: 0 }}
                          className="overflow-hidden"
                        >
                          <div className="mt-2 border-t border-white/[0.08] pt-2">
                            <h4 className="break-words [overflow-wrap:anywhere] text-xs font-bold text-white">
                              {item.title}
                            </h4>
                            {hasDistinctBody && (
                              <p className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[11px] leading-relaxed text-slate-300">
                                {item.body}
                              </p>
                            )}

                            <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-white/[0.06] pt-2">
                              <button
                                type="button"
                                onClick={() => onReplyTo(replyTarget)}
                                className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-slate-300 hover:text-white"
                              >
                                <Reply size={11} />
                                <span>Reply</span>
                              </button>

                              <button
                                type="button"
                                disabled={swmAiReplyingId === item.id}
                                onClick={() => void handleAiReplySwm(item, replyTarget)}
                                className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
                                style={{
                                  background: theme.softTintRgba,
                                  color: theme.accentHex,
                                  border: `1px solid ${theme.accentHex}45`,
                                }}
                              >
                                {swmAiReplyingId === item.id ? (
                                  <Loader2 size={10} className="animate-spin" />
                                ) : (
                                  <Sparkles size={10} />
                                )}
                                <span>AI Reply</span>
                              </button>

                              {item.status !== 'done' && (
                                <button
                                  type="button"
                                  onClick={() => void onAckItem(item.id)}
                                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold"
                                  style={{ background: theme.softTintRgba, color: theme.accentHex }}
                                >
                                  <CheckCheck size={11} />
                                  <span>Ack</span>
                                </button>
                              )}
                            </div>
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </motion.div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
