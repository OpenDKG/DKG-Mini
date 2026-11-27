import { useState } from 'react';
import { motion } from 'motion/react';
import { Loader2, Pin, Plus, Sparkles, Trash2 } from 'lucide-react';
import {
  STICKY_COLORS,
  type ActorIdentity,
  type StickyColor,
  type StickyMeta,
  type WorkspaceItem,
} from '@dkg-mini/shared';
import { SPRING_COZY, STICKY_PALETTE } from '../../lib/theme';
import { cn } from '../../lib/cn';
import { AiAssistBar, invokeAiAssist } from './AiAssistBar';
import { TeamRecipientPicker, type TeamRecipientPickerValue } from './TeamRecipientPicker';

interface StickyWorkspaceProps {
  items: WorkspaceItem[];
  selfIdentity: ActorIdentity;
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  daemonOnline?: boolean;
  onUpdateSticky: (id: string, sticky: StickyMeta) => Promise<void>;
  onUpdateStickyContent?: (id: string, title: string, body: string) => Promise<void>;
  onQuickCreate: (color: StickyColor, target?: TeamRecipientPickerValue) => Promise<void>;
  onCreateAiSticky?: (
    title: string,
    body: string,
    color: StickyColor,
    target?: TeamRecipientPickerValue,
  ) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onPopoverOpenChange?: (open: boolean) => void;
}

const DEFAULT_ROTATIONS = [-2.2, 1.8, -1.2, 2.4, -1.6, 1.4];

