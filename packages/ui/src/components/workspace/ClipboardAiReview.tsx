// SPDX-License-Identifier: GPL-3.0-or-later
import { Loader2, X } from 'lucide-react';
import type { ClipboardAiState } from '../../lib/clipboardAi';

interface ClipboardAiReviewProps {
  state: ClipboardAiState;
  saving: boolean;
  onSave: () => void;
  onRetry: () => void;
  onDiscard: () => void;
}

/** The result of "Summarize" or "Translate", shown for review. Nothing is saved until asked. */
export function ClipboardAiReview({ state, saving, onSave, onRetry, onDiscard }: ClipboardAiReviewProps) {
  const verb = state.action === 'summarize' ? 'Summary' : 'Translation';
  return (
    <div
      data-testid="clipboard-ai-review"
      role={state.status === 'error' ? 'alert' : 'status'}
      aria-live="polite"
      className="rounded-xl border border-white/[0.1] bg-[#17181f] px-2.5 py-2 transition-colors duration-150 motion-safe:animate-[fade-in_140ms_ease-out]"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="font-mono-axiom flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-300">
          {state.status === 'working' && <Loader2 size={11} className="animate-spin" />}
          <span>
            {state.status === 'working'
              ? `${state.action === 'summarize' ? 'Summarizing' : 'Translating'} clipboard…`
              : state.status === 'ready'
                ? `${verb} · not saved yet`
                : `No ${verb.toLowerCase()}`}
          </span>
        </p>
        <button
          type="button"
          onClick={onDiscard}
          aria-label="Close clipboard result"
          className="cursor-pointer rounded p-0.5 text-slate-400 transition-colors duration-150 hover:text-white"
        >
          <X size={12} />
        </button>
      </div>

      {state.status === 'ready' && (
        <>
          <p className="cozy-scroll mt-1.5 max-h-28 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[11px] leading-relaxed text-white">
            {state.text}
          </p>
          <p className="font-mono-axiom mt-1 text-[9px] text-slate-400">
            Written by {state.provider}. Check it before you use it.
          </p>
          <div className="mt-1.5 flex items-center gap-1.5">
            <button
              type="button"
              disabled={saving}
              onClick={onSave}
              className="cursor-pointer rounded-lg bg-white px-2.5 py-1 text-[10px] font-bold text-slate-950 transition-[opacity,transform] duration-150 hover:brightness-105 active:scale-[0.98] disabled:cursor-wait disabled:opacity-60"
            >
              {saving ? 'Saving…' : 'Save as note'}
            </button>
            <button
              type="button"
              onClick={() => void navigator.clipboard?.writeText(state.text ?? '').catch(() => {})}
              className="cursor-pointer rounded-lg bg-white/[0.08] px-2.5 py-1 text-[10px] font-semibold text-white transition-colors duration-150 hover:bg-white/[0.14]"
            >
              Copy
            </button>
            <button
              type="button"
              onClick={onDiscard}
              className="cursor-pointer rounded-lg px-2 py-1 text-[10px] font-semibold text-slate-300 transition-colors duration-150 hover:text-white"
            >
              Discard
            </button>
          </div>
        </>
      )}

      {state.status === 'error' && (
        <>
          <p className="mt-1.5 text-[11px] leading-relaxed text-amber-200">{state.message}</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-1.5 cursor-pointer rounded-lg bg-white/[0.08] px-2.5 py-1 text-[10px] font-semibold text-white transition-colors duration-150 hover:bg-white/[0.14]"
          >
            Try again
          </button>
        </>
      )}

      {state.saveError && <p className="mt-1.5 text-[11px] text-rose-300">{state.saveError}</p>}
    </div>
  );
}
