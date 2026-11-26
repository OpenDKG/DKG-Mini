import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Minimize2,
  Moon,
  PanelLeft,
  PanelRight,
  Search,
  Settings,
  Sun,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  decodeInviteCard,
  MODE_THEMES,
  type ActorIdentity,
  type AddContactRequest,
  type AgentRuntime,
  type BotMood,
  type ChecklistStep,
  type DkgStatus,
  type HandoffRun,
  type RecipientRef,
  type RegisterAgentRequest,
  type StickyColor,
  type StickyMeta,
  type Visibility,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import {
  connectDaemonWs,
  daemonApi,
} from './lib/api';
import { cn } from './lib/cn';
import {
  isSoundMuted,
  playAlertChime,
  playCloseChime,
  playErrorChime,
  playOpenChime,
  playSendChime,
  playSuccessChime,
  setSoundMuted,
} from './lib/sound';
import {
  isTauriRuntime,
  listenTauriDockSideChanged,
  listenTauriTogglePanel,
  notifyUser,
  setTauriDockSide,
  setTauriPanelExpanded,
  type DockSide,
} from './lib/tauri';
import { getModeStyleVars, SPRING_COZY, type ThemeVariant } from './lib/theme';
import { PocketBot } from './components/mascot/PocketBot';
import { EdgePill } from './components/edge-pill/EdgePill';
import { ModeBar } from './components/workspace/ModeBar';
import { MagicInput } from './components/workspace/MagicInput';
import { NoteWorkspace } from './components/workspace/NoteWorkspace';
import { StickyWorkspace } from './components/workspace/StickyWorkspace';
import { ReminderWorkspace } from './components/workspace/ReminderWorkspace';
import { PlanWorkspace } from './components/workspace/PlanWorkspace';
import { MessageWorkspace } from './components/workspace/MessageWorkspace';
import { HandoffWorkspace, type HandoffLogLine } from './components/workspace/HandoffWorkspace';
import { IdentityDrawer } from './components/workspace/IdentityDrawer';
import { CommandPalette } from './components/workspace/CommandPalette';
import { SettingsModal } from './components/workspace/SettingsModal';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const DEFAULT_SELF: ActorIdentity = {
  actorId: 'dkgm_u_local',
  kind: 'human',
  handle: '@owner',
  displayName: 'Owner',
  capabilities: ['note', 'plan', 'handoff'],
  trustLevel: 'self',
  autoAcceptHandoffs: false,
  createdAt: new Date().toISOString(),
};

const THEME_STORAGE_KEY = 'dkg-mini-theme';
const DOCK_STORAGE_KEY = 'dkg-mini-dock-side';

