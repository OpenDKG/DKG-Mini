import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  Bot,
  FolderOpen,
  Headphones,
  RefreshCw,
  Search,
  Settings,
  User,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  WORKSPACE_MODES,
  type ActorIdentity,
  type RecipientRef,
  type UiCustomization,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { resolveModeTheme, SPRING_COZY } from '../../lib/theme';
import { MODE_ICON_MAP } from '../animated-icons';

interface CommandPaletteProps {
  open: boolean;
  activeMode: WorkspaceMode;
  customization: UiCustomization;
  muted: boolean;
  items: WorkspaceItem[];
  contacts: ActorIdentity[];
  localAgents: ActorIdentity[];
  onClose: () => void;
  onSelectMode: (mode: WorkspaceMode) => void;
  onSelectRecipient: (recipient: RecipientRef, mode: WorkspaceMode) => void;
  onToggleFocusDnd: () => void;
  onOpenCaptures: () => void;
  onToggleMute: () => void;
  onSyncDkg: () => Promise<void>;
  onOpenSettings: () => void;
  onOpenIdentity: () => void;
}

export function CommandPalette({
  open,
  activeMode,
  customization,
  muted,
  items,
  contacts,
  localAgents,
  onClose,
  onSelectMode,
  onSelectRecipient,
  onToggleFocusDnd,
  onOpenCaptures,
  onToggleMute,
  onSyncDkg,
  onOpenSettings,
  onOpenIdentity,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const modeTheme = resolveModeTheme(activeMode, customization);

  useEffect(() => {
    if (open) {
      setQuery('');
      setTimeout(() => inputRef.current?.focus(), 40);
    }
  }, [open]);

  if (!open) return null;

  const q = query.trim().toLowerCase();

  const matchingModes = WORKSPACE_MODES.filter((m) => {
    const t = resolveModeTheme(m, customization);
    return !q || t.label.toLowerCase().includes(q) || m.includes(q) || t.eyebrow.toLowerCase().includes(q);
  });

  const matchingActors = [...localAgents, ...contacts].filter(
    (a) =>
      !q ||
      a.handle.toLowerCase().includes(q) ||
      a.displayName.toLowerCase().includes(q),
  );

  const matchingItems = items
    .filter(
      (i) =>
        !q ||
        i.title.toLowerCase().includes(q) ||
        i.body.toLowerCase().includes(q) ||
        i.senderHandle.toLowerCase().includes(q),
    )
    .slice(0, 8);

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
      className="absolute inset-0 z-50 flex items-start justify-center bg-black/65 p-3 pt-12 backdrop-blur-md"
    >
      <motion.div
        initial={{ opacity: 0, y: -12, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: -8, scale: 0.96 }}
        transition={SPRING_COZY}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[82%] w-full flex-col overflow-hidden rounded-2xl shadow-2xl backdrop-blur-2xl"
        style={{
          background: 'rgba(10, 12, 22, 0.97)',
          border: `1px solid ${modeTheme.accentHex}55`,
          boxShadow: `0 20px 50px -12px rgba(0,0,0,0.8), 0 0 28px -8px ${modeTheme.glowRgba}`,
        }}
      >
        {/* Search bar */}
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
          <Search size={15} style={{ color: modeTheme.accentHex }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to mode, @contact, note, or command…"
            className="flex-1 bg-transparent text-xs font-medium text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <X size={14} />
          </button>
        </div>

        {/* Results */}
        <div className="cozy-scroll flex-1 space-y-3 overflow-y-auto p-3">
          {matchingModes.length > 0 && (
            <div>
              <div className="font-mono-axiom mb-1 px-1 text-[9px] font-bold uppercase tracking-[0.16em] text-[var(--text-muted)]">
                Switch Mode
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {matchingModes.map((m) => {
                  const t = resolveModeTheme(m, customization);
                  const Icon = MODE_ICON_MAP[m];
                  return (
                    <button
                      key={m}
                      type="button"
                      onClick={() => {
                        onSelectMode(m);
                        onClose();
                      }}
                      className="flex cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-semibold text-[var(--text-primary)] transition hover:scale-[1.02]"
                      style={{
                        background: 'var(--surface-card)',
                        border: `1px solid ${t.accentHex}44`,
                      }}
                    >
                      <Icon active color={t.accentHex} size={15} />
                      <span className="truncate">{t.shortLabel}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {matchingActors.length > 0 && (
            <div>
              <div className="font-mono-axiom mb-1 px-1 text-[9px] font-bold uppercase tracking-[0.16em] text-[var(--text-muted)]">
                Humans & Agents
              </div>
              <div className="space-y-1">
                {matchingActors.map((actor) => (
                  <button
                    key={actor.actorId}
                    type="button"
                    onClick={() => {
                      onSelectRecipient(
                        {
                          kind: actor.kind,
                          actorId: actor.actorId,
                          handle: actor.handle,
                          displayName: actor.displayName,
                        },
                        actor.kind === 'agent' ? 'handoff' : 'message',
                      );
                      onClose();
                    }}
                    className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left transition hover:bg-[var(--surface-chip)]"
                  >
                    <span className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
                      {actor.kind === 'agent' ? (
                        <Bot size={13} style={{ color: modeTheme.accentHex }} />
                      ) : (
                        <User size={13} style={{ color: modeTheme.accentHex }} />
                      )}
                      <span>{actor.displayName}</span>
                      <span className="font-mono-axiom text-[10px] text-[var(--text-muted)]">
                        {actor.handle}
                      </span>
                    </span>
                    <span className="font-mono-axiom text-[9px] uppercase text-[var(--text-muted)]">
                      {actor.kind === 'agent' ? 'Handoff' : 'Mail'}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {matchingItems.length > 0 && (
            <div>
              <div className="font-mono-axiom mb-1 px-1 text-[9px] font-bold uppercase tracking-[0.16em] text-[var(--text-muted)]">
                Workspace Items
              </div>
              <div className="space-y-1">
                {matchingItems.map((item) => {
                  const t = resolveModeTheme(item.mode, customization);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        onSelectMode(item.mode);
                        onClose();
                      }}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition hover:bg-[var(--surface-chip)]"
                    >
                      <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                        {item.title}
                      </span>
                      <span
                        className="font-mono-axiom shrink-0 rounded-md px-1.5 py-0.5 text-[9px] uppercase"
                        style={{ background: t.softTintRgba, color: t.accentHex }}
                      >
                        {t.shortLabel}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <div className="font-mono-axiom mb-1 px-1 text-[9px] font-bold uppercase tracking-[0.16em] text-[var(--text-muted)]">
              Quick Actions
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => {
                  onToggleFocusDnd();
                  onClose();
                }}
                className="flex cursor-pointer items-center gap-2 rounded-xl bg-[var(--surface-card)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:opacity-90"
              >
                <Headphones size={13} style={{ color: customization.focusDndMode ? modeTheme.accentHex : undefined }} />
                <span>{customization.focusDndMode ? 'Disable Focus DND' : 'Focus / DND Mode'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onOpenCaptures();
                  onClose();
                }}
                className="flex cursor-pointer items-center gap-2 rounded-xl bg-[var(--surface-card)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:opacity-90"
              >
                <FolderOpen size={13} />
                <span>Open Captures</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onToggleMute();
                  onClose();
                }}
                className="flex cursor-pointer items-center gap-2 rounded-xl bg-[var(--surface-card)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:opacity-90"
              >
                {muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                <span>{muted ? 'Unmute Chimes' : 'Mute Chimes'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void onSyncDkg();
                  onClose();
                }}
                className="flex cursor-pointer items-center gap-2 rounded-xl bg-[var(--surface-card)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:opacity-90"
              >
                <RefreshCw size={13} />
                <span>Sync DKG SWM</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenIdentity();
                }}
                className="flex cursor-pointer items-center gap-2 rounded-xl bg-[var(--surface-card)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:opacity-90"
              >
                <User size={13} />
                <span>Identity & Cards</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
                className="flex cursor-pointer items-center gap-2 rounded-xl bg-[var(--surface-card)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:opacity-90"
              >
                <Settings size={13} />
                <span>Settings & OpenDKG</span>
              </button>
            </div>
          </div>
        </div>
      </motion.div>
    </motion.div>
  );
}
