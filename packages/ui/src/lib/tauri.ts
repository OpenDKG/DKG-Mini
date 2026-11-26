export type DockSide = 'right' | 'left';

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

export async function setTauriDockSide(side: DockSide): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_dock_side', { side });
  } catch (err) {
    console.warn('[tauri] set_dock_side failed:', err);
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
