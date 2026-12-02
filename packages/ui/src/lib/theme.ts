// SPDX-License-Identifier: GPL-3.0-or-later
import type { CSSProperties } from 'react';
import {
  ICON_SHAPES,
  MODE_THEMES,
  WORKSPACE_MODES,
  type IconShape,
  type ModeThemeToken,
  type StickyColor,
  type UiCustomization,
  type WorkspaceMode,
} from '@dkg-mini/shared';

export const SPRING_COZY = {
  type: 'spring' as const,
  stiffness: 380,
  damping: 28,
  mass: 0.85,
};

export const SPRING_GENTLE = {
  type: 'spring' as const,
  stiffness: 300,
  damping: 24,
  mass: 0.9,
};

/*
 * Motion tokens. Springs are kept for physical movement (panel, pill, tab highlight);
 * anything that changes opacity uses a short tween so it never overshoots or trails.
 */
export const EASE_OUT_SOFT: [number, number, number, number] = [0.22, 1, 0.36, 1];
export const EASE_IN: [number, number, number, number] = [0.4, 0, 1, 1];

/** Near critically damped (damping ratio 1.0): the tab highlight arrives without wobble. */
export const SPRING_TAB = {
  type: 'spring' as const,
  stiffness: 500,
  damping: 40,
  mass: 0.8,
};

export const TAB_ENTER = { duration: 0.18, ease: EASE_OUT_SOFT };
export const TAB_EXIT = { duration: 0.09, ease: EASE_IN };
export const OVERLAY_ENTER = { duration: 0.16, ease: 'easeOut' as const };
export const OVERLAY_EXIT = { duration: 0.11, ease: 'easeIn' as const };
export const TOAST_ENTER = { duration: 0.22, ease: 'easeOut' as const };
export const TOAST_EXIT = { duration: 0.15, ease: 'easeIn' as const };
export const SHELF_ENTER = { duration: 0.18, ease: 'easeOut' as const };
export const SHELF_EXIT = { duration: 0.13, ease: 'easeIn' as const };

export const ACCENT_PRESETS = [
  '#34d399', // Emerald
  '#38bdf8', // Cyan Sky
  '#a78bfa', // Electric Violet
  '#f472b6', // Neon Rose
  '#facc15', // Solar Gold
  '#fb923c', // Amber Coral
  '#22d3ee', // Hyper Teal
  '#fb7185', // Crimson Pink
] as const;

export const UI_SCALES = ['compact', 'comfortable', 'large'] as const;
export type UiScaleOption = (typeof UI_SCALES)[number];

export const UI_SCALE_FACTORS: Record<UiScaleOption, number> = {
  compact: 1.0,
  comfortable: 1.12,
  large: 1.25,
};

export const UI_CUSTOMIZATION_KEY = 'dkg-mini-ui-customization-v2';

export const DEFAULT_UI_CUSTOMIZATION: UiCustomization = {
  iconShape: 'squircle',
  uiScale: 'comfortable',
  customModeAccents: {},
  globalAccentOverride: undefined,
  hoverExpandEnabled: true,
  hoverExpandDelayMs: 150,
  hoverCollapseDelayMs: 420,
  focusDndMode: false,
  voiceTtsEnabled: false,
};

export function loadUiCustomization(): UiCustomization {
  if (typeof window === 'undefined') return DEFAULT_UI_CUSTOMIZATION;
  try {
    const raw = window.localStorage.getItem(UI_CUSTOMIZATION_KEY);
    if (!raw) return DEFAULT_UI_CUSTOMIZATION;
    const parsed = JSON.parse(raw) as Partial<UiCustomization>;
    const iconShape =
      parsed.iconShape && ICON_SHAPES.includes(parsed.iconShape)
        ? parsed.iconShape
        : DEFAULT_UI_CUSTOMIZATION.iconShape;
    const uiScale =
      parsed.uiScale && UI_SCALES.includes(parsed.uiScale)
        ? parsed.uiScale
        : DEFAULT_UI_CUSTOMIZATION.uiScale;
    return {
      ...DEFAULT_UI_CUSTOMIZATION,
      ...parsed,
      iconShape,
      uiScale,
      customModeAccents: parsed.customModeAccents ?? {},
    };
  } catch {
    return DEFAULT_UI_CUSTOMIZATION;
  }
}

