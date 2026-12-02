// SPDX-License-Identifier: GPL-3.0-or-later
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import {
  BellRing,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  EyeOff,
  GripHorizontal,
  Headphones,
  HelpCircle,
  Minimize2,
  PanelLeft,
  PanelRight,
  Pause,
  Pin,
  PinOff,
  Play,
  Search,
  Settings,
  SlidersHorizontal,
  Square,
  Video,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  decodeInviteCard,
  type ActorIdentity,
  type AddContactRequest,
  type AgentRuntime,
  type AuthSessionState,
  type BotMood,
  type ChatGroup,
  type ChecklistStep,
  type ClipboardEntry,
  type DkgStatus,
  type DkgWikiStatus,
  type GuardMode,
  type HandoffRun,
  type MicroToolResult,
  type RecipientRef,
  type RegisterAgentRequest,
  type ServicesHealthSnapshot,
  type StagedAttachment,
  type StickyColor,
  type StickyMeta,
  type TeamGroup,
  type UiCustomization,
  type Visibility,
  type WindowDisplayMode,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { ApiError, connectDaemonWs, daemonApi, type UpdateStatusResponse, type WikiPromoteResponse } from './lib/api';
import {
  captureDisplayFramePng,
  captureFileStamp,
  createRecordingSink,
  downloadBlob,
  registerNativeCapture,
  uploadCaptureBlob,
  type NormalizedRegion,
  type RecordingSink,
  type RecordingSinkResult,
} from './lib/capture';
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
  startReminderAlarmLoop,
  stopReminderAlarmLoop,
} from './lib/sound';
import {
  captureTauriScreen,
  getTauriWindowAnchorState,
  hideTauriToTray,
  isCursorInsideTauriWindow,
  isTauriRuntime,
  listenTauriDockSideChanged,
  listenTauriOpenCaptures,
  listenTauriTogglePanel,
  listenTauriWindowModeChanged,
  notifyUser,
  openTauriCapturesFolder,
  quitTauriApp,
  setTauriDockSide,
  setTauriPillSize,
  setTauriUiScale,
  setTauriWindowMode,
  snapTauriAfterDrag,
  startTauriWindowDrag,
  type DockSide,
} from './lib/tauri';
import { isExpandedGeometryUndersized, needsExpandedGeometryResync } from './lib/windowSync';
import {
  getModeStyleVars,
  loadUiCustomization,
  resolveModeTheme,
  saveUiCustomization,
  SPRING_COZY,
  TAB_ENTER,
  TAB_EXIT,
  UI_SCALE_FACTORS,
} from './lib/theme';
import { UiCustomizationContext } from './lib/customizationContext';
import {
  COMPOSER_TEXT_DRAFT,
  SaveFailedError,
  clearTextDraftIfEquals,
  commitPendingSave,
  composerPendingSave,
  findPendingSave,
  isSameComposerSave,
  isSaveInFlight,
  pendingSavesAreDurable,
  queueComposerSave,
  queueFormSave,
  readTextDraft,
  removeDraftEntry,
  removePendingSave,
  subscribeDraft,
  usePendingSaves,
  useSavedLateNotice,
  writeTextDraft,
  type ComposerInput,
} from './lib/drafts';
import { startBackoffLoop } from './lib/backoff';
import { runClipboardAi, type ClipboardAiState } from './lib/clipboardAi';
import { deliveryState, mergeItemList, ownActorKeys } from './lib/itemState';
import { mergeRun, mergeRunList } from './lib/runState';
import {
  composerNotice,
  describeActionFailure,
  describeSaveFailure,
} from './lib/saveMessages';
import { ClipboardAiReview } from './components/workspace/ClipboardAiReview';
import { ConnectionNotice } from './components/workspace/ConnectionNotice';
import type { QueuedLocalFile } from './components/workspace/DropShelf';
import { MotionPausedContext, useDocumentVisible } from './lib/visibility';
import { dueReminders, nextReminderDelayMs } from './lib/reminders';
import { isOwnSendEcho, rememberCapped, routePeek } from './lib/notifications';
import { useStageMotion, type CardRequest } from './lib/useStageMotion';
import { ModeGlow } from './components/workspace/ModeGlow';
import { PocketBot } from './components/mascot/PocketBot';
import { EdgePill } from './components/edge-pill/EdgePill';
import { PeekToast, type PeekNotificationData } from './components/edge-pill/PeekToast';
import { ModeBar } from './components/workspace/ModeBar';
import { MagicInput } from './components/workspace/MagicInput';
import { ClipboardChip } from './components/workspace/ClipboardChip';
import { ContextMenu, type ContextMenuState } from './components/workspace/ContextMenu';
import { RecoveryBackupGate } from './components/workspace/RecoveryBackupGate';
import { NoteWorkspace } from './components/workspace/NoteWorkspace';
import type { HandoffLogLine } from './components/workspace/HandoffWorkspace';
import type { TeamRecipientPickerValue } from './components/workspace/TeamRecipientPicker';
import {
  AreaSelectionOverlay,
  CaptureSideRail,
  formatRecTime,
  type CapturePillMode,
} from './components/capture/CaptureControls';

