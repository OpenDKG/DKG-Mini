// SPDX-License-Identifier: GPL-3.0-or-later
import type { WindowDisplayMode } from '@dkg-mini/shared';

export type DockSide = 'right' | 'left';

export interface WindowAnchorState {
  dockSide: DockSide;
  snapped: boolean;
  anchorYRatio: number;
}

interface RawWindowAnchorState {
  dock_side: string;
  snapped: boolean;
  anchor_y_ratio: number;
}

function normalizeAnchorState(raw: RawWindowAnchorState): WindowAnchorState {
  return {
    dockSide: raw.dock_side === 'left' ? 'left' : 'right',
    snapped: Boolean(raw.snapped),
    anchorYRatio:
      typeof raw.anchor_y_ratio === 'number' && Number.isFinite(raw.anchor_y_ratio)
        ? Math.min(1, Math.max(0, raw.anchor_y_ratio))
        : 0.5,
  };
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function setTauriPanelExpanded(expanded: boolean, dockSide: DockSide): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_panel_expanded', { expanded, dockSide });
  } catch (err) {
    console.warn('[tauri] set_panel_expanded failed:', err);
  }
}

/** The native window after a mode change. width/height logical px, x/y physical px. */
export interface WindowGeometry {
  mode: string;
  width: number;
  height: number;
  x: number;
  y: number;
  scaleFactor: number;
  /** False: timed out (400 ms), the window manager kept another size, or a newer call won. */
  applied: boolean;
  source: 'ui' | 'shell';
  seq: number;
}

/**
 * Applies a window mode and resolves once the native window really has the new size
 * (src-tauri/src/window_sync.rs). Mount the new mode's content after this resolves.
 * Calls are applied in call order; a superseded call resolves with applied: false.
 */
export async function setTauriWindowMode(
  mode: WindowDisplayMode,
  dockSide?: DockSide,
): Promise<WindowGeometry | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const ticket = await invoke<{ mode: string; seq: number }>('set_window_mode', {
      mode,
      dockSide: dockSide ?? null,
    });
    return await invoke<WindowGeometry>('wait_window_geometry', { seq: ticket.seq });
  } catch (err) {
    console.warn('[tauri] set_window_mode failed:', err);
    return null;
  }
}

/** After every applied mode change, from the UI or the shell (tray, shortcut). */
export async function listenTauriWindowGeometryApplied(
  handler: (geometry: WindowGeometry) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    return await listen<WindowGeometry>('window-geometry-applied', (event) => handler(event.payload));
  } catch (err) {
    console.warn('[tauri] listen(window-geometry-applied) failed:', err);
    return () => {};
  }
}

/** Before a shell-started resize (tray, shortcut), so the UI can hide old content first. */
export async function listenTauriWindowModeChanging(
  handler: (mode: string) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    return await listen<{ mode: string }>('window-mode-changing', (event) => handler(event.payload.mode));
  } catch (err) {
    console.warn('[tauri] listen(window-mode-changing) failed:', err);
    return () => {};
  }
}

export async function startTauriWindowDrag(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('start_window_drag');
  } catch (err) {
    console.warn('[tauri] start_window_drag failed:', err);
  }
}

export async function getTauriWindowPosition(): Promise<[number, number] | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<[number, number]>('get_window_position');
  } catch (err) {
    console.warn('[tauri] get_window_position failed:', err);
    return null;
  }
}

export async function setTauriWindowPosition(x: number, y: number): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_window_position', { x: Math.round(x), y: Math.round(y) });
  } catch (err) {
    console.warn('[tauri] set_window_position failed:', err);
  }
}

export async function hideTauriToTray(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('hide_to_tray');
  } catch (err) {
    console.warn('[tauri] hide_to_tray failed:', err);
  }
}

export async function readTauriClipboardText(): Promise<string> {
  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<string>('read_clipboard_text');
    } catch (err) {
      console.warn('[tauri] read_clipboard_text failed:', err);
    }
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return '';
    }
  }
  return '';
}

export async function writeTauriClipboardText(text: string): Promise<boolean> {
  if (!text) return false;
  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('write_clipboard_text', { text });
      return true;
    } catch (err) {
      console.warn('[tauri] write_clipboard_text failed:', err);
    }
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function setTauriPillSize(width: number, height: number): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_pill_compact_size', { width, height });
  } catch (err) {
    console.warn('[tauri] set_pill_compact_size failed:', err);
  }
}

/** A selection in 0..1 units of the monitor the overlay covers (see lib/capture.ts). */
export interface NativeCaptureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TauriCaptureResult {
  /** File name inside the shared Captures folder. No pixels cross the IPC boundary. */
  fileName: string;
  width: number;
  height: number;
  sizeBytes: number;
}

/**
 * Takes a native screenshot of the monitor the window is on (optionally one
 * region of it) and writes it straight into Captures/. Returns null when this
 * platform has no native backend yet, so the caller can use getDisplayMedia.
 * `keepHidden` leaves the window hidden afterwards (the caller switches mode).
 */
export async function captureTauriScreen(
  region?: NativeCaptureRegion,
  keepHidden = false,
): Promise<TauriCaptureResult | null> {
  if (!isTauriRuntime()) return null;
  const { invoke } = await import('@tauri-apps/api/core');
  try {
    const res = await invoke<{ file_name: string; width: number; height: number; size_bytes: number }>(
      'capture_screen',
      { region: region ?? null, keepHidden },
    );
    return { fileName: res.file_name, width: res.width, height: res.height, sizeBytes: res.size_bytes };
  } catch (err) {
    if (String(err).includes('USE_WEBVIEW_CAPTURE')) return null;
    throw err instanceof Error ? err : new Error(String(err));
  }
}

