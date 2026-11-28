// SPDX-License-Identifier: GPL-3.0-or-later
import { createContext, useContext, useEffect, useState } from 'react';

/** Non-hook probe so the same rule is used for the initial state and for updates. */
function readDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

/** True while the page itself is visible to the user. */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(readDocumentVisible);
  useEffect(() => {
    // Under a Node test environment there is no document: stay at the initial value.
    if (typeof document === 'undefined') return;
    const sync = () => setVisible(readDocumentVisible());
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);
  return visible;
}

/**
 * True when nothing may animate: the page is hidden or the app window is hidden to tray.
 * Components with their own timers (mascot blink, view clocks) stop while this is true.
 */
export const MotionPausedContext = createContext(false);

export function useMotionPaused(): boolean {
  return useContext(MotionPausedContext);
}
