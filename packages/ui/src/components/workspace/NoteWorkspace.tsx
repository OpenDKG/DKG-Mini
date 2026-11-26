import { useState } from 'react';
import { motion } from 'motion/react';
import { Check, Copy, Search, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import { MODE_THEMES, type WorkspaceItem } from '@dkg-mini/shared';
import { SPRING_COZY } from '../../lib/theme';

interface NoteWorkspaceProps {
  items: WorkspaceItem[];
  onAnchorVm: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

export function NoteWorkspace({ items, onAnchorVm, onDelete }: NoteWorkspaceProps) {
  const [query, setQuery] = useState('');
  const [anchoringId, setAnchoringId] = useState<string | null>(null);
  const [copiedUalId, setCopiedUalId] = useState<string | null>(null);
  const theme = MODE_THEMES.note;

  const filtered = items.filter((item) => {
    if (!query.trim()) return true;
    const q = query.toLowerCase();
    return (
      item.title.toLowerCase().includes(q) ||
      item.body.toLowerCase().includes(q) ||
      (item.dkgUal?.toLowerCase().includes(q) ?? false)
    );
  });

  const handleCopyUal = async (id: string, ual: string) => {
    await navigator.clipboard?.writeText(ual).catch(() => {});
    setCopiedUalId(id);
    setTimeout(() => setCopiedUalId((c) => (c === id ? null : c)), 1600);
  };

  return (
    <div className="flex flex-col gap-2.5">
      {/* Search glass bar */}
      <div
        className="flex items-center gap-2 rounded-xl px-3 py-1.5"
        style={{
          background: 'var(--surface-card)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <Search size={13} className="text-[var(--text-muted)]" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search Working Memory & notes…"
          className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
      </div>

      {filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center">
          <Sparkles size={20} style={{ color: theme.accentHex }} className="mb-2 opacity-80" />
          <p className="text-xs font-semibold text-[var(--text-primary)]">
            {query ? 'No matching notes' : 'Working Memory is quiet'}
          </p>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            Type any note in Magic Input above to store in SQLite + DKG Working Memory.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {filtered.map((item) => (
            <motion.article
              key={item.id}
              layout
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={SPRING_COZY}
              className="group rounded-2xl p-3 cozy-morph"
              style={{
                background: 'var(--surface-card)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className="font-mono-axiom rounded-md px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider"
                      style={{ background: theme.softTintRgba, color: theme.accentHex }}
                    >
                      {item.visibility === 'verifiable_vm'
                        ? 'VM'
                        : item.visibility === 'team_swm'
                          ? 'SWM'
                          : 'WM'}
                    </span>
                    {item.swmSynced && (
                      <span className="font-mono-axiom text-[9px] text-emerald-400">
                        ● synced
                      </span>
                    )}
                    <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                      {new Date(item.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                  <h3 className="mt-1 text-[13px] font-semibold text-[var(--text-primary)]">
                    {item.title}
                  </h3>
                  {item.body && (
                    <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
                      {item.body}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => void onDelete(item.id)}
                  title="Delete note"
                  className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
                >
                  <Trash2 size={13} />
                </button>
              </div>

              {/* DKG UAL / Anchor VM row */}
              <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
                {item.dkgUal ? (
                  <button
                    type="button"
                    onClick={() => void handleCopyUal(item.id, item.dkgUal!)}
                    className="font-mono-axiom inline-flex max-w-[230px] cursor-pointer items-center gap-1.5 truncate rounded-lg bg-[var(--surface-chip)] px-2 py-1 text-[10px] text-emerald-400 transition hover:opacity-90"
                    title={item.dkgUal}
                  >
                    {copiedUalId === item.id ? <Check size={11} /> : <Copy size={11} />}
                    <span className="truncate">{item.dkgUal}</span>
                  </button>
                ) : (
                  <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                    Local SQLite + WM
                  </span>
                )}

                {!item.dkgUal && (
                  <button
                    type="button"
                    disabled={anchoringId === item.id}
                    onClick={async () => {
                      setAnchoringId(item.id);
                      try {
                        await onAnchorVm(item.id);
                      } finally {
                        setAnchoringId(null);
                      }
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold transition disabled:opacity-50"
                    style={{
                      background: theme.softTintRgba,
                      color: theme.accentHex,
                      border: `1px solid ${theme.accentHex}44`,
                    }}
                  >
                    <ShieldCheck size={11} />
                    <span>{anchoringId === item.id ? 'Anchoring…' : 'Anchor VM'}</span>
                  </button>
                )}
              </div>
            </motion.article>
          ))}
        </div>
      )}
    </div>
  );
}
