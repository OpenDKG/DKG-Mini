// SPDX-License-Identifier: GPL-3.0-or-later
import { createContext, useContext, useEffect, useState } from 'react';

/** True while the page itself is visible to the user. */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    const sync = () => setVisible(document.visibilityState !== 'hidden');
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
