import { useState } from 'react';
import { motion } from 'motion/react';
import { Loader2, Plus, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import { MODE_THEMES, type ChecklistStep, type WorkspaceItem } from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';
import { playClickTick } from '../../lib/sound';
import { cn } from '../../lib/cn';
import { AiAssistBar, invokeAiAssist } from './AiAssistBar';

interface PlanWorkspaceProps {
  items: WorkspaceItem[];
  daemonOnline?: boolean;
  onCreatePlan?: (title: string, body: string, checklist: ChecklistStep[]) => Promise<void>;
  onUpdateChecklist: (itemId: string, checklist: ChecklistStep[]) => Promise<void>;
  onAnchorVm: (itemId: string) => Promise<void>;
  onDelete: (itemId: string) => Promise<void>;
}

export function PlanWorkspace({
  items,
  daemonOnline = true,
  onCreatePlan,
  onUpdateChecklist,
  onAnchorVm,
  onDelete,
}: PlanWorkspaceProps) {
  const [newSteps, setNewSteps] = useState<Record<string, string>>({});
  const [generatingStepsId, setGeneratingStepsId] = useState<string | null>(null);
  const [aiStepsError, setAiStepsError] = useState<string | null>(null);
  const theme = MODE_THEMES.plan;

  const normalizeStepsFromText = (text: string, prefix: string): ChecklistStep[] => {
    const lines = text
      .split(/\n|;|•/)
      .map((s) => s.replace(/^\s*(?:\d+[.)]|[-*])\s*/, '').trim())
      .filter((s) => s.length > 0);
    return lines.map((line, idx) => ({
      id: `${prefix}_${Date.now().toString(36)}_${idx}`,
      text: line,
      done: false,
    }));
  };

  const handleAiStepsForPlan = async (item: WorkspaceItem) => {
    if (generatingStepsId) return;
    setAiStepsError(null);
    setGeneratingStepsId(item.id);
    try {
      const existingSteps = item.checklist ?? [];
      const customHint = (newSteps[item.id] ?? '').trim();
      const res = await invokeAiAssist(
        {
          mode: 'plan',
          action: 'checklist',
          prompt: (
            customHint ||
            `Generate 3-5 additional actionable checklist steps for "${item.title}" without repeating existing steps.`
          ).slice(0, 4000),
          currentTitle: item.title.slice(0, 300),
          currentBody: existingSteps
            .map((s, i) => `${i + 1}. ${s.text}`)
            .join('\n')
            .slice(0, 8000),
          context: item.body?.slice(0, 4000),
          tone: 'concise',
        },
        daemonOnline,
      );

      const generated: ChecklistStep[] =
        res.checklist && res.checklist.length > 0
          ? res.checklist.map((s, idx) => ({
              id: `step_${Date.now().toString(36)}_${idx}`,
              text: s.text,
              done: false,
            }))
          : normalizeStepsFromText(res.text, 'step');

      if (generated.length > 0) {
        const existingLower = new Set(existingSteps.map((s) => s.text.trim().toLowerCase()));
        const uniqueNew = generated.filter((s) => !existingLower.has(s.text.trim().toLowerCase()));
        const toAppend = uniqueNew.length > 0 ? uniqueNew : generated;
        setNewSteps((prev) => ({ ...prev, [item.id]: '' }));
        await onUpdateChecklist(item.id, [...existingSteps, ...toAppend]);
      }
    } catch (err) {
      setAiStepsError(err instanceof Error ? err.message : 'AI step generation failed');
    } finally {
      setGeneratingStepsId(null);
    }
  };

  const toggleStep = async (item: WorkspaceItem, stepId: string) => {
    playClickTick();
    const steps = item.checklist ?? [];
    const updated = steps.map((s) => (s.id === stepId ? { ...s, done: !s.done } : s));
    await onUpdateChecklist(item.id, updated);
  };

  const addStep = async (item: WorkspaceItem) => {
    const label = (newSteps[item.id] ?? '').trim();
    if (!label) return;
    const steps = item.checklist ?? [];
    const next: ChecklistStep[] = [
      ...steps,
      { id: `step_${Date.now().toString(36)}`, text: label, done: false },
    ];
    setNewSteps((prev) => ({ ...prev, [item.id]: '' }));
    await onUpdateChecklist(item.id, next);
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* AI Generate Plan bar (always available, even with 0 plans) */}
      <AiAssistBar
        mode="plan"
        daemonOnline={daemonOnline}
        compact
        triggerLabel="AI Generate Plan"
        placeholder="Describe a goal or project to break into checklist steps…"
        defaultAction="checklist"
        onApply={async (res) => {
          if (!onCreatePlan) return;
          const steps =
            res.checklist && res.checklist.length > 0
              ? res.checklist.map((s, idx) => ({
                  id: s.id || `step_${Date.now().toString(36)}_${idx}`,
                  text: s.text,
                  done: Boolean(s.done),
                }))
              : normalizeStepsFromText(res.text, 'step');
          await onCreatePlan(res.title || 'AI Action Plan', res.text, steps);
        }}
      />

      {aiStepsError && (
        <p className="rounded-xl border border-rose-400/35 bg-rose-500/12 px-2.5 py-1.5 text-[11px] text-rose-300">
          {aiStepsError}
        </p>
      )}

      {items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
          <p className="text-xs font-semibold text-[var(--text-primary)]">No active plans yet</p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Use AI Generate Plan above or type a multi-step plan in Magic Input.
          </p>
        </div>
      ) : (
        items.map((item) => {
        const steps = item.checklist ?? [];
        const completedCount = steps.filter((s) => s.done).length;
        const pct = steps.length > 0 ? Math.round((completedCount / steps.length) * 100) : 0;

        return (
          <motion.div
            key={item.id}
            layout
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={SPRING_COZY}
            className="group rounded-2xl p-3"
            style={{
              background: 'var(--surface-card)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span
                    className="font-mono-axiom rounded-md px-1.5 py-0.5 text-[9px] font-bold"
                    style={{ background: theme.softTintRgba, color: theme.accentHex }}
                  >
                    {completedCount}/{steps.length} · {pct}%
                  </span>
                  {item.dkgUal && (
                    <span className="font-mono-axiom text-[9px] text-emerald-400">
                      ● VM Anchored
                    </span>
                  )}
                </div>
                <h3 className="mt-1 text-[13px] font-bold text-[var(--text-primary)]">
                  {item.title}
                </h3>
              </div>

              <div className="flex items-center gap-1">
                {!item.dkgUal && (
                  <button
                    type="button"
                    title="Anchor plan to Verifiable Memory"
                    onClick={() => void onAnchorVm(item.id)}
                    className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-0 transition hover:text-sky-400 group-hover:opacity-100"
                  >
                    <ShieldCheck size={13} />
                  </button>
                )}
                <button
                  type="button"
                  title="Delete plan"
                  onClick={() => void onDelete(item.id)}
                  className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-0 transition hover:text-rose-400 group-hover:opacity-100"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>

            {/* Progress bar */}
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-chip)]">
              <motion.div
                className="h-full rounded-full"
                initial={false}
                animate={{ width: `${pct}%` }}
                transition={SPRING_COZY}
                style={{
                  background: `linear-gradient(90deg, ${theme.accentHex}, ${theme.secondaryHex})`,
                }}
              />
            </div>

            {/* Interactive checklist with animated SVG pathLength checkmarks */}
            <div className="mt-2.5 flex flex-col gap-1.5">
              {steps.map((step) => (
                <button
                  key={step.id}
                  type="button"
                  onClick={() => void toggleStep(item, step.id)}
                  className="flex cursor-pointer items-center gap-2 rounded-xl px-2 py-1 text-left transition hover:bg-[var(--surface-chip)]"
                >
                  <span
                    className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md border transition"
                    style={{
                      borderColor: step.done ? theme.accentHex : 'var(--border-strong)',
                      backgroundColor: step.done ? `${theme.accentHex}24` : 'transparent',
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
                      <motion.path
                        d="M2.5 7.2L5.6 10.3L11.5 3.8"
                        stroke={theme.accentHex}
                        strokeWidth="2.1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        initial={false}
                        animate={{ pathLength: step.done ? 1 : 0, opacity: step.done ? 1 : 0 }}
                        transition={{ duration: 0.25, ease: 'easeOut' }}
                      />
                    </svg>
                  </span>
                  <span
                    className={cn(
                      'text-xs transition',
                      step.done ? 'line-through text-[var(--text-muted)]' : 'text-[var(--text-primary)]',
                    )}
                  >
                    {step.text}
                  </span>
                </button>
              ))}
            </div>

            {/* Inline add step */}
            <div className="mt-2 flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2">
              <input
                type="text"
                value={newSteps[item.id] ?? ''}
                onChange={(e) => setNewSteps((p) => ({ ...p, [item.id]: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void addStep(item);
                  }
                }}
                placeholder="Add step…"
                className="flex-1 bg-transparent text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
              <button
                type="button"
                disabled={generatingStepsId === item.id}
                onClick={() => void handleAiStepsForPlan(item)}
                title="Generate additional steps with AI"
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-semibold transition hover:brightness-110 disabled:opacity-50"
                style={{
                  background: 'rgba(255,255,255,0.06)',
                  color: theme.accentHex,
                  border: `1px solid ${theme.accentHex}44`,
                }}
              >
                {generatingStepsId === item.id ? (
                  <Loader2 size={10} className="animate-spin" />
                ) : (
                  <Sparkles size={10} />
                )}
                <span>AI Steps</span>
              </button>
              <button
                type="button"
                onClick={() => void addStep(item)}
                className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg px-2 py-0.5 text-[10px] font-semibold"
                style={{ background: theme.softTintRgba, color: theme.accentHex }}
              >
                <Plus size={11} />
                <span>Add</span>
              </button>
            </div>
          </motion.div>
        );
      })
      )}
    </div>
  );
}