export function saveUiCustomization(next: UiCustomization): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(UI_CUSTOMIZATION_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
    };
  }
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return {
      r: parseInt(clean[0] + clean[0], 16),
      g: parseInt(clean[1] + clean[1], 16),
      b: parseInt(clean[2] + clean[2], 16),
    };
  }
  return null;
}

function darkenHex(hex: string, factor = 0.82): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  const r = Math.max(0, Math.min(255, Math.round(rgb.r * factor)));
  const g = Math.max(0, Math.min(255, Math.round(rgb.g * factor)));
  const b = Math.max(0, Math.min(255, Math.round(rgb.b * factor)));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

export function resolveModeTheme(
  mode: WorkspaceMode,
  customization?: UiCustomization,
): ModeThemeToken {
  const base = MODE_THEMES[mode];
  const override =
    customization?.globalAccentOverride?.trim() ||
    customization?.customModeAccents?.[mode]?.trim();

  if (!override) return base;
  const rgb = hexToRgb(override);
  if (!rgb) return base;

  return {
    ...base,
    accentHex: override,
    secondaryHex: darkenHex(override, 0.82),
    glowRgba: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.34)`,
    softTintRgba: `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.13)`,
  };
}

export function getIconShapeStyle(shape: IconShape): CSSProperties {
  switch (shape) {
    case 'orb':
      return { borderRadius: '9999px' };
    case 'hex':
      return {
        clipPath: 'polygon(50% 0%, 95% 24%, 95% 76%, 50% 100%, 5% 76%, 5% 24%)',
        borderRadius: '6px',
      };
    case 'pebble':
      return { borderRadius: '44% 56% 52% 48% / 48% 42% 58% 52%' };
    case 'squircle':
    default:
      return { borderRadius: '14px' };
  }
}

export interface StickyColorStyle {
  id: StickyColor;
  label: string;
  swatch: string;
  darkBg: string;
  darkBorder: string;
  accent: string;
}

export const STICKY_PALETTE: Record<StickyColor, StickyColorStyle> = {
  sun: {
    id: 'sun',
    label: 'Sunny Mango',
    swatch: '#facc15',
    darkBg: 'linear-gradient(155deg, rgba(250, 204, 21, 0.17), rgba(251, 146, 60, 0.09))',
    darkBorder: 'rgba(250, 204, 21, 0.36)',
    accent: '#eab308',
  },
  peach: {
    id: 'peach',
    label: 'Warm Peach',
    swatch: '#fb923c',
    darkBg: 'linear-gradient(155deg, rgba(251, 146, 60, 0.17), rgba(244, 114, 182, 0.09))',
    darkBorder: 'rgba(251, 146, 60, 0.36)',
    accent: '#f97316',
  },
  mint: {
    id: 'mint',
    label: 'Fresh Mint',
    swatch: '#34d399',
    darkBg: 'linear-gradient(155deg, rgba(52, 211, 153, 0.17), rgba(16, 185, 129, 0.08))',
    darkBorder: 'rgba(52, 211, 153, 0.36)',
    accent: '#10b981',
  },
  sky: {
    id: 'sky',
    label: 'Sky Cyan',
    swatch: '#38bdf8',
    darkBg: 'linear-gradient(155deg, rgba(56, 189, 248, 0.17), rgba(6, 182, 212, 0.08))',
    darkBorder: 'rgba(56, 189, 248, 0.36)',
    accent: '#0284c7',
  },
  rose: {
    id: 'rose',
    label: 'Berry Rose',
    swatch: '#f472b6',
    darkBg: 'linear-gradient(155deg, rgba(244, 114, 182, 0.17), rgba(236, 72, 153, 0.08))',
    darkBorder: 'rgba(244, 114, 182, 0.36)',
    accent: '#ec4899',
  },
  lavender: {
    id: 'lavender',
    label: 'Electric Lavender',
    swatch: '#a78bfa',
    darkBg: 'linear-gradient(155deg, rgba(167, 139, 250, 0.18), rgba(139, 92, 246, 0.09))',
    darkBorder: 'rgba(167, 139, 250, 0.38)',
    accent: '#8b5cf6',
  },
};

export function getModeStyleVars(
  mode: WorkspaceMode,
  customization?: UiCustomization,
): Record<string, string> {
  const token = resolveModeTheme(mode, customization);
  return {
    '--mode-accent': token.accentHex,
    '--mode-secondary': token.secondaryHex,
    '--mode-glow': token.glowRgba,
    '--mode-soft-tint': token.softTintRgba,
  };
}

export { ICON_SHAPES, MODE_THEMES, WORKSPACE_MODES };
