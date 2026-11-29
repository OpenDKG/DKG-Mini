// SPDX-License-Identifier: GPL-3.0-or-later
import type { WindowDisplayMode } from '@dkg-mini/shared';

/**
 * Smallest logical-pixel footprint that an expanded panel can legitimately have.
 * Anything below this (notably the 76x128 pill) means the native window never
 * received the expanded resize, even though the UI believes it is expanded.
 */
export const EXPANDED_MIN_LOGICAL_WIDTH = 320;
export const EXPANDED_MIN_LOGICAL_HEIGHT = 400;

/**
 * True when the reported window size is too small to be a real expanded window.
 * The classic symptom is the 76x128 pill geometry being reported while the
 * window mode says "expanded": the native resize was clobbered or never applied.
 */
export function isExpandedGeometryUndersized(width: number, height: number): boolean {
  return width < EXPANDED_MIN_LOGICAL_WIDTH || height < EXPANDED_MIN_LOGICAL_HEIGHT;
}

/**
 * True only when we are running inside Tauri, the intended mode is expanded, and
 * the live geometry is still undersized - i.e. the expanded resize must be
 * re-requested (or the panel must not be mounted yet).
 */
export function needsExpandedGeometryResync(
  inTauri: boolean,
  windowMode: WindowDisplayMode,
  width: number,
  height: number,
): boolean {
  return inTauri && windowMode === 'expanded' && isExpandedGeometryUndersized(width, height);
}