export async function openTauriCapturesFolder(path?: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('open_captures_folder', { path: path ?? null });
  } catch (err) {
    console.warn('[tauri] open_captures_folder failed:', err);
    return null;
  }
}

export async function setTauriDockSide(side: DockSide): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_dock_side', { side });
  } catch (err) {
    console.warn('[tauri] set_dock_side failed:', err);
  }
}

export async function snapTauriAfterDrag(): Promise<WindowAnchorState | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const res = await invoke<RawWindowAnchorState>('snap_after_drag');
    return normalizeAnchorState(res);
  } catch (err) {
    console.warn('[tauri] snap_after_drag failed:', err);
    return null;
  }
}

export async function isCursorInsideTauriWindow(paddingLogical?: number): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('is_cursor_inside_window', {
      paddingLogical: paddingLogical ?? null,
    });
  } catch (err) {
    console.warn('[tauri] is_cursor_inside_window failed:', err);
    return false;
  }
}

export async function quitTauriApp(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('quit_app');
  } catch (err) {
    console.warn('[tauri] quit_app failed:', err);
  }
}

export async function getTauriAutostart(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('get_autostart_enabled');
  } catch (err) {
    console.warn('[tauri] get_autostart_enabled failed:', err);
    return false;
  }
}

export async function setTauriAutostart(enabled: boolean): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<boolean>('set_autostart_enabled', { enabled });
}

export async function getTauriSilentTrayMode(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('get_silent_tray_mode');
  } catch (err) {
    console.warn('[tauri] get_silent_tray_mode failed:', err);
    return false;
  }
}

export async function setTauriSilentTrayMode(enabled: boolean): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<boolean>('set_silent_tray_mode', { enabled });
}

export async function setTauriUiScale(scale: number): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_ui_scale', { scale });
  } catch (err) {
    console.warn('[tauri] set_ui_scale failed:', err);
  }
}

export async function getTauriWindowAnchorState(): Promise<WindowAnchorState | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const res = await invoke<RawWindowAnchorState>('get_window_anchor_state');
    return normalizeAnchorState(res);
  } catch (err) {
    console.warn('[tauri] get_window_anchor_state failed:', err);
    return null;
  }
}

export async function notifyUser(title: string, body: string): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('notify_user', { title, body });
      return;
    } catch (err) {
      console.warn('[tauri] notify_user failed:', err);
    }
  }

  if (typeof window !== 'undefined' && 'Notification' in window) {
    if (Notification.permission === 'granted') {
      new Notification(title, { body, icon: '/pocketbot-icon.svg' });
    } else if (Notification.permission === 'default') {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        new Notification(title, { body, icon: '/pocketbot-icon.svg' });
      }
    }
  }
}

export async function listenTauriTogglePanel(handler: () => void): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen('toggle-panel', () => {
      handler();
    });
    return unlisten;
  } catch (err) {
    console.warn('[tauri] listen(toggle-panel) failed:', err);
    return () => {};
  }
}

export async function listenTauriDockSideChanged(
  handler: (side: DockSide) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen<string>('dock-side-changed', (event) => {
      const side: DockSide | null =
        event.payload === 'left' ? 'left' : event.payload === 'right' ? 'right' : null;
      if (side) handler(side);
    });
    return unlisten;
  } catch (err) {
    console.warn('[tauri] listen(dock-side-changed) failed:', err);
    return () => {};
  }
}

export async function listenTauriWindowModeChanged(
  handler: (mode: WindowDisplayMode) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen<string>('window-mode-changed', (event) => {
      const p = event.payload;
      if (p === 'expanded' || p === 'pill' || p === 'micro' || p === 'hidden') {
        handler(p);
      }
    });
    return unlisten;
  } catch (err) {
    console.warn('[tauri] listen(window-mode-changed) failed:', err);
    return () => {};
  }
}

export async function listenTauriOpenCaptures(
  handler: (path?: string) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen<string | undefined>('open-captures', (event) => {
      handler(typeof event.payload === 'string' ? event.payload : undefined);
    });
    return unlisten;
  } catch (err) {
    console.warn('[tauri] listen(open-captures) failed:', err);
    return () => {};
  }
}

export async function openExternalUrl(url: string): Promise<boolean> {
  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('open_external_url', { url });
      return true;
    } catch (err) {
      console.warn('[tauri] open_external_url failed:', err);
      return false;
    }
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  }
  return false;
}

/** The global show/hide shortcut as the shell registered it (see src-tauri/src/shortcut.rs). */
export interface GlobalShortcutStatus {
  /** The user's choice; "Off" disables it. */
  requested: string;
  /** What is registered now, or null. */
  active: string | null;
  /** Conflict or "not available" text to show the user, or null. */
  message: string | null;
  /** False on Wayland, where no global shortcut can be registered. */
  supported: boolean;
  choices: string[];
}

export async function getTauriGlobalShortcut(): Promise<GlobalShortcutStatus | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<GlobalShortcutStatus | null>('global_shortcut_status');
  } catch (err) {
    console.warn('[tauri] global_shortcut_status failed:', err);
    return null;
  }
}

/** Saves and registers a shortcut (e.g. "Ctrl+Alt+Space" or "Off"); rejects invalid input. */
export async function setTauriGlobalShortcut(shortcut: string): Promise<GlobalShortcutStatus> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<GlobalShortcutStatus>('set_global_shortcut', { shortcut });
}

export async function listenTauriGlobalShortcutChanged(
  handler: (status: GlobalShortcutStatus) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    return await listen<GlobalShortcutStatus>('global-shortcut-changed', (event) => handler(event.payload));
  } catch (err) {
    console.warn('[tauri] listen(global-shortcut-changed) failed:', err);
    return () => {};
  }
}
