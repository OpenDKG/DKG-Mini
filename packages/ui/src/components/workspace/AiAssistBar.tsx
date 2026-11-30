// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Check, Loader2, Sparkles, X } from 'lucide-react';
import {
  type AiAssistAction,
  type AiAssistRequest,
  type AiAssistResponse,
  type AiAssistTone,
  type ChecklistStep,
  type StickyColor,
  type UiCustomization,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import {
  getAiAssistSnapshot,
  registerAiAssistApply,
  setAiAssistError,
  setAiAssistOpen,
  setAiAssistPrompt,
  setAiAssistProvider,
  startAiAssistJob,
  subscribeAiAssist,
} from '../../lib/aiAssistStore';
import { daemonApi } from '../../lib/api';
import { SPRING_COZY } from '../../lib/theme';
import { useResolvedModeTheme } from '../../lib/customizationContext';
import { cn } from '../../lib/cn';

export interface AiActionChip {
  id: string;
  label: string;
  action: AiAssistAction;
  promptOverride?: string;
  targetLanguage?: string;
}

interface AiAssistBarProps {
  mode: WorkspaceMode;
  persistKey?: string;
  daemonOnline?: boolean;
  customization?: UiCustomization;
  compact?: boolean;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerLabel?: string;
  placeholder?: string;
  defaultAction?: AiAssistAction;
  actions?: AiActionChip[];
  showTone?: boolean;
  currentTitle?: string;
  currentBody?: string;
  context?: string;
  externalProviderUsed?: string | null;
  externalLoading?: boolean;
  externalError?: string | null;
  onApply: (result: AiAssistResponse) => Promise<void> | void;
  className?: string;
}

const TONE_OPTIONS: Array<{ value: AiAssistTone; label: string }> = [
  { value: 'concise', label: 'Concise' },
  { value: 'professional', label: 'Pro' },
  { value: 'friendly', label: 'Friendly' },
  { value: 'technical', label: 'Tech' },
];

const DEFAULT_ACTIONS_BY_MODE: Record<WorkspaceMode, AiActionChip[]> = {
  note: [
    { id: 'draft', label: 'Draft', action: 'draft' },
    { id: 'improve', label: 'Polish', action: 'improve' },
    { id: 'shorten', label: 'Shorter', action: 'shorten' },
    { id: 'expand', label: 'Expand', action: 'expand' },
  ],
  sticky: [
    { id: 'sticky', label: 'Draft', action: 'sticky' },
    { id: 'improve', label: 'Polish', action: 'improve' },
    { id: 'shorten', label: 'Shorter', action: 'shorten' },
  ],
  reminder: [
    { id: 'reminder', label: 'Parse Time', action: 'reminder' },
    { id: 'improve', label: 'Polish', action: 'improve' },
    { id: 'shorten', label: 'Shorter', action: 'shorten' },
  ],
  plan: [
    { id: 'checklist', label: 'Checklist', action: 'checklist' },
    { id: 'expand', label: 'More Steps', action: 'expand' },
    { id: 'shorten', label: 'Condense', action: 'shorten' },
  ],
  message: [
    { id: 'draft', label: 'Draft', action: 'draft' },
    { id: 'reply', label: 'Reply', action: 'reply' },
    { id: 'improve', label: 'Polish', action: 'improve' },
    { id: 'shorten', label: 'Shorter', action: 'shorten' },
  ],
  group: [
    { id: 'draft', label: 'Topic Brief', action: 'draft' },
    { id: 'improve', label: 'Polish', action: 'improve' },
    { id: 'shorten', label: 'Recap', action: 'shorten' },
  ],
  handoff: [
    { id: 'handoff', label: 'Write Spec', action: 'handoff' },
    { id: 'improve', label: 'Polish', action: 'improve' },
    {
      id: 'guardrails',
      label: 'Add Guardrails',
      action: 'handoff',
      promptOverride: 'Add explicit safety guardrails, verification checks, and rollback boundaries.',
    },
    { id: 'shorten', label: 'Shorter', action: 'shorten' },
  ],
};

function normalizeSentence(input: string): string {
  const cleaned = input.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const capitalized = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  return /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`;
}

function inferStickyColor(text: string): StickyColor {
  const lower = text.toLowerCase();
  if (/urgent|asap|bug|fix|error|blocker/.test(lower)) return 'rose';
  if (/done|ship|idea|win|launch/.test(lower)) return 'mint';
  if (/meet|call|sync|today/.test(lower)) return 'sun';
  if (/spec|doc|note|read|api|code/.test(lower)) return 'sky';
  if (/ai|agent|design|prompt|model/.test(lower)) return 'lavender';
  return 'peach';
}

function parseOfflineReminderDueAt(prompt: string): { dueAt?: string; cleanTitle: string } {
  const now = new Date();
  const text = prompt.trim();
  const lower = text.toLowerCase();

  // "in Xm / in X min / in Xh / in Xd"
  const relMatch = lower.match(
    /in\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\b/i,
  );
  if (relMatch) {
    const qty = Number.parseInt(relMatch[1], 10);
    const unit = relMatch[2].toLowerCase();
    let ms = qty * 60_000;
    if (unit.startsWith('s')) ms = qty * 1000;
    else if (unit.startsWith('h')) ms = qty * 3_600_000;
    else if (unit.startsWith('d')) ms = qty * 86_400_000;
    const target = new Date(now.getTime() + ms);
    const cleanTitle = text
      .replace(relMatch[0], '')
      .replace(/\b(remind me|to)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    return { dueAt: target.toISOString(), cleanTitle: cleanTitle || text };
  }

  // "tomorrow at HH:MM"
  const tomorrowMatch = lower.match(/tomorrow(?:\s+at)?\s*(\d{1,2})(?::(\d{2}))?/i);
  if (tomorrowMatch) {
    const hour = Math.min(23, Number.parseInt(tomorrowMatch[1], 10));
    const minute = tomorrowMatch[2] ? Math.min(59, Number.parseInt(tomorrowMatch[2], 10)) : 0;
    const target = new Date(now);
    target.setDate(target.getDate() + 1);
    target.setHours(hour, minute, 0, 0);
    const cleanTitle = text
      .replace(tomorrowMatch[0], '')
      .replace(/\b(remind me|to)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    return { dueAt: target.toISOString(), cleanTitle: cleanTitle || text };
  }

  // "at HH:MM"
  const timeMatch = lower.match(/\bat\s*(\d{1,2}):(\d{2})\b/i);
  if (timeMatch) {
    const hour = Math.min(23, Number.parseInt(timeMatch[1], 10));
    const minute = Math.min(59, Number.parseInt(timeMatch[2], 10));
    const target = new Date(now);
    target.setHours(hour, minute, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    const cleanTitle = text
      .replace(timeMatch[0], '')
      .replace(/\b(remind me|to)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    return { dueAt: target.toISOString(), cleanTitle: cleanTitle || text };
  }

  // Default 15m from now
  const fallback = new Date(now.getTime() + 15 * 60_000);
  const cleanTitle = text
    .replace(/\b(remind me|to)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { dueAt: fallback.toISOString(), cleanTitle: cleanTitle || text };
}

function buildOfflineChecklist(source: string): ChecklistStep[] {
  const parts = source
    .split(/\n|;|•|\d+\.\s+/)
    .map((s) => s.replace(/^[-*]\s*/, '').trim())
    .filter((s) => s.length > 2);

  const items =
    parts.length >= 2
      ? parts.slice(0, 7)
      : [
          `Define scope for: ${source.slice(0, 60)}`,
          'Gather required inputs & verify constraints',
          'Execute core implementation / draft',
          'Review, test & verify final outcome',
        ];

  return items.map((text, idx) => ({
    id: `step_${Date.now().toString(36)}_${idx}`,
    text: text.charAt(0).toUpperCase() + text.slice(1),
    done: false,
  }));
}

export function runOfflineAiAssist(req: AiAssistRequest): AiAssistResponse {
  const sourceText = (req.currentBody?.trim() || req.prompt.trim() || req.currentTitle?.trim() || '').trim();
  const titleHint = req.currentTitle?.trim() || req.prompt.trim().slice(0, 64) || 'Draft';

  if (req.mode === 'reminder' || req.action === 'reminder') {
    const parsed = parseOfflineReminderDueAt(req.prompt || sourceText);
    return {
      title: parsed.cleanTitle.slice(0, 90),
      text: parsed.cleanTitle,
      dueAt: parsed.dueAt,
      providerUsed: 'local-offline',
    };
  }

  if (req.mode === 'plan' || req.action === 'checklist') {
    const checklist = buildOfflineChecklist(req.prompt.trim() || sourceText);
    return {
      title: titleHint,
      text: checklist.map((s, i) => `${i + 1}. ${s.text}`).join('\n'),
      checklist,
      providerUsed: 'local-offline',
    };
  }

  if (req.mode === 'sticky' || req.action === 'sticky') {
    const clean = normalizeSentence(sourceText);
    const shortTitle = (req.currentTitle?.trim() || clean).split(/[.!?\n]/)[0].slice(0, 44) || 'Quick Sticky';
    const body = clean.length > 130 ? `${clean.slice(0, 127)}…` : clean;
    return {
      title: shortTitle,
      text: body,
      stickyColor: inferStickyColor(`${shortTitle} ${body}`),
      providerUsed: 'local-offline',
    };
  }

  if (req.action === 'shorten') {
    const base = req.currentBody?.trim() || req.prompt.trim();
    const sentences = base
      .split(/(?<=[.!?])\s+|\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const condensed =
      sentences.length > 1 ? sentences.slice(0, Math.max(1, Math.ceil(sentences.length / 2))).join(' ') : base.slice(0, 140);
    return {
      title: req.currentTitle?.trim() || undefined,
      text: normalizeSentence(condensed),
      providerUsed: 'local-offline',
    };
  }

  if (req.action === 'expand') {
    const base = normalizeSentence(sourceText);
    const expanded = `${base}\n\nKey Details:\n- Objective: ${req.prompt.trim() || titleHint}\n- Next Steps: Confirm priorities, validate edge cases, and share progress.`;
    return {
      title: req.currentTitle?.trim() || titleHint,
      text: expanded,
      providerUsed: 'local-offline',
    };
  }

  if (req.action === 'translate') {
    const label = req.targetLanguage?.trim() || 'English';
    return {
      title: req.currentTitle?.trim() || undefined,
      text: `[${label}] ${sourceText}\n(Connect daemon AI provider for full neural translation.)`,
      providerUsed: 'local-offline',
    };
  }

  if (req.mode === 'handoff' || req.action === 'handoff') {
    const baseGoal = normalizeSentence(req.currentBody?.trim() || req.prompt.trim());
    const guardrails = [
      '1. Inspect relevant files/state first (read-only) before modifying anything.',
      '2. Keep edits minimal, scoped, and reversible.',
      '3. Run build/tests to verify before reporting completion.',
      '4. Stop and request approval if destructive actions or ambiguities arise.',
    ].join('\n');
    return {
      title: titleHint,
      text: `Objective:\n${baseGoal}\n\nExecution & Guardrails:\n${guardrails}`,
      providerUsed: 'local-offline',
    };
  }

  if (req.mode === 'message' || req.action === 'reply') {
    const greeting =
      req.tone === 'friendly' || req.tone === 'casual'
        ? 'Hi there,'
        : req.tone === 'technical'
          ? 'Hello,'
          : 'Hi,';
    const signoff = req.tone === 'friendly' || req.tone === 'casual' ? 'Best,' : 'Best regards,';
    const bodyCore = normalizeSentence(
      req.action === 'reply'
        ? req.prompt.trim() || 'Thanks for the update — I have reviewed the details and will follow up shortly.'
        : req.currentBody?.trim() || req.prompt.trim(),
    );
    const subject =
      req.currentTitle?.trim() ||
      (req.action === 'reply' ? 'Re: Follow-up' : req.prompt.trim().slice(0, 60) || 'Quick update');
    return {
      subject,
      title: subject,
      text: `${greeting}\n\n${bodyCore}\n\n${signoff}`,
      providerUsed: 'local-offline',
    };
  }

  // Default note / improve / draft / custom
  const formatted = req.currentBody?.trim()
    ? req.currentBody
        .split(/\n+/)
        .map((line) => normalizeSentence(line))
        .filter(Boolean)
        .join('\n\n')
    : normalizeSentence(req.prompt.trim());

  return {
    title: req.currentTitle?.trim() || req.prompt.trim().slice(0, 64) || 'Note',
    text: formatted,
    providerUsed: 'local-offline',
  };
}

export async function invokeAiAssist(
  req: AiAssistRequest,
  daemonOnline: boolean,
): Promise<AiAssistResponse> {
  if (!daemonOnline) {
    return runOfflineAiAssist(req);
  }
  return daemonApi.aiAssist(req);
}

export function AiAssistBar({
  mode,
  persistKey,
  daemonOnline = true,
  compact = true,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  triggerLabel = 'AI Assist',
  placeholder = 'Ask AI to write or refine…',
  defaultAction,
  actions,
  showTone = true,
  currentTitle,
  currentBody,
  context,
  externalProviderUsed,
  externalLoading = false,
  externalError = null,
  onApply,
  className,
}: AiAssistBarProps) {
  const jobKey = persistKey ?? `${mode}:${triggerLabel}`;
  const snapshot = useSyncExternalStore(
    useCallback((cb) => subscribeAiAssist(jobKey, cb), [jobKey]),
    () => getAiAssistSnapshot(jobKey),
    () => getAiAssistSnapshot(jobKey),
  );
  const { prompt, loading, error, providerUsed, appliedFlash } = snapshot;
  const isOpen = controlledOpen ?? snapshot.open ?? (!compact || defaultOpen);
  const setOpen = (next: boolean) => {
    setAiAssistOpen(jobKey, next);
    onOpenChange?.(next);
  };
  const setPrompt = (next: string) => setAiAssistPrompt(jobKey, next);
  const setError = (next: string | null) => setAiAssistError(jobKey, next);

  const chips = actions ?? DEFAULT_ACTIONS_BY_MODE[mode];
  const initialChip =
    (defaultAction ? chips.find((c) => c.action === defaultAction) : undefined) ?? chips[0];
  const [selectedChipId, setSelectedChipId] = useState<string>(initialChip?.id ?? 'draft');
  const [selectedAction, setSelectedAction] = useState<AiAssistAction>(
    defaultAction ?? initialChip?.action ?? 'draft',
  );
  const [tone, setTone] = useState<AiAssistTone>('concise');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const latestOnApplyRef = useRef(onApply);
  latestOnApplyRef.current = onApply;

  useEffect(() => {
    return registerAiAssistApply(jobKey, (res) => latestOnApplyRef.current(res));
  }, [jobKey]);

  useEffect(() => {
    if (externalProviderUsed) {
      setAiAssistProvider(jobKey, externalProviderUsed);
    }
  }, [externalProviderUsed, jobKey]);

  const theme = useResolvedModeTheme(mode);
  const effectiveLoading = loading || externalLoading;
  const effectiveError = error ?? externalError;

  const executeAssist = async (actionOverride?: AiAssistAction, promptOverride?: string, targetLang?: string) => {
    const actionToUse = actionOverride ?? selectedAction;
    const rawPrompt = (promptOverride ?? prompt).trim();
    const fallbackPrompt =
      rawPrompt ||
      (currentBody?.trim()
        ? `${actionToUse} the existing ${mode} content`
        : currentTitle?.trim()
          ? `${actionToUse} for "${currentTitle.trim()}"`
          : '');

    if (!fallbackPrompt) {
      inputRef.current?.focus();
      setError('Enter a brief prompt or provide existing text first.');
      return;
    }

    const trimmedTitle = currentTitle?.trim().slice(0, 300);
    const trimmedBody = currentBody?.trim().slice(0, 8000);
    const trimmedContext = context?.trim().slice(0, 4000);

    const req: AiAssistRequest = {
      mode,
      action: actionToUse,
      prompt: fallbackPrompt.slice(0, 4000),
      ...(trimmedTitle ? { currentTitle: trimmedTitle } : {}),
      ...(trimmedBody ? { currentBody: trimmedBody } : {}),
      ...(trimmedContext ? { context: trimmedContext } : {}),
      tone,
      ...(targetLang ? { targetLanguage: targetLang } : {}),
    };

    await startAiAssistJob(jobKey, req, daemonOnline, {
      clearPromptOnSuccess: promptOverride === undefined && Boolean(prompt.trim()),
      invokeFn: invokeAiAssist,
    });
  };

  const handleChipClick = (chip: AiActionChip) => {
    setSelectedChipId(chip.id);
    setSelectedAction(chip.action);
    const hasContent = Boolean(prompt.trim() || currentBody?.trim() || currentTitle?.trim() || chip.promptOverride);
    if (hasContent) {
      void executeAssist(chip.action, chip.promptOverride, chip.targetLanguage);
    } else {
      inputRef.current?.focus();
    }
  };

  const handlePromptKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      void executeAssist();
    }
  };

  return (
    <div className={cn('w-full', className)}>
      {compact && !isOpen ? (
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl px-2.5 py-1 text-[11px] font-semibold transition hover:brightness-110"
            style={{
              background: '#17181f',
              color: theme.accentHex,
              border: `1px solid ${theme.accentHex}55`,
              boxShadow: `0 0 16px -6px ${theme.glowRgba}`,
            }}
          >
            <Sparkles size={11} />
            <span>{triggerLabel}</span>
          </button>

          {providerUsed && (
            <span className="font-mono-axiom rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[9px] text-slate-300">
              {providerUsed}
            </span>
          )}
        </div>
      ) : (
        <AnimatePresence initial={false}>
          <motion.div
            initial={{ opacity: 0, y: -4, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.98 }}
            transition={SPRING_COZY}
            className="rounded-2xl p-2.5 backdrop-blur-xl"
            style={{
              background: 'linear-gradient(155deg, rgba(23, 24, 31, 0.96), rgba(17, 18, 22, 0.98))',
              border: `1px solid ${theme.accentHex}60`,
              boxShadow: `0 8px 24px -10px rgba(0,0,0,0.75), 0 0 20px -8px ${theme.glowRgba}`,
            }}
          >
            {/* Header row: Label + Provider Badge + Tone Pills + Close */}
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5">
                <Sparkles size={12} style={{ color: theme.accentHex }} />
                <span
                  className="font-mono-axiom text-[10px] font-bold uppercase tracking-[0.14em]"
                  style={{ color: theme.accentHex }}
                >
                  {triggerLabel}
                </span>
                {providerUsed && (
                  <span
                    className="font-mono-axiom rounded-md px-1.5 py-0.5 text-[9px] font-semibold"
                    style={{
                      background:
                        providerUsed === 'local-offline'
                          ? 'rgba(251, 191, 36, 0.16)'
                          : theme.softTintRgba,
                      color: providerUsed === 'local-offline' ? '#fbbf24' : theme.accentHex,
                    }}
                  >
                    {providerUsed}
                  </span>
                )}
                {appliedFlash && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-emerald-400">
                    <Check size={10} />
                    <span>Applied</span>
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1">
                {showTone && (
                  <div className="inline-flex rounded-lg bg-[#111216] p-0.5 border border-white/[0.06]">
                    {TONE_OPTIONS.map((t) => (
                      <button
                        key={t.value}
                        type="button"
                        onClick={() => setTone(t.value)}
                        className={cn(
                          'cursor-pointer rounded-md px-1.5 py-0.5 text-[9px] font-semibold transition',
                          tone === t.value
                            ? 'text-slate-950'
                            : 'text-slate-400 hover:text-white',
                        )}
                        style={
                          tone === t.value
                            ? { background: theme.accentHex }
                            : undefined
                        }
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                )}

                {compact && (
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    title="Collapse AI Assist"
                    className="cursor-pointer rounded-lg p-1 text-slate-400 hover:bg-white/[0.08] hover:text-white"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>

            {/* 1-click Mode Action Chips */}
            <div className="mt-2 flex flex-wrap items-center gap-1">
              {chips.map((chip) => {
                const active = selectedChipId === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    disabled={effectiveLoading}
                    onClick={() => handleChipClick(chip)}
                    className={cn(
                      'cursor-pointer rounded-full px-2 py-0.5 text-[10px] font-semibold transition disabled:opacity-50',
                      active ? 'text-white' : 'text-slate-300 hover:text-white',
                    )}
                    style={{
                      background: active ? theme.softTintRgba : 'rgba(255, 255, 255, 0.05)',
                      border: `1px solid ${active ? `${theme.accentHex}70` : 'rgba(255, 255, 255, 0.08)'}`,
                      color: active ? theme.accentHex : undefined,
                    }}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>

            {/* Prompt Input + Generate Button */}
            <div className="mt-2 flex items-center gap-1.5">
              <input
                ref={inputRef}
                type="text"
                value={prompt}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={handlePromptKeyDown}
                placeholder={placeholder}
                className="flex-1 rounded-xl bg-[#111216] px-2.5 py-1.5 text-[11px] text-white placeholder:text-slate-500 focus:outline-none"
                style={{ border: '1px solid rgba(255, 255, 255, 0.08)' }}
              />
              <button
                type="button"
                disabled={effectiveLoading}
                onClick={() => void executeAssist()}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] font-bold text-slate-950 transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
                style={{
                  background: `linear-gradient(135deg, ${theme.accentHex}, ${theme.secondaryHex})`,
                }}
              >
                {effectiveLoading ? (
                  <>
                    <Loader2 size={11} className="animate-spin" />
                    <span>Thinking…</span>
                  </>
                ) : (
                  <>
                    <Sparkles size={11} />
                    <span>Generate</span>
                  </>
                )}
              </button>
            </div>

            {effectiveError && (
              <p className="mt-1.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-300">
                {effectiveError}
              </p>
            )}
          </motion.div>
        </AnimatePresence>
      )}
    </div>
  );
}
