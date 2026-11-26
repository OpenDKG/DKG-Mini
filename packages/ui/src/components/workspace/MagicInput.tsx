import { useState, type KeyboardEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Bot,
  ChevronDown,
  Eye,
  Globe,
  Lock,
  Send,
  ShieldCheck,
  Sparkles,
  User,
  Users,
} from 'lucide-react';
import {
  MODE_THEMES,
  type ActorIdentity,
  type RecipientRef,
  type Visibility,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { SPRING_COZY, type ThemeVariant } from '../../lib/theme';
import { cn } from '../../lib/cn';

interface MagicInputProps {
  activeMode: WorkspaceMode;
  selfIdentity: ActorIdentity;
  localAgents: ActorIdentity[];
  contacts: ActorIdentity[];
  selectedRecipient: RecipientRef;
  visibility: Visibility;
  submitting: boolean;
  themeVariant: ThemeVariant;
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
  themeVariant,
  onChangeRecipient,
  onChangeVisibility,
  onTypingChange,
  onSubmit,
}: MagicInputProps) {
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const [recipientMenuOpen, setRecipientMenuOpen] = useState(false);

  const modeTheme = MODE_THEMES[activeMode];
  const visInfo = VISIBILITY_OPTIONS.find((v) => v.value === visibility) ?? VISIBILITY_OPTIONS[0];
  const VisIcon = visInfo.icon;

  const placeholderByMode: Record<WorkspaceMode, string> = {
    note: 'Capture a thought, decision, or snippet for GraphRAG memory…',
    sticky: 'Quick desk sticky — color & pin it to your board…',
    reminder: 'Remind me tomorrow at 10:00 to review auth PR…',
    plan: 'Draft a checklist: 1. Audit endpoints 2. Run tests…',
    message: 'Write encrypted team mail to @human or @agent…',
    handoff: 'Delegate a task to @owner/opencode with guardrails…',
  };

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setText('');
    onTypingChange(false);
    await onSubmit(trimmed);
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
        border: `1px solid ${focused ? modeTheme.accentHex : 'var(--border-subtle)'}`,
        boxShadow: focused
          ? `0 0 0 2px ${modeTheme.softTintRgba}, 0 8px 24px -10px ${modeTheme.glowRgba}`
          : '0 4px 16px -8px rgba(0,0,0,0.28)',
      }}
    >
      <div className="flex items-start gap-2">
        <Sparkles
          size={15}
          className="mt-1 shrink-0 transition-colors"
          style={{ color: focused || text ? modeTheme.accentHex : 'var(--text-muted)' }}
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

      {/* Bottom toolbar: Recipient selector + Visibility pill + Send */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 border-t border-[var(--border-subtle)] pt-2">
        <div className="relative flex items-center gap-1.5">
          {/* Recipient dropdown button */}
          <button
            type="button"
            onClick={() => setRecipientMenuOpen((o) => !o)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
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
            <span className="max-w-[115px] truncate">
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
                  background:
                    themeVariant === 'dark' ? 'rgba(15, 18, 33, 0.97)' : 'rgba(255, 255, 255, 0.98)',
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
          <span>{submitting ? 'Thinking…' : 'Send'}</span>
          <Send size={12} />
        </motion.button>
      </div>
    </div>
  );
}
