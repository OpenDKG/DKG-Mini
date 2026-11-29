// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react';
import { Clock, HardDrive, Inbox, RefreshCw, Send, ShieldCheck } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { DeliveryKind, DeliveryState } from '../../lib/itemState';

const LOOK: Record<DeliveryKind, { icon: typeof Clock; className: string }> = {
  device: { icon: HardDrive, className: 'bg-white/[0.05] text-slate-300' },
  private_unsent: { icon: HardDrive, className: 'bg-white/[0.05] text-slate-300' },
  waiting: { icon: Clock, className: 'bg-amber-400/15 text-amber-300' },
  sent_to_node: { icon: Send, className: 'bg-sky-400/15 text-sky-300' },
  received: { icon: Inbox, className: 'bg-white/[0.06] text-slate-200' },
  verifiable: { icon: ShieldCheck, className: 'bg-emerald-500/15 text-emerald-300' },
};

interface DeliveryBadgeProps {
  state: DeliveryState;
  /** Offered only while the item is waiting to sync. */
  onRetry?: () => Promise<void> | void;
}

export function DeliveryBadge({ state, onRetry }: DeliveryBadgeProps) {
  const [retrying, setRetrying] = useState(false);
  const { icon: Icon, className } = LOOK[state.kind];

  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <span
        data-testid="delivery-badge"
        data-delivery={state.kind}
        title={state.detail}
        aria-label={`${state.label}. ${state.detail}`}
        className={cn(
          'font-mono-axiom inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[9px] font-semibold transition-colors duration-200 motion-reduce:transition-none',
          className,
        )}
      >
        <Icon size={9} aria-hidden="true" />
        <span>{state.label}</span>
      </span>
      {state.canRetry && onRetry && (
        // A span with a button role, because some cards wrap their header in a button.
        <span
          role="button"
          tabIndex={0}
          aria-disabled={retrying}
          title="Ask the background service to sync now"
          onClick={async (e) => {
            e.stopPropagation();
            if (retrying) return;
            setRetrying(true);
            try {
              await onRetry();
            } finally {
              setRetrying(false);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              (e.currentTarget as HTMLSpanElement).click();
            }
          }}
          className="font-mono-axiom inline-flex cursor-pointer items-center gap-0.5 rounded bg-white/[0.08] px-1.5 py-0.5 text-[9px] font-bold text-white transition-colors duration-200 hover:bg-white/[0.16] motion-reduce:transition-none"
        >
          <RefreshCw
            size={9}
            className={retrying ? 'animate-spin motion-reduce:animate-none' : undefined}
          />
          <span>Retry</span>
        </span>
      )}
    </span>
  );
}
