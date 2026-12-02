// SPDX-License-Identifier: GPL-3.0-or-later
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';

/**
 * `loading`: nothing has been read yet. `unreachable`: it could not be read.
 * `unauthorized`: the service answered 401/403. `stale`: it was read, then the connection dropped.
 */
export type ConnectionNoticeState = 'loading' | 'unreachable' | 'unauthorized' | 'stale';

interface ConnectionNoticeProps {
  state: ConnectionNoticeState;
  retrying: boolean;
  onRetry: () => void;
}

function RetryButton({ retrying, onRetry }: Pick<ConnectionNoticeProps, 'retrying' | 'onRetry'>) {
  return (
    <button
      type="button"
      onClick={onRetry}
      disabled={retrying}
      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-white/[0.1] px-2.5 py-1 text-[11px] font-bold text-white transition-colors duration-200 hover:bg-white/[0.16] disabled:cursor-wait disabled:opacity-60 motion-reduce:transition-none"
    >
      <RefreshCw
        size={11}
        className={retrying ? 'animate-spin motion-reduce:animate-none' : undefined}
      />
      <span>{retrying ? 'Trying…' : 'Retry'}</span>
    </button>
  );
}

export function ConnectionNotice({ state, retrying, onRetry }: ConnectionNoticeProps) {
  if (state === 'loading') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex flex-col gap-2"
        data-testid="connection-loading"
      >
        <p className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-400">
          <Loader2 size={12} className="animate-spin motion-reduce:animate-none" />
          <span>Loading your saved items…</span>
        </p>
        {[0, 1, 2].map((row) => (
          <div
            key={row}
            aria-hidden="true"
            className="h-14 rounded-2xl border border-white/[0.06] bg-white/[0.03]"
          />
        ))}
      </div>
    );
  }

  if (state === 'unauthorized') {
    return (
      <div
        role="alert"
        data-testid="connection-unauthorized"
        className="flex flex-col items-center gap-2 rounded-2xl border border-amber-400/30 bg-amber-400/[0.07] px-4 py-7 text-center"
      >
        <AlertTriangle size={20} className="text-amber-300/90" />
        <p className="text-xs font-bold text-white">
          DKG Sidekick&apos;s background service rejected authentication
        </p>
        <p className="text-[11px] leading-relaxed text-amber-100/80">
          The service is running, but this window&apos;s device bearer token was rejected (HTTP 401). Check your connection token in Settings or retry.
        </p>
        <RetryButton retrying={retrying} onRetry={onRetry} />
      </div>
    );
  }

  if (state === 'unreachable') {
    return (
      <div
        role="alert"
        data-testid="connection-unreachable"
        className="flex flex-col items-center gap-2 rounded-2xl border border-amber-400/30 bg-amber-400/[0.07] px-4 py-7 text-center"
      >
        <AlertTriangle size={20} className="text-amber-300/90" />
        <p className="text-xs font-bold text-white">
          Can&apos;t reach DKG Sidekick&apos;s background service
        </p>
        <p className="text-[11px] leading-relaxed text-amber-100/80">
          Your saved items can&apos;t be shown right now. Nothing new is saved until the service is back.
        </p>
        <RetryButton retrying={retrying} onRetry={onRetry} />
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-testid="connection-stale"
      className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-amber-400/30 bg-amber-400/[0.07] px-2.5 py-2"
    >
      <p className="min-w-0 text-[11px] leading-snug text-amber-100/90">
        <span className="font-bold">Can&apos;t reach DKG Sidekick&apos;s background service.</span> This
        list may be out of date, and changes are not saved.
      </p>
      <RetryButton retrying={retrying} onRetry={onRetry} />
    </div>
  );
}