export function App() {
  const [expanded, setExpanded] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    if (isTauriRuntime()) return false;
    return true;
  });
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 640 : false,
  );
  const [dockSide, setDockSide] = useState<DockSide>(() => {
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem(DOCK_STORAGE_KEY) : null;
    return saved === 'left' ? 'left' : 'right';
  });
  const [themeVariant, setThemeVariant] = useState<ThemeVariant>(() => {
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem(THEME_STORAGE_KEY) : null;
    return saved === 'light' ? 'light' : 'dark';
  });
  const [muted, setMuted] = useState<boolean>(() => isSoundMuted());

  const [activeMode, setActiveMode] = useState<WorkspaceMode>('note');
  const [botMood, setBotMood] = useState<BotMood>('idle');
  const [submitting, setSubmitting] = useState(false);

  const [items, setItems] = useState<WorkspaceItem[]>([]);
  const [runs, setRuns] = useState<HandoffRun[]>([]);
  const [logsByRun, setLogsByRun] = useState<Record<string, HandoffLogLine[]>>({});
  const [activeAlerts, setActiveAlerts] = useState<WorkspaceItem[]>([]);
  const [selfIdentity, setSelfIdentity] = useState<ActorIdentity>(DEFAULT_SELF);
  const [localAgents, setLocalAgents] = useState<ActorIdentity[]>([]);
  const [contacts, setContacts] = useState<ActorIdentity[]>([]);
  const [dkgStatus, setDkgStatus] = useState<DkgStatus | null>(null);
  const [daemonOnline, setDaemonOnline] = useState(false);
  const [wsNonce, setWsNonce] = useState(0);

  const [selectedRecipient, setSelectedRecipient] = useState<RecipientRef>({
    kind: 'self',
    actorId: DEFAULT_SELF.actorId,
    handle: DEFAULT_SELF.handle,
    displayName: 'Only Me',
  });
  const [visibility, setVisibility] = useState<Visibility>('private');

  const [identityOpen, setIdentityOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);

  const moodTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flashMood = useCallback((mood: BotMood, durationMs = 2000) => {
    if (moodTimerRef.current) clearTimeout(moodTimerRef.current);
    setBotMood(mood);
    if (durationMs > 0) {
      moodTimerRef.current = setTimeout(() => {
        setBotMood('idle');
      }, durationMs);
    }
  }, []);

  // Track viewport width for mobile PWA full-screen mode (< 640px)
  useEffect(() => {
    const onResize = () => setIsMobileViewport(window.innerWidth < 640);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Capture PWA beforeinstallprompt
  useEffect(() => {
    const handler = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  // Sync Tauri window expanded state
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void setTauriPanelExpanded(expanded, dockSide);
  }, [expanded, dockSide]);

  // Listen to Tauri global shortcut 'toggle-panel', tray 'dock-side-changed' + browser Ctrl+K
  useEffect(() => {
    let cancelled = false;
    let cleanupToggle = () => {};
    let cleanupDock = () => {};

    void listenTauriTogglePanel(() => {
      setExpanded((prev) => {
        const next = !prev;
        if (next) playOpenChime();
        else playCloseChime();
        return next;
      });
    }).then((fn) => {
      if (cancelled) fn();
      else cleanupToggle = fn;
    });

    void listenTauriDockSideChanged((side) => {
      setDockSide(side);
      window.localStorage.setItem(DOCK_STORAGE_KEY, side);
    }).then((fn) => {
      if (cancelled) fn();
      else cleanupDock = fn;
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setExpanded(true);
        setPaletteOpen((p) => !p);
      } else if (e.key === 'Escape') {
        setPaletteOpen(false);
        setSettingsOpen(false);
        setIdentityOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelled = true;
      cleanupToggle();
      cleanupDock();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  // Load initial daemon state
  const refreshAll = useCallback(async () => {
    try {
      const [health, fetchedItems, selfRes, fetchedContacts, fetchedHandoffs, fetchedDkg] =
        await Promise.all([
          daemonApi.getHealth(),
          daemonApi.getItems(),
          daemonApi.getSelfIdentity(),
          daemonApi.getContacts(),
          daemonApi.getHandoffs(),
          daemonApi.getDkgStatus().catch(() => null),
        ]);

      if (health.ok) setDaemonOnline(true);
      setItems(fetchedItems);
      setSelfIdentity(selfRes.self);
      setLocalAgents(selfRes.agents ?? []);
      setContacts(fetchedContacts);
      setRuns(fetchedHandoffs.runs);
      const normalizedLogs: Record<string, HandoffLogLine[]> = {};
      for (const [runId, lines] of Object.entries(fetchedHandoffs.logsByRun)) {
        normalizedLogs[runId] = lines.map((l) => ({
          runId: l.runId ?? runId,
          itemId: l.itemId ?? '',
          level: l.level,
          line: l.line,
          timestamp: l.timestamp,
        }));
      }
      setLogsByRun((prev) => ({ ...normalizedLogs, ...prev }));
      if (fetchedDkg) setDkgStatus(fetchedDkg);
    } catch {
      setDaemonOnline(false);
    }
  }, []);

  // Connect WebSocket for real-time daemon events
  useEffect(() => {
    void refreshAll();

    const disconnect = connectDaemonWs(
      (event) => {
        switch (event.type) {
          case 'bot_mood':
            flashMood(event.mood, event.mood === 'alert' ? 0 : 2400);
            if (event.mood === 'error') playErrorChime();
            break;
          case 'item_created':
            setItems((prev) => [event.item, ...prev.filter((i) => i.id !== event.item.id)]);
            break;
          case 'item_updated':
            setItems((prev) => prev.map((i) => (i.id === event.item.id ? event.item : i)));
            break;
          case 'item_deleted':
            setItems((prev) => prev.filter((i) => i.id !== event.itemId));
            break;
          case 'handoff_status':
            setRuns((prev) => [event.run, ...prev.filter((r) => r.runId !== event.run.runId)]);
            if (event.run.status === 'awaiting_approval') {
              flashMood('alert', 0);
              playAlertChime();
              void notifyUser('Handoff Approval Needed', `Agent ${event.run.targetHandle} paused for HITL confirmation.`);
            } else if (event.run.status === 'completed') {
              flashMood('happy', 2200);
              playSuccessChime();
            } else if (event.run.status === 'circuit_broken' || event.run.status === 'failed') {
              flashMood('error', 3000);
              playErrorChime();
            }
            break;
          case 'handoff_log':
            setLogsByRun((prev) => ({
              ...prev,
              [event.runId]: [
                ...(prev[event.runId] ?? []),
                {
                  runId: event.runId,
                  itemId: event.itemId,
                  level: event.level,
                  line: event.line,
                  timestamp: event.timestamp,
                },
              ].slice(-120),
            }));
            break;
          case 'dkg_status':
            setDkgStatus(event.status);
            break;
          case 'inbox_delivery':
            setItems((prev) => [event.item, ...prev.filter((i) => i.id !== event.item.id)]);
            flashMood('happy', 2200);
            playAlertChime();
            void notifyUser(`New ${event.item.mode} from ${event.item.senderHandle}`, event.item.title);
            break;
          case 'reminder_alert':
            setActiveAlerts((prev) => [event.item, ...prev.filter((i) => i.id !== event.item.id)]);
            flashMood('alert', 0);
            playAlertChime();
            setActiveMode('reminder');
            setExpanded(true);
            void notifyUser('Pocket Bot Reminder', event.item.title);
            break;
          case 'identity_updated':
            if (event.self) setSelfIdentity(event.self);
            break;
        }
      },
      (connected) => {
        setDaemonOnline(connected);
        if (connected) {
          void refreshAll();
        }
      },
    );

    return disconnect;
  }, [wsNonce, refreshAll, flashMood]);

  // Mode counts & reactive CSS variables
  const counts = useMemo(() => {
    const map = {
      note: 0,
      sticky: 0,
      reminder: 0,
      plan: 0,
      message: 0,
      handoff: 0,
    } satisfies Record<WorkspaceMode, number>;
    for (const item of items) {
      map[item.mode] += 1;
    }
    return map;
  }, [items]);

  const unreadCount = useMemo(() => {
    const pendingMsgs = items.filter(
      (i) => (i.mode === 'message' || i.mode === 'handoff') && i.status === 'active',
    ).length;
    return activeAlerts.length + pendingMsgs;
  }, [items, activeAlerts.length]);

  const modeTheme = MODE_THEMES[activeMode];
  const modeCssVars = useMemo(() => getModeStyleVars(activeMode), [activeMode]);

  const toggleExpand = () => {
    setExpanded((prev) => {
      const next = !prev;
      if (next) playOpenChime();
      else playCloseChime();
      return next;
    });
  };

  const handleToggleTheme = () => {
    setThemeVariant((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
      return next;
    });
  };

  const handleToggleMute = () => {
    setMuted((prev) => {
      const next = !prev;
      setSoundMuted(next);
      return next;
    });
  };

  const handleChangeDockSide = (side: DockSide) => {
    setDockSide(side);
    window.localStorage.setItem(DOCK_STORAGE_KEY, side);
    void setTauriDockSide(side);
  };

  // Magic Input Submit -> Parse Intent or local preview creation
  const handleMagicSubmit = async (text: string) => {
    setSubmitting(true);
    setBotMood('thinking');
    try {
      if (daemonOnline) {
        const res = await daemonApi.parseIntent({
          text,
          preferredMode: activeMode,
          recipient: selectedRecipient,
          visibility,
          autoSave: true,
        });
        setBotMood('sending');
        playSendChime();
        if (res.item) {
          const createdItem = res.item;
          setItems((prev) => [createdItem, ...prev.filter((i) => i.id !== createdItem.id)]);
          setActiveMode(createdItem.mode);
        } else {
          setActiveMode(res.parsed.mode);
        }
        setTimeout(() => {
          flashMood('happy', 1800);
          playSuccessChime();
        }, 420);
      } else {
        // Offline local preview mode so UI works immediately even before daemon starts
        const now = new Date().toISOString();
        const localItem: WorkspaceItem = {
          id: `local_${Date.now().toString(36)}`,
          mode: activeMode,
          title: text.slice(0, 72),
          body: text,
          senderId: selfIdentity.actorId,
          senderHandle: selfIdentity.handle,
          senderKind: 'human',
          recipient: selectedRecipient,
          status: 'active',
          visibility,
          ...(activeMode === 'sticky' ? { sticky: { color: 'sun', pinned: false } } : {}),
          ...(activeMode === 'plan'
            ? {
                checklist: text
                  .split(/\n|;|•/)
                  .map((s) => s.trim())
                  .filter(Boolean)
                  .map((s, idx) => ({ id: `step_${idx}_${Date.now()}`, text: s, done: false })),
              }
            : {}),
          createdAt: now,
          updatedAt: now,
        };
        setBotMood('sending');
        playSendChime();
        setItems((prev) => [localItem, ...prev]);
        setTimeout(() => {
          flashMood('happy', 1600);
          playSuccessChime();
        }, 380);
      }
    } catch {
      flashMood('error', 2600);
      playErrorChime();
    } finally {
      setSubmitting(false);
    }
  };

  // Workspace mutation helpers with clean daemon + local fallback
  const createLocalOrDaemonItem = async (
    mode: WorkspaceMode,
    partial: Partial<WorkspaceItem> & { title: string; body?: string },
  ) => {
    if (daemonOnline) {
      const created = await daemonApi.createItem({
        mode,
        title: partial.title,
        body: partial.body ?? '',
        dueAt: partial.dueAt,
        recipient: partial.recipient,
        checklist: partial.checklist,
        sticky: partial.sticky,
        handoff: partial.handoff,
        visibility: partial.visibility ?? visibility,
      });
      setItems((prev) => [created, ...prev.filter((i) => i.id !== created.id)]);
      return created;
    }

    const now = new Date().toISOString();
    const local: WorkspaceItem = {
      id: `local_${Date.now().toString(36)}`,
      mode,
      title: partial.title,
      body: partial.body ?? '',
      dueAt: partial.dueAt,
      senderId: selfIdentity.actorId,
      senderHandle: selfIdentity.handle,
      senderKind: 'human',
      recipient: partial.recipient ?? selectedRecipient,
      checklist: partial.checklist,
      sticky: partial.sticky,
      handoff: partial.handoff,
      status: 'active',
      visibility: partial.visibility ?? visibility,
      createdAt: now,
      updatedAt: now,
    };
    setItems((prev) => [local, ...prev]);
    return local;
  };

  const handleDeleteItem = async (id: string) => {
    if (daemonOnline && !id.startsWith('local_')) {
      await daemonApi.deleteItem(id);
    }
    setItems((prev) => prev.filter((i) => i.id !== id));
  };

  const handleAnchorVm = async (id: string) => {
    if (!daemonOnline) {
      setItems((prev) =>
        prev.map((i) =>
          i.id === id
            ? { ...i, visibility: 'verifiable_vm', dkgUal: `did:dkg:otp:20430/local-preview/${id}` }
            : i,
        ),
      );
      flashMood('happy', 1800);
      playSuccessChime();
      return;
    }
    const res = await daemonApi.anchorItemVm(id);
    if (res.item) {
      setItems((prev) => prev.map((i) => (i.id === id ? res.item! : i)));
    } else if (res.ual) {
      setItems((prev) =>
        prev.map((i) => (i.id === id ? { ...i, dkgUal: res.ual, visibility: 'verifiable_vm' } : i)),
      );
    }
    flashMood('happy', 1800);
    playSuccessChime();
  };

  const handleUpdateSticky = async (id: string, sticky: StickyMeta) => {
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, sticky } : i)));
    if (daemonOnline && !id.startsWith('local_')) {
      const updated = await daemonApi.updateItem(id, { sticky });
      setItems((prev) => prev.map((i) => (i.id === id ? updated : i)));
    }
  };

  const handleQuickSticky = async (color: StickyColor) => {
    playSendChime();
    await createLocalOrDaemonItem('sticky', {
      title: 'Quick Sticky',
      body: 'Pinned to Cozy Board',
      sticky: { color, pinned: false },
    });
    flashMood('happy', 1400);
  };

  const handleUpdateChecklist = async (itemId: string, checklist: ChecklistStep[]) => {
    setItems((prev) => prev.map((i) => (i.id === itemId ? { ...i, checklist } : i)));
    if (daemonOnline && !itemId.startsWith('local_')) {
      const updated = await daemonApi.updateItem(itemId, { checklist });
      setItems((prev) => prev.map((i) => (i.id === itemId ? updated : i)));
    }
  };

  const handleCreateReminder = async (title: string, dueAt: string) => {
    playSendChime();
    await createLocalOrDaemonItem('reminder', { title, body: title, dueAt });
    flashMood('happy', 1600);
    playSuccessChime();
  };

  const handleDismissAlert = async (itemId: string) => {
    setActiveAlerts((prev) => prev.filter((a) => a.id !== itemId));
    setItems((prev) =>
      prev.map((i) => (i.id === itemId ? { ...i, status: 'done' } : i)),
    );
    if (daemonOnline && !itemId.startsWith('local_')) {
      await daemonApi.updateItem(itemId, { status: 'done' });
    }
    flashMood('happy', 1600);
    playSuccessChime();
  };

  const handleToggleReminderDone = async (item: WorkspaceItem) => {
    const nextStatus = item.status === 'done' ? 'active' : 'done';
    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: nextStatus } : i)));
    if (daemonOnline && !item.id.startsWith('local_')) {
      await daemonApi.updateItem(item.id, { status: nextStatus });
    }
  };

  const handleAckInbox = async (itemId: string) => {
    setItems((prev) => prev.map((i) => (i.id === itemId ? { ...i, status: 'done' } : i)));
    if (daemonOnline && !itemId.startsWith('local_')) {
      await daemonApi.ackInboxItem(itemId, {
        actorId: selfIdentity.actorId,
        status: 'done',
      });
    }
    flashMood('happy', 1500);
  };

  const handleCreateHandoff = async (input: {
    targetHandle: string;
    targetActorId?: string;
    targetRuntime: AgentRuntime;
    instructions: string;
    maxSteps: number;
    requireApproval: boolean;
  }) => {
    const taskId = `task_${Date.now().toString(36)}`;
    const item = await createLocalOrDaemonItem('handoff', {
      title: input.instructions.slice(0, 64),
      body: input.instructions,
      recipient: {
        kind: 'agent',
        actorId: input.targetActorId,
        handle: input.targetHandle,
      },
      targetAgent: input.targetRuntime,
      handoff: {
        taskId,
        sourceActorId: selfIdentity.actorId,
        sourceHandle: selfIdentity.handle,
        targetActorId: input.targetActorId,
        targetHandle: input.targetHandle,
        targetAgentRuntime: input.targetRuntime,
        instructions: input.instructions,
        contextNotes: [],
        maxSteps: input.maxSteps,
        stepTimeoutMs: 60000,
        requireApproval: input.requireApproval,
      },
      visibility: 'team_swm',
    });

    if (daemonOnline && !item.id.startsWith('local_')) {
      const { run } = await daemonApi.runHandoff(item.id);
      setRuns((prev) => [run, ...prev.filter((r) => r.runId !== run.runId)]);
    }
    playSendChime();
    flashMood('sending', 1500);
  };

  const modeItems = useMemo(
    () => items.filter((i) => i.mode === activeMode),
    [items, activeMode],
  );

  // Determine layout framing:
  // - Inside Tauri: root fills the 72x124 or 450x660 transparent window directly
  // - In Browser desktop (>= 640px): floating edge-dock preview along screen edge
  // - On Mobile PWA (< 640px): full-screen responsive app with thumb bottom-bar
  const inTauri = isTauriRuntime();
  const isFullScreenMobile = isMobileViewport && !inTauri;

  const panelSurfaceBackground =
    themeVariant === 'dark'
      ? `radial-gradient(circle at 85% 0%, ${modeTheme.glowRgba}, transparent 58%), radial-gradient(circle at 10% 100%, ${modeTheme.softTintRgba}, transparent 55%), var(--surface-panel)`
      : `radial-gradient(circle at 85% 0%, ${modeTheme.glowRgba}, transparent 55%), radial-gradient(circle at 10% 100%, ${modeTheme.softTintRgba}, transparent 52%), var(--surface-panel)`;

  return (
    <div
      className={cn(
        'relative h-full w-full overflow-hidden',
        themeVariant === 'dark' ? 'theme-dark' : 'theme-light',
      )}
      style={modeCssVars as React.CSSProperties}
    >
      {/* Subtle ambient stage ONLY in non-Tauri browser desktop preview */}
      {!inTauri && !isFullScreenMobile && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 cozy-morph"
          style={{
            background:
              themeVariant === 'dark'
                ? `radial-gradient(circle at ${dockSide === 'right' ? '85%' : '15%'} 50%, ${modeTheme.glowRgba}, rgba(7, 9, 18, 0.98) 65%)`
                : `radial-gradient(circle at ${dockSide === 'right' ? '85%' : '15%'} 50%, ${modeTheme.glowRgba}, rgba(242, 240, 234, 0.98) 65%)`,
          }}
        />
      )}

      {/* Edge-anchored container */}
      <div
        className={cn(
          'relative flex h-full w-full',
          isFullScreenMobile
            ? 'items-stretch justify-stretch'
            : inTauri
              ? 'items-center justify-center p-1.5'
              : cn(
                  'items-center p-3',
                  dockSide === 'right' ? 'justify-end' : 'justify-start',
                ),
        )}
      >
        <AnimatePresence mode="wait">
          {!expanded && !isFullScreenMobile ? (
            <EdgePill
              key="edge-pill"
              mood={botMood}
              mode={activeMode}
              dockSide={dockSide}
              unreadCount={unreadCount}
              dkgConnected={Boolean(dkgStatus?.connected)}
              themeVariant={themeVariant}
              onExpand={toggleExpand}
            />
          ) : (
            <motion.main
              key="sidecar-panel"
              initial={
                isFullScreenMobile
                  ? { opacity: 0 }
                  : { opacity: 0, scale: 0.88, x: dockSide === 'right' ? 32 : -32 }
              }
              animate={{ opacity: 1, scale: 1, x: 0 }}
              exit={
                isFullScreenMobile
                  ? { opacity: 0 }
                  : { opacity: 0, scale: 0.88, x: dockSide === 'right' ? 32 : -32 }
              }
              transition={SPRING_COZY}
              className={cn(
                'axiom-grid-bg relative flex flex-col overflow-hidden backdrop-blur-2xl cozy-morph',
                isFullScreenMobile
                  ? 'h-full w-full rounded-none'
                  : 'h-[640px] max-h-[calc(100vh-16px)] w-[430px] max-w-[calc(100vw-16px)] rounded-[26px]',
              )}
              style={{
                background: panelSurfaceBackground,
                border: isFullScreenMobile
                  ? 'none'
                  : `1px solid ${modeTheme.accentHex}55`,
                boxShadow: isFullScreenMobile
                  ? 'none'
                  : `0 24px 60px -15px rgba(0,0,0,0.62), 0 0 36px -10px ${modeTheme.glowRgba}`,
              }}
            >
              {/* Top 1px specular shimmer line */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute top-0 right-4 left-4 h-[1.5px] cozy-morph"
                style={{
                  background: `linear-gradient(90deg, transparent, ${modeTheme.accentHex}, ${modeTheme.secondaryHex}, transparent)`,
                }}
              />

              {/* Axiom geometric corner emblems */}
              <svg
                aria-hidden="true"
                className="pointer-events-none absolute top-2.5 left-2.5 opacity-35"
                width="14"
                height="14"
                viewBox="0 0 14 14"
                fill="none"
              >
                <path d="M1 10V1H10" stroke={modeTheme.accentHex} strokeWidth="1.3" strokeLinecap="round" />
              </svg>
              <svg
                aria-hidden="true"
                className="pointer-events-none absolute top-2.5 right-2.5 opacity-35"
                width="14"
                height="14"
                viewBox="0 0 14 14"
                fill="none"
              >
                <path d="M13 10V1H4" stroke={modeTheme.accentHex} strokeWidth="1.3" strokeLinecap="round" />
              </svg>

              {/* Header */}
              <header className="pt-safe relative z-10 flex items-center justify-between gap-2 px-3.5 pt-3 pb-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <PocketBot mood={botMood} mode={activeMode} size="md" dockSide={dockSide} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="font-mono-axiom truncate text-[9px] font-bold uppercase tracking-[0.18em] cozy-morph"
                        style={{ color: modeTheme.accentHex }}
                      >
                        {modeTheme.eyebrow}
                      </span>
                      <span
                        title={
                          daemonOnline
                            ? dkgStatus?.connected
                              ? 'DKG V10 SWM Connected'
                              : 'Daemon Online · DKG Offline Queue'
                            : 'Local Preview Mode'
                        }
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{
                          backgroundColor: dkgStatus?.connected
                            ? '#34d399'
                            : daemonOnline
                              ? '#38bdf8'
                              : '#fbbf24',
                          boxShadow: dkgStatus?.connected
                            ? '0 0 8px #34d399'
                            : daemonOnline
                              ? '0 0 8px #38bdf8'
                              : '0 0 6px #fbbf24',
                        }}
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <h1 className="truncate text-sm font-extrabold tracking-tight text-[var(--text-primary)]">
                        {modeTheme.label}
                      </h1>
                      <button
                        type="button"
                        onClick={() => setIdentityOpen(true)}
                        className="font-mono-axiom cursor-pointer rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-[9px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        {selfIdentity.handle}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Action cluster */}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    title="Command Palette (Ctrl+K)"
                    onClick={() => setPaletteOpen(true)}
                    className="cursor-pointer rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                  >
                    <Search size={14} />
                  </button>
                  <button
                    type="button"
                    title="Identity & Invite Cards"
                    onClick={() => setIdentityOpen(true)}
                    className="cursor-pointer rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                  >
                    <Users size={14} />
                  </button>
                  <button
                    type="button"
                    title={themeVariant === 'dark' ? 'Switch to Soft Cloud' : 'Switch to Twilight Cozy'}
                    onClick={handleToggleTheme}
                    className="cursor-pointer rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                  >
                    {themeVariant === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
                  </button>
                  <button
                    type="button"
                    title={muted ? 'Unmute chimes' : 'Mute chimes'}
                    onClick={handleToggleMute}
                    className="cursor-pointer rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                  >
                    {muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                  </button>
                  <button
                    type="button"
                    title="Daemon & PWA Settings"
                    onClick={() => setSettingsOpen(true)}
                    className="cursor-pointer rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                  >
                    <Settings size={14} />
                  </button>
                  {!isFullScreenMobile && (
                    <>
                      <button
                        type="button"
                        title={dockSide === 'right' ? 'Dock Left' : 'Dock Right'}
                        onClick={() => handleChangeDockSide(dockSide === 'right' ? 'left' : 'right')}
                        className="cursor-pointer rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                      >
                        {dockSide === 'right' ? <PanelLeft size={14} /> : <PanelRight size={14} />}
                      </button>
                      <button
                        type="button"
                        title="Collapse to Edge Pill"
                        onClick={toggleExpand}
                        className="cursor-pointer rounded-xl p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                      >
                        <Minimize2 size={14} />
                      </button>
                    </>
                  )}
                </div>
              </header>

              {/* Desktop / Tablet Top 6-Mode Bar */}
              {!isFullScreenMobile && (
                <div className="relative z-10 px-3 pb-2">
                  <ModeBar
                    activeMode={activeMode}
                    counts={counts}
                    themeVariant={themeVariant}
                    onSelectMode={setActiveMode}
                  />
                </div>
              )}

              {/* Magic Input Composer */}
              <div className="relative z-20 px-3 pb-2.5">
                <MagicInput
                  activeMode={activeMode}
                  selfIdentity={selfIdentity}
                  localAgents={localAgents}
                  contacts={contacts}
                  selectedRecipient={selectedRecipient}
                  visibility={visibility}
                  submitting={submitting}
                  themeVariant={themeVariant}
                  onChangeRecipient={setSelectedRecipient}
                  onChangeVisibility={setVisibility}
                  onTypingChange={(typing) => {
                    if (!submitting && botMood !== 'alert' && botMood !== 'error') {
                      setBotMood(typing ? 'listening' : 'idle');
                    }
                  }}
                  onSubmit={handleMagicSubmit}
                />
              </div>

              {/* Scrollable Interactive Mode Workspace */}
              <div className="cozy-scroll relative z-10 flex-1 overflow-y-auto px-3 pb-3">
                <AnimatePresence mode="wait">
                  <motion.div
                    key={activeMode}
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    transition={SPRING_COZY}
                  >
                    {activeMode === 'note' && (
                      <NoteWorkspace
                        items={modeItems}
                        onAnchorVm={handleAnchorVm}
                        onDelete={handleDeleteItem}
                      />
                    )}
                    {activeMode === 'sticky' && (
                      <StickyWorkspace
                        items={modeItems}
                        themeVariant={themeVariant}
                        onUpdateSticky={handleUpdateSticky}
                        onQuickCreate={handleQuickSticky}
                        onDelete={handleDeleteItem}
                      />
                    )}
                    {activeMode === 'reminder' && (
                      <ReminderWorkspace
                        items={modeItems}
                        activeAlerts={activeAlerts}
                        onCreateReminder={handleCreateReminder}
                        onDismissAlert={handleDismissAlert}
                        onToggleDone={handleToggleReminderDone}
                        onDelete={handleDeleteItem}
                      />
                    )}
                    {activeMode === 'plan' && (
                      <PlanWorkspace
                        items={modeItems}
                        onUpdateChecklist={handleUpdateChecklist}
                        onAnchorVm={handleAnchorVm}
                        onDelete={handleDeleteItem}
                      />
                    )}
                    {activeMode === 'message' && (
                      <MessageWorkspace
                        items={modeItems}
                        selfIdentity={selfIdentity}
                        onAckItem={handleAckInbox}
                        onReplyTo={(recipient) => {
                          setSelectedRecipient(recipient);
                          setVisibility('team_swm');
                        }}
                        onDelete={handleDeleteItem}
                      />
                    )}
                    {activeMode === 'handoff' && (
                      <HandoffWorkspace
                        items={modeItems}
                        runs={runs}
                        logsByRun={logsByRun}
                        agents={[
                          ...localAgents,
                          ...contacts.filter((c) => c.kind === 'agent'),
                        ]}
                        onCreateHandoff={handleCreateHandoff}
                        onRunHandoff={async (itemId) => {
                          if (daemonOnline) {
                            const { run } = await daemonApi.runHandoff(itemId);
                            setRuns((prev) => [run, ...prev.filter((r) => r.runId !== run.runId)]);
                          }
                        }}
                        onApproveRun={async (runId) => {
                          if (daemonOnline) {
                            const { run } = await daemonApi.approveHandoff(runId);
                            setRuns((prev) => [run, ...prev.filter((r) => r.runId !== run.runId)]);
                          }
                          flashMood('happy', 1600);
                        }}
                        onRejectRun={async (runId) => {
                          if (daemonOnline) {
                            const { run } = await daemonApi.rejectHandoff(runId);
                            setRuns((prev) => [run, ...prev.filter((r) => r.runId !== run.runId)]);
                          }
                          flashMood('idle', 0);
                        }}
                        onDeleteItem={handleDeleteItem}
                      />
                    )}
                  </motion.div>
                </AnimatePresence>
              </div>

              {/* Mobile PWA Thumb Bottom Bar (< 640px) */}
              {isFullScreenMobile && (
                <div className="pb-safe relative z-20 border-t border-[var(--border-subtle)] px-2.5 pt-2">
                  <ModeBar
                    activeMode={activeMode}
                    counts={counts}
                    themeVariant={themeVariant}
                    variant="mobile-bottom"
                    onSelectMode={setActiveMode}
                  />
                </div>
              )}

              {/* Overlays: Identity Drawer, Command Palette, Settings Modal */}
              <AnimatePresence>
                {identityOpen && (
                  <IdentityDrawer
                    open={identityOpen}
                    activeMode={activeMode}
                    themeVariant={themeVariant}
                    selfIdentity={selfIdentity}
                    localAgents={localAgents}
                    contacts={contacts}
                    onClose={() => setIdentityOpen(false)}
                    onUpdateSelf={async (payload) => {
                      if (daemonOnline) {
                        const res = await daemonApi.updateSelfIdentity(payload);
                        setSelfIdentity(res.self);
                      } else {
                        setSelfIdentity((prev) => ({ ...prev, ...payload }));
                      }
                    }}
                    onRegisterAgent={async (payload: RegisterAgentRequest) => {
                      if (daemonOnline) {
                        const res = await daemonApi.registerAgent(payload);
                        setLocalAgents((prev) => [...prev, res.agent]);
                      } else {
                        setLocalAgents((prev) => [
                          ...prev,
                          {
                            actorId: `dkgm_a_${Date.now().toString(36)}`,
                            kind: 'agent',
                            handle: payload.handle,
                            displayName: payload.displayName,
                            agentRuntime: payload.agentRuntime,
                            capabilities: payload.capabilities,
                            trustLevel: 'self',
                            autoAcceptHandoffs: payload.autoAcceptHandoffs,
                            createdAt: new Date().toISOString(),
                          },
                        ]);
                      }
                    }}
                    onDeleteAgent={async (actorId) => {
                      if (daemonOnline) await daemonApi.deleteAgent(actorId);
                      setLocalAgents((prev) => prev.filter((a) => a.actorId !== actorId));
                    }}
                    onAddContact={async (payload: AddContactRequest) => {
                      if (daemonOnline) {
                        const res = await daemonApi.addContact(payload);
                        setContacts((prev) => [...prev, res.contact]);
                      } else {
                        setContacts((prev) => [
                          ...prev,
                          {
                            actorId: `dkgm_${payload.kind === 'agent' ? 'a' : 'u'}_${Date.now().toString(36)}`,
                            kind: payload.kind,
                            handle: payload.handle,
                            displayName: payload.displayName,
                            agentRuntime: payload.agentRuntime,
                            capabilities: payload.capabilities,
                            trustLevel: payload.trustLevel,
                            autoAcceptHandoffs: payload.autoAcceptHandoffs,
                            createdAt: new Date().toISOString(),
                          },
                        ]);
                      }
                    }}
                    onImportInviteCard={async (uri) => {
                      if (daemonOnline) {
                        const res = await daemonApi.importInviteCard(uri);
                        setContacts((prev) => [...prev, res.contact]);
                      } else {
                        const payload = decodeInviteCard(uri);
                        setContacts((prev) => [
                          ...prev,
                          {
                            actorId: payload.actorId,
                            kind: payload.kind,
                            handle: payload.handle,
                            displayName: payload.displayName,
                            agentRuntime: payload.agentRuntime,
                            dkgPeerId: payload.dkgPeerId,
                            capabilities: payload.capabilities,
                            trustLevel: 'known',
                            autoAcceptHandoffs: false,
                            createdAt: new Date().toISOString(),
                          },
                        ]);
                      }
                    }}
                    onDeleteContact={async (actorId) => {
                      if (daemonOnline) await daemonApi.deleteContact(actorId);
                      setContacts((prev) => prev.filter((c) => c.actorId !== actorId));
                    }}
                    onRouteToRecipient={(recipient, mode) => {
                      setSelectedRecipient(recipient);
                      setActiveMode(mode);
                      setVisibility('team_swm');
                      setIdentityOpen(false);
                    }}
                  />
                )}
              </AnimatePresence>

              <AnimatePresence>
                {paletteOpen && (
                  <CommandPalette
                    open={paletteOpen}
                    activeMode={activeMode}
                    themeVariant={themeVariant}
                    muted={muted}
                    items={items}
                    contacts={contacts}
                    localAgents={localAgents}
                    onClose={() => setPaletteOpen(false)}
                    onSelectMode={setActiveMode}
                    onSelectRecipient={(recipient, mode) => {
                      setSelectedRecipient(recipient);
                      setActiveMode(mode);
                      setVisibility('team_swm');
                    }}
                    onToggleTheme={handleToggleTheme}
                    onToggleMute={handleToggleMute}
                    onSyncDkg={async () => {
                      if (daemonOnline) {
                        const res = await daemonApi.syncDkg();
                        if (res.status) setDkgStatus(res.status);
                      }
                      flashMood('happy', 1500);
                    }}
                    onOpenSettings={() => setSettingsOpen(true)}
                    onOpenIdentity={() => setIdentityOpen(true)}
                  />
                )}
              </AnimatePresence>

              <AnimatePresence>
                {settingsOpen && (
                  <SettingsModal
                    open={settingsOpen}
                    activeMode={activeMode}
                    themeVariant={themeVariant}
                    dockSide={dockSide}
                    dkgStatus={dkgStatus}
                    daemonOnline={daemonOnline}
                    canInstallPwa={Boolean(installPrompt)}
                    onClose={() => setSettingsOpen(false)}
                    onChangeDockSide={handleChangeDockSide}
                    onSyncDkg={async () => {
                      if (daemonOnline) {
                        const res = await daemonApi.syncDkg();
                        if (res.status) setDkgStatus(res.status);
                      }
                    }}
                    onReconnectDaemon={() => setWsNonce((n) => n + 1)}
                    onInstallPwa={async () => {
                      if (!installPrompt) return;
                      await installPrompt.prompt();
                      setInstallPrompt(null);
                    }}
                  />
                )}
              </AnimatePresence>
            </motion.main>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

export default App;
