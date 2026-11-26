import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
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
  Send,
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
  type ActorIdentity,
  type MicroToolResult,
  type RecipientRef,
  type StagedAttachment,
  type UiCustomization,
  type Visibility,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { resolveModeTheme, SPRING_COZY } from '../../lib/theme';
import { cn } from '../../lib/cn';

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
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstanceLike;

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
  selfIdentity: ActorIdentity;
  localAgents: ActorIdentity[];
  contacts: ActorIdentity[];
  selectedRecipient: RecipientRef;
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
  onChangeVisibility: (v: Visibility) => void;
  onTypingChange: (isTyping: boolean) => void;
  onSubmit: (text: string) => Promise<void>;
}

const VISIBILITY_OPTIONS: Array<{
  value: Visibility;
  label: string;
  hint: string;
  icon: typeof Lock;
}> = [
  { value: 'private', label: 'Private', hint: 'Local SQLite + WM only', icon: Lock },
  { value: 'team_swm', label: 'Team SWM', hint: 'AES-256-GCM P2P sync', icon: Globe },
  { value: 'verifiable_vm', label: 'Verifiable VM', hint: 'SWM + On-chain UAL', icon: ShieldCheck },
];

export function MagicInput({
  activeMode,
  selfIdentity,
  localAgents,
  contacts,
  selectedRecipient,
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
  onChangeVisibility,
  onTypingChange,
  onSubmit,
}: MagicInputProps) {
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const [recipientMenuOpen, setRecipientMenuOpen] = useState(false);
  const [copiedMicro, setCopiedMicro] = useState(false);

  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null);
  const pttTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pttHeldRef = useRef(false);
  const suppressNextClickRef = useRef(false);

  const modeTheme = resolveModeTheme(activeMode, customization);
  const visInfo = VISIBILITY_OPTIONS.find((v) => v.value === visibility) ?? VISIBILITY_OPTIONS[0];
  const VisIcon = visInfo.icon;

  // Instant <1 ms Micro-Tools evaluation
  const microToolResult = useMemo(() => evaluateMicroTool(text), [text]);

  useEffect(() => {
    if (injectedText?.text) {
      setText(injectedText.text);
      onTypingChange(true);
    }
  }, [injectedText, onTypingChange]);

  useEffect(() => {
    return () => {
      if (pttTimerRef.current) clearTimeout(pttTimerRef.current);
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore
      }
    };
  }, []);

  const placeholderByMode: Record<WorkspaceMode, string> = {
    note: 'Type a note, math (24*7), 250 EUR in RSD, time in Tokyo, or /captures…',
    sticky: 'Quick desk sticky — color & pin it to your board…',
    reminder: 'Remind me tomorrow at 10:00 to review auth PR…',
    plan: 'Draft a checklist: 1. Audit endpoints 2. Run tests…',
    message: 'Write encrypted team mail to @human or @agent…',
    handoff: 'Delegate a task to @owner/opencode with guardrails…',
  };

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

  const stopVoice = () => {
    try {
      recognitionRef.current?.stop();
    } catch {
      // Ignore
    }
    recognitionRef.current = null;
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

    setVoiceNotice(null);
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
    const baseText = text.trim();

    rec.onresult = (event) => {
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
      setVoiceNotice(
        event.error === 'not-allowed'
          ? 'Microphone permission denied.'
          : `Voice error: ${event.error ?? 'unavailable'}`,
      );
      stopVoice();
    };

    rec.onend = () => {
      setVoiceActive(false);
      onVoiceActiveChange(false);
      recognitionRef.current = null;
    };

    try {
      recognitionRef.current = rec;
      rec.start();
      setVoiceActive(true);
      onVoiceActiveChange(true);
    } catch {
      setVoiceNotice('Could not start SpeechRecognition.');
      stopVoice();
    }
  };

  const handleToggleVoice = () => {
    if (voiceActive) {
      stopVoice();
    } else {
      startVoice();
    }
  };

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;

    if (microToolResult?.kind === 'command') {
      setText('');
      onTypingChange(false);
      await onExecuteMicroCommand(microToolResult);
      speakIfEnabled(microToolResult.title);
      return;
    }

    setText('');
    onTypingChange(false);
    if (voiceActive) stopVoice();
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

  const cycleVisibility = () => {
    const idx = VISIBILITY_OPTIONS.findIndex((v) => v.value === visibility);
    const next = VISIBILITY_OPTIONS[(idx + 1) % VISIBILITY_OPTIONS.length];
    onChangeVisibility(next.value);
  };

  const handleCopyMicro = async () => {
    if (!microToolResult) return;
    await navigator.clipboard?.writeText(microToolResult.value).catch(() => {});
    setCopiedMicro(true);
    setTimeout(() => setCopiedMicro(false), 1400);
  };

  const recipientOptions: Array<{ ref: RecipientRef; badge: string }> = [
    {
      ref: {
        kind: 'self',
        actorId: selfIdentity.actorId,
        handle: selfIdentity.handle,
        displayName: 'Only Me',
      },
      badge: 'Self',
    },
    {
      ref: {
        kind: 'team',
        handle: '@team',
        displayName: 'Team SWM',
      },
      badge: 'SWM Graph',
    },
    ...localAgents.map((a) => ({
      ref: {
        kind: 'agent' as const,
        actorId: a.actorId,
        handle: a.handle,
        displayName: a.displayName,
      },
      badge: a.agentRuntime ?? 'agent',
    })),
    ...contacts.map((c) => ({
      ref: {
        kind: c.kind,
        actorId: c.actorId,
        handle: c.handle,
        displayName: c.displayName,
      },
      badge: c.kind === 'agent' ? (c.agentRuntime ?? 'remote agent') : 'human',
    })),
  ];

  return (
    <div
      className="relative rounded-2xl p-2.5 cozy-morph"
      style={{
        background: 'var(--surface-input)',
        border: `1px solid ${focused || voiceActive ? modeTheme.accentHex : 'var(--border-subtle)'}`,
        boxShadow:
          focused || voiceActive
            ? `0 0 0 2px ${modeTheme.softTintRgba}, 0 10px 26px -10px ${modeTheme.glowRgba}`
            : '0 4px 16px -8px rgba(0,0,0,0.45)',
      }}
    >
      <div className="flex items-start gap-2">
        <Sparkles
          size={15}
          className="mt-1 shrink-0 transition-colors"
          style={{ color: focused || text || voiceActive ? modeTheme.accentHex : 'var(--text-muted)' }}
        />
        <textarea
          rows={2}
          value={text}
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
          className="w-full resize-none bg-transparent text-[13px] leading-snug text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
      </div>

      {/* Live Voice Waveform Bars */}
      <AnimatePresence>
        {voiceActive && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="mt-1.5 flex items-center justify-between rounded-xl px-2.5 py-1.5"
            style={{
              background: modeTheme.softTintRgba,
              border: `1px solid ${modeTheme.accentHex}50`,
            }}
          >
            <div className="flex items-center gap-2">
              <span className="font-mono-axiom text-[10px] font-bold uppercase tracking-wider" style={{ color: modeTheme.accentHex }}>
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
              onClick={stopVoice}
              className="font-mono-axiom cursor-pointer text-[10px] font-semibold text-[var(--text-primary)] hover:underline"
            >
              Stop
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {voiceNotice && (
        <p className="font-mono-axiom mt-1.5 rounded-lg bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300">
          {voiceNotice}
        </p>
      )}

      {/* Instant <1 ms Micro-Tool Preview Chip */}
      <AnimatePresence>
        {microToolResult && (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={SPRING_COZY}
            className="mt-1.5 flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5"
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
                <span className="truncate text-[11px] font-bold text-[var(--text-primary)]">
                  {microToolResult.value}
                </span>
              </div>
              {microToolResult.detail && (
                <p className="font-mono-axiom truncate text-[9px] text-[var(--text-muted)]">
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
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-black/30 px-2 py-1 text-[10px] font-semibold text-[var(--text-primary)] hover:bg-black/45"
                >
                  {copiedMicro ? <Check size={10} className="text-emerald-400" /> : <Copy size={10} />}
                  <span>{copiedMicro ? 'Copied' : 'Copy'}</span>
                </button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Attached Staged Files */}
      {attachedFiles.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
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

      {/* Bottom toolbar: Recipient selector + Visibility + DropShelf + Voice + Send */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 border-t border-[var(--border-subtle)] pt-2">
        <div className="relative flex items-center gap-1">
          {/* Recipient dropdown button */}
          <button
            type="button"
            onClick={() => setRecipientMenuOpen((o) => !o)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
            style={{
              background: 'var(--surface-chip)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            {selectedRecipient.kind === 'self' ? (
              <User size={11} style={{ color: modeTheme.accentHex }} />
            ) : selectedRecipient.kind === 'team' ? (
              <Users size={11} style={{ color: modeTheme.accentHex }} />
            ) : selectedRecipient.kind === 'agent' ? (
              <Bot size={11} style={{ color: modeTheme.accentHex }} />
            ) : (
              <User size={11} style={{ color: modeTheme.accentHex }} />
            )}
            <span className="max-w-[92px] truncate">
              {selectedRecipient.kind === 'self'
                ? 'Only Me'
                : selectedRecipient.kind === 'team'
                  ? 'Team SWM'
                  : selectedRecipient.handle}
            </span>
            <ChevronDown size={11} className="opacity-65" />
          </button>

          {/* Visibility pill */}
          <button
            type="button"
            onClick={cycleVisibility}
            title={`${visInfo.label}: ${visInfo.hint} (click to cycle)`}
            className="font-mono-axiom inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-1 text-[10px] font-medium transition hover:opacity-90"
            style={{
              background:
                visibility === 'private'
                  ? 'var(--surface-chip)'
                  : `${modeTheme.accentHex}22`,
              border: `1px solid ${visibility === 'private' ? 'var(--border-subtle)' : `${modeTheme.accentHex}55`}`,
              color: visibility === 'private' ? 'var(--text-muted)' : modeTheme.accentHex,
            }}
          >
            {VisIcon ? <VisIcon size={10} /> : <Eye size={10} />}
            <span>{visInfo.label}</span>
          </button>

          {/* DropShelf toggle */}
          <button
            type="button"
            onClick={onToggleDropShelf}
            title="Toggle Drop Shelf (Files, EXIF Strip, PNG↔WebP)"
            className={cn(
              'inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-1 text-[10px] font-medium transition',
              dropShelfOpen
                ? 'text-slate-950'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
            )}
            style={{
              background: dropShelfOpen ? modeTheme.accentHex : 'var(--surface-chip)',
              border: `1px solid ${dropShelfOpen ? modeTheme.accentHex : 'var(--border-subtle)'}`,
            }}
          >
            <Paperclip size={10} />
            {attachedFiles.length > 0 && <span>{attachedFiles.length}</span>}
          </button>

          {/* Recipient Popover */}
          <AnimatePresence>
            {recipientMenuOpen && (
              <motion.div
                initial={{ opacity: 0, y: 6, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 6, scale: 0.96 }}
                transition={SPRING_COZY}
                className="cozy-scroll absolute bottom-8 left-0 z-50 max-h-52 w-60 overflow-y-auto rounded-2xl p-1.5 shadow-2xl backdrop-blur-2xl"
                style={{
                  background: 'rgba(12, 15, 28, 0.98)',
                  border: `1px solid ${modeTheme.accentHex}44`,
                }}
              >
                <div className="font-mono-axiom px-2 py-1 text-[9px] uppercase tracking-[0.16em] text-[var(--text-muted)]">
                  Route To Recipient
                </div>
                {recipientOptions.map((opt) => {
                  const isSelected =
                    opt.ref.kind === selectedRecipient.kind &&
                    opt.ref.handle === selectedRecipient.handle;
                  return (
                    <button
                      key={`${opt.ref.kind}:${opt.ref.handle}`}
                      type="button"
                      onClick={() => {
                        onChangeRecipient(opt.ref);
                        if (opt.ref.kind !== 'self' && visibility === 'private') {
                          onChangeVisibility('team_swm');
                        }
                        setRecipientMenuOpen(false);
                      }}
                      className={cn(
                        'flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition',
                        isSelected
                          ? 'font-semibold text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-chip)]',
                      )}
                      style={
                        isSelected
                          ? { background: modeTheme.softTintRgba, color: modeTheme.accentHex }
                          : undefined
                      }
                    >
                      <span className="truncate">
                        {opt.ref.displayName || opt.ref.handle}{' '}
                        {opt.ref.kind !== 'self' && opt.ref.kind !== 'team' && (
                          <span className="font-mono-axiom text-[10px] opacity-70">
                            {opt.ref.handle}
                          </span>
                        )}
                      </span>
                      <span className="font-mono-axiom ml-2 shrink-0 rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-[9px] opacity-80">
                        {opt.badge}
                      </span>
                    </button>
                  );
                })}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <div className="flex items-center gap-1">
          {/* Optional Voice TTS Toggle */}
          <button
            type="button"
            onClick={onToggleVoiceTts}
            title={customization.voiceTtsEnabled ? 'Voice TTS On' : 'Voice TTS Off'}
            className="cursor-pointer rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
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
            className="cursor-pointer rounded-xl p-1.5 transition"
            style={{
              background: voiceActive ? modeTheme.softTintRgba : 'var(--surface-chip)',
              color: voiceActive ? modeTheme.accentHex : 'var(--text-secondary)',
              border: `1px solid ${voiceActive ? modeTheme.accentHex : 'var(--border-subtle)'}`,
            }}
          >
            {voiceActive ? <MicOff size={13} /> : <Mic size={13} />}
          </button>

          {/* Enter-to-send button */}
          <motion.button
            type="button"
            disabled={!text.trim() || submitting}
            onClick={() => void handleSend()}
            whileHover={{ scale: text.trim() ? 1.04 : 1 }}
            whileTap={{ scale: 0.95 }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-3 py-1 text-xs font-bold text-slate-950 shadow-md transition disabled:cursor-not-allowed disabled:opacity-45"
            style={{
              background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
              boxShadow: text.trim() ? `0 4px 14px -2px ${modeTheme.glowRgba}` : 'none',
            }}
          >
            <span>
              {submitting
                ? 'Thinking…'
                : microToolResult?.kind === 'command'
                  ? 'Run'
                  : 'Send'}
            </span>
            <Send size={12} />
          </motion.button>
        </div>
      </div>
    </div>
  );
}
