// SPDX-License-Identifier: GPL-3.0-or-later
import { COMPOSER_TEXT_DRAFT, usePersistedDraft } from '../../lib/drafts';
import type { ComposerNotice } from '../../lib/saveMessages';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  Copy,
  Eye,
  Globe,
  Lock,
  Mic,
  MicOff,
  Paperclip,
  Play,
  Plus,
  ShieldCheck,
  Sparkles,
  User,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  evaluateMicroTool,
  isComposerSendBlocked,
  type ActorIdentity,
  type MicroToolResult,
  type RecipientRef,
  type StagedAttachment,
  type TeamGroup,
  type UiCustomization,
  type Visibility,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { resolveModeTheme, SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';
import { AiAssistBar } from './AiAssistBar';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike extends Event {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionInstanceLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: Event & { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstanceLike;

/** Outlives the composer, so reopening the panel does not insert the same text again. */
let consumedInjectionNonce: number | null = null;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

interface MagicInputProps {
  activeMode: WorkspaceMode;
  daemonOnline?: boolean;
  selfIdentity: ActorIdentity;
  localAgents: ActorIdentity[];
  contacts: ActorIdentity[];
  teams?: TeamGroup[];
  selectedRecipient: RecipientRef;
  selectedRecipients?: RecipientRef[];
  visibility: Visibility;
  submitting: boolean;
  customization: UiCustomization;
  attachedFiles: StagedAttachment[];
  dropShelfOpen: boolean;
  injectedText?: { nonce: number; text: string } | null;
  onToggleDropShelf: () => void;
  onDetachFile: (id: string) => void;
  onToggleVoiceTts: () => void;
  onVoiceActiveChange: (active: boolean) => void;
  onExecuteMicroCommand: (result: MicroToolResult) => Promise<void> | void;
  onChangeRecipient: (r: RecipientRef) => void;
  onChangeRecipients?: (r: RecipientRef[]) => void;
  onChangeVisibility: (v: Visibility) => void;
  onPopoverOpenChange?: (open: boolean) => void;
  onTypingChange: (isTyping: boolean) => void;
  onSubmit: (text: string) => Promise<void>;
  /** When set, plain sends are blocked and this text is shown as the reason (#142). */
  sendBlockedHint?: string;
  /** The state of a save that is running, waiting or just confirmed. */
  saveNotice?: ComposerNotice | null;
  /** Files waiting in the Drop Shelf that are not attached yet (#145). */
  unattachedFileCount?: number;
  onShowDropShelf?: () => void;
}

const VISIBILITY_OPTIONS: Array<{
  value: Visibility;
  label: string;
  hint: string;
  icon: typeof Lock;
}> = [
  { value: 'private', label: 'Private', hint: 'Only on this device', icon: Lock },
  { value: 'team_swm', label: 'Team Sync', hint: 'Encrypted team sync', icon: Globe },
  { value: 'verifiable_vm', label: 'On-Chain Proof', hint: 'Synced + on-chain proof', icon: ShieldCheck },
];

interface PortalMenuCoords {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
  opensUpward: boolean;
}

export function MagicInput({
  activeMode,
  daemonOnline = false,
  selfIdentity,
  localAgents,
  contacts,
  teams = [],
  selectedRecipient,
  selectedRecipients,
  visibility,
  submitting,
  customization,
  attachedFiles,
  dropShelfOpen,
  injectedText,
  onToggleDropShelf,
  onDetachFile,
  onToggleVoiceTts,
  onVoiceActiveChange,
  onExecuteMicroCommand,
  onChangeRecipient,
  onChangeRecipients,
  onChangeVisibility,
  onPopoverOpenChange,
  onTypingChange,
  onSubmit,
  sendBlockedHint,
  saveNotice,
  unattachedFileCount = 0,
  onShowDropShelf,
}: MagicInputProps) {
  const [text, setText] = usePersistedDraft(COMPOSER_TEXT_DRAFT, '');
  const [sendHeldForFiles, setSendHeldForFiles] = useState(false);
  const [focused, setFocused] = useState(false);
  const [recipientMenuOpen, setRecipientMenuOpen] = useState(false);
  const [visibilityMenuOpen, setVisibilityMenuOpen] = useState(false);
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [copiedMicro, setCopiedMicro] = useState(false);
  const [recipientSearch, setRecipientSearch] = useState('');
  const [customAgentHandle, setCustomAgentHandle] = useState('');

  const recipientBtnRef = useRef<HTMLButtonElement | null>(null);
  const recipientMenuRef = useRef<HTMLDivElement | null>(null);
  const visibilityBtnRef = useRef<HTMLButtonElement | null>(null);
  const visibilityMenuRef = useRef<HTMLDivElement | null>(null);

  const [recipientCoords, setRecipientCoords] = useState<PortalMenuCoords>({
    bottom: 84,
    left: 12,
    width: 256,
    maxHeight: 240,
    opensUpward: true,
  });
  const [visibilityCoords, setVisibilityCoords] = useState<PortalMenuCoords>({
    bottom: 84,
    left: 12,
    width: 232,
    maxHeight: 210,
    opensUpward: true,
  });

  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null);
  const ignoreVoiceResultsRef = useRef(false);
  const pttTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pttHeldRef = useRef(false);
  const suppressNextClickRef = useRef(false);

  const modeTheme = resolveModeTheme(activeMode, customization);
  const visInfo = VISIBILITY_OPTIONS.find((v) => v.value === visibility) ?? VISIBILITY_OPTIONS[0];
  const VisIcon = visInfo.icon;

  // Instant <1 ms Micro-Tools evaluation
  const microToolResult = useMemo(() => evaluateMicroTool(text), [text]);

  useEffect(() => {
    if (injectedText?.text && injectedText.nonce !== consumedInjectionNonce) {
      consumedInjectionNonce = injectedText.nonce;
      // Added to what is already typed: inserting must never erase unsent text.
      setText((current) =>
        current.trim() && current.trim() !== injectedText.text.trim()
          ? `${current.trimEnd()}\n${injectedText.text}`
          : injectedText.text,
      );
      onTypingChange(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [injectedText]);

  useEffect(() => {
    return () => {
      if (pttTimerRef.current) clearTimeout(pttTimerRef.current);
      ignoreVoiceResultsRef.current = true;
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          if (rec.abort) rec.abort();
          else rec.stop();
        } catch {
          // Ignore
        }
      }
      onVoiceActiveChange(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const placeholderByMode: Record<WorkspaceMode, string> = {
    note: 'Type a note, math (24*7), 250 EUR in RSD, time in Tokyo, or /captures…',
    sticky: 'Quick desk sticky — color & pin it to your board…',
    reminder: 'Remind me in 1m (or tomorrow at 10:00) to review auth PR…',
    plan: 'Draft a checklist: 1. Audit endpoints 2. Run tests…',
    message: 'Write a message to @human or @agent…',
    group: 'Chat with group members or @agent…',
    handoff: 'Delegate a task to @owner/opencode with guardrails…',
  };

  useEffect(() => {
    onPopoverOpenChange?.(recipientMenuOpen || visibilityMenuOpen || aiPanelOpen);
  }, [recipientMenuOpen, visibilityMenuOpen, aiPanelOpen, onPopoverOpenChange]);

  const computeMenuCoords = (btn: HTMLButtonElement | null, width: number): PortalMenuCoords => {
    if (!btn || typeof window === 'undefined') {
      return { bottom: 84, left: 16, width, maxHeight: 220, opensUpward: true };
    }
    const rect = btn.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const spaceAbove = rect.top - 12;
    const spaceBelow = window.innerHeight - rect.bottom - 12;

    // Composer sits at the bottom: prefer opening upward cleanly above the trigger button
    if (spaceAbove >= 140 || spaceAbove >= spaceBelow) {
      return {
        bottom: window.innerHeight - rect.top + 8,
        left,
        width,
        maxHeight: Math.max(140, Math.min(248, spaceAbove)),
        opensUpward: true,
      };
    }

    return {
      top: rect.bottom + 8,
      left,
      width,
      maxHeight: Math.max(140, Math.min(248, spaceBelow)),
      opensUpward: false,
    };
  };

  useLayoutEffect(() => {
    if (recipientMenuOpen) {
      setRecipientCoords(computeMenuCoords(recipientBtnRef.current, 292));
    }
  }, [recipientMenuOpen]);

  useLayoutEffect(() => {
    if (visibilityMenuOpen) {
      setVisibilityCoords(computeMenuCoords(visibilityBtnRef.current, 232));
    }
  }, [visibilityMenuOpen]);

  useEffect(() => {
    if (!recipientMenuOpen && !visibilityMenuOpen) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node;
      if (
        recipientMenuRef.current?.contains(target) ||
        recipientBtnRef.current?.contains(target) ||
        visibilityMenuRef.current?.contains(target) ||
        visibilityBtnRef.current?.contains(target)
      ) {
        return;
      }
      setRecipientMenuOpen(false);
      setVisibilityMenuOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setRecipientMenuOpen(false);
        setVisibilityMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [recipientMenuOpen, visibilityMenuOpen]);

  const speakIfEnabled = (spoken: string) => {
    if (!customization.voiceTtsEnabled || customization.focusDndMode) return;
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(spoken);
      utter.rate = 1.05;
      window.speechSynthesis.speak(utter);
    } catch {
      // Ignore TTS runtime errors
    }
  };

  const stopVoice = (useAbort = false) => {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        if (useAbort && rec.abort) {
          rec.abort();
        } else {
          rec.stop();
        }
      } catch {
        // Ignore
      }
    }
    setVoiceActive(false);
    onVoiceActiveChange(false);
  };

  const startVoice = () => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setVoiceNotice('Voice dictation unavailable in this WebView — type or paste text instead.');
      setTimeout(() => setVoiceNotice(null), 4200);
      return;
    }

    if (recognitionRef.current) {
      stopVoice(true);
    }

    ignoreVoiceResultsRef.current = false;
    setVoiceNotice(null);
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
    const baseText = text.trim();

    rec.onresult = (event) => {
      if (recognitionRef.current !== rec || ignoreVoiceResultsRef.current) return;
      let combined = '';
      for (let i = 0; i < event.results.length; i += 1) {
        const res = event.results[i];
        if (res?.[0]?.transcript) {
          combined += res[0].transcript;
        }
      }
      const next = baseText ? `${baseText} ${combined.trim()}` : combined.trim();
      setText(next);
      onTypingChange(next.length > 0);
    };

    rec.onerror = (event) => {
      if (recognitionRef.current !== rec) return;
      setVoiceNotice(
        event.error === 'not-allowed'
          ? 'Microphone permission denied.'
          : `Voice error: ${event.error ?? 'unavailable'}`,
      );
      stopVoice(true);
    };

    rec.onend = () => {
      if (recognitionRef.current !== rec) return;
      recognitionRef.current = null;
      setVoiceActive(false);
      onVoiceActiveChange(false);
    };

    try {
      recognitionRef.current = rec;
      rec.start();
      setVoiceActive(true);
      onVoiceActiveChange(true);
    } catch {
      setVoiceNotice('Could not start SpeechRecognition.');
      stopVoice(true);
    }
  };

  const handleToggleVoice = () => {
    if (voiceActive) {
      stopVoice();
    } else {
      startVoice();
    }
  };

  useEffect(() => {
    if (unattachedFileCount === 0) setSendHeldForFiles(false);
  }, [unattachedFileCount]);

  const handleSend = async (withoutShelfFiles = false) => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    // A plain message needs a recipient (#142). Only slash commands are not blocked.
    if (isComposerSendBlocked(sendBlockedHint, microToolResult)) return;

    if (microToolResult?.kind === 'command') {
      ignoreVoiceResultsRef.current = true;
      if (voiceActive || recognitionRef.current) stopVoice(true);
      setText('');
      onTypingChange(false);
      await onExecuteMicroCommand(microToolResult);
      speakIfEnabled(microToolResult.title);
      return;
    }

    if (unattachedFileCount > 0 && !withoutShelfFiles) {
      setSendHeldForFiles(true);
      return;
    }
    setSendHeldForFiles(false);

    // The text stays here. It is cleared when the save is confirmed (#137, #99).
    onTypingChange(false);
    ignoreVoiceResultsRef.current = true;
    if (voiceActive || recognitionRef.current) stopVoice(true);
    await onSubmit(trimmed);
    if (microToolResult) {
      speakIfEnabled(`${microToolResult.title}: ${microToolResult.value}`);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleCopyMicro = async () => {
    if (!microToolResult) return;
    await navigator.clipboard?.writeText(microToolResult.value).catch(() => {});
    setCopiedMicro(true);
    setTimeout(() => setCopiedMicro(false), 1400);
  };

  const selfRef: RecipientRef = {
    kind: 'self',
    actorId: selfIdentity.actorId,
    handle: selfIdentity.handle,
    displayName: 'Only Me',
  };

  const wholeTeamRef: RecipientRef = {
    kind: 'team',
    handle: '@team',
    displayName: 'Whole Team',
  };

  const activeRecipients = useMemo(
    () =>
      selectedRecipients && selectedRecipients.length > 0
        ? selectedRecipients
        : [selectedRecipient],
    [selectedRecipient, selectedRecipients],
  );

  const localAgentIds = useMemo(
    () => new Set(localAgents.map((agent) => agent.actorId)),
    [localAgents],
  );

  const dedupeActors = (list: ActorIdentity[]): ActorIdentity[] => {
    const seen = new Set<string>();
    const out: ActorIdentity[] = [];
    for (const actor of list) {
      const key = (actor.actorId || actor.handle).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(actor);
    }
    return out;
  };

  const dedupeRecipients = (list: RecipientRef[]): RecipientRef[] => {
    const seen = new Set<string>();
    const out: RecipientRef[] = [];
    for (const recipient of list) {
      const key = `${recipient.kind}:${(recipient.actorId || recipient.handle).toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(recipient);
    }
    return out;
  };

  const isSameRecipient = (a: RecipientRef, b: RecipientRef): boolean => {
    if (a.actorId && b.actorId) return a.actorId.toLowerCase() === b.actorId.toLowerCase();
    return a.handle.toLowerCase() === b.handle.toLowerCase();
  };

  const isRecipientSelected = (ref: RecipientRef): boolean =>
    activeRecipients.some((recipient) => isSameRecipient(recipient, ref));

  const actorToRecipient = (actor: ActorIdentity): RecipientRef => ({
    kind: actor.kind === 'agent' ? 'agent' : 'human',
    actorId: actor.actorId,
    handle: actor.handle,
    displayName: actor.displayName,
  });

  const actorRoleLabel = (actor: ActorIdentity): string => {
    if (localAgentIds.has(actor.actorId)) {
      return actor.agentRuntime ? `My Agent · ${actor.agentRuntime}` : 'My Agent';
    }
    if (actor.kind === 'agent') {
      return actor.agentRuntime ? `Registered Agent · ${actor.agentRuntime}` : 'Registered Agent';
    }
    return 'Human';
  };

  const actorRoleBadge = (actor: ActorIdentity): string => {
    if (localAgentIds.has(actor.actorId)) return 'My Agent';
    if (actor.kind === 'agent') return 'Registered Agent';
    return 'Human';
  };

  const applyRecipientSelection = (next: RecipientRef[]) => {
    const hasNonSelf = next.some((recipient) => recipient.kind !== 'self');
    const cleaned = hasNonSelf
      ? next.filter((recipient) => recipient.kind !== 'self')
      : next;
    const finalList = dedupeRecipients(cleaned.length > 0 ? cleaned : [selfRef]);

    onChangeRecipient(finalList[0]);
    onChangeRecipients?.(finalList);

    const onlySelf = finalList.length === 1 && finalList[0].kind === 'self';
    if (onlySelf) {
      if (visibility !== 'private') onChangeVisibility('private');
    } else if (visibility === 'private') {
      onChangeVisibility('team_swm');
    }
  };

  const toggleSpecificRecipient = (ref: RecipientRef) => {
    const currentSpecific = activeRecipients.filter(
      (recipient) => recipient.kind === 'human' || recipient.kind === 'agent',
    );
    const exists = currentSpecific.some((recipient) => isSameRecipient(recipient, ref));
    const next = exists
      ? currentSpecific.filter((recipient) => !isSameRecipient(recipient, ref))
      : [...currentSpecific, ref];
    applyRecipientSelection(next.length > 0 ? next : [selfRef]);
  };

  const availableLocalAgents = localAgents.filter((agent) => !agent.blocked);
  const humanContacts = contacts.filter(
    (contact) => !contact.blocked && contact.kind === 'human',
  );
  const remoteAgents = contacts.filter(
    (contact) => !contact.blocked && contact.kind === 'agent',
  );
  const allHumans = dedupeActors(humanContacts);
  const allAgents = dedupeActors([...availableLocalAgents, ...remoteAgents]);
  const knownActors = dedupeActors([
    selfIdentity,
    ...availableLocalAgents,
    ...contacts.filter((contact) => !contact.blocked),
  ]);

  const teamSlug = (team: TeamGroup): string => {
    const raw = team as unknown as Record<string, unknown>;
    const candidate =
      typeof raw.slug === 'string'
        ? raw.slug
        : typeof raw.handle === 'string'
          ? raw.handle
          : team.name;
    const normalized = candidate
      .replace(/^@+/, '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return normalized || team.id;
  };

  const teamToRecipient = (team: TeamGroup): RecipientRef => ({
    kind: 'team',
    actorId: team.id,
    handle: `@${teamSlug(team)}`,
    displayName: team.name,
  });

  const resolveTeamMembers = (team: TeamGroup): ActorIdentity[] => {
    const raw = team as unknown as Record<string, unknown>;
    const memberSources = [
      raw.members,
      raw.memberIds,
      raw.memberActorIds,
      raw.memberHandles,
      raw.actors,
    ].filter((value): value is unknown[] => Array.isArray(value));
    if (memberSources.length === 0) return [];

    const keys = new Set<string>();
    for (const memberList of memberSources) {
      for (const entry of memberList) {
        if (typeof entry === 'string') {
          keys.add(entry.replace(/^@+/, '').toLowerCase());
          continue;
        }
        if (entry && typeof entry === 'object') {
          const record = entry as Record<string, unknown>;
          for (const value of [record.actorId, record.handle, record.id]) {
            if (typeof value === 'string') {
              keys.add(value.replace(/^@+/, '').toLowerCase());
            }
          }
        }
      }
    }

    if (keys.size === 0) return [];
    return knownActors.filter((actor) =>
      keys.has(actor.actorId.replace(/^@+/, '').toLowerCase()) ||
      keys.has(actor.handle.replace(/^@+/, '').toLowerCase()),
    );
  };

  const selectTeamMembers = (team: TeamGroup, mode: 'all' | 'humans' | 'agents') => {
    const refs = resolveTeamMembers(team).map(actorToRecipient);
    const humans = refs.filter((ref) => ref.kind === 'human');
    const agents = refs.filter((ref) => ref.kind === 'agent');
    const selected =
      mode === 'all'
        ? refs.length > 0
          ? [teamToRecipient(team), ...refs]
          : [teamToRecipient(team)]
        : mode === 'humans'
          ? humans
          : agents;
    if (selected.length === 0) return;
    applyRecipientSelection(selected);
  };

  const addCustomAgentHandle = () => {
    const normalized = customAgentHandle.trim().replace(/^@+/, '');
    if (!normalized) return;
    const handle = `@${normalized}`;
    const ref: RecipientRef = { kind: 'agent', handle, displayName: handle };
    const currentSpecific = activeRecipients.filter(
      (recipient) => recipient.kind === 'human' || recipient.kind === 'agent',
    );
    const exists = currentSpecific.some((recipient) => isSameRecipient(recipient, ref));
    const next = exists ? currentSpecific : [...currentSpecific, ref];
    applyRecipientSelection(next);
    setCustomAgentHandle('');
  };

  const searchTerm = recipientSearch.trim().toLowerCase();
  const matchesSearch = (actor: ActorIdentity) =>
    !searchTerm ||
    (actor.displayName || actor.handle).toLowerCase().includes(searchTerm) ||
    actor.handle.toLowerCase().includes(searchTerm);
  const filteredHumans = allHumans.filter(matchesSearch);
  const filteredAgents = allAgents.filter(matchesSearch);
  const totalSelectable = allHumans.length + allAgents.length;
  const teamPreview = knownActors.slice(0, 8);
  const onlyMeSelected =
    activeRecipients.length === 1 && activeRecipients[0].kind === 'self';

  const recipientOptions: Array<{ ref: RecipientRef; badge: string }> = [];

  const sendBlocked = isComposerSendBlocked(sendBlockedHint, microToolResult);
  const canSend = text.trim().length > 0 && !submitting && !sendBlocked;

  return (
    <div
      className="relative rounded-[20px] p-2.5 cozy-morph"
      style={{
        background: '#17181f',
        border: `1px solid ${focused || voiceActive ? `${modeTheme.accentHex}88` : 'rgba(255, 255, 255, 0.08)'}`,
        boxShadow:
          focused || voiceActive
            ? `0 0 0 2px ${modeTheme.softTintRgba}, 0 12px 32px -12px ${modeTheme.glowRgba}`
            : '0 8px 24px -10px rgba(0, 0, 0, 0.65)',
      }}
    >
      {/* Inline <1 ms Micro-Tool Preview Chip */}
      <AnimatePresence>
        {microToolResult && (
          <motion.div
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={SPRING_COZY}
            className="mb-2 flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5"
            style={{
              background: modeTheme.softTintRgba,
              border: `1px solid ${modeTheme.accentHex}55`,
            }}
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span
                  className="font-mono-axiom rounded px-1 py-0.5 text-[8px] font-bold uppercase tracking-wider text-slate-950"
                  style={{ backgroundColor: modeTheme.accentHex }}
                >
                  {microToolResult.kind}
                </span>
                <span className="truncate text-[11px] font-bold text-white">
                  {microToolResult.value}
                </span>
              </div>
              {microToolResult.detail && (
                <p className="font-mono-axiom truncate text-[9px] text-slate-400">
                  {microToolResult.title} · {microToolResult.detail}
                </p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {microToolResult.kind === 'command' ? (
                <button
                  type="button"
                  onClick={() => {
                    setText('');
                    onTypingChange(false);
                    void onExecuteMicroCommand(microToolResult);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-bold text-slate-950"
                  style={{
                    background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
                  }}
                >
                  <Play size={10} />
                  <span>Execute</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleCopyMicro()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/10 px-2 py-1 text-[10px] font-semibold text-white hover:bg-white/15"
                >
                  {copiedMicro ? <Check size={10} className="text-emerald-400" /> : <Copy size={10} />}
                  <span>{copiedMicro ? 'Copied' : 'Copy'}</span>
                </button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Live Voice Waveform Bars */}
      <AnimatePresence>
        {voiceActive && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="mb-2 flex items-center justify-between rounded-xl px-2.5 py-1.5"
            style={{
              background: modeTheme.softTintRgba,
              border: `1px solid ${modeTheme.accentHex}50`,
            }}
          >
            <div className="flex items-center gap-2">
              <span
                className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider"
                style={{ color: modeTheme.accentHex }}
              >
                Listening…
              </span>
              <div className="flex h-4 items-center gap-0.5">
                {[0, 1, 2, 3, 4, 5, 6].map((bar) => (
                  <motion.span
                    key={bar}
                    className="w-[3px] rounded-full"
                    style={{ backgroundColor: modeTheme.accentHex }}
                    animate={{ height: ['4px', '14px', '6px', '16px', '4px'] }}
                    transition={{
                      duration: 0.75,
                      repeat: Infinity,
                      delay: bar * 0.08,
                      ease: 'easeInOut',
                    }}
                  />
                ))}
              </div>
            </div>
            <button
              type="button"
              onClick={() => stopVoice(false)}
              className="font-mono-axiom cursor-pointer text-[10px] font-semibold text-white hover:underline"
            >
              Stop
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {voiceNotice && (
        <p className="font-mono-axiom mb-2 rounded-lg bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300">
          {voiceNotice}
        </p>
      )}

      {/* Attached Staged Files */}
      {attachedFiles.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1">
          {attachedFiles.map((att) => (
            <span
              key={att.id}
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px]"
              style={{
                background: modeTheme.softTintRgba,
                border: `1px solid ${modeTheme.accentHex}55`,
                color: modeTheme.accentHex,
              }}
            >
              <Paperclip size={9} />
              <span className="max-w-[110px] truncate font-medium">{att.name}</span>
              <button
                type="button"
                onClick={() => onDetachFile(att.id)}
                className="cursor-pointer opacity-75 hover:opacity-100"
                title="Remove attachment"
              >
                <X size={10} />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Collapsible inline AI Assist mini-panel */}
      <AnimatePresence>
        {aiPanelOpen && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="mb-2 overflow-hidden"
          >
            <AiAssistBar
              mode={activeMode}
              daemonOnline={daemonOnline}
              compact={false}
              defaultOpen={aiPanelOpen}
              triggerLabel="Magic AI Assist"
              placeholder="Ask AI to draft, polish, shorten, expand, or translate…"
              currentBody={text}
              actions={[
                { id: 'draft', label: 'Draft', action: 'draft' },
                { id: 'improve', label: 'Polish', action: 'improve' },
                { id: 'shorten', label: 'Shorter', action: 'shorten' },
                { id: 'expand', label: 'Expand', action: 'expand' },
                { id: 'translate', label: 'Translate', action: 'translate' },
              ]}
              onApply={(res) => {
                setText(res.text);
                onTypingChange(res.text.trim().length > 0);
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {unattachedFileCount > 0 && (
        <div
          data-testid="composer-unattached-files"
          role={sendHeldForFiles ? 'alert' : 'status'}
          className={cn(
            'mb-2 flex flex-wrap items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5',
            sendHeldForFiles
              ? 'border-amber-400/70 bg-amber-400/20'
              : 'border-amber-400/35 bg-amber-500/10',
          )}
        >
          <p className="min-w-0 text-[10px] font-semibold leading-snug text-amber-200">
            {sendHeldForFiles ? 'Not sent: ' : ''}
            {unattachedFileCount} file{unattachedFileCount === 1 ? ' is' : 's are'} not attached yet.
            Press “Stage” in the Drop Shelf to attach {unattachedFileCount === 1 ? 'it' : 'them'}.
          </p>
          <div className="flex shrink-0 items-center gap-1">
            {!dropShelfOpen && onShowDropShelf && (
              <button
                type="button"
                onClick={onShowDropShelf}
                className="cursor-pointer rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold text-white"
              >
                Show Drop Shelf
              </button>
            )}
            {sendHeldForFiles && (
              <button
                type="button"
                onClick={() => void handleSend(true)}
                className="cursor-pointer rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold text-white"
              >
                Send without {unattachedFileCount === 1 ? 'it' : 'them'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Whether the text below is saved */}
      <div aria-live="polite">
        {saveNotice && (
          <div
            data-testid="composer-save-notice"
            data-tone={saveNotice.tone}
            className={cn(
              'mb-2 flex flex-wrap items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5',
              saveNotice.tone === 'warning' && 'border-amber-400/55 bg-amber-400/15 text-amber-200',
              saveNotice.tone === 'success' &&
                'border-emerald-400/45 bg-emerald-500/15 text-emerald-200',
              (saveNotice.tone === 'saving' || saveNotice.tone === 'hint') &&
                'border-white/[0.1] bg-white/[0.04] text-slate-300',
            )}
          >
            <p className="min-w-0 flex-1 break-words text-[10px] font-semibold leading-snug">
              {saveNotice.text}
            </p>
            {saveNotice.actions.length > 0 && (
              <div className="flex shrink-0 items-center gap-1">
                {saveNotice.actions.map((action) => (
                  <button
                    key={action.label}
                    type="button"
                    onClick={action.onClick}
                    className="cursor-pointer rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold text-white hover:bg-white/20"
                  >
                    {action.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Textarea */}
      <div className="flex items-start gap-2 px-1">
        <Sparkles
          size={14}
          className="mt-1 shrink-0 transition-colors"
          style={{ color: focused || text || voiceActive ? modeTheme.accentHex : '#64748b' }}
        />
        <textarea
          data-composer="true"
          rows={2}
          value={text}
          // Locked only while saving, so the saved text and the box cannot drift apart.
          readOnly={submitting}
          onChange={(e) => {
            setText(e.target.value);
            onTypingChange(e.target.value.trim().length > 0);
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            if (!text.trim()) onTypingChange(false);
          }}
          onKeyDown={handleKeyDown}
          placeholder={placeholderByMode[activeMode]}
          className="w-full resize-none bg-transparent text-[13px] leading-snug text-white placeholder:text-slate-500 focus:outline-none"
        />
      </div>

      {/* Why Send is off (#142). On its own line so it never pushes Send out of the card. */}
      {sendBlocked && (
        <p role="status" className="font-mono-axiom mt-1.5 text-right text-[10px] text-amber-300">
          {sendBlockedHint}
        </p>
      )}

      {/* Bottom toolbar: + DropShelf + Recipient + DKG Layer + Voice + Crisp White Send */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 gap-y-1.5 border-t border-white/[0.08] pt-2">
        <div className="relative flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {/* Clean + DropShelf trigger */}
          <button
            type="button"
            onClick={onToggleDropShelf}
            title="Toggle Drop Shelf (Files, EXIF Strip, PNG↔WebP)"
            className={cn(
              'inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition',
              dropShelfOpen
                ? 'text-slate-950'
                : 'text-slate-300 hover:bg-white/10 hover:text-white',
            )}
            style={{
              background: dropShelfOpen ? modeTheme.accentHex : 'rgba(255, 255, 255, 0.06)',
              border: `1px solid ${dropShelfOpen ? modeTheme.accentHex : 'rgba(255, 255, 255, 0.08)'}`,
            }}
          >
            <Plus size={13} className={cn('transition-transform', dropShelfOpen && 'rotate-45')} />
          </button>

          {/* Recipient dropdown button */}
          <button
            ref={recipientBtnRef}
            type="button"
            onClick={() => {
              setVisibilityMenuOpen(false);
              setRecipientMenuOpen((o) => !o);
            }}
            className="inline-flex h-7 min-w-0 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium text-slate-200 transition hover:text-white"
            style={{
              background: recipientMenuOpen ? modeTheme.softTintRgba : 'rgba(255, 255, 255, 0.06)',
              border: `1px solid ${recipientMenuOpen ? `${modeTheme.accentHex}70` : 'rgba(255, 255, 255, 0.08)'}`,
            }}
          >
            {selectedRecipient.kind === 'self' ? (
              <User size={11} style={{ color: modeTheme.accentHex }} className="shrink-0" />
            ) : selectedRecipient.kind === 'team' ? (
              <Users size={11} style={{ color: modeTheme.accentHex }} className="shrink-0" />
            ) : selectedRecipient.kind === 'agent' ? (
              <Bot size={11} style={{ color: modeTheme.accentHex }} className="shrink-0" />
            ) : (
              <User size={11} style={{ color: modeTheme.accentHex }} className="shrink-0" />
            )}
            <span className="max-w-[96px] truncate">
              {selectedRecipients && selectedRecipients.length > 1
                ? `${selectedRecipients[0].displayName || selectedRecipients[0].handle} +${selectedRecipients.length - 1}`
                : selectedRecipient.kind === 'self'
                  ? 'Only Me'
                  : selectedRecipient.kind === 'team'
                    ? 'Team SWM'
                    : selectedRecipient.handle}
            </span>
            <ChevronDown
              size={11}
              className={cn('shrink-0 opacity-65 transition-transform', recipientMenuOpen && 'rotate-180')}
            />
          </button>

          {/* Visibility dropdown button */}
          <button
            ref={visibilityBtnRef}
            type="button"
            onClick={() => {
              setRecipientMenuOpen(false);
              setVisibilityMenuOpen((o) => !o);
            }}
            title={`${visInfo.label}: ${visInfo.hint} (click to choose)`}
            className="font-mono-axiom inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[10px] font-medium transition hover:opacity-95"
            style={{
              background:
                visibility === 'private' && !visibilityMenuOpen
                  ? 'rgba(255, 255, 255, 0.06)'
                  : `${modeTheme.accentHex}22`,
              border: `1px solid ${visibility === 'private' && !visibilityMenuOpen ? 'rgba(255, 255, 255, 0.08)' : `${modeTheme.accentHex}66`}`,
              color:
                visibility === 'private' && !visibilityMenuOpen ? '#cbd5e1' : modeTheme.accentHex,
            }}
          >
            {VisIcon ? <VisIcon size={10} /> : <Eye size={10} />}
            <span>{visInfo.label}</span>
            <ChevronDown
              size={10}
              className={cn('opacity-65 transition-transform', visibilityMenuOpen && 'rotate-180')}
            />
          </button>

          {/* Portaled Recipient Popover (opens upward above composer at z-[9999]) */}
          {typeof document !== 'undefined' &&
            createPortal(
              <AnimatePresence>
                {recipientMenuOpen && (
                  <motion.div
                    ref={recipientMenuRef}
                    initial={{ opacity: 0, y: recipientCoords.opensUpward ? 6 : -6, scale: 0.96 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: recipientCoords.opensUpward ? 6 : -6, scale: 0.96 }}
                    transition={SPRING_COZY}
                    className="cozy-scroll fixed z-[9999] overflow-y-auto rounded-2xl p-1.5 shadow-2xl backdrop-blur-2xl"
                    style={{
                      ...(recipientCoords.top !== undefined ? { top: recipientCoords.top } : {}),
                      ...(recipientCoords.bottom !== undefined ? { bottom: recipientCoords.bottom } : {}),
                      left: recipientCoords.left,
                      width: recipientCoords.width,
                      maxHeight: recipientCoords.maxHeight,
                      background: '#111216',
                      border: `1px solid ${modeTheme.accentHex}55`,
                      boxShadow: `0 20px 48px -10px rgba(0,0,0,0.9), 0 0 22px -6px ${modeTheme.glowRgba}`,
                    }}
                  >
                    <div className="font-mono-axiom px-2 py-1 text-[9px] font-bold uppercase tracking-[0.16em] text-slate-400">
                      Audience &amp; Recipients
                    </div>
                    <div className='space-y-1.5 p-1'>
                      <button
                        type='button'
                        onClick={() => applyRecipientSelection([selfRef])}
                        className={cn(
                          'flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition',
                          onlyMeSelected
                            ? 'font-semibold text-white'
                            : 'text-slate-300 hover:bg-white/[0.06] hover:text-white',
                        )}
                        style={onlyMeSelected ? { background: modeTheme.softTintRgba, color: modeTheme.accentHex } : undefined}
                      >
                        <span className='flex min-w-0 items-center gap-2'>
                          <Lock size={11} className='shrink-0' />
                          <span className='truncate'>Only Me (Private)</span>
                        </span>
                        {onlyMeSelected && <Check size={11} className='shrink-0' />}
                      </button>

                      <button
                        type='button'
                        onClick={() => applyRecipientSelection([wholeTeamRef])}
                        className='flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs text-slate-300 transition hover:bg-white/[0.06] hover:text-white'
                        style={
                          isRecipientSelected(wholeTeamRef)
                            ? { background: modeTheme.softTintRgba, color: modeTheme.accentHex }
                            : undefined
                        }
                      >
                        <span className='flex min-w-0 items-center gap-1.5'>
                          <Users size={11} style={{ color: modeTheme.accentHex }} className='shrink-0' />
                          <span className='truncate'>Whole Team (@team)</span>
                          {isRecipientSelected(wholeTeamRef) && (
                            <Check size={11} strokeWidth={2.75} className='shrink-0' />
                          )}
                        </span>
                        <span className='font-mono-axiom ml-2 shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] opacity-85'>
                          Team SWM
                        </span>
                      </button>

                      <div className='grid grid-cols-2 gap-1'>
                        <button
                          type='button'
                          onClick={() => {
                            if (allHumans.length > 0) applyRecipientSelection(allHumans.map(actorToRecipient));
                          }}
                          disabled={allHumans.length === 0}
                          className='cursor-pointer rounded-xl bg-white/[0.05] px-2 py-1.5 text-left text-[10px] font-medium text-slate-300 transition hover:bg-white/[0.09] hover:text-white disabled:cursor-not-allowed disabled:opacity-40'
                        >
                          All Humans ({allHumans.length})
                        </button>
                        <button
                          type='button'
                          onClick={() => {
                            if (allAgents.length > 0) applyRecipientSelection(allAgents.map(actorToRecipient));
                          }}
                          disabled={allAgents.length === 0}
                          className='cursor-pointer rounded-xl bg-white/[0.05] px-2 py-1.5 text-left text-[10px] font-medium text-slate-300 transition hover:bg-white/[0.09] hover:text-white disabled:cursor-not-allowed disabled:opacity-40'
                        >
                          All Agents ({allAgents.length})
                        </button>
                      </div>

                      {teams.length > 0 && (
                        <div className='space-y-1.5 pt-1'>
                          <div className='font-mono-axiom px-1 text-[9px] font-bold uppercase tracking-[0.14em] text-slate-500'>
                            Named Teams
                          </div>
                          {teams.map((team) => {
                            const members = resolveTeamMembers(team);
                            const teamRef = teamToRecipient(team);
                            const teamSelected = isRecipientSelected(teamRef);
                            return (
                              <div
                                key={`named-team-${team.id}`}
                                className='rounded-xl border border-white/[0.06] bg-white/[0.025] p-2'
                                style={teamSelected ? { borderColor: `${modeTheme.accentHex}55`, background: modeTheme.softTintRgba } : undefined}
                              >
                                <div className='flex items-center justify-between gap-2'>
                                  <span className='flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-white'>
                                    <span className='truncate'>{team.name}</span>
                                    {teamSelected && (
                                      <Check size={11} strokeWidth={2.75} style={{ color: modeTheme.accentHex }} className='shrink-0' />
                                    )}
                                  </span>
                                  <span className='font-mono-axiom shrink-0 text-[9px] text-slate-400'>{members.length} members</span>
                                </div>
                                <div className='mt-1 flex flex-wrap gap-1'>
                                  {members.slice(0, 6).map((actor) => {
                                    const memberRef = actorToRecipient(actor);
                                    const memberChecked = isRecipientSelected(memberRef);
                                    return (
                                      <button
                                        key={`team-member-${team.id}-${actor.actorId}`}
                                        type='button'
                                        onClick={() => toggleSpecificRecipient(memberRef)}
                                        className={cn(
                                          'inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] transition',
                                          memberChecked
                                            ? 'font-semibold text-white'
                                            : 'bg-white/[0.05] text-slate-300 hover:bg-white/[0.1]',
                                        )}
                                        style={
                                          memberChecked
                                            ? { background: modeTheme.softTintRgba, border: `1px solid ${modeTheme.accentHex}55` }
                                            : undefined
                                        }
                                      >
                                        <span className='max-w-[86px] truncate'>{actor.displayName || actor.handle}</span>
                                        {memberChecked && (
                                          <Check size={9} strokeWidth={3} style={{ color: modeTheme.accentHex }} className='shrink-0' />
                                        )}
                                        <span className='font-mono-axiom opacity-65'>{actorRoleBadge(actor)}</span>
                                      </button>
                                    );
                                  })}
                                  {members.length === 0 && (
                                    <span className='text-[9px] text-slate-500'>No resolved members</span>
                                  )}
                                </div>
                                <div className='mt-1.5 grid grid-cols-3 gap-1'>
                                  <button
                                    type='button'
                                    onClick={() => selectTeamMembers(team, 'all')}
                                    className='cursor-pointer rounded-lg bg-white/[0.06] px-1.5 py-1 text-[9px] font-semibold text-slate-300 transition hover:bg-white/[0.1] hover:text-white'
                                  >
                                    All
                                  </button>
                                  <button
                                    type='button'
                                    onClick={() => selectTeamMembers(team, 'humans')}
                                    className='cursor-pointer rounded-lg bg-white/[0.06] px-1.5 py-1 text-[9px] font-semibold text-slate-300 transition hover:bg-white/[0.1] hover:text-white'
                                  >
                                    Humans
                                  </button>
                                  <button
                                    type='button'
                                    onClick={() => selectTeamMembers(team, 'agents')}
                                    className='cursor-pointer rounded-lg bg-white/[0.06] px-1.5 py-1 text-[9px] font-semibold text-slate-300 transition hover:bg-white/[0.1] hover:text-white'
                                  >
                                    Agents
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      <div className='space-y-1 pt-1'>
                        <div className='font-mono-axiom px-1 text-[9px] font-bold uppercase tracking-[0.14em] text-slate-500'>
                          Pick Specific People &amp; Agents
                        </div>
                        {totalSelectable >= 4 && (
                          <input
                            value={recipientSearch}
                            onChange={(event) => setRecipientSearch(event.target.value)}
                            placeholder='Filter people or agents…'
                            className='w-full rounded-xl border border-white/[0.08] bg-white/[0.04] px-2 py-1 text-[10px] text-white placeholder:text-slate-500 focus:outline-none'
                          />
                        )}
                        {filteredHumans.map((actor) => {
                          const ref = actorToRecipient(actor);
                          const selected = isRecipientSelected(ref);
                          return (
                            <button
                              key={`human-${actor.actorId}`}
                              type='button'
                              onClick={() => toggleSpecificRecipient(ref)}
                              className={cn(
                                'flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-left text-[11px] transition',
                                selected
                                  ? 'font-semibold text-white'
                                  : 'text-slate-300 hover:bg-white/[0.06] hover:text-white',
                              )}
                              style={selected ? { background: modeTheme.softTintRgba, color: modeTheme.accentHex } : undefined}
                            >
                              <span className='flex min-w-0 items-center gap-1.5'>
                                <span className='truncate'>{actor.displayName || actor.handle}</span>
                                {selected && <Check size={10} strokeWidth={3} className='shrink-0' />}
                                <span className='font-mono-axiom truncate text-[9px] opacity-60'>{actor.handle}</span>
                              </span>
                              <span className='font-mono-axiom shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] opacity-85'>
                                {actorRoleLabel(actor)}
                              </span>
                            </button>
                          );
                        })}
                        {filteredAgents.map((actor) => {
                          const ref = actorToRecipient(actor);
                          const selected = isRecipientSelected(ref);
                          return (
                            <button
                              key={`agent-${actor.actorId}`}
                              type='button'
                              onClick={() => toggleSpecificRecipient(ref)}
                              className={cn(
                                'flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-left text-[11px] transition',
                                selected
                                  ? 'font-semibold text-white'
                                  : 'text-slate-300 hover:bg-white/[0.06] hover:text-white',
                              )}
                              style={selected ? { background: modeTheme.softTintRgba, color: modeTheme.accentHex } : undefined}
                            >
                              <span className='flex min-w-0 items-center gap-1.5'>
                                <span className='truncate'>{actor.displayName || actor.handle}</span>
                                {selected && <Check size={10} strokeWidth={3} className='shrink-0' />}
                                <span className='font-mono-axiom truncate text-[9px] opacity-60'>{actor.handle}</span>
                              </span>
                              <span className='font-mono-axiom shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] opacity-85'>
                                {actorRoleLabel(actor)}
                              </span>
                            </button>
                          );
                        })}
                        {totalSelectable === 0 && (
                          <p className='px-1 text-[9px] text-slate-500'>No contacts or local agents available yet.</p>
                        )}
                      </div>

                      <div className='flex items-center gap-1 pt-1'>
                        <input
                          value={customAgentHandle}
                          onChange={(event) => setCustomAgentHandle(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              addCustomAgentHandle();
                            }
                          }}
                          placeholder='@user/agent'
                          className='min-w-0 flex-1 rounded-xl border border-white/[0.08] bg-white/[0.04] px-2 py-1 font-mono text-[10px] text-white placeholder:text-slate-500 focus:outline-none'
                        />
                        <button
                          type='button'
                          onClick={addCustomAgentHandle}
                          disabled={!customAgentHandle.trim()}
                          className='cursor-pointer rounded-xl px-2 py-1 text-[10px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-40'
                          style={{ background: modeTheme.softTintRgba, color: modeTheme.accentHex }}
                        >
                          Add
                        </button>
                      </div>
                    </div>
                    <div style={{ display: 'none' }}>
                    </div>
                    {recipientOptions.map((opt) => {
                      const activeList =
                        selectedRecipients && selectedRecipients.length > 0
                          ? selectedRecipients
                          : [selectedRecipient];
                      const isSelected = activeList.some(
                        (r) =>
                          r.kind === opt.ref.kind &&
                          r.handle.toLowerCase() === opt.ref.handle.toLowerCase(),
                      );
                      const isIndividual = opt.ref.kind === 'human' || opt.ref.kind === 'agent';

                      const handleSelectOption = () => {
                        if (!isIndividual || !onChangeRecipients) {
                          onChangeRecipient(opt.ref);
                          onChangeRecipients?.([opt.ref]);
                          if (opt.ref.kind !== 'self' && visibility === 'private') {
                            onChangeVisibility('team_swm');
                          }
                          setRecipientMenuOpen(false);
                          return;
                        }

                        const currentSpecific = activeList.filter(
                          (r) => r.kind === 'human' || r.kind === 'agent',
                        );
                        const exists = currentSpecific.some(
                          (r) => r.handle.toLowerCase() === opt.ref.handle.toLowerCase(),
                        );
                        const nextList = exists
                          ? currentSpecific.filter(
                              (r) => r.handle.toLowerCase() !== opt.ref.handle.toLowerCase(),
                            )
                          : [...currentSpecific, opt.ref];

                        if (nextList.length === 0) {
                          const selfRef: RecipientRef = {
                            kind: 'self',
                            actorId: selfIdentity.actorId,
                            handle: selfIdentity.handle,
                            displayName: 'Only Me',
                          };
                          onChangeRecipient(selfRef);
                          onChangeRecipients([selfRef]);
                        } else {
                          onChangeRecipient(nextList[0]);
                          onChangeRecipients(nextList);
                          if (visibility === 'private') {
                            onChangeVisibility('team_swm');
                          }
                        }
                      };

                      return (
                        <button
                          key={`${opt.ref.kind}:${opt.ref.handle}`}
                          type="button"
                          onClick={handleSelectOption}
                          className={cn(
                            'flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition',
                            isSelected
                              ? 'font-semibold text-white'
                              : 'text-slate-300 hover:bg-white/[0.06] hover:text-white',
                          )}
                          style={
                            isSelected
                              ? { background: modeTheme.softTintRgba, color: modeTheme.accentHex }
                              : undefined
                          }
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {isIndividual && onChangeRecipients && (
                              <span
                                className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border"
                                style={{
                                  borderColor: isSelected
                                    ? modeTheme.accentHex
                                    : 'rgba(255,255,255,0.28)',
                                  backgroundColor: isSelected
                                    ? modeTheme.accentHex
                                    : 'transparent',
                                }}
                              >
                                {isSelected && (
                                  <Check size={9} className="text-slate-950" strokeWidth={3} />
                                )}
                              </span>
                            )}
                            <span className="truncate">
                              {opt.ref.displayName || opt.ref.handle}{' '}
                              {opt.ref.kind !== 'self' && opt.ref.kind !== 'team' && (
                                <span className="font-mono-axiom text-[10px] opacity-70">
                                  {opt.ref.handle}
                                </span>
                              )}
                            </span>
                          </span>
                          <span className="font-mono-axiom ml-2 shrink-0 rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] opacity-85">
                            {opt.badge}
                          </span>
                        </button>
                      );
                    })}
                  </motion.div>
                )}
              </AnimatePresence>,
              document.body,
            )}

          {/* Portaled Visibility / DKG Layer Popover (opens upward above composer at z-[9999]) */}
          {typeof document !== 'undefined' &&
            createPortal(
              <AnimatePresence>
                {visibilityMenuOpen && (
                  <motion.div
                    ref={visibilityMenuRef}
                    initial={{ opacity: 0, y: visibilityCoords.opensUpward ? 6 : -6, scale: 0.96 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: visibilityCoords.opensUpward ? 6 : -6, scale: 0.96 }}
                    transition={SPRING_COZY}
                    className="cozy-scroll fixed z-[9999] overflow-y-auto rounded-2xl p-1.5 shadow-2xl backdrop-blur-2xl"
                    style={{
                      ...(visibilityCoords.top !== undefined ? { top: visibilityCoords.top } : {}),
                      ...(visibilityCoords.bottom !== undefined
                        ? { bottom: visibilityCoords.bottom }
                        : {}),
                      left: visibilityCoords.left,
                      width: visibilityCoords.width,
                      maxHeight: visibilityCoords.maxHeight,
                      background: '#111216',
                      border: `1px solid ${modeTheme.accentHex}55`,
                      boxShadow: `0 20px 48px -10px rgba(0,0,0,0.9), 0 0 22px -6px ${modeTheme.glowRgba}`,
                    }}
                  >
                    <div className="font-mono-axiom px-2 py-1 text-[9px] font-bold uppercase tracking-[0.16em] text-slate-400">
                      DKG Storage & Sync Layer
                    </div>
                    {VISIBILITY_OPTIONS.map((opt) => {
                      const Icon = opt.icon;
                      const isSelected = opt.value === visibility;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => {
                            onChangeVisibility(opt.value);
                            setVisibilityMenuOpen(false);
                          }}
                          className={cn(
                            'flex w-full cursor-pointer items-start gap-2 rounded-xl px-2.5 py-2 text-left transition',
                            isSelected
                              ? 'text-white'
                              : 'text-slate-300 hover:bg-white/[0.06] hover:text-white',
                          )}
                          style={
                            isSelected
                              ? { background: modeTheme.softTintRgba, color: modeTheme.accentHex }
                              : undefined
                          }
                        >
                          <Icon size={13} className="mt-0.5 shrink-0" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between text-xs font-bold">
                              <span>{opt.label}</span>
                              {isSelected && <Check size={11} />}
                            </div>
                            <p className="font-mono-axiom text-[9px] opacity-75">{opt.hint}</p>
                          </div>
                        </button>
                      );
                    })}
                  </motion.div>
                )}
              </AnimatePresence>,
              document.body,
            )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {/* AI Assist Toggle */}
          <button
            type="button"
            onClick={() => setAiPanelOpen((o) => !o)}
            title={aiPanelOpen ? 'Hide AI Assist' : 'AI Assist (Draft, Polish, Shorter, Expand, Translate)'}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition"
            style={{
              background: aiPanelOpen ? modeTheme.softTintRgba : 'rgba(255, 255, 255, 0.06)',
              color: aiPanelOpen ? modeTheme.accentHex : '#cbd5e1',
              border: `1px solid ${aiPanelOpen ? modeTheme.accentHex : 'rgba(255, 255, 255, 0.08)'}`,
            }}
          >
            <Sparkles size={12} />
          </button>

          {/* Voice TTS Toggle */}
          <button
            type="button"
            onClick={onToggleVoiceTts}
            title={customization.voiceTtsEnabled ? 'Voice TTS On' : 'Voice TTS Off'}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-slate-400 transition hover:bg-white/[0.08] hover:text-white"
            style={
              customization.voiceTtsEnabled ? { color: modeTheme.accentHex } : undefined
            }
          >
            {customization.voiceTtsEnabled ? <Volume2 size={13} /> : <VolumeX size={13} />}
          </button>

          {/* Voice Mic (Tap to Toggle / Hold >280ms Push-to-Talk) */}
          <button
            type="button"
            onClick={() => {
              if (suppressNextClickRef.current) {
                suppressNextClickRef.current = false;
                return;
              }
              handleToggleVoice();
            }}
            onPointerDown={(e) => {
              if (e.button !== 0 || voiceActive) return;
              if (pttTimerRef.current) clearTimeout(pttTimerRef.current);
              pttHeldRef.current = false;
              suppressNextClickRef.current = false;
              pttTimerRef.current = setTimeout(() => {
                pttTimerRef.current = null;
                pttHeldRef.current = true;
                startVoice();
              }, 280);
            }}
            onPointerUp={() => {
              if (pttTimerRef.current) {
                clearTimeout(pttTimerRef.current);
                pttTimerRef.current = null;
              }
              if (pttHeldRef.current) {
                pttHeldRef.current = false;
                suppressNextClickRef.current = true;
                stopVoice();
              }
            }}
            onPointerCancel={() => {
              if (pttTimerRef.current) {
                clearTimeout(pttTimerRef.current);
                pttTimerRef.current = null;
              }
              if (pttHeldRef.current) {
                pttHeldRef.current = false;
                stopVoice();
              }
            }}
            title={voiceActive ? 'Stop Voice Dictation' : 'Voice Mode (Tap to toggle or Hold PTT)'}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition"
            style={{
              background: voiceActive ? modeTheme.softTintRgba : 'rgba(255, 255, 255, 0.06)',
              color: voiceActive ? modeTheme.accentHex : '#cbd5e1',
              border: `1px solid ${voiceActive ? modeTheme.accentHex : 'rgba(255, 255, 255, 0.08)'}`,
            }}
          >
            {voiceActive ? <MicOff size={13} /> : <Mic size={13} />}
          </button>

          {/* Crisp OpenBot White Circular Send Button */}
          <motion.button
            type="button"
            disabled={!canSend}
            onClick={() => void handleSend()}
            whileHover={{ scale: canSend ? 1.06 : 1 }}
            whileTap={{ scale: canSend ? 0.94 : 1 }}
            title={
              submitting
                ? 'Thinking…'
                : sendBlocked
                  ? sendBlockedHint
                : microToolResult?.kind === 'command'
                  ? 'Execute command'
                  : 'Send (Enter)'
            }
            aria-label="Send"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-white text-slate-950 shadow-sm transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-35"
          >
            {submitting ? (
              <motion.span
                className="h-3.5 w-3.5 rounded-full border-2 border-slate-950 border-t-transparent"
                animate={{ rotate: 360 }}
                transition={{ duration: 0.7, repeat: Infinity, ease: 'linear' }}
              />
            ) : microToolResult?.kind === 'command' ? (
              <Play size={13} className="fill-slate-950" />
            ) : (
              <ArrowUp size={15} strokeWidth={2.5} />
            )}
          </motion.button>
        </div>
      </div>
    </div>
  );
}
