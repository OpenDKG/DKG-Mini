// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertTriangle,
  ArrowLeftRight,
  BadgeCheck,
  Ban,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogOut,
  Mail,
  Plus,
  Send,
  Shield,
  ShieldCheck,
  Sparkles,
  Trash2,
  User,
  UserPlus,
  X,
} from 'lucide-react';
import {
  decodeInviteCard,
  encodeInviteCard,
  friendlyAccountError,
  friendlyInviteCardError,
  normalizeHandle,
  parseRawDkgActorId,
  validateHandle,
  type ActorIdentity,
  type ActorKind,
  type AddContactRequest,
  type AgentRuntime,
  type AuthSessionState,
  type OtpRequestResponse,
  type RecipientRef,
  type RegisterAgentRequest,
  type UiCustomization,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { ApiError, daemonApi, type HandleCheckResult, type RecoveryPhraseStatus } from '../../lib/api';
import { RECOVERY_BACKUP_EVENT, type RecoveryBackupEventDetail } from './RecoveryBackupGate';
import { usePersistedDraft } from '../../lib/drafts';
import { resolveModeTheme } from '../../lib/theme';
import { useDialogFocusTrap } from '../../lib/useDialogFocusTrap';
import { cn } from '../../lib/cn';

interface IdentityDrawerProps {
  open: boolean;
  activeMode: WorkspaceMode;
  daemonOnline: boolean;
  customization: UiCustomization;
  selfIdentity: ActorIdentity;
  authSession: AuthSessionState | null;
  localAgents: ActorIdentity[];
  contacts: ActorIdentity[];
  onClose: () => void;
  onAuthSessionChanged: (session: AuthSessionState, self?: ActorIdentity) => Promise<void> | void;
  onUpdateSelf: (payload: { handle: string; displayName: string; email?: string }) => Promise<void>;
  onOtpVerified: (self: ActorIdentity) => void;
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
  dirty: boolean;
}

interface HandleCheckState {
  checking: boolean;
  handle: string;
  result?: HandleCheckResult;
}

function useHandleAvailability(rawHandle: string, daemonOnline: boolean): HandleCheckState {
  const [state, setState] = useState<HandleCheckState>({ checking: false, handle: '' });

  useEffect(() => {
    const raw = rawHandle.trim();
    if (!raw) {
      setState({ checking: false, handle: '' });
      return;
    }
    const normalized = normalizeHandle(raw, 'human');
    const localCheck = validateHandle(normalized, 'human');
    if (!localCheck.valid) {
      setState({
        checking: false,
        handle: normalized,
        result: {
          valid: false,
          available: false,
          normalizedHandle: normalized,
          reason: localCheck.reason ?? 'Invalid handle format',
        },
      });
      return;
    }
    if (!daemonOnline) {
      setState({
        checking: false,
        handle: normalized,
        result: { valid: true, available: true, normalizedHandle: normalized },
      });
      return;
    }
    let cancelled = false;
    setState({ checking: true, handle: normalized });
    const timer = setTimeout(() => {
      void daemonApi
        .checkHandleAvailability(normalized)
        .then((result) => {
          if (!cancelled) {
            setState({ checking: false, handle: normalized, result });
          }
        })
        .catch(() => {
          if (!cancelled) {
            setState({ checking: false, handle: normalized });
          }
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [rawHandle, daemonOnline]);

  return state;
}

export function IdentityDrawer({
  open,
  activeMode,
  daemonOnline,
  customization,
  selfIdentity,
  authSession,
  localAgents,
  contacts,
  onClose,
  onAuthSessionChanged,
  onUpdateSelf,
  onOtpVerified,
  onRegisterAgent,
  onDeleteAgent,
  onAddContact,
  onImportInviteCard,
  onDeleteContact,
  onRouteToRecipient,
}: IdentityDrawerProps) {
  // Unsaved offline/local identity edits persist across collapse
  const [selfDraft, setSelfDraft, clearSelfDraft] = usePersistedDraft<SelfDraft>('identity:self', {
    dirty: false,
  });
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocusTrap(open, dialogRef, onClose);
  const selfHandle =
    selfDraft.dirty && selfDraft.handle !== undefined ? selfDraft.handle : selfIdentity.handle;
  const selfName =
    selfDraft.dirty && selfDraft.displayName !== undefined
      ? selfDraft.displayName
      : selfIdentity.displayName;
  const setSelfHandle = (v: string) => setSelfDraft((d) => ({ ...d, handle: v, dirty: true }));
  const setSelfName = (v: string) => setSelfDraft((d) => ({ ...d, displayName: v, dirty: true }));

  const [copiedCard, setCopiedCard] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [copiedRecovery, setCopiedRecovery] = useState(false);

  // Auth session state & Ed25519 / Email OTP flags
  const isSignedIn = !authSession || authSession.authenticated;
  const activeUser = authSession?.activeUser;
  const activePublicKey = activeUser?.publicKey;
  const isEd25519 = activeUser?.authMethod === 'ed25519' || Boolean(activePublicKey);
  const isEmailVerified = Boolean(selfIdentity.emailVerified || activeUser?.emailVerified);
  const isPermanentVerified = isSignedIn && (isEd25519 || isEmailVerified);

  // Primary Zero-Limit Ed25519 Key Auth + 12-Word Recovery Key
  const [keyPanelOpen, setKeyPanelOpen] = useState(() => !isSignedIn || !isPermanentVerified);
  const [keyTab, setKeyTab] = useState<'create' | 'restore'>('create');
  const [keyHandle, setKeyHandle] = useState('');
  const [keyDisplayName, setKeyDisplayName] = useState('');
  const [restorePhrase, setRestorePhrase] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [recoveryState, setRecoveryState] = useState<{
    actorId: string;
    recoveryPhrase: string;
    publicKey: string;
  } | null>(null);
  const [recoveryVisible, setRecoveryVisible] = useState(false);
  // #19: the phrase is only in the registration response; the daemon never shows it again.
  const [recoveryStatus, setRecoveryStatus] = useState<RecoveryPhraseStatus | null>(null);

  // Optional Secondary Backup: 6-Digit Email Code (collapsed by default)
  const [otpPanelOpen, setOtpPanelOpen] = useState(false);
  const [otpEmail, setOtpEmail] = useState('');
  const [otpHandle, setOtpHandle] = useState('');
  const [otpDisplayName, setOtpDisplayName] = useState('');
  const [otpChallenge, setOtpChallenge] = useState<OtpRequestResponse | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [otpRequestBusy, setOtpRequestBusy] = useState(false);
  const [otpVerifyBusy, setOtpVerifyBusy] = useState(false);
  const keyHandleCheck = useHandleAvailability(keyHandle, daemonOnline);
  const handleCheck = useHandleAvailability(otpHandle, daemonOnline);

  // Persistent session sub-panels (Switch User & Offline Local Handle fallback)
  const [sessionSubPanel, setSessionSubPanel] = useState<'none' | 'switch' | 'offline'>('none');
  const [regHandle, setRegHandle] = useState('');
  const [regDisplayName, setRegDisplayName] = useState('');
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);

  // Local Agent states
  const [agentHandle, setAgentHandle] = usePersistedDraft('identity:agent-handle', () => {
    const owner = selfIdentity.handle.replace(/^@/, '');
    return `@${owner}/opencode`;
  });
  const [agentRuntime, setAgentRuntime] = useState<AgentRuntime>('opencode');
  const [autoAccept, setAutoAccept] = useState(true);

  // Friend / Agent add states (Email, @handle, or Invite Card / Raw DKG ID)
  const [addMode, setAddMode] = useState<AddFriendMode>('email');
  const [friendEmail, setFriendEmail, clearFriendEmail] = usePersistedDraft(
    'identity:friend-email',
    '',
  );
  const [friendHandle, setFriendHandle] = useState('');
  const [friendName, setFriendName, clearFriendName] = usePersistedDraft(
    'identity:friend-name',
    '',
  );
  const [inviteUri, setInviteUri, clearInviteUri] = usePersistedDraft('identity:card-input', '');
  const [rawIdHandle, setRawIdHandle, clearRawIdHandle] = usePersistedDraft(
    'identity:raw-id-handle',
    '',
  );
  const [rawIdDisplayName, setRawIdDisplayName, clearRawIdDisplayName] = usePersistedDraft(
    'identity:raw-id-display-name',
    '',
  );
  const [manualHandle, setManualHandle] = useState('');
  const [manualName, setManualName] = useState('');
  const [manualKind, setManualKind] = useState<ActorKind>('human');

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // Raw text behind a plain message; shown only while that same message is on screen (#176).
  const [errorDetail, setErrorDetail] = useState<{ shown: string; raw: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyIdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (copyIdTimerRef.current) clearTimeout(copyIdTimerRef.current);
      if (copyRecoveryTimerRef.current) clearTimeout(copyRecoveryTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (recoveryState && recoveryState.actorId !== selfIdentity.actorId) {
      setRecoveryState(null);
      setRecoveryVisible(false);
    }
  }, [recoveryState, selfIdentity.actorId]);

  useEffect(() => {
    if (!daemonOnline) return;
    let cancelled = false;
    daemonApi
      .getRecoveryStatus()
      .then((s) => {
        if (!cancelled) setRecoveryStatus(s);
      })
      .catch(() => {
        if (!cancelled) setRecoveryStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [daemonOnline, selfIdentity.actorId]);

  useEffect(() => {
    if (!isSignedIn || !isPermanentVerified) {
      setKeyPanelOpen(true);
    }
  }, [isSignedIn, isPermanentVerified]);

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

  const handleCopyRecoveryWords = async () => {
    if (!recoveryState?.recoveryPhrase) return;
    await navigator.clipboard?.writeText(recoveryState.recoveryPhrase).catch(() => {});
    setCopiedRecovery(true);
    if (copyRecoveryTimerRef.current) clearTimeout(copyRecoveryTimerRef.current);
    copyRecoveryTimerRef.current = setTimeout(() => setCopiedRecovery(false), 1800);
  };

  /** Only the phrase returned by this session's registration can be shown (#19). */
  const canShowRecoveryKey = Boolean(recoveryState && recoveryState.actorId === selfIdentity.actorId);
  const handleToggleRecoveryKey = () => {
    if (!canShowRecoveryKey) return;
    setRecoveryVisible((v) => !v);
  };

  const handleCreateKeyAccount = async () => {
    if (keyBusy) return;
    setErrorMsg(null);
    setAccountNotice(null);
    if (!daemonOnline) {
      setErrorMsg('Local daemon is offline — start the daemon to create a permanent account.');
      return;
    }
    const raw = keyHandle.trim();
    if (!raw) {
      setErrorMsg('Choose a @handle for your permanent account.');
      return;
    }
    const normalized = normalizeHandle(raw, 'human');
    const check = validateHandle(normalized, 'human');
    if (!check.valid) {
      setErrorMsg(check.reason ?? 'Invalid @handle');
      return;
    }
    setKeyBusy(true);
    try {
      const res = await daemonApi.registerKeyAccount({
        handle: normalized,
        ...(keyDisplayName.trim() ? { displayName: keyDisplayName.trim() } : {}),
      });
      await onAuthSessionChanged(res.session, res.self);
      onOtpVerified(res.self);
      clearSelfDraft();
      setRecoveryState({
        actorId: res.self.actorId,
        recoveryPhrase: res.recoveryPhrase,
        publicKey: res.publicKey,
      });
      // #219: the mandatory backup step (show once, re-enter words) runs in RecoveryBackupGate.
      if (res.backupChallenge?.indices?.length) {
        window.dispatchEvent(
          new CustomEvent<RecoveryBackupEventDetail>(RECOVERY_BACKUP_EVENT, {
            detail: { actorId: res.self.actorId, recoveryPhrase: res.recoveryPhrase, indices: res.backupChallenge.indices },
          }),
        );
      } else {
        setRecoveryVisible(true);
      }
      setKeyHandle('');
      setKeyDisplayName('');
      setKeyPanelOpen(false);
      setOtpPanelOpen(false);
      setAccountNotice(
        `Permanent account created: ${res.self.handle} (${res.self.actorId}). Back up your 12-word recovery key!`,
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setErrorMsg(err.message || 'That @handle is already taken. Choose a different @handle.');
      } else {
        // The screen gets the plain text; the raw message stays under Details.
        const raw = err instanceof Error ? err.message : String(err);
        const shown = friendlyAccountError(raw, err instanceof ApiError ? err.code : undefined);
        setErrorDetail({ shown, raw });
        setErrorMsg(shown);
      }
    } finally {
      setKeyBusy(false);
    }
  };

  const handleRestoreKeyAccount = async () => {
    if (keyBusy) return;
    setErrorMsg(null);
    setAccountNotice(null);
    if (!daemonOnline) {
      setErrorMsg('Local daemon is offline — start the daemon to restore your permanent account.');
      return;
    }
    const words = restorePhrase
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (words.length !== 12) {
      setErrorMsg('Enter all 12 words of your recovery phrase separated by spaces.');
      return;
    }
    const normalizedPhrase = words.join(' ');
    setKeyBusy(true);
    try {
      const res = await daemonApi.loginWithRecoveryPhrase({ recoveryPhrase: normalizedPhrase });
      await onAuthSessionChanged(res.session, res.self);
      onOtpVerified(res.self);
      clearSelfDraft();
      setRecoveryState({
        actorId: res.self.actorId,
        recoveryPhrase: normalizedPhrase,
        publicKey: res.publicKey,
      });
      setRecoveryVisible(false);
      setRestorePhrase('');
      setKeyPanelOpen(false);
      setOtpPanelOpen(false);
      setAccountNotice(`Restored permanent account: ${res.self.handle} (${res.self.actorId}).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to restore account with recovery phrase');
    } finally {
      setKeyBusy(false);
    }
  };

  const handleRequestOtp = async () => {
    setErrorMsg(null);
    setAccountNotice(null);
    if (!daemonOnline) {
      setErrorMsg('Local daemon is offline — start the daemon to sign in with a 6-digit email code.');
      return;
    }
    const emailTrimmed = otpEmail.trim();
    if (!emailTrimmed || !emailTrimmed.includes('@')) {
      setErrorMsg('Enter a valid email address.');
      return;
    }
    let normalizedHandle: string | undefined;
    if (otpHandle.trim()) {
      normalizedHandle = normalizeHandle(otpHandle, 'human');
      const check = validateHandle(normalizedHandle, 'human');
      if (!check.valid) {
        setErrorMsg(check.reason ?? 'Invalid @handle');
        return;
      }
    }
    setOtpRequestBusy(true);
    try {
      const res = await daemonApi.requestAuthOtp({
        email: emailTrimmed,
        ...(normalizedHandle ? { desiredHandle: normalizedHandle } : {}),
        ...(otpDisplayName.trim() ? { displayName: otpDisplayName.trim() } : {}),
      });
      setOtpChallenge(res);
      // Auto-populate devCode ONLY when daemon returns devCode in local test mode
      setOtpCode(res.devCode ?? '');
      if (res.mode === 'login') {
        setAccountNotice(
          `Welcome back! Sending a 6-digit code to restore your permanent handle (${res.existingHandle ?? res.email}).`,
        );
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setErrorMsg(err.message || 'That @handle is already taken. Choose a different @handle.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to send 6-digit email code');
      }
    } finally {
      setOtpRequestBusy(false);
    }
  };

  const handleVerifyOtp = async () => {
    if (!daemonOnline || !otpChallenge || otpVerifyBusy) return;
    setErrorMsg(null);
    const cleaned = otpCode.replace(/\s+/g, '').trim();
    if (cleaned.length !== 6) {
      setErrorMsg('Enter the 6-digit verification code sent to your email.');
      return;
    }
    const normalizedHandle = otpHandle.trim()
      ? normalizeHandle(otpHandle, 'human')
      : undefined;
    setOtpVerifyBusy(true);
    try {
      const res = await daemonApi.verifyAuthOtp({
        challengeId: otpChallenge.challengeId,
        email: otpChallenge.email,
        code: cleaned,
        ...(normalizedHandle ? { desiredHandle: normalizedHandle } : {}),
        ...(otpDisplayName.trim() ? { displayName: otpDisplayName.trim() } : {}),
      });
      if (res.verified && res.self) {
        await onAuthSessionChanged(res.session, res.self);
        onOtpVerified(res.self);
        clearSelfDraft();
        setOtpChallenge(null);
        setOtpCode('');
        setOtpEmail('');
        setOtpHandle('');
        setOtpDisplayName('');
        setOtpPanelOpen(false);
        setAccountNotice(
          `${res.isNewAccount ? 'Permanent handle registered' : 'Signed in'}: ${res.self.handle} (${res.self.actorId})`,
        );
      } else {
        setErrorMsg('Verification failed — invalid or expired 6-digit code.');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setErrorMsg(err.message || 'That @handle is already taken.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'OTP verification failed');
      }
    } finally {
      setOtpVerifyBusy(false);
    }
  };

  const handleLogout = async () => {
    if (!daemonOnline || accountBusy) return;
    setErrorMsg(null);
    setAccountNotice(null);
    setAccountBusy(true);
    try {
      const res = await daemonApi.logoutAccount();
      await onAuthSessionChanged(res.session);
      setSessionSubPanel('none');
      setRecoveryVisible(false);
      setRecoveryState(null);
      setKeyPanelOpen(true);
      setOtpPanelOpen(false);
      setAccountNotice('Logged off. Your saved accounts stay stored locally until you sign back in.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to log off');
    } finally {
      setAccountBusy(false);
    }
  };

  const handleSwitchUser = async (userIdOrHandle: string) => {
    if (!daemonOnline || accountBusy) return;
    setErrorMsg(null);
    setAccountNotice(null);
    setAccountBusy(true);
    try {
      const res = await daemonApi.switchUserAccount(userIdOrHandle);
      await onAuthSessionChanged(res.session, res.self);
      clearSelfDraft();
      setSessionSubPanel('none');
      setRecoveryVisible(false);
      setRecoveryState(null);
      const switchedVerified = Boolean(
        res.self.emailVerified ||
          res.session.activeUser?.authMethod === 'ed25519' ||
          res.session.activeUser?.publicKey,
      );
      setKeyPanelOpen(!switchedVerified);
      setOtpPanelOpen(false);
      setAccountNotice(`Switched active user to ${res.self.handle} (${res.self.actorId}).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to switch user');
    } finally {
      setAccountBusy(false);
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
      setAccountNotice(`Updated local identity to ${normalized}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update local identity');
    } finally {
      setSaving(false);
    }
  };

  const handleRegisterLocalAccount = async () => {
    if (!daemonOnline || accountBusy) return;
    setErrorMsg(null);
    setAccountNotice(null);
    const normalized = normalizeHandle(regHandle, 'human');
    const check = validateHandle(normalized, 'human');
    if (!check.valid) {
      setErrorMsg(check.reason ?? 'Invalid @handle');
      return;
    }
    const displayName = regDisplayName.trim() || normalized.replace(/^@/, '');
    setAccountBusy(true);
    try {
      const res = await daemonApi.registerAccount({
        handle: normalized,
        displayName,
      });
      await onAuthSessionChanged(res.session, res.self);
      clearSelfDraft();
      setRegHandle('');
      setRegDisplayName('');
      setSessionSubPanel('none');
      setAccountNotice(`Created local offline handle ${res.self.handle}.`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setErrorMsg(err.message || 'That @handle is already taken locally.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to create local account');
      }
    } finally {
      setAccountBusy(false);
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
      await onImportInviteCard(
        inviteUri.trim(),
        rawIdParsed.valid
          ? {
              handle: rawIdHandle.trim() || undefined,
              displayName: rawIdDisplayName.trim() || undefined,
            }
          : undefined,
      );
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

  const savedAccounts = authSession?.savedAccounts ?? [];
  const activeRecovery =
    recoveryState && recoveryState.actorId === selfIdentity.actorId ? recoveryState : null;
  const displayPublicKey = activePublicKey || activeRecovery?.publicKey;
  const recoveryWords = activeRecovery?.recoveryPhrase
    ? activeRecovery.recoveryPhrase.trim().split(/\s+/).filter(Boolean)
    : [];

  const renderHandleStatusPill = (rawValue: string, checkState: HandleCheckState) => {
    if (rawValue.trim().length === 0) return null;
    return (
      <p
        className={cn(
          'font-mono-axiom text-[10px]',
          checkState.checking
            ? 'text-slate-400'
            : checkState.result?.valid && checkState.result?.available
              ? 'text-emerald-300'
              : 'text-rose-300',
        )}
      >
        {checkState.checking
          ? `Checking ${checkState.handle}…`
          : checkState.result?.valid && checkState.result?.available
            ? `${checkState.result.normalizedHandle} is available`
            : checkState.result?.reason ??
              `${checkState.handle} is already taken — choose another @handle`}
      </p>
    );
  };

  return (
    <motion.div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="identity-drawer-title"
      tabIndex={-1}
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
            PERMANENT DKG IDENTITY
          </p>
          <h2 id="identity-drawer-title" className="text-sm font-bold text-white">Identity, Recovery Key &amp; Friends</h2>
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
            <p>{errorMsg}</p>
            {errorDetail && errorDetail.shown === errorMsg && errorDetail.raw !== errorMsg && (
              <details className="mt-1 text-[10px] text-[var(--text-muted)]">
                <summary className="cursor-pointer">Details</summary>
                <span className="break-all font-mono-axiom">{errorDetail.raw}</span>
              </details>
            )}
          </div>
        )}

        {accountNotice && (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-400/40 bg-emerald-500/15 px-3 py-2 text-xs text-emerald-200">
            <BadgeCheck size={14} className="shrink-0" />
            <span>{accountNotice}</span>
          </div>
        )}

        {/* Active Session + Permanent DKG Actor ID */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: '#17181f',
            border: `1px solid ${
              !isSignedIn
                ? 'rgba(251, 191, 36, 0.45)'
                : isPermanentVerified
                  ? 'rgba(52, 211, 153, 0.35)'
                  : 'rgba(255, 255, 255, 0.08)'
            }`,
          }}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                {!isSignedIn ? (
                  <span className="font-mono-axiom rounded-full border border-amber-400/40 bg-amber-500/15 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-amber-200">
                    Signed Out
                  </span>
                ) : (
                  <>
                    <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
                    <span className="truncate text-xs font-bold text-white">
                      {selfIdentity.displayName}
                    </span>
                    <span className="font-mono-axiom truncate text-[11px] text-slate-300">
                      {selfIdentity.handle}
                    </span>
                  </>
                )}
                {isSignedIn && isPermanentVerified && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/35 bg-emerald-500/15 px-2 py-0.5 text-[9px] font-bold text-emerald-300">
                    <BadgeCheck size={10} />
                    <span>{isEd25519 ? 'Permanent Key Verified' : 'Permanent Verified'}</span>
                  </span>
                )}
              </div>
              <p className="mt-1 text-[10px] text-slate-400">
                {!isSignedIn
                  ? 'Create an instant permanent handle or restore with your 12-word recovery key.'
                  : isEd25519
                    ? selfIdentity.email
                      ? `${selfIdentity.email} · Ed25519 permanent key`
                      : 'Ed25519 permanent key · Stays signed in across restarts'
                    : selfIdentity.email
                      ? `${selfIdentity.email} · Stays signed in across restarts`
                      : 'Local session · Stays signed in across restarts'}
              </p>
            </div>

            {isSignedIn && (
              <button
                type="button"
                disabled={!daemonOnline || accountBusy}
                onClick={() => void handleLogout()}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl bg-rose-500/15 px-2.5 py-1 text-[10px] font-bold text-rose-200 transition hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <LogOut size={11} />
                <span>Log Off</span>
              </button>
            )}
          </div>

          {/* Permanent DKG ID + Key Fingerprint + 1-click Copy ID & Invite Card */}
          {isSignedIn && (
            <div className="mt-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2 rounded-xl bg-[#111216] px-2.5 py-1.5">
                <div className="min-w-0">
                  <p className="text-[9px] font-semibold uppercase tracking-wider text-slate-500">
                    Permanent DKG Actor ID
                  </p>
                  <p className="font-mono-axiom truncate text-[11px] text-slate-100">
                    {selfIdentity.actorId}
                  </p>
                  {displayPublicKey && (
                    <p className="font-mono-axiom mt-0.5 truncate text-[10px] text-emerald-300/85">
                      Ed25519 Key: {displayPublicKey.slice(0, 16)}…
                    </p>
                  )}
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

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopyInvite()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-white/[0.06] px-2.5 py-1 text-[10px] font-semibold text-slate-200 hover:bg-white/[0.12] hover:text-white"
                >
                  {copiedCard ? (
                    <Check size={11} className="text-emerald-400" />
                  ) : (
                    <Copy size={11} />
                  )}
                  <span>{copiedCard ? 'Copied Invite Card!' : 'Copy Card'}</span>
                </button>

                {canShowRecoveryKey && (
                  <button
                    type="button"
                    onClick={handleToggleRecoveryKey}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1 rounded-xl border px-2.5 py-1 text-[10px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-45',
                      recoveryVisible
                        ? 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                        : 'border-emerald-400/35 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20',
                    )}
                  >
                    {recoveryVisible ? (
                      <EyeOff size={10} />
                    ) : (
                      <Eye size={10} />
                    )}
                    <span>{recoveryVisible ? 'Hide Recovery Key' : 'Show Recovery Key'}</span>
                  </button>
                )}

                {savedAccounts.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setSessionSubPanel((p) => (p === 'switch' ? 'none' : 'switch'))
                    }
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1 rounded-xl border px-2.5 py-1 text-[10px] font-semibold transition',
                      sessionSubPanel === 'switch'
                        ? 'border-white bg-white text-slate-950'
                        : 'border-white/[0.1] bg-[#111216] text-slate-200 hover:text-white',
                    )}
                  >
                    <ArrowLeftRight size={10} />
                    <span>Switch User ({savedAccounts.length})</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() =>
                    setSessionSubPanel((p) => (p === 'offline' ? 'none' : 'offline'))
                  }
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1 rounded-xl border px-2.5 py-1 text-[10px] font-semibold transition',
                    sessionSubPanel === 'offline'
                      ? 'border-white bg-white text-slate-950'
                      : 'border-white/[0.1] bg-[#111216] text-slate-300 hover:text-white',
                  )}
                >
                  <User size={10} />
                  <span>Offline / Local Handle</span>
                </button>
              </div>

              {/* #19: no reveal after account creation; say so, and whether an old copy exists. */}
              {(isEd25519 || Boolean(displayPublicKey)) && !canShowRecoveryKey && (
                <div
                  className="flex items-start gap-1.5 rounded-lg bg-white/[0.04] px-2 py-1.5 text-[10px] leading-snug text-slate-300"
                  data-testid="recovery-phrase-notice"
                >
                  <KeyRound size={12} className="mt-0.5 shrink-0 text-slate-400" />
                  <span>
                    {recoveryStatus?.message ??
                      'DKG Sidekick shows the recovery phrase only once, when the account is created, and does not store it.'}
                  </span>
                </div>
              )}

              {/* 12-Word Recovery Key Reveal Box */}
              {recoveryVisible && recoveryWords.length > 0 && (
                <div className="space-y-2 rounded-xl border border-amber-400/40 bg-[#111216] p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <KeyRound size={12} className="text-amber-300" />
                      <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-amber-200">
                        12-Word Recovery Key
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleCopyRecoveryWords()}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-amber-400 px-2 py-1 text-[10px] font-bold text-slate-950 transition hover:bg-amber-300"
                      >
                        {copiedRecovery ? <Check size={10} /> : <Copy size={10} />}
                        <span>{copiedRecovery ? 'Copied 12 Words!' : 'Copy 12 Words'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setRecoveryVisible(false)}
                        className="cursor-pointer rounded-lg px-2 py-1 text-[10px] font-semibold text-slate-400 hover:text-white"
                      >
                        Hide
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-1.5">
                    {recoveryWords.map((word, index) => (
                      <div
                        key={`${index}-${word}`}
                        className="font-mono-axiom flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#17181f] px-2 py-1 text-[11px] text-white"
                      >
                        <span className="text-[9px] text-slate-500">{index + 1}.</span>
                        <span className="truncate font-semibold">{word}</span>
                      </div>
                    ))}
                  </div>

                  <div className="flex items-start gap-1.5 rounded-lg bg-amber-500/10 px-2 py-1.5 text-[10px] leading-snug text-amber-200/90">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-300" />
                    <span>
                      Save these 12 words offline. They are the only way to restore your permanent{' '}
                      <span className="font-mono-axiom text-white">{selfIdentity.handle}</span>{' '}
                      identity on another device.
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {!isSignedIn && savedAccounts.length > 0 && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSessionSubPanel((p) => (p === 'switch' ? 'none' : 'switch'))}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-xl border px-2.5 py-1 text-[10px] font-semibold transition',
                  sessionSubPanel === 'switch'
                    ? 'border-white bg-white text-slate-950'
                    : 'border-white/[0.1] bg-[#111216] text-slate-200 hover:text-white',
                )}
              >
                <ArrowLeftRight size={11} />
                <span>Switch User ({savedAccounts.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setSessionSubPanel((p) => (p === 'offline' ? 'none' : 'offline'))}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-xl border px-2.5 py-1 text-[10px] font-semibold transition',
                  sessionSubPanel === 'offline'
                    ? 'border-white bg-white text-slate-950'
                    : 'border-white/[0.1] bg-[#111216] text-slate-300 hover:text-white',
                )}
              >
                <UserPlus size={11} />
                <span>Offline Local Handle</span>
              </button>
            </div>
          )}

          {/* Switch User list */}
          {sessionSubPanel === 'switch' && savedAccounts.length > 0 && (
            <div className="mt-2.5 space-y-1.5 rounded-xl border border-white/[0.08] bg-[#111216] p-2.5">
              <p className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Switch User · Saved Accounts
              </p>
              {savedAccounts.map((acc) => {
                const isCurrent =
                  authSession?.authenticated && authSession.activeUser?.userId === acc.userId;
                const accIsKey = acc.authMethod === 'ed25519' || Boolean(acc.publicKey);
                return (
                  <div
                    key={acc.userId}
                    className="flex items-center justify-between gap-2 rounded-lg bg-[#17181f] px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <p className="flex items-center gap-1 truncate text-[11px] font-semibold text-white">
                        <span className="truncate">{acc.displayName}</span>
                        <span className="font-mono-axiom text-[10px] text-slate-400">
                          {acc.handle}
                        </span>
                        {(acc.emailVerified || accIsKey) && (
                          <BadgeCheck size={11} className="shrink-0 text-emerald-400" />
                        )}
                      </p>
                      <p className="font-mono-axiom truncate text-[9px] text-slate-400">
                        {acc.email ?? (accIsKey ? 'Ed25519 Permanent Key' : 'Offline local handle')}{' '}
                        · {acc.actorId}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={isCurrent || accountBusy}
                      onClick={() => void handleSwitchUser(acc.userId)}
                      className="shrink-0 cursor-pointer rounded-lg bg-white px-2.5 py-1 text-[10px] font-bold text-slate-950 hover:bg-slate-100 disabled:cursor-not-allowed disabled:bg-white/15 disabled:text-slate-300"
                    >
                      {isCurrent ? 'Active' : 'Switch'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Offline Local Handle Fallback */}
          {sessionSubPanel === 'offline' && (
            <div className="mt-2.5 space-y-2.5 rounded-xl border border-white/[0.08] bg-[#111216] p-2.5">
              <div>
                <p className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  Offline Local Handle
                </p>
                <p className="mt-0.5 text-[10px] text-slate-400">
                  Update your local @handle without internet, or create a local offline profile.
                </p>
                <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    value={selfHandle}
                    onChange={(e) => setSelfHandle(e.target.value)}
                    placeholder="@owner"
                    className="font-mono-axiom rounded-xl bg-[#17181f] px-2.5 py-1.5 text-xs text-white focus:outline-none"
                    style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                  />
                  <input
                    type="text"
                    value={selfName}
                    onChange={(e) => setSelfName(e.target.value)}
                    placeholder="Display name"
                    className="rounded-xl bg-[#17181f] px-2.5 py-1.5 text-xs text-white focus:outline-none"
                    style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                  />
                </div>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveSelf()}
                  className="mt-1.5 flex w-full cursor-pointer items-center justify-center rounded-xl bg-white/[0.1] py-1.5 text-[11px] font-bold text-white transition hover:bg-white/[0.16] disabled:opacity-45"
                >
                  Save Local Handle
                </button>
              </div>

              <div className="border-t border-white/[0.08] pt-2">
                <p className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  Create Local Offline Account
                </p>
                <div className="mt-1.5 grid grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    value={regHandle}
                    onChange={(e) => setRegHandle(e.target.value)}
                    placeholder="@local_handle"
                    className="font-mono-axiom rounded-xl bg-[#17181f] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                    style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                  />
                  <input
                    type="text"
                    value={regDisplayName}
                    onChange={(e) => setRegDisplayName(e.target.value)}
                    placeholder="Display Name"
                    className="rounded-xl bg-[#17181f] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                    style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                  />
                </div>
                <button
                  type="button"
                  disabled={!daemonOnline || !regHandle.trim() || accountBusy}
                  onClick={() => void handleRegisterLocalAccount()}
                  className="mt-1.5 flex w-full cursor-pointer items-center justify-center rounded-xl bg-white py-1.5 text-[11px] font-bold text-slate-950 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {accountBusy ? 'Creating…' : 'Create Local Account'}
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Primary Zero-Limit Auth Card: Ed25519 Permanent Account + 12-Word Recovery Key */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: '#17181f',
            border: `1px solid ${
              isPermanentVerified ? 'rgba(52, 211, 153, 0.3)' : `${modeTheme.accentHex}55`
            }`,
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Sparkles
                size={14}
                className={isPermanentVerified ? 'text-emerald-400' : undefined}
                style={!isPermanentVerified ? { color: modeTheme.accentHex } : undefined}
              />
              <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-white">
                Permanent OpenDKG Account (Zero Limits · Instant)
              </span>
            </div>
            {isPermanentVerified && (
              <button
                type="button"
                onClick={() => setKeyPanelOpen((o) => !o)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold text-slate-300 hover:text-white"
              >
                <span>{keyPanelOpen ? 'Hide' : 'Create / Restore'}</span>
                {keyPanelOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              </button>
            )}
          </div>

          {(keyPanelOpen || !isPermanentVerified) && (
            <div className="mt-2 space-y-2.5">
              <p className="text-[10px] leading-relaxed text-slate-400">
                No email or rate limits required. Generates a local Ed25519 keypair +{' '}
                <span className="font-mono-axiom text-slate-200">12-word recovery key</span> to
                claim your permanent <span className="font-mono-axiom text-slate-200">@handle</span>{' '}
                &amp; <span className="font-mono-axiom text-slate-200">dkgm_u_...</span> ID
                instantly.
              </p>

              {/* 2-Tab Switcher: Create Handle | Restore (12 Words) */}
              <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.08] bg-[#111216] p-1">
                <button
                  type="button"
                  onClick={() => {
                    setKeyTab('create');
                    setErrorMsg(null);
                  }}
                  className={cn(
                    'cursor-pointer rounded-lg py-1 text-[10px] font-bold transition',
                    keyTab === 'create'
                      ? 'bg-white text-slate-950'
                      : 'text-slate-400 hover:text-white',
                  )}
                >
                  Create Handle
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setKeyTab('restore');
                    setErrorMsg(null);
                  }}
                  className={cn(
                    'cursor-pointer rounded-lg py-1 text-[10px] font-bold transition',
                    keyTab === 'restore'
                      ? 'bg-white text-slate-950'
                      : 'text-slate-400 hover:text-white',
                  )}
                >
                  Restore (12 Words)
                </button>
              </div>

              {keyTab === 'create' && (
                <div className="space-y-1.5">
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      type="text"
                      value={keyHandle}
                      onChange={(e) => {
                        setKeyHandle(e.target.value);
                        setErrorMsg(null);
                      }}
                      placeholder="@handle (e.g. @alice)"
                      className="font-mono-axiom rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                    <input
                      type="text"
                      value={keyDisplayName}
                      onChange={(e) => setKeyDisplayName(e.target.value)}
                      placeholder="Display Name (optional)"
                      className="rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                      style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                    />
                  </div>

                  {renderHandleStatusPill(keyHandle, keyHandleCheck)}

                  <button
                    type="button"
                    disabled={keyBusy || !keyHandle.trim() || !daemonOnline}
                    onClick={() => void handleCreateKeyAccount()}
                    className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl py-1.5 text-[11px] font-bold text-slate-950 transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-45"
                    style={{
                      background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
                    }}
                  >
                    {keyBusy ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <KeyRound size={12} />
                    )}
                    <span>{keyBusy ? 'Creating Account…' : 'Create Permanent Account'}</span>
                  </button>
                </div>
              )}

              {keyTab === 'restore' && (
                <div className="space-y-1.5">
                  <textarea
                    rows={3}
                    value={restorePhrase}
                    onChange={(e) => {
                      setRestorePhrase(e.target.value);
                      setErrorMsg(null);
                    }}
                    placeholder="Enter your 12-word recovery phrase..."
                    className="font-mono-axiom w-full resize-none rounded-xl bg-[#111216] px-2.5 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                    style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                  />
                  <button
                    type="button"
                    disabled={keyBusy || !restorePhrase.trim() || !daemonOnline}
                    onClick={() => void handleRestoreKeyAccount()}
                    className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-emerald-400 py-1.5 text-[11px] font-bold text-slate-950 transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {keyBusy ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <KeyRound size={12} />
                    )}
                    <span>{keyBusy ? 'Restoring Account…' : 'Restore Permanent Account'}</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Optional Secondary Backup: 6-Digit Email Code */}
        <section
          className="rounded-2xl p-3"
          style={{
            background: '#17181f',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <ShieldCheck size={14} className="text-slate-400" />
              <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider text-slate-300">
                6-Digit Email Code (Optional Backup)
              </span>
            </div>
            <button
              type="button"
              onClick={() => setOtpPanelOpen((o) => !o)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-slate-200 hover:bg-white/[0.12] hover:text-white"
            >
              <span>{otpPanelOpen ? 'Hide' : 'Show 6-Digit Email Code (Optional Backup)'}</span>
              {otpPanelOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            </button>
          </div>

          {otpPanelOpen && (
            <div className="mt-2 space-y-2">
              <p className="text-[10px] leading-relaxed text-slate-400">
                Optional email sign-in via{' '}
                <span className="font-mono-axiom text-slate-200">auth.opendkg.org</span>. Binds a
                permanent <span className="font-mono-axiom text-slate-200">@handle</span> &amp;{' '}
                <span className="font-mono-axiom text-slate-200">dkgm_u_...</span> ID to your email.
              </p>

              {/* Step 1: Email + optional @handle & Display Name */}
              <div className="space-y-1.5">
                <input
                  type="email"
                  value={otpEmail}
                  onChange={(e) => {
                    setOtpEmail(e.target.value);
                    setErrorMsg(null);
                  }}
                  placeholder="you@domain.com (any email provider)"
                  className="w-full rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                  style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                />

                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    value={otpHandle}
                    onChange={(e) => {
                      setOtpHandle(e.target.value);
                      setErrorMsg(null);
                    }}
                    placeholder="@handle (optional for new)"
                    className="font-mono-axiom rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                    style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                  />
                  <input
                    type="text"
                    value={otpDisplayName}
                    onChange={(e) => setOtpDisplayName(e.target.value)}
                    placeholder="Display Name (optional)"
                    className="rounded-xl bg-[#111216] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                    style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
                  />
                </div>

                {/* Live @handle check hint */}
                {renderHandleStatusPill(otpHandle, handleCheck)}

                <button
                  type="button"
                  disabled={otpRequestBusy || otpVerifyBusy || !otpEmail.trim() || !daemonOnline}
                  onClick={() => void handleRequestOtp()}
                  className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-white/[0.12] py-1.5 text-[11px] font-bold text-white transition hover:bg-white/[0.18] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {otpRequestBusy ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Mail size={12} />
                  )}
                  <span>{otpRequestBusy ? 'Sending 6-Digit Code…' : 'Send 6-Digit Code'}</span>
                </button>
              </div>

              {/* Step 2: Enter 6-digit code */}
              {otpChallenge && (
                <div className="space-y-2 rounded-xl border border-white/[0.1] bg-[#111216] p-2.5">
                  <div>
                    {otpChallenge.mode === 'login' ? (
                      <p className="text-[11px] font-semibold text-emerald-300">
                        Welcome back! Sending a 6-digit code to restore your permanent handle (
                        {otpChallenge.existingHandle ?? otpChallenge.email}).
                      </p>
                    ) : (
                      <p className="text-[11px] font-semibold text-white">
                        6-digit code sent to {otpChallenge.email}
                      </p>
                    )}
                    <p className="mt-0.5 text-[10px] text-slate-400">{otpChallenge.message}</p>
                    {otpChallenge.delivery === 'local_dev' && otpChallenge.devCode && (
                      <p className="font-mono-axiom mt-1 inline-block rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] text-amber-200">
                        Local test mode · devCode prefilled
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                      placeholder="6-digit code"
                      className="font-mono-axiom flex-1 rounded-xl bg-[#17181f] px-3 py-1.5 text-center text-sm font-bold tracking-[0.35em] text-white placeholder:text-xs placeholder:font-normal placeholder:tracking-normal placeholder:text-slate-500 focus:outline-none"
                      style={{ border: `1px solid ${modeTheme.accentHex}66` }}
                    />
                    <button
                      type="button"
                      disabled={otpVerifyBusy || otpCode.length !== 6 || !daemonOnline}
                      onClick={() => void handleVerifyOtp()}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-xl bg-emerald-400 px-3 py-1.5 text-[11px] font-bold text-slate-950 transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {otpVerifyBusy ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <KeyRound size={12} />
                      )}
                      <span>{otpVerifyBusy ? 'Verifying…' : 'Verify & Sign In'}</span>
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

        {/* Add Friend / Agent by Email, @handle, or Invite Card / Raw DKG ID */}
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
          <div className="mt-2 grid grid-cols-3 gap-1 rounded-xl border border-white/[0.08] bg-[#111216] p-1">
            {(
              [
                { id: 'email', label: 'Local Placeholder' },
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
              <p className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-2.5 py-1.5 text-[10px] leading-relaxed text-amber-200">
                Local placeholder only — no invite email is sent and no remote DKG ID is looked up.
                Ask your friend for their Invite Card or DKG ID for encrypted messaging.
              </p>
              <input
                type="email"
                value={friendEmail}
                onChange={(e) => setFriendEmail(e.target.value)}
                placeholder="friend@example.com (label only)"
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
                <span>Add Local Placeholder</span>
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
                <div
                  className={`mt-1 text-[10px] ${
                    decodedPreview.ok ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {decodedPreview.ok ? (
                    `Valid ${decodedPreview.payload.kind}: ${decodedPreview.payload.handle} (${decodedPreview.payload.displayName})`
                  ) : (
                    <>
                      <p>{friendlyInviteCardError(decodedPreview.error)}</p>
                      <details className="mt-0.5 text-[9px] text-[var(--text-muted)]">
                        <summary className="cursor-pointer">Details</summary>
                        <span className="break-all font-mono-axiom">{decodedPreview.error}</span>
                      </details>
                    </>
                  )}
                </div>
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
                  c.blocked
                    ? 'border border-rose-400/25 bg-rose-500/[0.06] opacity-80'
                    : 'bg-[#111216]',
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
                      {c.kind === 'human' && !c.swmPublicKey && !c.dkgPeerId && (
                        <span
                          title="Local placeholder contact — import their Invite Card for encrypted messaging"
                          className="font-mono-axiom shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-amber-300"
                        >
                          Placeholder
                        </span>
                      )}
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
                  {confirmRemoveId === c.actorId ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmRemoveId(null);
                          void onDeleteContact(c.actorId);
                        }}
                        className="cursor-pointer rounded-lg bg-rose-500 px-2 py-0.5 text-[10px] font-bold text-slate-950 hover:bg-rose-400"
                      >
                        Remove
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveId(null)}
                        className="cursor-pointer rounded-lg bg-white/10 px-2 py-0.5 text-[10px] font-semibold text-slate-200 hover:bg-white/20"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      title="Remove contact"
                      aria-label={`Remove contact ${c.handle}`}
                      onClick={() => setConfirmRemoveId(c.actorId)}
                      className="cursor-pointer rounded-lg p-1 text-slate-400 hover:text-rose-400"
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </motion.div>
  );
}