export function StickyWorkspace({
  items,
  selfIdentity,
  contacts,
  localAgents,
  daemonOnline = true,
  onUpdateSticky,
  onUpdateStickyContent,
  onQuickCreate,
  onCreateAiSticky,
  onDelete,
  onPopoverOpenChange,
}: StickyWorkspaceProps) {
  const [polishingId, setPolishingId] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [stickyTarget, setStickyTarget] = useState<TeamRecipientPickerValue>({
    visibility: 'private',
    recipients: [
      { kind: 'self', actorId: selfIdentity.actorId, handle: selfIdentity.handle, displayName: 'Only Me' },
    ],
  });
  const sorted = [...items].sort((a, b) => {
    const aPin = a.sticky?.pinned ? 1 : 0;
    const bPin = b.sticky?.pinned ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    return b.createdAt.localeCompare(a.createdAt);
  });

  const handlePolishSticky = async (item: WorkspaceItem) => {
    if (!onUpdateStickyContent || polishingId) return;
    setAiError(null);
    setPolishingId(item.id);
    try {
      const res = await invokeAiAssist(
        {
          mode: 'sticky',
          action: 'improve',
          prompt: 'Polish and shorten this sticky note so it is punchy and actionable.',
          currentTitle: item.title.slice(0, 300),
          currentBody: item.body.slice(0, 8000),
          tone: 'concise',
        },
        daemonOnline,
      );
      await onUpdateStickyContent(item.id, res.title || item.title, res.text);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI polish failed');
    } finally {
      setPolishingId(null);
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* Quick color bar + Team SWM Target */}
      <div
        className="flex flex-col gap-2 rounded-xl px-3 py-2"
        style={{
          background: 'var(--surface-card)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono-axiom text-[10px] uppercase tracking-[0.14em] text-[var(--text-muted)]">
            Quick Pin Sticky
          </span>
          <div className="flex items-center gap-1.5">
            {STICKY_COLORS.map((color) => {
              const palette = STICKY_PALETTE[color];
              return (
                <button
                  key={color}
                  type="button"
                  title={`New ${palette.label} sticky`}
                  onClick={() => void onQuickCreate(color, stickyTarget)}
                  className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-white/30 transition hover:scale-110"
                  style={{ backgroundColor: palette.swatch }}
                >
                  <Plus size={10} className="text-slate-950 opacity-80" />
                </button>
              );
            })}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] pt-1.5">
          <span className="font-mono-axiom text-[9px] uppercase tracking-[0.12em] text-[var(--text-muted)]">
            Send To
          </span>
          <TeamRecipientPicker
            mode="sticky"
            selfIdentity={selfIdentity}
            contacts={contacts}
            localAgents={localAgents}
            value={stickyTarget}
            onChange={setStickyTarget}
            onPopoverOpenChange={onPopoverOpenChange}
          />
        </div>
      </div>

      {/* AI Write Sticky bar */}
      <AiAssistBar
        mode="sticky"
        daemonOnline={daemonOnline}
        compact
        triggerLabel="AI Write Sticky"
        placeholder="Describe a quick sticky note (color auto-selected)…"
        defaultAction="sticky"
        onApply={async (res) => {
          if (onCreateAiSticky) {
            await onCreateAiSticky(
              res.title || res.text.slice(0, 48),
              res.text,
              res.stickyColor ?? 'sun',
              stickyTarget,
            );
          }
        }}
      />

      {aiError && (
        <p className="rounded-xl border border-rose-400/35 bg-rose-500/12 px-2.5 py-1.5 text-[11px] text-rose-300">
          {aiError}
        </p>
      )}

      {sorted.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
          <p className="text-xs font-semibold text-[var(--text-primary)]">
            Your pinboard is clean!
          </p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Click any pastel swatch above or drop a thought in Magic Input.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2.5">
          {sorted.map((item, idx) => {
            const color: StickyColor = item.sticky?.color ?? 'sun';
            const pinned = item.sticky?.pinned ?? false;
            const rot = item.sticky?.rotation ?? DEFAULT_ROTATIONS[idx % DEFAULT_ROTATIONS.length];
            const palette = STICKY_PALETTE[color];

            return (
              <motion.div
                key={item.id}
                layout
                initial={{ opacity: 0, scale: 0.9, rotate: rot }}
                animate={{ opacity: 1, scale: 1, rotate: pinned ? 0 : rot }}
                whileHover={{ scale: 1.02, rotate: 0, zIndex: 10 }}
                transition={SPRING_COZY}
                className="group relative flex min-h-[126px] flex-col justify-between rounded-2xl p-3 shadow-md"
                style={{
                  background: palette.darkBg,
                  border: `1px solid ${palette.darkBorder}`,
                }}
              >
                {/* Header: Pin + Delete */}
                <div className="flex items-center justify-between gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      void onUpdateSticky(item.id, {
                        color,
                        pinned: !pinned,
                        rotation: rot,
                      })
                    }
                    title={pinned ? 'Unpin sticky' : 'Pin sticky to top'}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold transition',
                      pinned
                        ? 'bg-black/25 text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] hover:bg-black/15',
                    )}
                  >
                    <Pin size={11} className={pinned ? 'fill-current' : ''} style={{ color: palette.accent }} />
                    {pinned && <span>Pinned</span>}
                  </button>

                  <div className="flex items-center gap-0.5">
                    {onUpdateStickyContent && (
                      <button
                        type="button"
                        disabled={polishingId === item.id}
                        onClick={() => void handlePolishSticky(item)}
                        title="AI Polish sticky"
                        className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-75 transition hover:bg-black/20 hover:opacity-100 group-hover:opacity-100 disabled:opacity-50"
                        style={{ color: palette.accent }}
                      >
                        {polishingId === item.id ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <Sparkles size={11} />
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void onDelete(item.id)}
                      title="Remove sticky"
                      className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:text-rose-500 group-hover:opacity-100"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>

                {/* Content */}
                <div className="my-1.5">
                  <h4 className="text-xs font-bold leading-snug text-[var(--text-primary)]">
                    {item.title}
                  </h4>
                  {item.body && item.body !== item.title && (
                    <p className="mt-1 line-clamp-3 text-[11px] leading-snug text-[var(--text-secondary)]">
                      {item.body}
                    </p>
                  )}
                </div>

                {/* Color swatches */}
                <div className="flex items-center gap-1 pt-1">
                  {STICKY_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      title={STICKY_PALETTE[c].label}
                      onClick={() =>
                        void onUpdateSticky(item.id, {
                          color: c,
                          pinned,
                          rotation: rot,
                        })
                      }
                      className={cn(
                        'h-3 w-3 cursor-pointer rounded-full transition',
                        c === color ? 'ring-2 ring-white/80 scale-110' : 'opacity-65 hover:opacity-100',
                      )}
                      style={{ backgroundColor: STICKY_PALETTE[c].swatch }}
                    />
                  ))}
                </div>
              </motion.div>
            );
          })}
        </div>
      )}
    </div>
  );
}
