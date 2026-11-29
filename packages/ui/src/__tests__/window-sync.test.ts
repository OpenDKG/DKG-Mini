// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';

import {
  isExpandedGeometryUndersized,
  needsExpandedGeometryResync,
} from '../lib/windowSync';

describe('isExpandedGeometryUndersized', () => {
  it('treats the pill-sized 76x128 window as undersized for expanded mode', () => {
    expect(isExpandedGeometryUndersized(76, 128)).toBe(true);
  });

  it('treats a narrow 319x696 window as undersized for expanded mode', () => {
    expect(isExpandedGeometryUndersized(319, 696)).toBe(true);
  });

  it('accepts a large 496x696 window as sufficient for expanded mode', () => {
    expect(isExpandedGeometryUndersized(496, 696)).toBe(false);
  });
});

describe('needsExpandedGeometryResync', () => {
  it('requests a resync when running in Tauri in expanded mode with pill geometry', () => {
    expect(needsExpandedGeometryResync(true, 'expanded', 76, 128)).toBe(true);
  });

  it('does not request a resync when expanded geometry is already large enough', () => {
    expect(needsExpandedGeometryResync(true, 'expanded', 496, 696)).toBe(false);
  });

  it('does not request a resync outside the Tauri runtime', () => {
    expect(needsExpandedGeometryResync(false, 'expanded', 76, 128)).toBe(false);
  });

  it('does not request a resync when the window is in pill mode', () => {
    expect(needsExpandedGeometryResync(true, 'pill', 76, 128)).toBe(false);
  });

  it('does not request a resync when the window is in micro mode', () => {
    expect(needsExpandedGeometryResync(true, 'micro', 44, 44)).toBe(false);
  });
});