const DropShelf = lazy(() =>
  import('./components/workspace/DropShelf').then((m) => ({ default: m.DropShelf })),
);
const StickyWorkspace = lazy(() =>
  import('./components/workspace/StickyWorkspace').then((m) => ({ default: m.StickyWorkspace })),
);
const ReminderWorkspace = lazy(() =>
  import('./components/workspace/ReminderWorkspace').then((m) => ({ default: m.ReminderWorkspace })),
);
const PlanWorkspace = lazy(() =>
  import('./components/workspace/PlanWorkspace').then((m) => ({ default: m.PlanWorkspace })),
);
const MessageWorkspace = lazy(() =>
  import('./components/workspace/MessageWorkspace').then((m) => ({ default: m.MessageWorkspace })),
);
import type { GroupDiscussionState } from './components/workspace/GroupWorkspace';
const GroupWorkspace = lazy(() =>
  import('./components/workspace/GroupWorkspace').then((m) => ({ default: m.GroupWorkspace })),
);
const HandoffWorkspace = lazy(() =>
  import('./components/workspace/HandoffWorkspace').then((m) => ({ default: m.HandoffWorkspace })),
);
const IdentityDrawer = lazy(() =>
  import('./components/workspace/IdentityDrawer').then((m) => ({ default: m.IdentityDrawer })),
);
const CommandPalette = lazy(() =>
  import('./components/workspace/CommandPalette').then((m) => ({ default: m.CommandPalette })),
);
import type { SettingsSectionId } from './components/workspace/SettingsModal';
const SettingsModal = lazy(() =>
  import('./components/workspace/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const AboutModal = lazy(() =>
  import('./components/workspace/AboutModal').then((m) => ({ default: m.AboutModal })),
);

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

const DOCK_STORAGE_KEY = 'dkg-mini-dock-side';
const PINNED_STORAGE_KEY = 'dkg-mini-pinned';

export function App() {
  const [windowMode, setWindowMode] = useState<WindowDisplayMode>(() => {
    if (typeof window === 'undefined') return 'expanded';
    if (isTauriRuntime()) return 'pill';
    return 'expanded';
  });
  const [tauriExpandedReady, setTauriExpandedReady] = useState<boolean>(() => !isTauriRuntime());
  const [pinned, setPinned] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    const saved = window.localStorage.getItem(PINNED_STORAGE_KEY);
    if (saved !== null) return saved === 'true';
    return !isTauriRuntime();
  });
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 640 : false,
  );
  const [dockSide, setDockSide] = useState<DockSide>(() => {
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem(DOCK_STORAGE_KEY) : null;
    return saved === 'left' ? 'left' : 'right';
  });
  const [customization, setCustomization] = useState<UiCustomization>(() => loadUiCustomization());

  useEffect(() => {
    const scaleKey = customization.uiScale ?? 'comfortable';
    document.documentElement.dataset.uiScale = scaleKey;
    void setTauriUiScale(UI_SCALE_FACTORS[scaleKey] ?? 1.12);
  }, [customization.uiScale]);
  const [muted, setMuted] = useState<boolean>(() => isSoundMuted());

  const [activeMode, setActiveMode] = useState<WorkspaceMode>('note');
  const [botMood, setBotMood] = useState<BotMood>('idle');
  const [submitting, setSubmitting] = useState(false);

  const [items, setItems] = useState<WorkspaceItem[]>([]);
  const [runs, setRuns] = useState<HandoffRun[]>([]);
  const [logsByRun, setLogsByRun] = useState<Record<string, HandoffLogLine[]>>({});
  const [activeAlerts, setActiveAlerts] = useState<WorkspaceItem[]>([]);
  const [selfIdentity, setSelfIdentity] = useState<ActorIdentity>(DEFAULT_SELF);
  const [authSession, setAuthSession] = useState<AuthSessionState | null>(null);
  const [localAgents, setLocalAgents] = useState<ActorIdentity[]>([]);
  const [contacts, setContacts] = useState<ActorIdentity[]>([]);
  const [teams, setTeams] = useState<TeamGroup[]>([]);
  const [groups, setGroups] = useState<ChatGroup[]>([]);
  const [discussionByGroup, setDiscussionByGroup] = useState<
    Record<string, GroupDiscussionState>
  >({});
  const [groupWsTick, setGroupWsTick] = useState(0);
  const [dkgStatus, setDkgStatus] = useState<DkgStatus | null>(null);
  const [servicesHealth, setServicesHealth] = useState<ServicesHealthSnapshot | null>(null);
  const [wikiStatus, setWikiStatus] = useState<DkgWikiStatus | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusResponse | null>(null);
  const [guardMode, setGuardMode] = useState<GuardMode>('strict');
  const [daemonOnline, setDaemonOnline] = useState(false);
  // Whether saved data has been read at all; an empty list means nothing until it has (#152).
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'unreachable' | 'unauthorized'>('loading');
  const [reconnecting, setReconnecting] = useState(false);
  // Files picked in the Drop Shelf and not attached yet. Kept here so Send can see them (#145).
  const [shelfQueue, setShelfQueue] = useState<QueuedLocalFile[]>([]);
  const [clipboardAi, setClipboardAi] = useState<ClipboardAiState | null>(null);
  const [clipboardSaving, setClipboardSaving] = useState(false);
  const pendingSaves = usePendingSaves();
  const waitingSave = composerPendingSave(pendingSaves);
  const [savedLate, setSavedLate] = useSavedLateNotice();
  const [composerHint, setComposerHint] = useState<string | null>(null);
  const [wsNonce, setWsNonce] = useState(0);

  // v0.2 states: DropShelf, Smart Clipboard, Voice, Peek Notifications, Context Menu, Drag
  const [stagedAttachments, setStagedAttachments] = useState<StagedAttachment[]>([]);
  const [attachedIds, setAttachedIds] = useState<string[]>([]);
  const [dropShelfOpen, setDropShelfOpen] = useState(false);
  const [incomingDropFiles, setIncomingDropFiles] = useState<File[]>([]);
  const [clipboardHistory, setClipboardHistory] = useState<ClipboardEntry[]>([]);
  const [injectedDraft, setInjectedDraft] = useState<{ nonce: number; text: string } | null>(null);
  const [peekToasts, setPeekToasts] = useState<PeekNotificationData[]>([]);
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const [toastBanner, setToastBanner] = useState<{
    text: string;
    tone: 'default' | 'warning';
  } | null>(null);

  const [isTyping, setIsTyping] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [anyPopoverOpen, setAnyPopoverOpen] = useState(false);
  const [draggingFileOver, setDraggingFileOver] = useState(false);
  const [previewOffset, setPreviewOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({ open: false, x: 0, y: 0 });

  const [selectedRecipient, setSelectedRecipient] = useState<RecipientRef>({
    kind: 'self',
    actorId: DEFAULT_SELF.actorId,
    handle: DEFAULT_SELF.handle,
    displayName: 'Only Me',
  });
  const [selectedRecipients, setSelectedRecipients] = useState<RecipientRef[]>([]);
  // Keep the "Only Me" recipient on the loaded identity (the first render uses DEFAULT_SELF).
  useEffect(() => {
    setSelectedRecipient((prev) => {
      if (prev.kind !== 'self') return prev;
      if (prev.actorId === selfIdentity.actorId && prev.handle === selfIdentity.handle) return prev;
      return { ...prev, actorId: selfIdentity.actorId, handle: selfIdentity.handle };
    });
  }, [selfIdentity.actorId, selfIdentity.handle]);
  const [visibility, setVisibility] = useState<Visibility>('private');

  const [identityOpen, setIdentityOpen] = useState(false);
  const [recoveryBackupOpen, setRecoveryBackupOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general');
  const openSettingsAt = useCallback((section: SettingsSectionId = 'general') => {
    setSettingsSection(section);
    setSettingsOpen(true);
  }, []);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [pendingClearTarget, setPendingClearTarget] = useState<string | null>(null);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [windowMenuOpen, setWindowMenuOpen] = useState(false);
  const [captureMenuOpen, setCaptureMenuOpen] = useState(false);
  const [capturePillMode, setCapturePillMode] = useState<CapturePillMode>('idle');
  const [captureIncludeAudio, setCaptureIncludeAudio] = useState(false);
  const [recordingPaused, setRecordingPaused] = useState(false);
  const [recordingDurationSec, setRecordingDurationSec] = useState(0);
  const [windowMenuCoords, setWindowMenuCoords] = useState<{ top: number; right: number }>({
    top: 56,
    right: 16,
  });
  const [lastNonExpandedMode, setLastNonExpandedMode] = useState<'pill' | 'micro'>('pill');
  const [isCollapsing, setIsCollapsing] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);

  const moodTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leaveCollapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const collapseAnimTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outsideSinceRef = useRef<number | null>(null);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const lastNonExpandedModeRef = useRef<'pill' | 'micro'>('pill');
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const expandedViaHoverRef = useRef(false);
  const pointerEnteredPanelRef = useRef(false);
  const preOverlayModeRef = useRef<WindowDisplayMode>('expanded');
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordingSinkRef = useRef<RecordingSink | null>(null);
  const recTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastTauriWindowModeRef = useRef<WindowDisplayMode | null>(null);
  const lastTauriDockSideRef = useRef<DockSide>(dockSide);
  const expandResyncAttemptsRef = useRef(0);
  const recordingStartBusyRef = useRef(false);
  const recordingPrevModeRef = useRef<WindowDisplayMode>('expanded');
  const skipRecordingRestoreRef = useRef(false);
  const windowMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const windowMenuRef = useRef<HTMLDivElement | null>(null);
  const pendingDeletesRef = useRef<
    Map<string, { item: WorkspaceItem; timer: ReturnType<typeof setTimeout> }>
  >(new Map());
  const deletingIdsRef = useRef<Set<string>>(new Set());
  const isPendingOrDeleting = useCallback(
    (id: string) => pendingDeletesRef.current.has(id) || deletingIdsRef.current.has(id),
    [],
  );
  const filterOutDeleted = useCallback(
    (list: WorkspaceItem[]) =>
      list.filter(
        (i) => !pendingDeletesRef.current.has(i.id) && !deletingIdsRef.current.has(i.id),
      ),
    [],
  );
  const [undoDelete, setUndoDelete] = useState<{ id: string; title: string } | null>(null);
  const triggeredReminderIdsRef = useRef<Set<string>>(new Set());
  const panelDragRef = useRef<{ active: boolean; lastX: number; lastY: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
  });

  const expanded = windowMode === 'expanded';

  // Nothing animates and no view clock ticks while the page or the app window is hidden.
  const documentVisible = useDocumentVisible();
  const motionPaused = !documentVisible || windowMode === 'hidden';
  useEffect(() => {
    document.documentElement.dataset.motion = motionPaused ? 'paused' : 'running';
  }, [motionPaused]);

  const modeStageRef = useRef<HTMLDivElement | null>(null);
  const [revealCard, setRevealCard] = useState<CardRequest | null>(null);
  const [savedCard, setSavedCard] = useState<CardRequest | null>(null);
  useStageMotion(modeStageRef, {
    activeMode,
    stageMounted: expanded || isMobileViewport,
    reveal: revealCard,
    saved: savedCard,
  });

  // Fetch the lazy screens shortly after start so the first tab switch is not a blank wait.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void import('./components/workspace/StickyWorkspace');
      void import('./components/workspace/ReminderWorkspace');
      void import('./components/workspace/PlanWorkspace');
      void import('./components/workspace/MessageWorkspace');
      void import('./components/workspace/HandoffWorkspace');
      void import('./components/workspace/CommandPalette');
      void import('./components/workspace/DropShelf');
    }, 600);
    return () => window.clearTimeout(timer);
  }, []);

  // Read by WebSocket & long-lived handlers without re-subscribing or chaining render scopes (#59, #223).
  const selfActorIdRef = useRef(selfIdentity.actorId);
  selfActorIdRef.current = selfIdentity.actorId;
  const windowModeRef = useRef(windowMode);
  windowModeRef.current = windowMode;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const isCollapsingRef = useRef(isCollapsing);
  isCollapsingRef.current = isCollapsing;
  const capturePillModeRef = useRef(capturePillMode);
  capturePillModeRef.current = capturePillMode;
  const daemonOnlineRef = useRef(daemonOnline);
  daemonOnlineRef.current = daemonOnline;
  const ownSentTitlesRef = useRef(new Map<string, string>());
  const nativeNotifiedRef = useRef(new Map<string, true>());
  const isFullScreenMobile = isMobileViewport && !isTauriRuntime();
  const isFullScreenMobileRef = useRef(isFullScreenMobile);
  isFullScreenMobileRef.current = isFullScreenMobile;
  const focusDnd = customization.focusDndMode;
  const focusDndRef = useRef(focusDnd);
  focusDndRef.current = focusDnd;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const voiceTtsEnabledRef = useRef(Boolean(customization.voiceTtsEnabled));
  voiceTtsEnabledRef.current = Boolean(customization.voiceTtsEnabled);
  const hoverCollapseDelayRef = useRef(customization.hoverCollapseDelayMs ?? 420);
  hoverCollapseDelayRef.current = customization.hoverCollapseDelayMs ?? 420;
  const canHoverCollapseRef = useRef(false);

  const focusComposerSoon = useCallback(() => {
    if (typeof document === 'undefined' || typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>('[data-composer="true"], textarea');
      el?.focus();
    });
  }, []);

  const showBanner = useCallback(
    (msg: string, tone: 'default' | 'warning' = 'default') => {
      setToastBanner({ text: msg, tone });
      setTimeout(() => {
        setToastBanner((cur) => (cur?.text === msg ? null : cur));
      }, tone === 'warning' ? 4000 : 2800);
    },
    [],
  );

  const flashMood = useCallback((mood: BotMood, durationMs = 2000) => {
    if (moodTimerRef.current) clearTimeout(moodTimerRef.current);
    setBotMood(mood);
    if (durationMs > 0) {
      moodTimerRef.current = setTimeout(() => {
        setBotMood('idle');
      }, durationMs);
    }
  }, []);

  const updateCustomization = useCallback((next: UiCustomization) => {
    setCustomization(next);
    saveUiCustomization(next);
  }, []);

  const playChimeIfAllowed = useCallback((fn: () => void) => {
    if (!focusDndRef.current && !mutedRef.current) fn();
  }, []);

  const triggerReminderAlarm = useCallback(
    (item: WorkspaceItem) => {
      if (triggeredReminderIdsRef.current.has(item.id)) return;
      triggeredReminderIdsRef.current.add(item.id);
      if (triggeredReminderIdsRef.current.size > 500) {
        const oldest = triggeredReminderIdsRef.current.values().next().value;
        if (oldest) triggeredReminderIdsRef.current.delete(oldest);
      }

      setActiveAlerts((prev) => [item, ...prev.filter((i) => i.id !== item.id)]);
      flashMood('alert', 0);
      startReminderAlarmLoop();

      const dueStr = item.dueAt
        ? new Date(item.dueAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : 'Now';
      const detail =
        item.body && item.body !== item.title
          ? `${item.body} (${dueStr})`
          : `Scheduled for ${dueStr}`;

      // Never switch away from the active mode while the user is typing or has draft text (#146).
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const composerFocused = Boolean(
        activeEl instanceof HTMLElement &&
          activeEl.closest('[data-composer="true"], textarea, input[type="text"]'),
      );
      const hasDraft = readTextDraft(COMPOSER_TEXT_DRAFT).trim().length > 0;
      if (!composerFocused && !hasDraft) {
        setActiveMode('reminder');
        expandedViaHoverRef.current = false;
        pointerEnteredPanelRef.current = false;
        setWindowMode('expanded');
      }
      void notifyUser(`⏰ Reminder: ${item.title}`, detail);

      if (
        voiceTtsEnabledRef.current &&
        !mutedRef.current &&
        typeof window !== 'undefined' &&
        'speechSynthesis' in window
      ) {
        try {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(`Reminder: ${item.title}`);
          utter.rate = 1.02;
          window.speechSynthesis.speak(utter);
        } catch {
          // Ignore speechSynthesis errors
        }
      }
    },
    [flashMood],
  );

  useEffect(() => {
    if (activeAlerts.length === 0) {
      stopReminderAlarmLoop();
    }
    return () => {};
  }, [activeAlerts.length]);

  useEffect(() => {
    return () => {
      stopReminderAlarmLoop();
    };
  }, []);

  // Track last collapsed mode ('pill' | 'micro')
  useEffect(() => {
    if (windowMode === 'pill' || windowMode === 'micro') {
      lastNonExpandedModeRef.current = windowMode;
      setLastNonExpandedMode(windowMode);
    }
  }, [windowMode]);

  useLayoutEffect(() => {
    if (!windowMenuOpen || !windowMenuBtnRef.current || typeof window === 'undefined') return;
    const rect = windowMenuBtnRef.current.getBoundingClientRect();
    setWindowMenuCoords({
      top: Math.min(rect.bottom + 8, window.innerHeight - 280),
      right: Math.max(8, window.innerWidth - rect.right),
    });
  }, [windowMenuOpen]);

  useEffect(() => {
    if (!windowMenuOpen) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target as Node;
      if (windowMenuRef.current?.contains(target) || windowMenuBtnRef.current?.contains(target)) {
        return;
      }
      setWindowMenuOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setWindowMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [windowMenuOpen]);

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

  // Sync initial Tauri anchor dockSide on mount & clean up timers
  useEffect(() => {
    if (isTauriRuntime()) {
      let cancelled = false;
      void getTauriWindowAnchorState().then((anchor) => {
        if (cancelled || !anchor) return;
        setDockSide(anchor.dockSide);
        window.localStorage.setItem(DOCK_STORAGE_KEY, anchor.dockSide);
      });
      return () => {
        cancelled = true;
      };
    }
    return undefined;
  }, []);

  useEffect(() => {
    return () => {
      if (collapseAnimTimerRef.current) clearTimeout(collapseAnimTimerRef.current);
    };
  }, []);

  // Sync Tauri window mode without duplicating imperative transitions
  useEffect(() => {
    if (!isTauriRuntime()) return;
    if (lastTauriWindowModeRef.current === windowMode) {
      if (lastTauriDockSideRef.current !== dockSide) {
        lastTauriDockSideRef.current = dockSide;
        void setTauriDockSide(dockSide);
      }
      return;
    }
    lastTauriWindowModeRef.current = windowMode;
    lastTauriDockSideRef.current = dockSide;

    let cancelled = false;
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;

    if (windowMode === 'expanded') {
      expandResyncAttemptsRef.current = 0;
      if (isExpandedGeometryUndersized(window.innerWidth, window.innerHeight)) {
        setTauriExpandedReady(false);
      }
      // Fallback: never keep the panel unmounted forever if the native resize stalls.
      safetyTimer = setTimeout(() => {
        if (!cancelled && windowModeRef.current === 'expanded') {
          setTauriExpandedReady(true);
        }
      }, 450);
      void (async () => {
        let geom = await setTauriWindowMode('expanded', dockSide);
        if (
          !cancelled &&
          windowModeRef.current === 'expanded' &&
          geom &&
          isExpandedGeometryUndersized(geom.width, geom.height)
        ) {
          geom = await setTauriWindowMode('expanded', dockSide);
        }
        if (!cancelled && windowModeRef.current === 'expanded') {
          if (safetyTimer) {
            clearTimeout(safetyTimer);
            safetyTimer = null;
          }
          setTauriExpandedReady(true);
        }
      })();
    } else {
      setTauriExpandedReady(false);
      void setTauriWindowMode(windowMode, dockSide);
    }

    return () => {
      cancelled = true;
      if (safetyTimer) clearTimeout(safetyTimer);
    };
  }, [windowMode, dockSide]);

  // Self-heal an undersized native window after an expanded mode change.
  useEffect(() => {
    if (!isTauriRuntime() || windowMode !== 'expanded' || !tauriExpandedReady) return;
    const check = () => {
      if (
        needsExpandedGeometryResync(true, 'expanded', window.innerWidth, window.innerHeight) &&
        expandResyncAttemptsRef.current < 2
      ) {
        expandResyncAttemptsRef.current += 1;
        void setTauriWindowMode('expanded', dockSide);
      }
    };
    check();
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        check();
      }, 120);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (resizeTimer) clearTimeout(resizeTimer);
    };
  }, [windowMode, dockSide, tauriExpandedReady]);

  // Listen to Tauri events + browser Ctrl+K
  useEffect(() => {
    let cancelled = false;
    let cleanupToggle = () => {};
    let cleanupDock = () => {};
    let cleanupWinMode = () => {};
    let cleanupOpenCaptures = () => {};

    void listenTauriTogglePanel(() => {
      setWindowMode((prev) => {
        const next = prev === 'expanded' ? lastNonExpandedModeRef.current : 'expanded';
        if (next === 'expanded') {
          expandedViaHoverRef.current = false;
          pointerEnteredPanelRef.current = false;
          setIsCollapsing(false);
          playChimeIfAllowed(playOpenChime);
          focusComposerSoon();
        } else {
          expandedViaHoverRef.current = false;
          pointerEnteredPanelRef.current = false;
          setWindowMenuOpen(false);
          setCaptureMenuOpen(false);
          setAnyPopoverOpen(false);
          setContextMenu((m) => (m.open ? { ...m, open: false } : m));
          playChimeIfAllowed(playCloseChime);
        }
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

    void listenTauriWindowModeChanged((mode) => {
      if (mode === 'expanded') {
        expandedViaHoverRef.current = false;
        pointerEnteredPanelRef.current = false;
        focusComposerSoon();
      } else {
        expandedViaHoverRef.current = false;
        pointerEnteredPanelRef.current = false;
      }
      setWindowMode(mode);
    }).then((fn) => {
      if (cancelled) fn();
      else cleanupWinMode = fn;
    });

    void listenTauriOpenCaptures((capturesPath) => {
      showBanner(capturesPath ? `Opened Captures: ${capturesPath}` : 'Opened Captures folder');
    }).then((fn) => {
      if (cancelled) fn();
      else cleanupOpenCaptures = fn;
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        expandedViaHoverRef.current = false;
        pointerEnteredPanelRef.current = false;
        setWindowMode('expanded');
        setPaletteOpen((p) => !p);
      } else if (e.key === 'Escape') {
        setPaletteOpen(false);
        setSettingsOpen(false);
        setIdentityOpen(false);
        setDropShelfOpen(false);
        setContextMenu((m) => (m.open ? { ...m, open: false } : m));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelled = true;
      cleanupToggle();
      cleanupDock();
      cleanupWinMode();
      cleanupOpenCaptures();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [focusComposerSoon, playChimeIfAllowed, showBanner]);

  // Load initial daemon state
  const refreshAll = useCallback(async () => {
    const requestedAt = Date.now();
    // Secondary status endpoints are kicked off concurrently so a slow update/wiki/health check
    // never blocks initial items rendering or hides live WebSocket updates (#220).
    void daemonApi
      .getDkgStatus()
      .then((s) => {
        if (s) setDkgStatus(s);
      })
      .catch(() => {});
    void daemonApi
      .getSettings()
      .then((s) => {
        if (s?.guardMode) setGuardMode(s.guardMode);
      })
      .catch(() => {});
    void daemonApi
      .getWikiStatus()
      .then((w) => {
        if (w) setWikiStatus(w);
      })
      .catch(() => {});
    void daemonApi
      .getUpdateStatus()
      .then((u) => {
        if (u) setUpdateStatus(u);
      })
      .catch(() => {});
    void daemonApi
      .getServicesHealth()
      .then((h) => {
        if (h) setServicesHealth(h);
      })
      .catch(() => {});
    void daemonApi
      .getAuthSession()
      .then((a) => {
        if (a) setAuthSession(a);
      })
      .catch(() => {});

    try {
      const [
        health,
        fetchedItems,
        selfRes,
        fetchedContacts,
        fetchedHandoffs,
        fetchedStaging,
        fetchedClipboard,
        fetchedTeams,
        fetchedGroups,
      ] = await Promise.all([
        daemonApi.getHealth(),
        daemonApi.getItems(),
        daemonApi.getSelfIdentity(),
        daemonApi.getContacts(),
        daemonApi.getHandoffs(),
        daemonApi.getStaging().catch(() => []),
        daemonApi.getClipboardHistory().catch(() => []),
        daemonApi.getTeams().catch(() => []),
        daemonApi.getGroups().catch(() => []),
      ]);

      if (health.ok) setDaemonOnline(true);
      setItems((prev) =>
        filterOutDeleted(mergeItemList(prev, filterOutDeleted(fetchedItems), requestedAt)),
      );
      setSelfIdentity(selfRes.self);
      setLocalAgents(selfRes.agents ?? []);
      setContacts(fetchedContacts);
      setTeams(fetchedTeams);
      setGroups(fetchedGroups);
      setRuns((prev) => mergeRunList(prev, fetchedHandoffs.runs, requestedAt));
      setStagedAttachments(fetchedStaging);
      setClipboardHistory(fetchedClipboard.slice(0, 20));
      const normalizedLogs: Record<string, HandoffLogLine[]> = {};
      const activeRunIds = new Set(fetchedHandoffs.runs.map((r) => r.runId));
      for (const [runId, lines] of Object.entries(fetchedHandoffs.logsByRun)) {
        normalizedLogs[runId] = lines.map((l) => ({
          runId: l.runId ?? runId,
          itemId: l.itemId ?? '',
          level: l.level,
          line: l.line,
          timestamp: l.timestamp,
        }));
      }
      setLogsByRun((prev) => {
        const next: Record<string, HandoffLogLine[]> = { ...normalizedLogs };
        for (const [runId, lines] of Object.entries(prev)) {
          if (activeRunIds.has(runId) && !(runId in next)) {
            next[runId] = lines;
          }
        }
        return next;
      });
      setLoadState('ready');
    } catch (err) {
      setDaemonOnline(false);
      const nextFailure =
        err instanceof ApiError && (err.status === 401 || err.status === 403)
          ? 'unauthorized'
          : 'unreachable';
      setLoadState((prev) => (prev === 'ready' ? 'ready' : nextFailure));
    }
  }, []);

  const handleRetryConnection = useCallback(async () => {
    setReconnecting(true);
    try {
      await refreshAll();
      setWsNonce((n) => n + 1);
    } finally {
      setReconnecting(false);
    }
  }, [refreshAll]);

  useEffect(() => {
    if (!daemonOnline) {
      setDkgStatus(null);
      setServicesHealth(null);
    }
  }, [daemonOnline]);

  const handleRepairServices = useCallback(
    async (target: 'all' | 'blackbox' | 'dkg' = 'all') => {
      if (!daemonOnlineRef.current) {
        showBanner('Daemon offline - service repair requires the local daemon.', 'warning');
        return;
      }
      try {
        const res = await daemonApi.repairServices(target);
        if (res.health) setServicesHealth(res.health);
        if (target !== 'blackbox') {
          const nextDkg = await daemonApi.getDkgStatus().catch(() => null);
          if (nextDkg) setDkgStatus(nextDkg);
        }
        const health = res.health;
        const targetHealthy =
          target === 'blackbox'
            ? health?.blackbox.state === 'running'
            : target === 'dkg'
              ? health?.dkg.state === 'running'
              : health?.overall === 'running';
        if (targetHealthy) {
          showBanner(
            target === 'blackbox'
              ? 'Blackbox Guard running'
              : target === 'dkg'
                ? 'DKG node connected'
                : 'Blackbox & DKG running',
          );
        } else {
          showBanner(
            target === 'dkg' || health?.dkg.state === 'offline'
              ? 'DKG node offline — offline queue active & auto-repair monitoring'
              : 'Service repair check complete (degraded)',
            'warning',
          );
        }
      } catch (err) {
        showBanner(
          err instanceof Error ? `Service repair failed: ${err.message}` : 'Service repair failed',
          'warning',
        );
      }
    },
    [showBanner],
  );

  // Connect WebSocket for real-time daemon events (#59: deps must stay stable across Mute/DND/TTS toggles).
  useEffect(() => {
    let initialRefreshDone = false;
    void refreshAll().finally(() => {
      initialRefreshDone = true;
    });

    const disconnect = connectDaemonWs(
      (event) => {
        switch (event.type) {
          case 'bot_mood':
            flashMood(event.mood, event.mood === 'alert' ? 0 : 2400);
            if (event.mood === 'error') playChimeIfAllowed(playErrorChime);
            break;
          case 'item_created':
            if (isPendingOrDeleting(event.item.id)) break;
            setItems((prev) => [event.item, ...prev.filter((i) => i.id !== event.item.id)]);
            break;
          case 'item_updated':
            if (isPendingOrDeleting(event.item.id)) break;
            setItems((prev) => prev.map((i) => (i.id === event.item.id ? event.item : i)));
            break;
          case 'item_deleted':
            triggeredReminderIdsRef.current.delete(event.itemId);
            setItems((prev) => prev.filter((i) => i.id !== event.itemId));
            break;
          case 'handoff_status':
            setRuns((prev) => mergeRun(prev, event.run));
            if (event.run.status === 'awaiting_approval') {
              flashMood('alert', 0);
              playChimeIfAllowed(playAlertChime);
              if (!focusDndRef.current) {
                void notifyUser(
                  'Handoff Approval Needed',
                  `Agent ${event.run.targetHandle} paused for HITL confirmation.`,
                );
              }
            } else if (event.run.status === 'completed') {
              flashMood('happy', 2200);
              playChimeIfAllowed(playSuccessChime);
            } else if (event.run.status === 'circuit_broken' || event.run.status === 'failed') {
              flashMood('error', 3000);
              playChimeIfAllowed(playErrorChime);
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
          case 'services_health':
            setServicesHealth(event.health);
            break;
          case 'inbox_delivery':
            if (!isPendingOrDeleting(event.item.id)) {
              setItems((prev) => [event.item, ...prev.filter((i) => i.id !== event.item.id)]);
            }
            // The daemon also "delivers" what this user just sent: that is not news.
            if (event.item.senderId === selfActorIdRef.current) {
              rememberCapped(ownSentTitlesRef.current, event.item.id, event.item.title);
              break;
            }
            flashMood('happy', 2200);
            playChimeIfAllowed(playAlertChime);
            if (!focusDndRef.current) {
              rememberCapped(nativeNotifiedRef.current, event.item.id, true);
              void notifyUser(
                `New ${event.item.mode} from ${event.item.senderHandle}`,
                event.item.title,
              );
            }
            break;
          case 'reminder_alert':
            triggerReminderAlarm(event.item);
            break;
          case 'identity_updated':
            if (event.self) setSelfIdentity(event.self);
            break;
          case 'history_cleared':
            triggeredReminderIdsRef.current.clear();
            void refreshAll();
            showBanner(`Cleared ${event.deletedCount} item(s)`);
            break;
          case 'staging_updated':
            setStagedAttachments(event.attachments);
            break;
          case 'clipboard_updated':
            setClipboardHistory((prev) =>
              [
                event.entry,
                ...prev.filter((e) => e.id !== event.entry.id && e.text !== event.entry.text),
              ].slice(0, 20),
            );
            break;
          case 'peek_notification': {
            const route = routePeek({
              ownEcho: isOwnSendEcho(event, ownSentTitlesRef.current),
              collapsedNativeWindow: isTauriRuntime() && windowModeRef.current !== 'expanded',
              focusDnd: focusDndRef.current,
              alreadyNotified: Boolean(
                event.itemId && nativeNotifiedRef.current.has(event.itemId),
              ),
            });
            if (route === 'none') break;
            if (route === 'native') {
              void notifyUser(event.title, event.body);
            } else {
              const toast: PeekNotificationData = {
                id: event.id,
                mode: event.mode,
                title: event.title,
                body: event.body,
                itemId: event.itemId,
                actionLabel: event.actionLabel,
                timestamp: event.timestamp,
              };
              setPeekToasts((prev) =>
                [toast, ...prev.filter((p) => p.id !== toast.id)].slice(0, 3),
              );
            }
            if (!focusDndRef.current) {
              playChimeIfAllowed(playAlertChime);
            }
            break;
          }
          case 'security_event':
            if (event.event.action === 'block') {
              flashMood('error', 3000);
              playChimeIfAllowed(playErrorChime);
            } else if (event.event.action === 'quarantine') {
              flashMood('alert', 3200);
              playChimeIfAllowed(playAlertChime);
            }
            showBanner(`Blackbox Guard ${event.event.action}: ${event.event.summary}`);
            break;
          case 'auth_session_changed':
            void daemonApi
              .getAuthSession()
              .then((session) => {
                setAuthSession(session);
                if (session.authenticated) {
                  void refreshAll();
                }
              })
              .catch(() => {});
            break;
          case 'group_updated':
            setGroups((prev) => {
              const exists = prev.some((g) => g.id === event.group.id);
              const next = exists
                ? prev.map((g) => (g.id === event.group.id ? event.group : g))
                : [event.group, ...prev];
              return next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            });
            setGroupWsTick((n) => n + 1);
            break;
          case 'group_deleted':
            setGroups((prev) => prev.filter((g) => g.id !== event.groupId));
            setDiscussionByGroup((prev) => {
              if (!prev[event.groupId]) return prev;
              const next = { ...prev };
              delete next[event.groupId];
              return next;
            });
            setGroupWsTick((n) => n + 1);
            break;
          case 'group_message':
          case 'group_join_request':
            setGroupWsTick((n) => n + 1);
            break;
          case 'group_discussion_state':
            setDiscussionByGroup((prev) => ({
              ...prev,
              [event.groupId]: {
                running: event.running,
                activeAgentHandle: event.activeAgentHandle,
                turn: event.turn,
                maxTurns: event.maxTurns,
              },
            }));
            setGroupWsTick((n) => n + 1);
            break;
        }
      },
      (connected) => {
        setDaemonOnline(connected);
        if (connected) {
          if (!initialRefreshDone) {
            initialRefreshDone = true;
            return;
          }
          void refreshAll();
        }
      },
    );

    return disconnect;
  }, [wsNonce, refreshAll, flashMood, playChimeIfAllowed, showBanner, triggerReminderAlarm]);

  // Client backup alarm (fires even offline or between WS polls): one timeout for the
  // next due reminder, re-checked when the window comes back (after sleep, for example).
  const [reminderCheck, setReminderCheck] = useState(0);
  useEffect(() => {
    const recheck = () => setReminderCheck((n) => n + 1);
    document.addEventListener('visibilitychange', recheck);
    window.addEventListener('focus', recheck);
    return () => {
      document.removeEventListener('visibilitychange', recheck);
      window.removeEventListener('focus', recheck);
    };
  }, []);
  useEffect(() => {
    const nowMs = Date.now();
    for (const item of dueReminders(items, triggeredReminderIdsRef.current, nowMs)) {
      triggerReminderAlarm(item);
    }
    const delay = nextReminderDelayMs(items, triggeredReminderIdsRef.current, nowMs);
    if (delay === null) return;
    const timer = setTimeout(() => setReminderCheck((n) => n + 1), delay + 20);
    return () => clearTimeout(timer);
  }, [items, triggerReminderAlarm, reminderCheck]);

  // Track the last real keystroke in any editable field so hover-collapse can
  // wait a short grace period after typing instead of being blocked forever.
  const lastKeystrokeAtRef = useRef<number>(0);
  useEffect(() => {
    const isEditable = (t: EventTarget | null): boolean => {
      if (!(t instanceof HTMLElement)) return false;
      return (
        t instanceof HTMLInputElement ||
        t instanceof HTMLTextAreaElement ||
        t.isContentEditable ||
        t.getAttribute('contenteditable') === 'true'
      );
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Escape'].includes(e.key)) return;
      if (isEditable(e.target)) lastKeystrokeAtRef.current = Date.now();
    };
    const onInput = (e: Event) => {
      if (isEditable(e.target)) lastKeystrokeAtRef.current = Date.now();
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('input', onInput, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('input', onInput, true);
    };
  }, []);

  // Hover leave-intent auto-collapse guard (#192: require hover open or explicit pointer entry)
  const canHoverCollapse =
    customization.hoverExpandEnabled &&
    expanded &&
    !isCollapsing &&
    (!pinned || expandedViaHoverRef.current) &&
    (expandedViaHoverRef.current || pointerEnteredPanelRef.current) &&
    !voiceActive &&
    !anyPopoverOpen &&
    !windowMenuOpen &&
    !captureMenuOpen &&
    !draggingFileOver &&
    !dropShelfOpen &&
    !identityOpen &&
    !recoveryBackupOpen &&
    !paletteOpen &&
    !settingsOpen &&
    !aboutOpen &&
    !contextMenu.open &&
    !isFullScreenMobile;
  canHoverCollapseRef.current = canHoverCollapse;

  const closeTransientMenus = useCallback(() => {
    setWindowMenuOpen(false);
    setCaptureMenuOpen(false);
    setAnyPopoverOpen(false);
    setContextMenu((m) => (m.open ? { ...m, open: false } : m));
  }, []);

  const clearLeaveCollapseTimer = useCallback(() => {
    outsideSinceRef.current = null;
    if (leaveCollapseTimerRef.current) {
      clearTimeout(leaveCollapseTimerRef.current);
      leaveCollapseTimerRef.current = null;
    }
  }, []);

  const beginCollapse = useCallback(
    (targetMode: 'pill' | 'micro') => {
      if (
        recordingStartBusyRef.current ||
        windowModeRef.current === 'capture_picker' ||
        windowModeRef.current === 'capture_overlay'
      ) {
        return;
      }
      // Leaving the screenshot pill restores the regular pill; an active recording pill stays.
      if (targetMode === 'pill' && capturePillModeRef.current === 'screenshot') {
        setCapturePillMode('idle');
        if (isTauriRuntime()) void setTauriPillSize(76, 128);
      }
      clearLeaveCollapseTimer();
      expandedViaHoverRef.current = false;
      pointerEnteredPanelRef.current = false;
      closeTransientMenus();
      // Drafts are persisted synchronously, so dropping focus is safe.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      if (!expandedRef.current || isFullScreenMobileRef.current) {
        setIsCollapsing(false);
        setWindowMode(targetMode);
        playChimeIfAllowed(playCloseChime);
        return;
      }
      if (isCollapsingRef.current) return;
      if (collapseAnimTimerRef.current) {
        clearTimeout(collapseAnimTimerRef.current);
      }
      setIsCollapsing(true);
      playChimeIfAllowed(playCloseChime);
      collapseAnimTimerRef.current = setTimeout(() => {
        if (recordingStartBusyRef.current) {
          setIsCollapsing(false);
          collapseAnimTimerRef.current = null;
          return;
        }
        setWindowMode(targetMode);
        setIsCollapsing(false);
        collapseAnimTimerRef.current = null;
      }, 175);
    },
    [clearLeaveCollapseTimer, closeTransientMenus, playChimeIfAllowed],
  );

  const collapseFromHover = useCallback(() => {
    beginCollapse(lastNonExpandedModeRef.current);
  }, [beginCollapse]);

  const scheduleLeaveCollapse = useCallback(() => {
    if (!canHoverCollapseRef.current) return;
    clearLeaveCollapseTimer();
    const delay = hoverCollapseDelayRef.current;
    const fire = () => {
      const sinceKey = Date.now() - lastKeystrokeAtRef.current;
      if (sinceKey < 1200) {
        // Typed very recently: wait out the grace period, then collapse.
        leaveCollapseTimerRef.current = setTimeout(fire, 1200 - sinceKey + 20);
        return;
      }
      collapseFromHover();
    };
    leaveCollapseTimerRef.current = setTimeout(fire, delay);
  }, [clearLeaveCollapseTimer, collapseFromHover]);

  useEffect(() => {
    if (!canHoverCollapse || !documentVisible) {
      clearLeaveCollapseTimer();
      return;
    }

    const collapseDelayMs = customization.hoverCollapseDelayMs ?? 420;
    const onDocMouseLeave = () => {
      lastPointerPosRef.current = { x: -9999, y: -9999 };
      scheduleLeaveCollapse();
    };
    const onWindowBlur = () => scheduleLeaveCollapse();
    const onPointerMove = (e: globalThis.PointerEvent) => {
      lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
    };

    document.addEventListener('mouseleave', onDocMouseLeave);
    window.addEventListener('blur', onWindowBlur);
    if (!isTauriRuntime()) {
      window.addEventListener('pointermove', onPointerMove, { passive: true });
    }

    let cancelled = false;
    let checking = false;
    const interval = setInterval(() => {
      if (cancelled || checking) return;
      if (isTauriRuntime()) {
        checking = true;
        void isCursorInsideTauriWindow(8)
          .then((inside) => {
            if (cancelled) return;
            if (inside) {
              clearLeaveCollapseTimer();
            } else {
              const now = Date.now();
              if (outsideSinceRef.current === null) {
                outsideSinceRef.current = now;
              } else if (
                now - outsideSinceRef.current >= collapseDelayMs &&
                !(Date.now() - lastKeystrokeAtRef.current < 1200)
              ) {
                collapseFromHover();
              }
            }
          })
          .finally(() => {
            checking = false;
          });
      } else {
        const pt = lastPointerPosRef.current;
        const rect = panelRef.current?.getBoundingClientRect();
        if (!rect || !pt) return;
        const inside =
          pt.x >= rect.left - 8 &&
          pt.x <= rect.right + 8 &&
          pt.y >= rect.top - 8 &&
          pt.y <= rect.bottom + 8;
        if (inside) {
          clearLeaveCollapseTimer();
        } else {
          const now = Date.now();
          if (outsideSinceRef.current === null) {
            outsideSinceRef.current = now;
          } else if (
            now - outsideSinceRef.current >= collapseDelayMs &&
            !(Date.now() - lastKeystrokeAtRef.current < 1200)
          ) {
            collapseFromHover();
          }
        }
      }
    }, 180);

    return () => {
      cancelled = true;
      clearInterval(interval);
      clearLeaveCollapseTimer();
      document.removeEventListener('mouseleave', onDocMouseLeave);
      window.removeEventListener('blur', onWindowBlur);
      if (!isTauriRuntime()) {
        window.removeEventListener('pointermove', onPointerMove);
      }
    };
  }, [
    canHoverCollapse,
    clearLeaveCollapseTimer,
    collapseFromHover,
    customization.hoverCollapseDelayMs,
    documentVisible,
    scheduleLeaveCollapse,
  ]);

  const handlePanelMouseEnter = useCallback(() => {
    pointerEnteredPanelRef.current = true;
    clearLeaveCollapseTimer();
  }, [clearLeaveCollapseTimer]);

  const handlePanelMouseLeave = useCallback(() => {
    scheduleLeaveCollapse();
  }, [scheduleLeaveCollapse]);

  // Mode counts, running status & reactive CSS variables
  const counts = useMemo(() => {
    const map = {
      note: 0,
      sticky: 0,
      reminder: 0,
      plan: 0,
      message: 0,
      group: groups.length,
      handoff: 0,
    } satisfies Record<WorkspaceMode, number>;
    for (const item of items) {
      map[item.mode] += 1;
    }
    return map;
  }, [items, groups.length]);

  const unreadCount = useMemo(() => {
    const pendingMsgs = items.filter(
      (i) => (i.mode === 'message' || i.mode === 'handoff') && i.status === 'active',
    ).length;
    return activeAlerts.length + pendingMsgs;
  }, [items, activeAlerts.length]);

  const hasRunningHandoff = useMemo(
    () => runs.some((r) => r.status === 'running'),
    [runs],
  );

  const modeTheme = useMemo(
    () => resolveModeTheme(activeMode, customization),
    [activeMode, customization],
  );
  const modeCssVars = useMemo(
    () => getModeStyleVars(activeMode, customization),
    [activeMode, customization],
  );

  const attachedFiles = useMemo(
    () => stagedAttachments.filter((a) => attachedIds.includes(a.id)),
    [stagedAttachments, attachedIds],
  );

  const expandPanel = useCallback(
    (viaHover?: boolean) => {
      if (collapseAnimTimerRef.current) {
        clearTimeout(collapseAnimTimerRef.current);
        collapseAnimTimerRef.current = null;
      }
      setIsCollapsing(false);
      clearLeaveCollapseTimer();
      expandedViaHoverRef.current = Boolean(viaHover);
      pointerEnteredPanelRef.current = Boolean(viaHover);
      setWindowMode('expanded');
      playChimeIfAllowed(playOpenChime);
      if (!viaHover) focusComposerSoon();
    },
    [clearLeaveCollapseTimer, focusComposerSoon, playChimeIfAllowed],
  );

  const collapseToPill = useCallback(() => {
    beginCollapse('pill');
  }, [beginCollapse]);

  const minimizeToMicro = useCallback(() => {
    beginCollapse('micro');
  }, [beginCollapse]);

  const handleRequestExpandForRecovery = useCallback(() => {
    expandPanel(false);
  }, [expandPanel]);

  const handleHideToTray = useCallback(() => {
    if (collapseAnimTimerRef.current) {
      clearTimeout(collapseAnimTimerRef.current);
      collapseAnimTimerRef.current = null;
    }
    setIsCollapsing(false);
    clearLeaveCollapseTimer();
    expandedViaHoverRef.current = false;
    pointerEnteredPanelRef.current = false;
    closeTransientMenus();
    if (isTauriRuntime()) {
      void hideTauriToTray();
      setWindowMode('hidden');
    } else {
      setWindowMode(lastNonExpandedModeRef.current);
      showBanner('Hidden to tray (in desktop mode)');
    }
  }, [clearLeaveCollapseTimer, closeTransientMenus, showBanner]);

  const handleTogglePin = useCallback(() => {
    setPinned((prev) => {
      const next = !prev;
      window.localStorage.setItem(PINNED_STORAGE_KEY, String(next));
      if (next) {
        expandedViaHoverRef.current = false;
        pointerEnteredPanelRef.current = false;
      } else if (expandedRef.current) {
        expandedViaHoverRef.current = true;
        pointerEnteredPanelRef.current = true;
      }
      return next;
    });
  }, []);

  const handleToggleFocusDnd = useCallback(() => {
    updateCustomization({
      ...customization,
      focusDndMode: !customization.focusDndMode,
    });
  }, [customization, updateCustomization]);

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

  const revealCaptureInFolder = useCallback((fileName?: string) => {
    if (!isTauriRuntime()) return;
    // Wait briefly for capture overlay/pill resize to settle so Explorer opens cleanly.
    window.setTimeout(() => {
      void openTauriCapturesFolder(fileName);
    }, 180);
  }, []);

  const handleOpenCaptures = useCallback(async () => {
    const p = await openTauriCapturesFolder();
    if (p) {
      showBanner(`Opened ${p}`);
      return;
    }
    if (daemonOnline) {
      const res = await daemonApi.openCaptures(true).catch(() => null);
      if (res?.path) {
        showBanner(`Opened ${res.path}`);
        return;
      }
    }
    showBanner('Captures folder available in desktop/daemon runtime.');
  }, [daemonOnline, showBanner]);

  const saveScreenshotBlob = useCallback(
    async (blob: Blob): Promise<void> => {
      const name = `dkg-screenshot-${captureFileStamp()}.png`;
      if (daemonOnlineRef.current) {
        const res = await uploadCaptureBlob(blob, {
          name,
          kind: 'screenshot',
          mimeType: 'image/png',
          stageToDropShelf: true,
        });
        if (res.attachment) {
          const att = res.attachment;
          setStagedAttachments((prev) => [att, ...prev.filter((a) => a.id !== att.id)]);
        }
        showBanner(`Screenshot saved to Captures: ${res.fileName}`);
        revealCaptureInFolder(res.fileName);
        return;
      }
      downloadBlob(blob, name);
      showBanner('Screenshot downloaded.');
    },
    [showBanner],
  );

  // The shell already wrote the file into the shared Captures folder; the daemon
  // only adds a Drop Shelf entry that points at it (no second copy, #60).
  const registerNativeScreenshot = useCallback((fileName: string) => {
    if (!daemonOnlineRef.current) return;
    void registerNativeCapture(fileName, true)
      .then((res) => {
        const att = res.attachment;
        if (att) setStagedAttachments((prev) => [att, ...prev.filter((a) => a.id !== att.id)]);
      })
      .catch(() => {});
  }, []);

  const formatCaptureError = useCallback((err: unknown, fallback: string): string => {
    const name = err instanceof DOMException ? err.name : '';
    const msg = err instanceof Error ? err.message : '';
    if (
      name === 'OverconstrainedError' ||
      name === 'NotFoundError' ||
      name === 'NotSupportedError' ||
      /invalid constraint|no device|not found|not supported/i.test(msg)
    ) {
      return 'Screen capture is unavailable in this desktop session (no ScreenCast portal or display source found).';
    }
    return msg || fallback;
  }, []);

  const handleCaptureFullScreen = useCallback(async () => {
    try {
      if (windowModeRef.current === 'capture_overlay') {
        const restoreMode =
          preOverlayModeRef.current === 'capture_overlay' ? 'expanded' : preOverlayModeRef.current;
        setWindowMode(restoreMode);
        await new Promise((r) => setTimeout(r, 150));
      }
      if (isTauriRuntime()) {
        const native = await captureTauriScreen();
        if (native) {
          registerNativeScreenshot(native.fileName);
          flashMood('happy', 1500);
          playChimeIfAllowed(playSuccessChime);
          showBanner(`Screenshot saved to Captures: ${native.fileName}`);
          revealCaptureInFolder(native.fileName);
          return;
        }
      }
      const blob = await captureDisplayFramePng();
      if (!blob) {
        showBanner('Screen capture canceled or unavailable.');
        return;
      }
      await saveScreenshotBlob(blob);
      flashMood('happy', 1500);
      playChimeIfAllowed(playSuccessChime);
    } catch (err) {
      showBanner(formatCaptureError(err, 'Screenshot failed'), 'warning');
    }
  }, [
    flashMood,
    formatCaptureError,
    playChimeIfAllowed,
    registerNativeScreenshot,
    saveScreenshotBlob,
    showBanner,
  ]);

  const restoreRecordingPrevMode = useCallback(async () => {
    if (skipRecordingRestoreRef.current) {
      skipRecordingRestoreRef.current = false;
      if (isTauriRuntime()) {
        await setTauriPillSize(76, 128);
      }
      return;
    }
    const rawPrev = recordingPrevModeRef.current;
    const target: WindowDisplayMode = !pinnedRef.current
      ? lastNonExpandedModeRef.current
      : rawPrev === 'capture_picker' || rawPrev === 'capture_overlay'
        ? 'expanded'
        : rawPrev;
    if (target === 'pill' || target === 'micro') {
      expandedViaHoverRef.current = false;
      pointerEnteredPanelRef.current = false;
      if (isTauriRuntime()) {
        lastTauriWindowModeRef.current = target;
        await setTauriWindowMode(target, dockSide);
        await setTauriPillSize(76, 128);
      }
      setWindowMode(target);
      return;
    }
    if (isTauriRuntime()) {
      lastTauriWindowModeRef.current = target;
      await setTauriWindowMode(target, dockSide);
      await setTauriPillSize(76, 128);
    }
    setWindowMode(target);
  }, [dockSide]);

  const handleStopScreenRecording = useCallback(() => {
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.requestData();
      } catch {
        // Ignore requestData errors on browsers that flush on stop
      }
      try {
        recorder.stop();
        return;
      } catch {
        // Fall through to hard cleanup if stop() cannot be issued.
      }
    }
    mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    mediaStreamRef.current = null;
    mediaRecorderRef.current = null;
    const orphanSink = recordingSinkRef.current;
    recordingSinkRef.current = null;
    if (orphanSink) void orphanSink.finish({ partial: true });
    setCapturePillMode('idle');
    setRecordingPaused(false);
    void restoreRecordingPrevMode();
  }, [restoreRecordingPrevMode]);

  const handleStartAreaSelection = useCallback(() => {
    preOverlayModeRef.current = windowMode === 'capture_overlay' ? 'expanded' : windowMode;
    if (
      capturePillMode === 'recording' ||
      (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive')
    ) {
      skipRecordingRestoreRef.current = true;
      handleStopScreenRecording();
    }
    setCaptureMenuOpen(false);
    setWindowMode('capture_overlay');
  }, [capturePillMode, handleStopScreenRecording, windowMode]);

  const handleCancelAreaSelection = useCallback(() => {
    const restoreMode =
      preOverlayModeRef.current === 'capture_overlay' ? 'expanded' : preOverlayModeRef.current;
    setWindowMode(restoreMode);
  }, []);

  const handleCaptureRegion = useCallback(
    async (region: NormalizedRegion) => {
      try {
        if (isTauriRuntime()) {
          // Capture while the overlay still covers the selected monitor so the
          // fractions map onto that monitor; the shell hides the window first
          // and leaves it hidden until the mode is restored below.
          const native = await captureTauriScreen(region, true);
          if (native) {
            handleCancelAreaSelection();
            registerNativeScreenshot(native.fileName);
            flashMood('happy', 1500);
            playChimeIfAllowed(playSuccessChime);
            showBanner(`Area screenshot saved to Captures: ${native.fileName}`);
            revealCaptureInFolder(native.fileName);
            return;
          }
        }
        handleCancelAreaSelection();
        await new Promise((r) => setTimeout(r, 160));
        const blob = await captureDisplayFramePng(region);
        if (!blob) {
          showBanner('Area capture canceled.');
          return;
        }
        await saveScreenshotBlob(blob);
        flashMood('happy', 1500);
        playChimeIfAllowed(playSuccessChime);
      } catch (err) {
        setWindowMode('expanded');
        showBanner(formatCaptureError(err, 'Area capture failed'), 'warning');
      }
    },
    [
      flashMood,
      formatCaptureError,
      handleCancelAreaSelection,
      playChimeIfAllowed,
      registerNativeScreenshot,
      saveScreenshotBlob,
      showBanner,
    ],
  );

  const handleTogglePauseRecording = useCallback(() => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    if (recorder.state === 'paused') {
      recorder.resume();
      setRecordingPaused(false);
    } else if (recorder.state === 'recording') {
      recorder.pause();
      setRecordingPaused(true);
    }
  }, []);

  const handleStartScreenRecording = useCallback(async () => {
    if (
      recordingStartBusyRef.current ||
      (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive')
    ) {
      return;
    }
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getDisplayMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      showBanner('Screen recording is not supported in this runtime.');
      return;
    }

    const prevMode: WindowDisplayMode =
      windowMode === 'capture_overlay' || windowMode === 'capture_picker' ? 'expanded' : windowMode;
    recordingPrevModeRef.current = prevMode;
    skipRecordingRestoreRef.current = false;
    recordingStartBusyRef.current = true;
    clearLeaveCollapseTimer();
    if (collapseAnimTimerRef.current) {
      clearTimeout(collapseAnimTimerRef.current);
      collapseAnimTimerRef.current = null;
    }
    setIsCollapsing(false);
    expandedViaHoverRef.current = false;
    closeTransientMenus();
    let stream: MediaStream | null = null;

    try {
      // WebView2 requires a tall/wide window (>= 600px) so its native getDisplayMedia picker isn't clipped.
      if (isTauriRuntime()) {
        lastTauriWindowModeRef.current = 'capture_picker';
        lastTauriDockSideRef.current = dockSide;
        setWindowMode('capture_picker');
        await setTauriWindowMode('capture_picker', dockSide);
        const deadline = Date.now() + 650;
        while (
          Date.now() < deadline &&
          (window.innerWidth < 700 || window.innerHeight < 520)
        ) {
          await new Promise((r) => setTimeout(r, 25));
        }
        await new Promise((r) => setTimeout(r, 80));
      }

      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            width: { ideal: 1920, max: 3840 },
            height: { ideal: 1080, max: 2160 },
            frameRate: { ideal: 30, max: 30 },
          },
          audio: captureIncludeAudio,
        });
      } catch (firstErr) {
        const shouldRetryFallback =
          captureIncludeAudio ||
          (firstErr instanceof DOMException
            ? firstErr.name !== 'NotAllowedError' && firstErr.name !== 'AbortError'
            : true);
        if (!shouldRetryFallback) throw firstErr;
        // System/tab audio or strict resolution hints can fail on certain sources; retry minimal constraints.
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        if (captureIncludeAudio) {
          showBanner('Recording video (system audio unavailable for selected source).');
        }
      }

      if (!stream) throw new Error('Screen recording stream unavailable.');
      const activeStream: MediaStream = stream;
      const hasAudio = activeStream.getAudioTracks().length > 0;
      const preferredTypes = hasAudio
        ? [
            'video/webm;codecs=vp8,opus',
            'video/webm;codecs=vp9,opus',
            'video/webm',
            '',
          ]
        : [
            'video/webm;codecs=vp8',
            'video/webm;codecs=vp9',
            'video/webm',
            '',
          ];
      const chosenMimeType =
        preferredTypes.find((t) => t === '' || MediaRecorder.isTypeSupported(t)) ?? '';
      const recorderOptions: MediaRecorderOptions = chosenMimeType
        ? { mimeType: chosenMimeType, videoBitsPerSecond: 8_000_000 }
        : { videoBitsPerSecond: 8_000_000 };

      const recorder = new MediaRecorder(activeStream, recorderOptions);
      const finalMimeType = recorder.mimeType || chosenMimeType || 'video/webm';
      // Chunks go to the daemon as they arrive (#57); at most
      // MAX_PENDING_RECORDING_BYTES of unsaved video is kept in the webview.
      const sink = await createRecordingSink(daemonOnline, {
        name: `dkg-recording-${captureFileStamp()}.webm`,
        mimeType: finalMimeType,
        onOverLimit: (reason) => {
          showBanner(
            reason === 'local'
              ? 'Recording stopped: memory limit reached without the daemon. Saving what was recorded.'
              : 'Recording stopped: the daemon is not accepting data. Saving what was recorded.',
            'warning',
          );
          handleStopScreenRecording();
        },
        onWarning: (message) => showBanner(message, 'warning'),
      });
      mediaStreamRef.current = activeStream;
      mediaRecorderRef.current = recorder;
      recordingSinkRef.current = sink;
      setRecordingDurationSec(0);
      setRecordingPaused(false);

      if (isTauriRuntime()) {
        lastTauriWindowModeRef.current = 'pill';
        await setTauriWindowMode('pill', dockSide);
        await setTauriPillSize(148, 168);
      }
      setCapturePillMode('recording');
      setWindowMode('pill');

      recTimerRef.current = setInterval(() => {
        setRecordingDurationSec((sec) =>
          mediaRecorderRef.current?.state === 'recording' ? sec + 1 : sec,
        );
      }, 1000);

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) sink.push(ev.data);
      };

      let endedTriggered = false;
      activeStream.getVideoTracks().forEach((track) => {
        track.addEventListener('ended', () => {
          if (endedTriggered) return;
          endedTriggered = true;
          handleStopScreenRecording();
        });
      });

      const finishRecording = (partial: boolean) => {
        if (recTimerRef.current) {
          clearInterval(recTimerRef.current);
          recTimerRef.current = null;
        }
        activeStream.getTracks().forEach((t) => t.stop());
        mediaRecorderRef.current = null;
        mediaStreamRef.current = null;
        if (recordingSinkRef.current === sink) recordingSinkRef.current = null;
        setCapturePillMode('idle');
        setRecordingPaused(false);
        void restoreRecordingPrevMode();
        void sink
          .finish({ partial })
          .then((result) => reportRecordingResult(result, partial))
          .catch((saveErr) => {
            flashMood('error', 2000);
            playChimeIfAllowed(playErrorChime);
            showBanner(
              saveErr instanceof Error ? `Save recording failed: ${saveErr.message}` : 'Save recording failed',
              'warning',
            );
          });
      };

      const reportRecordingResult = (result: RecordingSinkResult, partial: boolean) => {
        switch (result.kind) {
          case 'saved': {
            const recovered = result.recovered.length
              ? ` Also recovered: ${result.recovered.join(', ')}.`
              : '';
            showBanner(
              `${partial ? 'Recording ended on an error; saved what was recorded' : 'Recording saved'} to Captures: ${result.capture.fileName}.${recovered}`,
              partial ? 'warning' : 'default',
            );
            if (partial) {
              flashMood('error', 2000);
              playChimeIfAllowed(playErrorChime);
            } else {
              flashMood('happy', 1600);
              playChimeIfAllowed(playSuccessChime);
            }
            revealCaptureInFolder(result.capture.fileName);
            return;
          }
          case 'partial-local':
            showBanner(
              `${result.capture ? `Recording partly saved to Captures: ${result.capture.fileName}.` : 'Recording partly saved by the daemon.'} The unsaved end was downloaded as ${result.localFileName}.`,
              'warning',
            );
            if (result.capture?.fileName) {
              revealCaptureInFolder(result.capture.fileName);
            }
            return;
          case 'downloaded':
            showBanner(`Recording downloaded as ${result.localFileName}.`);
            return;
          case 'kept-by-daemon':
            showBanner(
              'Recording data is on disk; the daemon finishes saving it as a "-recovered" file on its next start.',
              'warning',
            );
            return;
          case 'empty':
            showBanner('Recording was empty - keep recording for at least 1 second.');
            return;
        }
      };

      recorder.onerror = () => {
        showBanner('Screen recorder encountered a media encoding error.', 'warning');
        finishRecording(true);
      };

      recorder.onstop = () => {
        finishRecording(false);
      };

      recorder.start(1000);
    } catch (err) {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      if (recTimerRef.current) {
        clearInterval(recTimerRef.current);
        recTimerRef.current = null;
      }
      const startedSink = recordingSinkRef.current;
      recordingSinkRef.current = null;
      if (startedSink) void startedSink.finish({ partial: true });
      mediaRecorderRef.current = null;
      mediaStreamRef.current = null;
      setCapturePillMode('idle');
      setRecordingPaused(false);
      await restoreRecordingPrevMode();

      const userCancelled =
        err instanceof DOMException
          ? err.name === 'NotAllowedError' || err.name === 'AbortError'
          : false;
      if (userCancelled) {
        showBanner('Screen recording cancelled');
      } else {
        showBanner(formatCaptureError(err, 'Screen recording failed.'), 'warning');
      }
    } finally {
      recordingStartBusyRef.current = false;
    }
  }, [
    captureIncludeAudio,
    clearLeaveCollapseTimer,
    closeTransientMenus,
    dockSide,
    flashMood,
    formatCaptureError,
    daemonOnline,
    handleStopScreenRecording,
    playChimeIfAllowed,
    restoreRecordingPrevMode,
    showBanner,
    windowMode,
  ]);

  useEffect(() => {
    return () => {
      if (recTimerRef.current) clearInterval(recTimerRef.current);
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const handleClearHistory = useCallback(
    async (target: string): Promise<number> => {
      if (daemonOnline) {
        const res = await daemonApi.clearHistory(target);
        setItems((prev) =>
          target === 'all'
            ? prev.filter((i) => i.mode !== 'message' && i.mode !== 'handoff')
            : prev.filter(
                (i) =>
                  (i.mode !== 'message' && i.mode !== 'handoff') ||
                  (i.recipient?.handle !== target &&
                    i.recipient?.actorId !== target &&
                    i.senderHandle !== target &&
                    i.senderId !== target),
              ),
        );
        return res.deletedCount;
      }
      const message = "Nothing was cleared: DKG Sidekick's background service can't be reached.";
      showBanner(message, 'warning');
      throw new Error(message);
    },
    [daemonOnline, showBanner],
  );

  // Micro-tool slash command executor
  const handleExecuteMicroCommand = async (result: MicroToolResult) => {
    if (!result.command) return;
    switch (result.command) {
      case 'open_captures':
        await handleOpenCaptures();
        break;
      case 'clear_history': {
        // Never fall back to the active recipient or 'all': the target must be named.
        const target = result.commandArg?.trim();
        if (!target) {
          showBanner('Nothing deleted. Name a target, e.g. /clear @handle or /clear all');
          break;
        }
        // Use an in-app confirmation modal instead of window.confirm so desktop webviews
        // (WebView2, WKWebView, WebKitGTK) always show a reliable, styled prompt (#222).
        setPendingClearTarget(target);
        break;
      }
      case 'hide_tray':
        handleHideToTray();
        break;
      case 'mini_dot':
        minimizeToMicro();
        break;
      case 'toggle_focus':
        handleToggleFocusDnd();
        break;
    }
  };

  const resolveTargetPatch = (target?: TeamRecipientPickerValue) => {
    const nextVisibility = target?.visibility ?? visibility;
    const nextRecipients =
      target?.recipients && target.recipients.length > 0
        ? target.recipients
        : selectedRecipients.length > 0
          ? selectedRecipients
          : [selectedRecipient];
    return {
      visibility: nextVisibility,
      recipient: nextRecipients[0] ?? selectedRecipient,
      recipients: nextRecipients,
    };
  };

  const upsertItem = useCallback((item: WorkspaceItem) => {
    setItems((prev) => [item, ...prev.filter((i) => i.id !== item.id)]);
  }, []);

  /**
   * Sends the composer's waiting save. The composer is emptied, and success is shown,
   * only once the daemon has the item. `auto` is a retry the user did not just press.
   */
  const runComposerSave = async (id: string, trigger: 'manual' | 'auto') => {
    if (isSaveInFlight(id)) return;
    const hadFailed = Boolean(findPendingSave(id)?.problem);
    setComposerHint(null);
    setSubmitting(true);
    if (trigger === 'manual') setBotMood('thinking');
    try {
      const result = await commitPendingSave(id, daemonApi);
      if (result.status !== 'saved') return;
      const { item, record } = result;
      upsertItem(item);
      // #226: play the saved-card stage animation once the daemon really has the item.
      setSavedCard({ id: item.id, nonce: Date.now() });
      clearTextDraftIfEquals(COMPOSER_TEXT_DRAFT, record.text ?? '');
      const sentIds = new Set((record.attachments ?? []).map((a) => a.id));
      setAttachedIds((prev) => prev.filter((a) => !sentIds.has(a)));
      const late = trigger === 'auto' || hadFailed;
      setSavedLate(
        late
          ? { itemId: item.id, mode: item.mode, title: item.title, savedAt: new Date().toISOString() }
          : null,
      );
      if (trigger === 'manual') {
        setActiveMode(item.mode);
        setBotMood('sending');
        playChimeIfAllowed(playSendChime);
        setTimeout(() => {
          flashMood('happy', 1800);
          playChimeIfAllowed(playSuccessChime);
        }, 420);
      } else {
        flashMood('happy', 1800);
        playChimeIfAllowed(playSuccessChime);
      }
    } catch {
      // The record keeps the reason; the composer shows it and keeps the text.
      if (trigger === 'manual') {
        flashMood('error', 2600);
        playChimeIfAllowed(playErrorChime);
      } else {
        flashMood('idle', 0);
      }
    } finally {
      setSubmitting(false);
    }
  };
  const runComposerSaveRef = useRef(runComposerSave);
  runComposerSaveRef.current = runComposerSave;

  // Magic Input Submit -> queue the save, then parse and create it in the daemon
  const handleMagicSubmit = async (text: string) => {
    if (submitting) return;
    const effectiveRecipients =
      selectedRecipients.length > 0 ? selectedRecipients : [selectedRecipient];
    const primaryRecipient = effectiveRecipients[0] ?? selectedRecipient;
    const effectiveVisibility: Visibility =
      effectiveRecipients.some((r) => r.kind !== 'self') && visibility === 'private'
        ? 'team_swm'
        : visibility;
    const input: ComposerInput = {
      text,
      mode: activeMode,
      target: {
        recipient: primaryRecipient,
        recipients: effectiveRecipients,
        visibility: effectiveVisibility,
      },
      attachments: attachedFiles,
      attachmentIds: attachedIds,
    };
    const waiting = composerPendingSave();
    if (waiting && !isSameComposerSave(waiting, input)) removePendingSave(waiting.id);
    const record = queueComposerSave(input);
    await runComposerSave(record.id, 'manual');
  };

  /** Changing where or what to send cancels the automatic save of the earlier choice. */
  const cancelWaitingSave = useCallback((hint: string) => {
    const waiting = composerPendingSave();
    if (!waiting || isSaveInFlight(waiting.id)) return;
    removePendingSave(waiting.id);
    setComposerHint(readTextDraft(COMPOSER_TEXT_DRAFT).trim() ? hint : null);
  }, []);
  const CHANGED_HINT = 'Changed, so it will not be saved automatically. Press Enter to save it.';

  // After a reload, show the waiting text with the target it will be saved with.
  useEffect(() => {
    const waiting = composerPendingSave();
    if (!waiting?.target || !waiting.text) return;
    if (!readTextDraft(COMPOSER_TEXT_DRAFT).trim()) {
      writeTextDraft(COMPOSER_TEXT_DRAFT, waiting.text);
    }
    setActiveMode(waiting.mode);
    setSelectedRecipient(waiting.target.recipient);
    setSelectedRecipients(waiting.target.recipients);
    setVisibility(waiting.target.visibility);
    setAttachedIds((waiting.attachments ?? []).map((a) => a.id));
  }, []);

  // Editing or clearing the text cancels the automatic save of the old text.
  useEffect(
    () =>
      subscribeDraft(COMPOSER_TEXT_DRAFT, () => {
        const waiting = composerPendingSave();
        const current = readTextDraft(COMPOSER_TEXT_DRAFT).trim();
        if (!current) setComposerHint(null);
        if (waiting && current !== waiting.text) cancelWaitingSave(CHANGED_HINT);
      }),
    [cancelWaitingSave],
  );

  // Save what is waiting as soon as the daemon is back (and after a reload).
  useEffect(() => {
    if (!daemonOnline || loadState !== 'ready') return;
    const waiting = composerPendingSave();
    if (waiting && waiting.problem?.kind !== 'rejected') {
      void runComposerSaveRef.current(waiting.id, 'auto');
    }
  }, [daemonOnline, loadState]);

  // A request that got no answer while the connection stayed up is tried again.
  const unansweredId = waitingSave?.problem?.kind === 'unreachable' ? waitingSave.id : undefined;
  useEffect(() => {
    if (!daemonOnline || !unansweredId) return;
    return startBackoffLoop(() => runComposerSaveRef.current(unansweredId, 'auto'), {
      baseMs: 5_000,
      maxMs: 60_000,
    });
  }, [daemonOnline, unansweredId]);

  const composerSaveNotice = composerNotice({
    waiting: waitingSave,
    saving: submitting,
    daemonOnline,
    durable: pendingSavesAreDurable(),
    savedLate,
    hint: composerHint,
    onRetry: () => {
      const waiting = composerPendingSave();
      if (waiting) void runComposerSave(waiting.id, 'manual');
    },
    onCancel: () => cancelWaitingSave('Kept as a draft only. Press Enter to save it.'),
    onDismissSaved: () => setSavedLate(null),
  });

  /**
   * Creates an item for any other form or button. Resolves only when the daemon has
   * it; otherwise throws a message for the form, which keeps what the user entered.
   */
  const createDaemonItem = async (
    mode: WorkspaceMode,
    partial: Partial<WorkspaceItem> & { title: string; body?: string },
  ): Promise<WorkspaceItem> => {
    const fallbackRecipient = partial.recipient ?? partial.recipients?.[0] ?? selectedRecipient;
    const record = queueFormSave({
      mode,
      title: partial.title.slice(0, 200),
      body: partial.body ?? '',
      dueAt: partial.dueAt,
      recipient: fallbackRecipient,
      recipients: partial.recipients,
      targetAgent: partial.targetAgent,
      checklist: partial.checklist,
      sticky: partial.sticky,
      handoff: partial.handoff,
      attachments: partial.attachments,
      visibility: partial.visibility ?? visibility,
    });
    try {
      const result = await commitPendingSave(record.id, daemonApi);
      if (result.status !== 'saved') throw new Error('Not saved. Please try again.');
      upsertItem(result.item);
      return result.item;
    } catch (err) {
      if (err instanceof SaveFailedError) {
        // Keep the record only if the item may exist, so that trying again cannot duplicate it.
        if (!err.outcomeUnknown) removePendingSave(record.id);
        throw new Error(describeSaveFailure(err));
      }
      throw err;
    }
  };

  /** For buttons that have no form to show an error in. */
  const reportFailure = (what: string, err: unknown) => {
    showBanner(describeActionFailure(what, err), 'warning');
    flashMood('error', 2200);
    playChimeIfAllowed(playErrorChime);
  };

  const handleUndoDelete = (id: string) => {
    const entry = pendingDeletesRef.current.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingDeletesRef.current.delete(id);
    setItems((prev) => [entry.item, ...prev.filter((i) => i.id !== id)]);
    setUndoDelete((cur) => (cur?.id === id ? null : cur));
    showBanner(`Restored "${entry.item.title}"`);
  };

  const handleDeleteItem = async (id: string) => {
    const existing = items.find((i) => i.id === id);
    if (!existing) {
      try {
        await daemonApi.deleteItem(id);
      } catch (err) {
        reportFailure('Not deleted', err);
        return;
      }
      setItems((prev) => prev.filter((i) => i.id !== id));
      removeDraftEntry('note:edits', id);
      return;
    }

    const prevPending = pendingDeletesRef.current.get(id);
    if (prevPending) {
      clearTimeout(prevPending.timer);
    }

    setItems((prev) => prev.filter((i) => i.id !== id));
    setUndoDelete({ id: existing.id, title: existing.title });

    const timer = setTimeout(() => {
      pendingDeletesRef.current.delete(id);
      setUndoDelete((cur) => (cur?.id === id ? null : cur));
      deletingIdsRef.current.add(id);
      void daemonApi
        .deleteItem(id)
        .then(() => {
          removeDraftEntry('note:edits', id);
        })
        .catch((err) => {
          deletingIdsRef.current.delete(id);
          setItems((prev) => [existing, ...prev.filter((i) => i.id !== id)]);
          reportFailure('Not deleted', err);
        })
        .finally(() => {
          deletingIdsRef.current.delete(id);
        });
    }, 6000);

    pendingDeletesRef.current.set(id, { item: existing, timer });
  };

  useEffect(() => {
    const flushPendingDeletes = () => {
      for (const [id, entry] of pendingDeletesRef.current.entries()) {
        clearTimeout(entry.timer);
        pendingDeletesRef.current.delete(id);
        deletingIdsRef.current.add(id);
        void daemonApi.deleteItem(id).catch(() => {});
      }
    };
    window.addEventListener('beforeunload', flushPendingDeletes);
    return () => window.removeEventListener('beforeunload', flushPendingDeletes);
  }, []);

  const handleAnchorVm = async (id: string) => {
    if (!daemonOnline) {
      // Anchoring needs the daemon and a DKG node; never show a VM badge or UAL that does not exist (#100).
      flashMood('error', 2400);
      showBanner('VM anchor needs the DKG Sidekick daemon and a DKG node. Nothing was anchored.');
      return;
    }
    showBanner('Requesting a Verifiable Memory anchor…');
    try {
      const res = await daemonApi.anchorItemVm(id);
      if (res.item) {
        setItems((prev) => prev.map((i) => (i.id === id ? res.item! : i)));
      }
      // The node publishes on chain asynchronously; the item shows the VM badge and UAL only
      // after the daemon sees the publisher job finalized (#88).
      showBanner('VM anchor requested · waiting for on-chain confirmation');
      flashMood('happy', 1800);
      playChimeIfAllowed(playSuccessChime);
    } catch (err) {
      flashMood('error', 2400);
      playChimeIfAllowed(playErrorChime);
      const rawMsg = err instanceof Error ? err.message : 'DKG node unavailable';
      if (/async_publisher_unavailable|publisher_disabled|asynchronous publisher/i.test(rawMsg)) {
        const walletHint = dkgStatus?.operationalWalletAddress
          ? ` Wallet: ${dkgStatus.operationalWalletAddress}.`
          : '';
        showBanner(
          `On-chain VM anchoring isn't enabled on this DKG node yet. Zero-gas Working Memory (WM) and encrypted team SWM already work without funding. To enable VM anchoring, fund your Base Sepolia (base:84532) wallet with ETH + testnet TRAC and run "dkg publisher enable".${walletHint}`,
        );
      } else {
        showBanner(`VM anchor failed: ${rawMsg}`);
      }
    }
  };

  const handleUpdateSticky = async (id: string, sticky: StickyMeta) => {
    try {
      const updated = await daemonApi.updateItem(id, { sticky });
      setItems((prev) => prev.map((i) => (i.id === id ? updated : i)));
    } catch (err) {
      reportFailure('Sticky change not saved', err);
    }
  };

  const handleQuickSticky = async (color: StickyColor, target?: TeamRecipientPickerValue) => {
    try {
      await createDaemonItem('sticky', {
        title: 'Quick Sticky',
        body: 'Pinned to Cozy Board',
        sticky: { color, pinned: false },
        ...resolveTargetPatch(target),
      });
    } catch (err) {
      reportFailure('Sticky not created', err);
      return;
    }
    playChimeIfAllowed(playSendChime);
    flashMood('happy', 1400);
  };

  const handleCreateAiSticky = async (
    title: string,
    body: string,
    color: StickyColor,
    target?: TeamRecipientPickerValue,
  ) => {
    await createDaemonItem('sticky', {
      title,
      body,
      sticky: { color, pinned: false },
      ...resolveTargetPatch(target),
    });
    flashMood('happy', 1400);
    playChimeIfAllowed(playSuccessChime);
  };

  const handleCreateNote = async (
    title: string,
    body: string,
    target?: TeamRecipientPickerValue,
  ) => {
    await createDaemonItem('note', {
      title,
      body,
      ...resolveTargetPatch(target),
    });
    flashMood('happy', 1500);
    playChimeIfAllowed(playSuccessChime);
  };

  const handleUpdateItemText = async (
    id: string,
    patch: {
      title?: string;
      body?: string;
      checklist?: ChecklistStep[];
      recipient?: RecipientRef;
      recipients?: RecipientRef[];
      visibility?: Visibility;
    },
  ) => {
    let updated: WorkspaceItem;
    try {
      updated = await daemonApi.updateItem(id, patch);
    } catch (err) {
      throw new Error(describeActionFailure('Change not saved', err));
    }
    setItems((prev) => prev.map((i) => (i.id === id ? updated : i)));
    flashMood('happy', 1400);
  };

  const handleReorderItems = useCallback(
    async (mode: WorkspaceMode, orderedIds: string[]) => {
      const orderMap = new Map<string, number>();
      orderedIds.forEach((id, idx) => orderMap.set(id, idx));

      // The dragged order shows at once and is put back if the daemon does not store it.
      let previous: WorkspaceItem[] = [];
      setItems((prev) => {
        previous = prev;
        return prev.map((item) => {
          if (item.mode !== mode) return item;
          const nextOrder = orderMap.get(item.id);
          return nextOrder !== undefined ? { ...item, sortOrder: nextOrder } : item;
        });
      });

      try {
        const res = await daemonApi.reorderItems(mode, orderedIds);
        if (res.items?.length) {
          const updatedById = new Map(res.items.map((i) => [i.id, i]));
          setItems((prev) => prev.map((i) => updatedById.get(i.id) ?? i));
        }
      } catch (err) {
        const oldOrder = new Map(previous.map((i) => [i.id, i.sortOrder]));
        setItems((prev) =>
          prev.map((i) => (oldOrder.has(i.id) ? { ...i, sortOrder: oldOrder.get(i.id) } : i)),
        );
        showBanner(describeActionFailure('New order not saved', err), 'warning');
      }
    },
    [showBanner],
  );

  const formatTargetLabel = (patch: ReturnType<typeof resolveTargetPatch>) =>
    patch.visibility === 'private'
      ? 'Only Me'
      : patch.recipients.length === 1
        ? patch.recipients[0].displayName || patch.recipients[0].handle
        : `${patch.recipients[0]?.displayName || patch.recipients[0]?.handle} +${patch.recipients.length - 1}`;

  const handleSendSticky = async (itemId: string, target: TeamRecipientPickerValue) => {
    const patch = resolveTargetPatch(target);
    try {
      await handleUpdateItemText(itemId, patch);
      showBanner(`Sticky saved for ${formatTargetLabel(patch)}. Its card shows whether it was sent.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to send sticky';
      showBanner(msg, 'warning');
      flashMood('error', 2000);
      playChimeIfAllowed(playErrorChime);
      throw err;
    }
  };

  const handleSendReminder = async (itemId: string, target: TeamRecipientPickerValue) => {
    const patch = resolveTargetPatch(target);
    try {
      await handleUpdateItemText(itemId, patch);
      showBanner(`Reminder saved for ${formatTargetLabel(patch)}. Its card shows whether it was sent.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to send reminder';
      showBanner(msg, 'warning');
      flashMood('error', 2000);
      playChimeIfAllowed(playErrorChime);
      throw err;
    }
  };

  const handleCreateAiPlan = async (
    title: string,
    body: string,
    checklist: ChecklistStep[],
    target?: TeamRecipientPickerValue,
  ) => {
    await createDaemonItem('plan', {
      title,
      body,
      checklist,
      ...resolveTargetPatch(target),
    });
    flashMood('happy', 1500);
    playChimeIfAllowed(playSuccessChime);
  };

  const handleUpdatePlan = async (
    itemId: string,
    patch: {
      title?: string;
      body?: string;
      checklist?: ChecklistStep[];
      recipient?: RecipientRef;
      recipients?: RecipientRef[];
      visibility?: Visibility;
    },
  ) => {
    try {
      await handleUpdateItemText(itemId, patch);
      if (patch.visibility === 'team_swm') {
        const recipients = patch.recipients ?? (patch.recipient ? [patch.recipient] : []);
        const label =
          recipients.length === 0
            ? 'Team SWM'
            : recipients.some((r) => r.kind === 'team' || r.handle.toLowerCase() === '@team')
              ? 'All Team (@team)'
              : recipients.length === 1
                ? recipients[0].displayName || recipients[0].handle
                : `${recipients[0].displayName || recipients[0].handle} +${recipients.length - 1}`;
        showBanner(`Plan saved for ${label}. Its card shows whether it was sent.`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update plan';
      showBanner(msg, 'warning');
      flashMood('error', 2000);
      playChimeIfAllowed(playErrorChime);
      throw err;
    }
  };

  const handleUpdateChecklist = async (itemId: string, checklist: ChecklistStep[]) => {
    let updated: WorkspaceItem;
    try {
      updated = await daemonApi.updateItem(itemId, { checklist });
    } catch (err) {
      throw new Error(describeActionFailure('Step change not saved', err));
    }
    setItems((prev) => prev.map((i) => (i.id === itemId ? updated : i)));
  };

  const handleCreateReminder = async (
    title: string,
    dueAt: string,
    target?: TeamRecipientPickerValue,
  ) => {
    await createDaemonItem('reminder', {
      title,
      body: title,
      dueAt,
      ...resolveTargetPatch(target),
    });
    flashMood('happy', 1600);
    playChimeIfAllowed(playSuccessChime);
  };

  const handleDismissAlert = async (itemId: string) => {
    setActiveAlerts((prev) => {
      const next = prev.filter((a) => a.id !== itemId);
      if (next.length === 0) stopReminderAlarmLoop();
      return next;
    });
    try {
      const updated = await daemonApi.updateItem(itemId, { status: 'done' });
      setItems((prev) => prev.map((i) => (i.id === itemId ? updated : i)));
    } catch (err) {
      reportFailure('Alarm stopped, but the reminder is not marked done', err);
      return;
    }
    flashMood('happy', 1600);
    playChimeIfAllowed(playSuccessChime);
  };

  const handleSnoozeAlert = async (itemId: string, minutes = 5) => {
    const nextDue = new Date(Date.now() + minutes * 60_000).toISOString();
    setActiveAlerts((prev) => {
      const next = prev.filter((a) => a.id !== itemId);
      if (next.length === 0) stopReminderAlarmLoop();
      return next;
    });
    try {
      const updated = await daemonApi.updateItem(itemId, { dueAt: nextDue, status: 'active' });
      triggeredReminderIdsRef.current.delete(itemId);
      setItems((prev) => prev.map((i) => (i.id === itemId ? updated : i)));
    } catch (err) {
      // Quiet for the snooze time on this screen, without pretending a new time was stored.
      setTimeout(() => triggeredReminderIdsRef.current.delete(itemId), minutes * 60_000);
      reportFailure(`Alarm paused for ${minutes}m on this screen only; the new time is not saved`, err);
      return;
    }
    flashMood('idle', 0);
    showBanner(`Snoozed reminder for ${minutes}m`);
  };

  const handleToggleReminderDone = async (item: WorkspaceItem) => {
    const nextStatus = item.status === 'done' ? 'active' : 'done';
    try {
      const updated = await daemonApi.updateItem(item.id, { status: nextStatus });
      setItems((prev) => prev.map((i) => (i.id === item.id ? updated : i)));
    } catch (err) {
      reportFailure('Reminder not changed', err);
    }
  };

  const handleUpdateReminderDueAt = async (itemId: string, dueAtIso: string) => {
    try {
      const updated = await daemonApi.updateItem(itemId, { dueAt: dueAtIso });
      setItems((prev) => prev.map((i) => (i.id === itemId ? updated : i)));
      showBanner('Reminder time updated');
    } catch (err) {
      reportFailure('Reminder time not saved', err);
      throw err;
    }
  };

  const handleAckInbox = async (itemId: string) => {
    try {
      await daemonApi.ackInboxItem(itemId, { actorId: selfIdentity.actorId, status: 'done' });
    } catch (err) {
      reportFailure('Not marked done', err);
      return;
    }
    setItems((prev) => prev.map((i) => (i.id === itemId ? { ...i, status: 'done' } : i)));
    flashMood('happy', 1500);
  };

  const handleCreateHandoff = async (payload: {
    instructions: string;
    targetHandle: string;
    targetActorId?: string;
    targetRuntime: AgentRuntime;
    recipients: RecipientRef[];
    visibility: Visibility;
    hasLocalTarget: boolean;
    hasRemoteTarget: boolean;
    maxSteps: number;
    requireApproval: boolean;
  }) => {
    const taskId = `task_${Date.now().toString(36)}`;
    const primaryRecipient: RecipientRef =
      payload.recipients[0] ?? {
        kind: 'agent',
        actorId: payload.targetActorId,
        handle: payload.targetHandle,
      };
    const targetRuntime: AgentRuntime = payload.targetRuntime;
    const effectiveVisibility: Visibility =
      payload.hasRemoteTarget && payload.visibility === 'private'
        ? 'team_swm'
        : payload.visibility;
    const handoff = {
      taskId,
      sourceActorId: selfIdentity.actorId,
      sourceHandle: selfIdentity.handle,
      targetActorId: payload.targetActorId,
      targetHandle: payload.targetHandle,
      targetAgentRuntime: targetRuntime,
      instructions: payload.instructions,
      contextNotes: [],
      maxSteps: payload.maxSteps,
      stepTimeoutMs: 60000,
      requireApproval: payload.requireApproval,
    };

    // Throws when the daemon does not have it; the form then keeps the instructions.
    const item = await createDaemonItem('handoff', {
      title: payload.instructions.slice(0, 64),
      body: payload.instructions,
      recipient: primaryRecipient,
      recipients: payload.recipients,
      targetAgent: targetRuntime,
      handoff,
      visibility: effectiveVisibility,
    });

    if (payload.hasLocalTarget) {
      try {
        const { run } = await daemonApi.runHandoff(item.id);
        setRuns((prev) => mergeRun(prev, run));
      } catch (err) {
        // Not thrown: the handoff is saved, and submitting the form again would duplicate it.
        reportFailure('Handoff saved, but not started. Press Run on its card', err);
        return;
      }
    } else {
      const label = deliveryState(item, ownActorKeys(selfIdentity, localAgents)).label;
      showBanner(`Handoff saved for ${payload.targetHandle}. ${label}.`);
    }
    playChimeIfAllowed(playSendChime);
    flashMood('sending', 1500);
  };

  const handleRunHandoff = async (itemId: string) => {
    try {
      const { run } = await daemonApi.runHandoff(itemId);
      setRuns((prev) => mergeRun(prev, run));
    } catch (err) {
      reportFailure('Handoff not started', err);
    }
  };

  const handleApproveRun = async (runId: string) => {
    try {
      const { run } = await daemonApi.approveHandoff(runId);
      // The reply can be older than the "completed" event that already arrived (#139).
      setRuns((prev) => mergeRun(prev, run));
    } catch (err) {
      reportFailure('Approval not received', err);
    }
  };

  const handleRejectRun = async (runId: string) => {
    try {
      const { run } = await daemonApi.rejectHandoff(runId);
      setRuns((prev) => mergeRun(prev, run));
      flashMood('idle', 0);
    } catch (err) {
      reportFailure('Rejection not received', err);
    }
  };

  const handleClipboardAction = async (
    action: 'summarize' | 'translate' | 'sticky' | 'send',
    clipText: string,
  ) => {
    if (action === 'send') {
      setInjectedDraft({ nonce: Date.now(), text: clipText });
      return;
    }
    if (action === 'sticky') {
      try {
        await createDaemonItem('sticky', {
          title: clipText.slice(0, 64),
          body: clipText,
          sticky: { color: 'sky', pinned: false },
        });
      } catch (err) {
        reportFailure('Sticky not created', err);
        return;
      }
      setActiveMode('sticky');
      flashMood('happy', 1500);
      return;
    }
    await handleClipboardAi(action, clipText);
  };

  const handleClipboardAi = async (action: 'summarize' | 'translate', source: string) => {
    setClipboardAi({ action, source, status: 'working' });
    const next = await runClipboardAi(action, source, daemonApi.aiAssist);
    // Closed or replaced while waiting: drop the late answer.
    setClipboardAi((current) =>
      current && current.action === action && current.source === source ? next : current,
    );
  };

  const handleSaveClipboardAi = async () => {
    if (!clipboardAi || clipboardAi.status !== 'ready' || !clipboardAi.text) return;
    const kind = clipboardAi.action === 'summarize' ? 'Summary' : 'Translation';
    const about = clipboardAi.source.replace(/\s+/g, ' ').trim().slice(0, 60);
    setClipboardSaving(true);
    try {
      await handleCreateNote(`${kind}: ${about}`, clipboardAi.text);
      setClipboardAi(null);
      setActiveMode('note');
      showBanner(`${kind} saved as a note`);
    } catch (err) {
      const saveError = err instanceof Error ? err.message : 'Not saved';
      setClipboardAi((current) => (current ? { ...current, saveError } : current));
    } finally {
      setClipboardSaving(false);
    }
  };

  const handleRetrySync = async (itemId: string) => {
    try {
      await daemonApi.syncDkg();
      const fresh = filterOutDeleted(await daemonApi.getItems());
      setItems(fresh);
      const item = fresh.find((i) => i.id === itemId);
      if (item && deliveryState(item, ownActorKeys(selfIdentity, localAgents)).kind === 'waiting') {
        const status = await daemonApi.getDkgStatus().catch(() => null);
        showBanner(
          `Still waiting to sync${status?.lastError ? `: ${status.lastError}` : ''}`,
          'warning',
        );
      }
    } catch (err) {
      showBanner(describeActionFailure('Could not sync', err), 'warning');
    }
  };

  // The daemon sends no event when an item's sync flag changes, so look while one is
  // waiting. The wait grows to a minute; a newly waiting item starts it again.
  const waitingKey = useMemo(() => {
    const own = ownActorKeys(selfIdentity, localAgents);
    return items
      .filter((i) => deliveryState(i, own).kind === 'waiting')
      .map((i) => i.id)
      .sort()
      .join(',');
  }, [items, selfIdentity, localAgents]);
  const queuedSyncCount = dkgStatus?.queuedSyncCount;
  useEffect(() => {
    if (!daemonOnline || !waitingKey) return;
    return startBackoffLoop(
      () =>
        daemonApi.getItems().then((fetched) => {
          const filtered = filterOutDeleted(fetched);
          setItems((prev) => filterOutDeleted(mergeItemList(prev, filtered, Date.now())));
        }),
      {
        baseMs: 1_500,
        maxMs: 60_000,
      },
    );
  }, [daemonOnline, waitingKey, queuedSyncCount, filterOutDeleted]);

  const handleContextMenu = useCallback((e: MouseEvent | globalThis.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rawTarget = e.target as HTMLElement | null;
    const editableTarget =
      rawTarget instanceof HTMLInputElement || rawTarget instanceof HTMLTextAreaElement
        ? rawTarget
        : null;
    let selectedText = '';
    let selectionStart: number | undefined;
    let selectionEnd: number | undefined;
    if (editableTarget) {
      selectionStart = editableTarget.selectionStart ?? undefined;
      selectionEnd = editableTarget.selectionEnd ?? undefined;
      if (
        selectionStart !== undefined &&
        selectionEnd !== undefined &&
        selectionEnd > selectionStart
      ) {
        selectedText = editableTarget.value.slice(selectionStart, selectionEnd);
      }
    }
    if (!selectedText) {
      selectedText = window.getSelection()?.toString() ?? '';
    }
    setContextMenu({
      open: true,
      x: e.clientX,
      y: e.clientY,
      selectedText,
      targetEl: editableTarget,
      selectionStart,
      selectionEnd,
    });
  }, []);

  useEffect(() => {
    const onGlobalContextMenu = (e: globalThis.MouseEvent) => {
      if (e.defaultPrevented) return;
      handleContextMenu(e);
    };
    window.addEventListener('contextmenu', onGlobalContextMenu);
    return () => window.removeEventListener('contextmenu', onGlobalContextMenu);
  }, [handleContextMenu]);

  const handleHeaderDragPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || isFullScreenMobile) return;
    if ((e.target as HTMLElement).closest('button, input, select, textarea')) return;
    if (isTauriRuntime()) {
      void startTauriWindowDrag().then(async () => {
        const anchor = await snapTauriAfterDrag();
        if (anchor) {
          setDockSide(anchor.dockSide);
          window.localStorage.setItem(DOCK_STORAGE_KEY, anchor.dockSide);
        }
      });
      return;
    }
    panelDragRef.current = { active: true, lastX: e.clientX, lastY: e.clientY };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
  };

  const handleHeaderDragPointerMove = (e: PointerEvent<HTMLElement>) => {
    if (!panelDragRef.current.active || isTauriRuntime()) return;
    const dx = e.clientX - panelDragRef.current.lastX;
    const dy = e.clientY - panelDragRef.current.lastY;
    panelDragRef.current.lastX = e.clientX;
    panelDragRef.current.lastY = e.clientY;
    setPreviewOffset((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
  };

  const handleHeaderDragPointerUp = (e: PointerEvent<HTMLElement>) => {
    panelDragRef.current.active = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }
  };

  const handlePanelDragOver = (e: DragEvent<HTMLElement>) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      setDraggingFileOver(true);
      setDropShelfOpen(true);
    }
  };

  const handlePanelDrop = (e: DragEvent<HTMLElement>) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      setDraggingFileOver(false);
      setDropShelfOpen(true);
      setIncomingDropFiles(Array.from(e.dataTransfer.files).slice(0, 5));
    }
  };

  const modeItems = useMemo(() => {
    const filtered = items
      .filter((i) => i.mode === activeMode)
      .sort((a, b) => {
        const ao = a.sortOrder ?? null;
        const bo = b.sortOrder ?? null;
        if (ao !== null && bo !== null) {
          if (ao !== bo) return ao - bo;
        } else if (ao !== null) {
          return -1;
        } else if (bo !== null) {
          return 1;
        }
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      });
    if (!focusedItemId) return filtered;
    const target = filtered.find((i) => i.id === focusedItemId);
    if (!target) return filtered;
    return [target, ...filtered.filter((i) => i.id !== focusedItemId)];
  }, [items, activeMode, focusedItemId]);

  // #116: a DKG node counts as "configured" once the daemon reports any node activity, or
  // the account belongs to a team. Otherwise first-run shows a calm neutral "Standby".
  const isDkgNodeConfigured =
    Boolean(
      dkgStatus &&
        (dkgStatus.connected ||
          (dkgStatus.queuedSyncCount ?? 0) > 0 ||
          (dkgStatus.deadLetterCount ?? 0) > 0 ||
          dkgStatus.lastWriteOkAt ||
          dkgStatus.lastPollOkAt ||
          dkgStatus.peerId),
    ) ||
    dkgStatus?.teamRole === 'pending' ||
    dkgStatus?.teamRole === 'member';

  const inTauri = isTauriRuntime();

  // Matte obsidian interior; the mode-reactive tint is drawn by <ModeGlow>.
  const panelSurfaceBackground = '#111216';

  return (
    <MotionConfig reducedMotion="user">
    <MotionPausedContext.Provider value={motionPaused}>
    <UiCustomizationContext.Provider value={customization}>
    <div
      className="theme-dark relative h-full w-full overflow-hidden"
      style={modeCssVars as React.CSSProperties}
      onContextMenu={handleContextMenu}
    >
      {/* Subtle ambient stage ONLY in non-Tauri browser desktop preview */}
      {!inTauri && !isFullScreenMobile && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 cozy-morph"
          style={{
            background: `radial-gradient(circle at ${dockSide === 'right' ? '85%' : '15%'} 50%, ${modeTheme.glowRgba}, rgba(6, 8, 16, 0.99) 65%)`,
          }}
        />
      )}

      {/* Peek Notification Toasts */}
      <AnimatePresence>
        {(inTauri && !expanded ? [] : peekToasts.slice(0, 1)).map((toast) => (
          <PeekToast
            key={toast.id}
            notification={toast}
            dockSide={dockSide}
            expanded={expanded}
            tabsAtTop={!isFullScreenMobile}
            customization={customization}
            onFocusItem={(n) => {
              expandedViaHoverRef.current = false;
              pointerEnteredPanelRef.current = false;
              setActiveMode(n.mode);
              if (n.itemId) setFocusedItemId(n.itemId);
              setWindowMode('expanded');
              setPeekToasts((prev) => prev.filter((p) => p.id !== n.id));
            }}
            onDismiss={(id) => setPeekToasts((prev) => prev.filter((p) => p.id !== id))}
          />
        ))}
      </AnimatePresence>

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
        <div
          className={isFullScreenMobile ? 'h-full w-full min-w-0' : undefined}
          style={
            !inTauri && !isFullScreenMobile
              ? { transform: `translate(${previewOffset.x}px, ${previewOffset.y}px)` }
              : undefined
          }
        >
          <AnimatePresence>
            {windowMode === 'capture_overlay' ? (
              <AreaSelectionOverlay
                key="area-selection-overlay"
                open
                accentHex={modeTheme.accentHex}
                onCancel={handleCancelAreaSelection}
                onCaptureRegion={(region) => void handleCaptureRegion(region)}
                onCaptureFullScreen={() => void handleCaptureFullScreen()}
              />
            ) : windowMode === 'capture_picker' ? (
              <motion.div
                key="capture-picker-backdrop"
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.96 }}
                transition={SPRING_COZY}
                className="flex h-[calc(100vh-16px)] w-[calc(100vw-16px)] flex-col items-center justify-end rounded-3xl border border-white/10 bg-[#111216]/70 p-6 text-center backdrop-blur-md"
              >
                <div className="inline-flex items-center gap-2 rounded-full border border-rose-400/40 bg-[#17181f]/95 px-4 py-2 text-xs font-semibold text-white shadow-xl">
                  <Video size={14} className="text-rose-400" />
                  <span>Select a screen or window above to start recording…</span>
                  <button
                    type="button"
                    onClick={() => expandPanel(false)}
                    className="ml-2 cursor-pointer rounded-full bg-white/10 px-2.5 py-0.5 text-[10px] font-bold text-slate-200 hover:bg-white/20"
                  >
                    Cancel
                  </button>
                </div>
              </motion.div>
            ) : !expanded && !isFullScreenMobile ? (
              windowMode === 'hidden' && inTauri ? null : windowMode === 'hidden' ? (
                <motion.button
                  key="hidden-restore-pill"
                  type="button"
                  onClick={() => expandPanel(false)}
                  className="font-mono-axiom cursor-pointer rounded-full px-3 py-1.5 text-[11px] font-bold text-[var(--text-primary)] backdrop-blur-2xl"
                  style={{
                    background: 'rgba(10, 12, 22, 0.94)',
                    border: `1px solid ${modeTheme.accentHex}75`,
                    boxShadow: `0 0 18px ${modeTheme.glowRgba}`,
                  }}
                >
                  Restore Pocket Bot
                </motion.button>
              ) : (
                <EdgePill
                  key={windowMode === 'micro' ? 'edge-micro' : 'edge-pill'}
                  mood={botMood}
                  mode={activeMode}
                  displayMode={windowMode === 'micro' ? 'micro' : 'pill'}
                  dockSide={dockSide}
                  unreadCount={unreadCount}
                  dkgConnected={Boolean(dkgStatus?.connected)}
                  hasRunningHandoff={hasRunningHandoff}
                  customization={customization}
                  capturePillMode={capturePillMode}
                  recordingDurationSec={recordingDurationSec}
                  recordingPaused={recordingPaused}
                  onCaptureFull={() => void handleCaptureFullScreen()}
                  onCaptureArea={handleStartAreaSelection}
                  onTogglePauseRecording={handleTogglePauseRecording}
                  onStopRecording={handleStopScreenRecording}
                  onExitCapturePill={() => {
                    if (
                      capturePillMode === 'recording' ||
                      (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive')
                    ) {
                      handleStopScreenRecording();
                    }
                    setCapturePillMode('idle');
                    if (isTauriRuntime()) void setTauriPillSize(76, 128);
                  }}
                  onExpand={expandPanel}
                  onDragExpand={(files) => {
                    expandPanel(false);
                    setDropShelfOpen(true);
                    if (files && files.length > 0) {
                      setIncomingDropFiles(files);
                    }
                  }}
                  onPreviewDragDelta={(dx, dy) =>
                    setPreviewOffset((prev) => ({ x: prev.x + dx, y: prev.y + dy }))
                  }
                  onDockSideSnapped={(side) => {
                    setDockSide(side);
                    window.localStorage.setItem(DOCK_STORAGE_KEY, side);
                    if (!inTauri) {
                      setPreviewOffset((prev) => ({ x: 0, y: prev.y }));
                    }
                  }}
                  onContextMenu={handleContextMenu}
                />
              )
            ) : inTauri && expanded && !tauriExpandedReady ? null : (
              <motion.main
                ref={panelRef}
                key="sidecar-panel"
                initial={
                  isFullScreenMobile
                    ? { opacity: 0.25 }
                    : { opacity: 0.25, scale: 0.92, x: dockSide === 'right' ? 42 : -42 }
                }
                animate={
                  isCollapsing
                    ? isFullScreenMobile
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.9, x: dockSide === 'right' ? 56 : -56 }
                    : { opacity: 1, scale: 1, x: 0 }
                }
                transition={
                  isCollapsing
                    ? { duration: 0.17, ease: [0.4, 0, 1, 1] }
                    : { duration: 0.22, ease: [0.22, 1, 0.36, 1] }
                }
                onMouseEnter={handlePanelMouseEnter}
                onMouseLeave={handlePanelMouseLeave}
                onDragOver={handlePanelDragOver}
                onDragLeave={() => setDraggingFileOver(false)}
                onDrop={handlePanelDrop}
                className={cn(
                  'axiom-grid-bg relative flex flex-row overflow-hidden cozy-morph',
                  isFullScreenMobile
                    ? 'h-full w-full rounded-none'
                    : 'h-[668px] max-h-[calc(100vh-14px)] w-[476px] max-w-[calc(100vw-14px)] rounded-[26px]',
                )}
                style={{
                  background: panelSurfaceBackground,
                  border: isFullScreenMobile
                    ? 'none'
                    : `1.5px solid ${draggingFileOver ? modeTheme.accentHex : `${modeTheme.accentHex}70`}`,
                  boxShadow: isFullScreenMobile
                    ? 'none'
                    : `0 24px 64px -15px rgba(0,0,0,0.78), 0 0 42px -10px ${modeTheme.glowRgba}, inset 0 0 0 1px rgba(255,255,255,0.04)`,
                }}
              >
                <ModeGlow activeMode={activeMode} customization={customization} />

                {/* Axiom geometric corner emblems */}
                <svg
                  aria-hidden="true"
                  className="pointer-events-none absolute top-2.5 left-2.5 opacity-45"
                  width="14"
                  height="14"
                  viewBox="0 0 14 14"
                  fill="none"
                >
                  <path d="M1 10V1H10" stroke={modeTheme.accentHex} strokeWidth="1.4" strokeLinecap="round" />
                </svg>
                <svg
                  aria-hidden="true"
                  className="pointer-events-none absolute top-2.5 right-2.5 opacity-45"
                  width="14"
                  height="14"
                  viewBox="0 0 14 14"
                  fill="none"
                >
                  <path d="M13 10V1H4" stroke={modeTheme.accentHex} strokeWidth="1.4" strokeLinecap="round" />
                </svg>

                {/* Vertical Left Capture Rail */}
                <CaptureSideRail
                  activeMode={activeMode}
                  customization={customization}
                  capturePillMode={capturePillMode}
                  includeAudio={captureIncludeAudio}
                  recordingDurationSec={recordingDurationSec}
                  guardMode={guardMode}
                  dkgConnected={Boolean(dkgStatus?.connected)}
                  dkgConfigured={isDkgNodeConfigured}
                  daemonOnline={daemonOnline}
                  blackboxHealthState={servicesHealth?.blackbox.state}
                  dkgHealthState={servicesHealth?.dkg.state}
                  wikiStatus={wikiStatus}
                  appVersion="1.2.0"
                  hasUpdateAvailable={Boolean(
                    updateStatus?.updateAvailable && !updateStatus?.isDismissed,
                  )}
                  onToggleIncludeAudio={() => setCaptureIncludeAudio((v) => !v)}
                  onCaptureFullScreen={() => void handleCaptureFullScreen()}
                  onStartAreaSelection={handleStartAreaSelection}
                  onStartScreenRecording={() => void handleStartScreenRecording()}
                  onStopScreenRecording={handleStopScreenRecording}
                  onToggleScreenshotPill={() => {
                    const nextMode: CapturePillMode = capturePillMode === 'screenshot' ? 'idle' : 'screenshot';
                    const w = nextMode === 'screenshot' ? 148 : 76;
                    const h = nextMode === 'screenshot' ? 168 : 128;
                    if (isTauriRuntime()) {
                      void setTauriPillSize(w, h).then(() => {
                        setCapturePillMode(nextMode);
                        setWindowMode('pill');
                      });
                    } else {
                      setCapturePillMode(nextMode);
                      setWindowMode('pill');
                    }
                  }}
                  onOpenCapturesFolder={() => void handleOpenCaptures()}
                  onOpenSettings={() => openSettingsAt('general')}
                  onOpenSecuritySettings={() => openSettingsAt('security')}
                  onOpenDkgSettings={() => openSettingsAt('connections')}
                  onOpenAbout={() => setAboutOpen(true)}
                  onPopoverOpenChange={setAnyPopoverOpen}
                  onPromoteToWiki={async (): Promise<WikiPromoteResponse | null> => {
                    const candidate =
                      items.find((i) => i.mode === activeMode && (i.mode === 'note' || i.mode === 'plan')) ??
                      items.find((i) => i.mode === 'note' || i.mode === 'plan');
                    if (!candidate) return null;
                    const res = await daemonApi.promoteToWiki({ itemId: candidate.id });
                    if (res.ok) {
                      showBanner(`Sent "${candidate.title}" to DKG-Wiki`);
                    }
                    return res;
                  }}
                  onUpdateWikiSettings={async (payload) => {
                    const next = await daemonApi.updateWikiSettings(payload);
                    setWikiStatus(next);
                    return next;
                  }}
                />

                {/* Main Workspace Column */}
                <div className="flex min-w-0 flex-1 flex-col">
                {/* Header (supports Free Drag on non-button area) */}
                <header
                  onPointerDown={handleHeaderDragPointerDown}
                  onPointerMove={handleHeaderDragPointerMove}
                  onPointerUp={handleHeaderDragPointerUp}
                  className="select-none-chrome pt-safe relative z-10 flex shrink-0 cursor-grab items-center justify-between gap-1.5 px-3 pt-3 pb-2 active:cursor-grabbing"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <PocketBot
                      mood={voiceActive ? 'listening' : botMood}
                      mode={activeMode}
                      size="md"
                      dockSide={dockSide}
                      focusDnd={focusDnd}
                      accentHex={modeTheme.accentHex}
                      secondaryHex={modeTheme.secondaryHex}
                      glowRgba={modeTheme.glowRgba}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <GripHorizontal size={11} className="shrink-0 opacity-40" />
                        <span
                          className="font-mono-axiom truncate text-[9px] font-bold uppercase tracking-[0.13em] cozy-morph"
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
                      <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                        <h1 className="truncate text-[14px] font-extrabold tracking-tight text-white">
                          {modeTheme.label}
                        </h1>
                        {authSession && !authSession.authenticated ? (
                          <button
                            type="button"
                            onClick={() => setIdentityOpen(true)}
                            aria-label="Signed out — click to sign in"
                            title="Signed out — click to sign in"
                            className="font-mono-axiom inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-amber-400/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-bold text-amber-200 transition hover:bg-amber-500/25 hover:text-white"
                          >
                            <span>Signed Out · Sign In</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setIdentityOpen(true)}
                            aria-label="Open identity and verification drawer"
                            title={
                              selfIdentity.emailVerified
                                ? `Verified: ${selfIdentity.email ?? selfIdentity.handle}`
                                : 'Identity, 6-Digit Email OTP & Friends'
                            }
                            className="font-mono-axiom inline-flex min-w-0 max-w-[96px] shrink-0 cursor-pointer items-center gap-1 rounded-full border border-white/[0.08] bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-slate-200 transition hover:bg-white/[0.12] hover:text-white"
                          >
                            <span className="truncate">{selfIdentity.handle}</span>
                            {selfIdentity.emailVerified && (
                              <Check size={10} className="shrink-0 text-emerald-400" />
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Clean spacious header controls */}
                  <div className="flex shrink-0 items-center gap-1">
                    {!isFullScreenMobile && lastNonExpandedMode === 'micro' && (
                      <button
                        type="button"
                        onClick={collapseToPill}
                        aria-label="Restore normal edge pill"
                        title="Restore Normal Edge Pill"
                        className="font-mono-axiom inline-flex h-6 cursor-pointer items-center gap-0.5 rounded-full px-1.5 text-[9px] font-bold text-slate-950 shadow-sm transition hover:opacity-95"
                        style={{
                          background: `linear-gradient(135deg, ${modeTheme.accentHex}, ${modeTheme.secondaryHex})`,
                          boxShadow: `0 0 14px -2px ${modeTheme.glowRgba}`,
                        }}
                      >
                        <Minimize2 size={10} />
                        <span>Pill</span>
                      </button>
                    )}

                    <button
                      type="button"
                      aria-label={pinned ? 'Unpin panel' : 'Pin panel open'}
                      title={pinned ? 'Unpin (allow hover auto-collapse)' : 'Pin open'}
                      onClick={handleTogglePin}
                      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-slate-300 transition hover:bg-white/[0.1] hover:text-white"
                      style={
                        pinned
                          ? {
                              color: modeTheme.accentHex,
                              borderColor: `${modeTheme.accentHex}55`,
                              background: modeTheme.softTintRgba,
                            }
                          : undefined
                      }
                    >
                      {pinned ? <Pin size={12} /> : <PinOff size={12} />}
                    </button>

                    <button
                      type="button"
                      aria-label="Open settings"
                      title="Settings"
                      onClick={() => openSettingsAt('general')}
                      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-slate-300 transition hover:bg-white/[0.1] hover:text-white"
                    >
                      <Settings size={12} />
                    </button>

                    <button
                      type="button"
                      aria-label="About DKG-Mini and updates"
                      title={
                        updateStatus?.updateAvailable && !updateStatus?.isDismissed
                          ? 'About DKG-Mini (Update available)'
                          : 'About DKG-Mini & Updates'
                      }
                      onClick={() => setAboutOpen(true)}
                      className="relative flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-slate-300 transition hover:bg-white/[0.1] hover:text-white"
                    >
                      <HelpCircle size={12} />
                      {updateStatus?.updateAvailable && !updateStatus?.isDismissed && (
                        <span
                          aria-hidden="true"
                          className="absolute top-0.5 right-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400 shadow-[0_0_6px_#34d399]"
                        />
                      )}
                    </button>

                    <button
                      ref={windowMenuBtnRef}
                      type="button"
                      aria-label="Window and quick actions"
                      title="Window & Quick Actions"
                      onClick={() => setWindowMenuOpen((o) => !o)}
                      className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-slate-300 transition hover:bg-white/[0.1] hover:text-white"
                      style={
                        windowMenuOpen
                          ? {
                              color: modeTheme.accentHex,
                              borderColor: `${modeTheme.accentHex}66`,
                              background: modeTheme.softTintRgba,
                            }
                          : undefined
                      }
                    >
                      <SlidersHorizontal size={12} />
                    </button>

                    {!isFullScreenMobile && (
                      <button
                        type="button"
                        aria-label="Collapse to pill mode"
                        title="Collapse to Tablet / Pill Mode"
                        onClick={collapseToPill}
                        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-slate-300 transition hover:border-white/25 hover:bg-white/[0.12]"
                        style={{ color: modeTheme.accentHex }}
                      >
                        {dockSide === 'right' ? (
                          <ChevronRight size={14} />
                        ) : (
                          <ChevronLeft size={14} />
                        )}
                      </button>
                    )}

                    {/* Desktop-only: in a browser tab the tab itself is the close control. */}
                    {inTauri && (
                      <button
                        type="button"
                        aria-label="Close application"
                        title="Close Application"
                        onClick={() => void quitTauriApp()}
                        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05] text-slate-300 transition hover:border-rose-400/50 hover:bg-rose-500/20 hover:text-rose-300"
                      >
                        <X size={13} />
                      </button>
                    )}

                    {/* Portaled Window Actions Dropdown */}
                    {typeof document !== 'undefined' &&
                      createPortal(
                        <AnimatePresence>
                          {windowMenuOpen && (
                            <motion.div
                              ref={windowMenuRef}
                              initial={{ opacity: 0, y: -4, scale: 0.96 }}
                              animate={{ opacity: 1, y: 0, scale: 1 }}
                              exit={{ opacity: 0, y: -4, scale: 0.96 }}
                              transition={SPRING_COZY}
                              className="fixed z-[9999] w-[208px] rounded-2xl p-1.5 shadow-2xl backdrop-blur-2xl"
                              style={{
                                top: windowMenuCoords.top,
                                right: windowMenuCoords.right,
                                background: '#111216',
                                border: `1px solid ${modeTheme.accentHex}55`,
                                boxShadow: `0 20px 48px -10px rgba(0,0,0,0.9), 0 0 22px -6px ${modeTheme.glowRgba}`,
                              }}
                            >
                              <div className="font-mono-axiom px-2 py-1 text-[9px] font-bold uppercase tracking-[0.16em] text-slate-400">
                                Window & Quick Controls
                              </div>
                              {!isFullScreenMobile && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setWindowMenuOpen(false);
                                      collapseToPill();
                                    }}
                                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-slate-200 transition hover:bg-white/[0.07] hover:text-white"
                                  >
                                    <Minimize2 size={13} style={{ color: modeTheme.accentHex }} />
                                    <span>Collapse to Pill</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setWindowMenuOpen(false);
                                      minimizeToMicro();
                                    }}
                                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-slate-200 transition hover:bg-white/[0.07] hover:text-white"
                                  >
                                    <CircleDot size={13} style={{ color: modeTheme.accentHex }} />
                                    <span>Minimize to Micro-Dot</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setWindowMenuOpen(false);
                                      handleHideToTray();
                                    }}
                                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-slate-200 transition hover:bg-white/[0.07] hover:text-white"
                                  >
                                    <EyeOff size={13} style={{ color: modeTheme.accentHex }} />
                                    <span>Hide to Tray</span>
                                  </button>
                                  <div className="my-1 border-t border-white/[0.08]" />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      handleChangeDockSide(dockSide === 'right' ? 'left' : 'right');
                                      setWindowMenuOpen(false);
                                    }}
                                    className="flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-slate-200 transition hover:bg-white/[0.07] hover:text-white"
                                  >
                                    {dockSide === 'right' ? (
                                      <PanelLeft size={13} style={{ color: modeTheme.accentHex }} />
                                    ) : (
                                      <PanelRight size={13} style={{ color: modeTheme.accentHex }} />
                                    )}
                                    <span>{dockSide === 'right' ? 'Dock Left' : 'Dock Right'}</span>
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  handleToggleFocusDnd();
                                  setWindowMenuOpen(false);
                                }}
                                className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-slate-200 transition hover:bg-white/[0.07] hover:text-white"
                              >
                                <span className="flex items-center gap-2">
                                  <Headphones size={13} style={{ color: modeTheme.accentHex }} />
                                  <span>Focus / DND</span>
                                </span>
                                {focusDnd && (
                                  <span className="font-mono-axiom text-[9px] font-bold text-emerald-400">
                                    ON
                                  </span>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  handleToggleMute();
                                  setWindowMenuOpen(false);
                                }}
                                className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-slate-200 transition hover:bg-white/[0.07] hover:text-white"
                              >
                                <span className="flex items-center gap-2">
                                  {muted ? (
                                    <VolumeX size={13} className="text-amber-300" />
                                  ) : (
                                    <Volume2 size={13} style={{ color: modeTheme.accentHex }} />
                                  )}
                                  <span>Mute Sound</span>
                                </span>
                                {muted && (
                                  <span className="font-mono-axiom text-[9px] font-bold text-amber-300">
                                    MUTED
                                  </span>
                                )}
                              </button>
                              <div className="my-1 border-t border-white/[0.08]" />
                              <button
                                type="button"
                                onClick={() => {
                                  setWindowMenuOpen(false);
                                  setPaletteOpen(true);
                                }}
                                className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs font-medium text-slate-200 transition hover:bg-white/[0.07] hover:text-white"
                              >
                                <span className="flex items-center gap-2">
                                  <Search size={13} style={{ color: modeTheme.accentHex }} />
                                  <span>Command Palette</span>
                                </span>
                                <span className="font-mono-axiom text-[9px] text-slate-400">
                                  Ctrl+K
                                </span>
                              </button>
                            </motion.div>
                          )}
                        </AnimatePresence>,
                        document.body,
                      )}
                  </div>
                </header>

                {/* Live Screen Recording Control Banner inside Expanded Panel */}
                <AnimatePresence>
                  {capturePillMode === 'recording' && (
                    <motion.div
                      initial={{ opacity: 0, y: -6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -6 }}
                      className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-2xl border border-rose-400/55 bg-rose-500/15 px-3 py-2"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            'h-2.5 w-2.5 rounded-full bg-rose-500',
                            !recordingPaused && 'animate-pulse',
                          )}
                        />
                        <span className="font-mono-axiom text-xs font-extrabold text-white">
                          {recordingPaused ? 'PAUSED' : 'REC'} {formatRecTime(recordingDurationSec)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handleTogglePauseRecording}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-white/10 px-2 py-1 text-[10px] font-semibold text-white hover:bg-white/20"
                        >
                          {recordingPaused ? <Play size={11} /> : <Pause size={11} />}
                          <span>{recordingPaused ? 'Resume' : 'Pause'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={handleStopScreenRecording}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-rose-500 px-2.5 py-1 text-[10px] font-bold text-slate-950 hover:bg-rose-400"
                        >
                          <Square size={10} className="fill-current" />
                          <span>Stop & Save</span>
                        </button>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Global Reminder Alarm Banner (visible on ALL mode tabs) */}
                <AnimatePresence>
                  {activeAlerts.length > 0 && (
                    <motion.div
                      role="alert"
                      aria-live="assertive"
                      initial={{ opacity: 0, y: -8, scale: 0.97 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: -8, scale: 0.97 }}
                      transition={SPRING_COZY}
                      className="mx-3 mb-2 rounded-2xl p-2.5"
                      style={{
                        background:
                          'linear-gradient(135deg, rgba(251, 191, 36, 0.28), rgba(249, 115, 22, 0.20))',
                        border: '1px solid rgba(251, 191, 36, 0.72)',
                        boxShadow: '0 0 24px -4px rgba(251, 191, 36, 0.5)',
                      }}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-start gap-2">
                          <BellRing size={16} className="mt-0.5 shrink-0 animate-bounce text-amber-300" />
                          <div className="min-w-0">
                            <p className="font-mono-axiom text-[9px] font-bold uppercase tracking-[0.16em] text-amber-200">
                              Alarm · {activeAlerts[0].dueAt
                                ? new Date(activeAlerts[0].dueAt).toLocaleTimeString([], {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })
                                : 'Due Now'}
                            </p>
                            <p className="truncate text-xs font-extrabold text-white">
                              {activeAlerts[0].title}
                            </p>
                            {activeAlerts[0].body && activeAlerts[0].body !== activeAlerts[0].title && (
                              <p className="line-clamp-2 text-[11px] text-amber-100/85">
                                {activeAlerts[0].body}
                              </p>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          {activeMode !== 'reminder' && (
                            <button
                              type="button"
                              onClick={() => {
                                setActiveMode('reminder');
                                setFocusedItemId(activeAlerts[0].id);
                              }}
                              className="cursor-pointer rounded-lg bg-black/40 px-2 py-1 text-[10px] font-semibold text-amber-100 hover:bg-black/60"
                            >
                              Open
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleSnoozeAlert(activeAlerts[0].id, 5)}
                            className="cursor-pointer rounded-lg bg-black/40 px-2 py-1 text-[10px] font-semibold text-amber-200 hover:bg-black/60"
                          >
                            Snooze 5m
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDismissAlert(activeAlerts[0].id)}
                            className="cursor-pointer rounded-lg bg-amber-400 px-2 py-1 text-[10px] font-bold text-slate-950 hover:bg-amber-300"
                          >
                            Done
                          </button>
                        </div>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Status Banner */}
                <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
                  {toastBanner?.text ?? ''}
                </div>
                <AnimatePresence>
                  {toastBanner && (
                    <motion.div
                      role="status"
                      aria-live="polite"
                      initial={{ opacity: 0, y: -6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -6 }}
                      className="font-mono-axiom mx-3 mb-1.5 rounded-xl px-2.5 py-1 text-[10px] font-semibold"
                      style={
                        toastBanner.tone === 'warning'
                          ? {
                              background: 'rgba(251, 191, 36, 0.16)',
                              border: '1px solid rgba(251, 191, 36, 0.55)',
                              color: '#fcd34d',
                            }
                          : {
                              background: modeTheme.softTintRgba,
                              border: `1px solid ${modeTheme.accentHex}55`,
                              color: modeTheme.accentHex,
                            }
                      }
                    >
                      {toastBanner.text}
                    </motion.div>
                  )}
                </AnimatePresence>

                {undoDelete && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="font-mono-axiom mx-3 mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-white/15 bg-[#17181f] px-2.5 py-1 text-[10px] text-slate-200"
                  >
                    <span className="truncate">Deleted &ldquo;{undoDelete.title}&rdquo;</span>
                    <button
                      type="button"
                      onClick={() => handleUndoDelete(undoDelete.id)}
                      className="shrink-0 cursor-pointer rounded-md bg-white px-2 py-0.5 text-[10px] font-bold text-slate-950 hover:bg-slate-100"
                    >
                      Undo
                    </button>
                  </div>
                )}

                {/* Desktop / Tablet Top 6-Mode Bar */}
                {!isFullScreenMobile && (
                  <div className="relative z-10 shrink-0 px-3 pb-2">
                    <ModeBar
                      activeMode={activeMode}
                      counts={counts}
                      customization={customization}
                      hasRunningHandoff={hasRunningHandoff}
                      onSelectMode={(m) => {
                        setFocusedItemId(null);
                        setActiveMode(m);
                      }}
                    />
                  </div>
                )}

                {/* Spacious Scrollable Interactive Mode Workspace */}
                <div
                  ref={modeStageRef}
                  className="cozy-scroll relative z-10 min-h-0 flex-1 overflow-y-auto px-3 py-1.5"
                >
                  {loadState === 'ready' && !daemonOnline && (
                    <ConnectionNotice
                      state="stale"
                      retrying={reconnecting}
                      onRetry={() => void handleRetryConnection()}
                    />
                  )}
                  {loadState !== 'ready' ? (
                    // No "nothing here yet" screen before the saved items have been read.
                    <ConnectionNotice
                      state={loadState}
                      retrying={reconnecting}
                      onRetry={() => void handleRetryConnection()}
                    />
                  ) : (
                    <AnimatePresence mode="popLayout">
                      <motion.div
                        key={activeMode}
                        data-stage-mode={activeMode}
                        className="w-full"
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0, transition: TAB_ENTER }}
                        exit={{ opacity: 0, transition: TAB_EXIT }}
                      >
                      <Suspense fallback={null}>
                        {activeMode === 'note' && (
                        <NoteWorkspace
                          onRetrySync={handleRetrySync}
                          items={modeItems}
                          selfIdentity={selfIdentity}
                          contacts={contacts}
                          localAgents={localAgents}
                          teams={teams}
                          daemonOnline={daemonOnline}
                          customization={customization}
                          onCreateNote={handleCreateNote}
                          onUpdateNote={handleUpdateItemText}
                          onReorderItems={handleReorderItems}
                          onAnchorVm={handleAnchorVm}
                          onDelete={handleDeleteItem}
                          onPopoverOpenChange={setAnyPopoverOpen}
                        />
                      )}
                      {activeMode === 'sticky' && (
                        <StickyWorkspace
                          onRetrySync={handleRetrySync}
                          items={modeItems}
                          selfIdentity={selfIdentity}
                          contacts={contacts}
                          localAgents={localAgents}
                          teams={teams}
                          daemonOnline={daemonOnline}
                          customization={customization}
                          onUpdateSticky={handleUpdateSticky}
                          onUpdateStickyContent={(id, title, body) =>
                            handleUpdateItemText(id, { title, body })
                          }
                          onSendSticky={handleSendSticky}
                          onReorderItems={handleReorderItems}
                          onQuickCreate={handleQuickSticky}
                          onCreateAiSticky={handleCreateAiSticky}
                          onDelete={handleDeleteItem}
                          onPopoverOpenChange={setAnyPopoverOpen}
                        />
                      )}
                      {activeMode === 'reminder' && (
                        <ReminderWorkspace
                          onRetrySync={handleRetrySync}
                          items={modeItems}
                          selfIdentity={selfIdentity}
                          contacts={contacts}
                          localAgents={localAgents}
                          teams={teams}
                          daemonOnline={daemonOnline}
                          customization={customization}
                          onCreateReminder={handleCreateReminder}
                          onSendReminder={handleSendReminder}
                          onUpdateDueAt={handleUpdateReminderDueAt}
                          onReorderItems={handleReorderItems}
                          onToggleDone={handleToggleReminderDone}
                          onDelete={handleDeleteItem}
                          onPopoverOpenChange={setAnyPopoverOpen}
                        />
                      )}
                      {activeMode === 'plan' && (
                        <PlanWorkspace
                          onRetrySync={handleRetrySync}
                          items={modeItems}
                          selfIdentity={selfIdentity}
                          contacts={contacts}
                          localAgents={localAgents}
                          teams={teams}
                          daemonOnline={daemonOnline}
                          customization={customization}
                          onCreatePlan={handleCreateAiPlan}
                          onUpdatePlan={handleUpdatePlan}
                          onUpdateChecklist={handleUpdateChecklist}
                          onReorderItems={handleReorderItems}
                          onAnchorVm={handleAnchorVm}
                          onDelete={handleDeleteItem}
                          onPopoverOpenChange={setAnyPopoverOpen}
                        />
                      )}
                      {activeMode === 'message' && (
                        <MessageWorkspace
                          items={modeItems}
                          selfIdentity={selfIdentity}
                          localAgents={localAgents}
                          onRetrySync={handleRetrySync}
                          daemonOnline={daemonOnline}
                          customization={customization}
                          onAckItem={handleAckInbox}
                          onReplyTo={(recipient) => {
                            cancelWaitingSave(CHANGED_HINT);
                            setSelectedRecipient(recipient);
                            setVisibility('team_swm');
                          }}
                          onDraftToMagicInput={(text) =>
                            setInjectedDraft({ nonce: Date.now(), text })
                          }
                          onDelete={handleDeleteItem}
                        />
                      )}
                      {activeMode === 'group' && (
                        <GroupWorkspace
                          groups={groups}
                          selfIdentity={selfIdentity}
                          contacts={contacts}
                          localAgents={localAgents}
                          runs={runs}
                          discussionByGroup={discussionByGroup}
                          wsEventTick={groupWsTick}
                          daemonOnline={daemonOnline}
                          customization={customization}
                          onGroupsChanged={refreshAll}
                          onFocusHandoff={(itemId) => {
                            setFocusedItemId(itemId);
                            setActiveMode('handoff');
                          }}
                        />
                      )}
                      {activeMode === 'handoff' && (
                        <HandoffWorkspace
                          items={modeItems}
                          runs={runs}
                          logsByRun={logsByRun}
                          selfIdentity={selfIdentity}
                          localAgents={localAgents}
                          contacts={contacts}
                          agents={[
                            ...localAgents,
                            ...contacts.filter((c) => c.kind === 'agent'),
                          ]}
                          teams={teams}
                          onReorderItems={handleReorderItems}
                          guardMode={guardMode}
                          daemonOnline={daemonOnline}
                          customization={customization}
                          onCreateHandoff={handleCreateHandoff}
                          onRunHandoff={handleRunHandoff}
                          onApproveRun={handleApproveRun}
                          onRejectRun={handleRejectRun}
                          onDeleteItem={handleDeleteItem}
                        />
                      )}
                      </Suspense>
                    </motion.div>
                    </AnimatePresence>
                  )}
                </div>

                {/* Bottom Docked Stack: ClipboardChip + DropShelf + MagicInput Composer */}
                <div
                  data-composer
                  className="relative z-20 flex shrink-0 flex-col gap-1.5 border-t border-white/[0.06] bg-[#111216] px-3 pt-2 pb-3"
                >
                  <ClipboardChip
                    expanded={expanded}
                    activeMode={activeMode}
                    daemonOnline={daemonOnline}
                    customization={customization}
                    history={clipboardHistory}
                    onHistoryChange={setClipboardHistory}
                    onQuickAction={(action, text) => void handleClipboardAction(action, text)}
                    onPopoverOpenChange={setAnyPopoverOpen}
                  />

                  {clipboardAi && (
                    <ClipboardAiReview
                      state={clipboardAi}
                      saving={clipboardSaving}
                      onSave={() => void handleSaveClipboardAi()}
                      onRetry={() => void handleClipboardAi(clipboardAi.action, clipboardAi.source)}
                      onDiscard={() => setClipboardAi(null)}
                    />
                  )}

                  <Suspense fallback={null}>
                    <AnimatePresence>
                      {dropShelfOpen && (
                        <DropShelf
                          open={dropShelfOpen}
                          activeMode={activeMode}
                          daemonOnline={daemonOnline}
                          customization={customization}
                          stagedAttachments={stagedAttachments}
                          attachedIds={attachedIds}
                          queue={shelfQueue}
                          onQueueChange={setShelfQueue}
                          incomingFiles={incomingDropFiles}
                          onClearIncomingFiles={() => setIncomingDropFiles([])}
                          onStagedChange={setStagedAttachments}
                          onToggleAttach={(id) => {
                            cancelWaitingSave(CHANGED_HINT);
                            setAttachedIds((prev) =>
                              prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
                            );
                          }}
                          onClose={() => setDropShelfOpen(false)}
                        />
                      )}
                    </AnimatePresence>
                  </Suspense>

                  {activeMode !== 'group' && (
                    <MagicInput
                      activeMode={activeMode}
                      sendBlockedHint={
                        activeMode === 'message' &&
                        (selectedRecipients.length > 0 ? selectedRecipients : [selectedRecipient]).every(
                          (r) => r.kind === 'self',
                        )
                          ? 'Choose who gets this'
                          : undefined
                      }
                      daemonOnline={daemonOnline}
                      selfIdentity={selfIdentity}
                      localAgents={localAgents}
                      contacts={contacts}
                      selectedRecipient={selectedRecipient}
                      selectedRecipients={selectedRecipients}
                      visibility={visibility}
                      teams={teams}
                      submitting={submitting}
                      customization={customization}
                      attachedFiles={attachedFiles}
                      dropShelfOpen={dropShelfOpen}
                      injectedText={injectedDraft}
                      onToggleDropShelf={() => setDropShelfOpen((o) => !o)}
                      onDetachFile={(id) => {
                        cancelWaitingSave(CHANGED_HINT);
                        setAttachedIds((prev) => prev.filter((x) => x !== id));
                      }}
                      saveNotice={composerSaveNotice}
                      unattachedFileCount={shelfQueue.length}
                      onShowDropShelf={() => setDropShelfOpen(true)}
                      onToggleVoiceTts={() =>
                        updateCustomization({
                          ...customization,
                          voiceTtsEnabled: !customization.voiceTtsEnabled,
                        })
                      }
                      onVoiceActiveChange={(active) => {
                        setVoiceActive(active);
                        if (!submitting && botMood !== 'alert' && botMood !== 'error') {
                          setBotMood(active ? 'listening' : 'idle');
                        }
                      }}
                      onExecuteMicroCommand={handleExecuteMicroCommand}
                      onChangeRecipient={(next) => {
                        cancelWaitingSave(CHANGED_HINT);
                        setSelectedRecipient(next);
                      }}
                      onChangeRecipients={(next) => {
                        cancelWaitingSave(CHANGED_HINT);
                        setSelectedRecipients(next);
                      }}
                      onChangeVisibility={(next) => {
                        cancelWaitingSave(CHANGED_HINT);
                        setVisibility(next);
                      }}
                      onPopoverOpenChange={setAnyPopoverOpen}
                      onTypingChange={(typing) => {
                        setIsTyping(typing);
                        if (!submitting && !voiceActive && botMood !== 'alert' && botMood !== 'error') {
                          setBotMood(typing ? 'listening' : 'idle');
                        }
                      }}
                      onSubmit={handleMagicSubmit}
                    />
                  )}
                </div>

                {/* Mobile PWA Thumb Bottom Bar (< 640px) */}
                {isFullScreenMobile && (
                  <div className="pb-safe relative z-20 border-t border-[var(--border-subtle)] px-2.5 pt-2">
                    <ModeBar
                      activeMode={activeMode}
                      counts={counts}
                      customization={customization}
                      hasRunningHandoff={hasRunningHandoff}
                      variant="mobile-bottom"
                      onSelectMode={setActiveMode}
                    />
                  </div>
                )}
                </div>

                {/* Overlays: Identity Drawer, Command Palette, Settings Modal */}
                <Suspense fallback={null}>
                  <AnimatePresence>
                    {identityOpen && (
                    <IdentityDrawer
                      open={identityOpen}
                      activeMode={activeMode}
                      daemonOnline={daemonOnline}
                      customization={customization}
                      selfIdentity={selfIdentity}
                      authSession={authSession}
                      localAgents={localAgents}
                      contacts={contacts}
                      onClose={() => setIdentityOpen(false)}
                      onAuthSessionChanged={async (session, self) => {
                        setAuthSession(session);
                        if (self) setSelfIdentity(self);
                        if (session.authenticated) {
                          await refreshAll();
                        }
                      }}
                      onUpdateSelf={async (payload) => {
                        if (daemonOnline) {
                          const res = await daemonApi.updateSelfIdentity(payload);
                          setSelfIdentity(res.self);
                        } else {
                          setSelfIdentity((prev) => ({ ...prev, ...payload }));
                        }
                      }}
                      onOtpVerified={(self) => {
                        setSelfIdentity(self);
                        flashMood('happy', 2200);
                        showBanner(`Verified ${self.handle} (${self.email ?? self.actorId})`);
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
                      onImportInviteCard={async (uri, options) => {
                        if (daemonOnline) {
                          const res = await daemonApi.importContactCard(uri, options);
                          setContacts((prev) => [
                            ...prev.filter((c) => c.actorId !== res.contact.actorId),
                            res.contact,
                          ]);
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
                      customization={customization}
                      muted={muted}
                      items={items}
                      contacts={contacts}
                      localAgents={localAgents}
                      onClose={() => setPaletteOpen(false)}
                      onSelectMode={(m) => {
                        setFocusedItemId(null);
                        setActiveMode(m);
                      }}
                      onSelectItem={(item) => {
                        setFocusedItemId(item.id);
                        setActiveMode(item.mode);
                        setRevealCard({ id: item.id, nonce: Date.now() });
                      }}
                      onSelectRecipient={(recipient, mode) => {
                        setSelectedRecipient(recipient);
                        setActiveMode(mode);
                        setVisibility('team_swm');
                      }}
                      onToggleFocusDnd={handleToggleFocusDnd}
                      onOpenCaptures={() => void handleOpenCaptures()}
                      onToggleMute={handleToggleMute}
                      onSyncDkg={async () => {
                        if (daemonOnline) {
                          const res = await daemonApi.syncDkg();
                          if (res.status) setDkgStatus(res.status);
                        }
                        flashMood('happy', 1500);
                      }}
                      onOpenSettings={() => openSettingsAt('general')}
                      onOpenIdentity={() => setIdentityOpen(true)}
                    />
                  )}
                </AnimatePresence>

                <AnimatePresence>
                  {settingsOpen && (
                    <SettingsModal
                      open={settingsOpen}
                      initialSection={settingsSection}
                      activeMode={activeMode}
                      dockSide={dockSide}
                      dkgStatus={dkgStatus}
                      daemonOnline={daemonOnline}
                      servicesHealth={servicesHealth}
                      onRepairServices={handleRepairServices}
                      canInstallPwa={Boolean(installPrompt)}
                      customization={customization}
                      localAgents={localAgents}
                      contacts={contacts}
                      teams={teams}
                      onTeamsAndContactsChanged={refreshAll}
                      onUpdateCustomization={updateCustomization}
                      onClearHistory={handleClearHistory}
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
                      onGuardModeChanged={setGuardMode}
                    />
                  )}
                </AnimatePresence>

                <AnimatePresence>
                  {aboutOpen && (
                    <AboutModal
                      open={aboutOpen}
                      activeMode={activeMode}
                      daemonOnline={daemonOnline}
                      customization={customization}
                      updateStatus={updateStatus}
                      onUpdateStatusChange={setUpdateStatus}
                      onClose={() => setAboutOpen(false)}
                    />
                  )}
                </AnimatePresence>
                </Suspense>
              </motion.main>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* Right-Click Context Menu */}
      <AnimatePresence>
        {contextMenu.open && (
          <ContextMenu
            menu={contextMenu}
            activeMode={activeMode}
            pinned={pinned}
            selfIdentity={selfIdentity}
            customization={customization}
            onClose={() => setContextMenu((m) => ({ ...m, open: false }))}
            onTogglePin={handleTogglePin}
            onRestorePill={collapseToPill}
            onMinimizeMicro={minimizeToMicro}
            onHideToTray={handleHideToTray}
            onStatusToast={showBanner}
          />
        )}
      </AnimatePresence>

      {/* #222: in-app confirmation modal for /clear <target> (replaces unreliable window.confirm in webviews) */}
      {pendingClearTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm clear history"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !clearingHistory) {
              setPendingClearTarget(null);
              showBanner('Clear cancelled. Nothing deleted.');
            }
          }}
          onClick={() => {
            if (clearingHistory) return;
            setPendingClearTarget(null);
            showBanner('Clear cancelled. Nothing deleted.');
          }}
        >
          <div
            className="w-full max-w-sm space-y-3 rounded-2xl border border-white/15 bg-[#12141c] p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-bold text-white">Clear history?</h3>
            <p className="text-xs leading-relaxed text-slate-300">
              Delete{' '}
              {pendingClearTarget === 'all'
                ? 'all chat and handoff history'
                : `all chats and handoffs involving ${pendingClearTarget}`}
              ? This includes items not shown on screen and cannot be undone.
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={clearingHistory}
                onClick={() => {
                  setPendingClearTarget(null);
                  showBanner('Clear cancelled. Nothing deleted.');
                }}
                className="cursor-pointer rounded-xl border border-white/10 bg-white/[0.06] px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-white/[0.12] disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={clearingHistory}
                onClick={() => {
                  const target = pendingClearTarget;
                  if (!target) return;
                  setClearingHistory(true);
                  void handleClearHistory(target)
                    .then((count) => {
                      setPendingClearTarget(null);
                      showBanner(`Cleared ${count} item(s) for ${target}`);
                    })
                    .catch((err) => {
                      setPendingClearTarget(null);
                      showBanner(
                        err instanceof Error ? err.message : 'Failed to clear history',
                        'warning',
                      );
                    })
                    .finally(() => setClearingHistory(false));
                }}
                className="cursor-pointer rounded-xl bg-rose-500 px-3 py-1.5 text-xs font-bold text-white hover:bg-rose-400 disabled:opacity-40"
              >
                {clearingHistory ? 'Deleting…' : 'Delete History'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* #219: mandatory one-time recovery phrase backup (new accounts and upgraded installs) */}
      <RecoveryBackupGate
        daemonOnline={daemonOnline}
        actorId={selfIdentity.actorId}
        expanded={isFullScreenMobile || (expanded && (!inTauri || tauriExpandedReady))}
        onOpenChange={setRecoveryBackupOpen}
        onRequestExpand={handleRequestExpandForRecovery}
      />
    </div>
    </UiCustomizationContext.Provider>
    </MotionPausedContext.Provider>
    </MotionConfig>
  );
}

export default App;
