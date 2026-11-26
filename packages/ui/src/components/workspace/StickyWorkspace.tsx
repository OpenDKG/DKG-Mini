import { motion } from 'motion/react';
import { Pin, Plus, Trash2 } from 'lucide-react';
import {
  STICKY_COLORS,
  type StickyColor,
  type StickyMeta,
  type WorkspaceItem,
} from '@dkg-mini/shared';
import { SPRING_COZY, STICKY_PALETTE, type ThemeVariant } from '../../lib/theme';
import { cn } from '../../lib/cn';

interface StickyWorkspaceProps {
  items: WorkspaceItem[];
  themeVariant: ThemeVariant;
  onUpdateSticky: (id: string, sticky: StickyMeta) => Promise<void>;
  onQuickCreate: (color: StickyColor) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

const DEFAULT_ROTATIONS = [-2.2, 1.8, -1.2, 2.4, -1.6, 1.4];

export function StickyWorkspace({
  items,
  themeVariant,
  onUpdateSticky,
  onQuickCreate,
  onDelete,
}: StickyWorkspaceProps) {
  const sorted = [...items].sort((a, b) => {
    const aPin = a.sticky?.pinned ? 1 : 0;
    const bPin = b.sticky?.pinned ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    return b.createdAt.localeCompare(a.createdAt);
  });

  return (
    <div className="flex flex-col gap-2.5">
      {/* Quick color bar to spawn a fresh sticky */}
      <div
        className="flex items-center justify-between rounded-xl px-3 py-2"
        style={{
          background: 'var(--surface-card)',
          border: '1px solid var(--border-subtle)',
        }}
      >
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
                onClick={() => void onQuickCreate(color)}
                className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-white/30 transition hover:scale-110"
                style={{ backgroundColor: palette.swatch }}
              >
                <Plus size={10} className="text-slate-950 opacity-80" />
              </button>
            );
          })}
        </div>
      </div>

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
                  background: themeVariant === 'dark' ? palette.darkBg : palette.lightBg,
                  border: `1px solid ${themeVariant === 'dark' ? palette.darkBorder : palette.lightBorder}`,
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
                        ? 'bg-black/20 text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] hover:bg-black/10',
                    )}
                  >
                    <Pin size={11} className={pinned ? 'fill-current' : ''} style={{ color: palette.accent }} />
                    {pinned && <span>Pinned</span>}
                  </button>

                  <button
                    type="button"
                    onClick={() => void onDelete(item.id)}
                    title="Remove sticky"
                    className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:text-rose-500 group-hover:opacity-100"
                  >
                    <Trash2 size={12} />
                  </button>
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
