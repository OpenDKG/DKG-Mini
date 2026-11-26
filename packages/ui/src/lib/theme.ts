import {
  MODE_THEMES,
  WORKSPACE_MODES,
  type StickyColor,
  type WorkspaceMode,
} from '@dkg-mini/shared';

export type ThemeVariant = 'dark' | 'light';

export const SPRING_COZY = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 26,
  mass: 0.8,
};

export const SPRING_GENTLE = {
  type: 'spring' as const,
  stiffness: 300,
  damping: 24,
  mass: 0.9,
};

export interface StickyColorStyle {
  id: StickyColor;
  label: string;
  swatch: string;
  darkBg: string;
  darkBorder: string;
  lightBg: string;
  lightBorder: string;
  accent: string;
}

export const STICKY_PALETTE: Record<StickyColor, StickyColorStyle> = {
  sun: {
    id: 'sun',
    label: 'Sunny Mango',
    swatch: '#facc15',
    darkBg: 'linear-gradient(155deg, rgba(250, 204, 21, 0.18), rgba(251, 146, 60, 0.10))',
    darkBorder: 'rgba(250, 204, 21, 0.36)',
    lightBg: 'linear-gradient(155deg, rgba(254, 240, 138, 0.88), rgba(254, 215, 170, 0.72))',
    lightBorder: 'rgba(234, 179, 8, 0.45)',
    accent: '#eab308',
  },
  peach: {
    id: 'peach',
    label: 'Warm Peach',
    swatch: '#fb923c',
    darkBg: 'linear-gradient(155deg, rgba(251, 146, 60, 0.18), rgba(244, 114, 182, 0.10))',
    darkBorder: 'rgba(251, 146, 60, 0.36)',
    lightBg: 'linear-gradient(155deg, rgba(254, 215, 170, 0.88), rgba(254, 205, 211, 0.70))',
    lightBorder: 'rgba(249, 115, 22, 0.42)',
    accent: '#f97316',
  },
  mint: {
    id: 'mint',
    label: 'Fresh Mint',
    swatch: '#34d399',
    darkBg: 'linear-gradient(155deg, rgba(52, 211, 153, 0.18), rgba(16, 185, 129, 0.09))',
    darkBorder: 'rgba(52, 211, 153, 0.36)',
    lightBg: 'linear-gradient(155deg, rgba(167, 243, 208, 0.85), rgba(209, 250, 229, 0.72))',
    lightBorder: 'rgba(16, 185, 129, 0.42)',
    accent: '#10b981',
  },
  sky: {
    id: 'sky',
    label: 'Sky Cyan',
    swatch: '#38bdf8',
    darkBg: 'linear-gradient(155deg, rgba(56, 189, 248, 0.18), rgba(6, 182, 212, 0.09))',
    darkBorder: 'rgba(56, 189, 248, 0.36)',
    lightBg: 'linear-gradient(155deg, rgba(186, 230, 253, 0.88), rgba(207, 250, 254, 0.74))',
    lightBorder: 'rgba(14, 165, 233, 0.42)',
    accent: '#0284c7',
  },
  rose: {
    id: 'rose',
    label: 'Berry Rose',
    swatch: '#f472b6',
    darkBg: 'linear-gradient(155deg, rgba(244, 114, 182, 0.18), rgba(236, 72, 153, 0.09))',
    darkBorder: 'rgba(244, 114, 182, 0.36)',
    lightBg: 'linear-gradient(155deg, rgba(251, 207, 232, 0.88), rgba(254, 205, 211, 0.72))',
    lightBorder: 'rgba(236, 72, 153, 0.42)',
    accent: '#ec4899',
  },
  lavender: {
    id: 'lavender',
    label: 'Electric Lavender',
    swatch: '#a78bfa',
    darkBg: 'linear-gradient(155deg, rgba(167, 139, 250, 0.20), rgba(139, 92, 246, 0.10))',
    darkBorder: 'rgba(167, 139, 250, 0.38)',
    lightBg: 'linear-gradient(155deg, rgba(221, 214, 254, 0.90), rgba(233, 213, 255, 0.74))',
    lightBorder: 'rgba(139, 92, 246, 0.42)',
    accent: '#8b5cf6',
  },
};

export function getModeStyleVars(mode: WorkspaceMode): Record<string, string> {
  const token = MODE_THEMES[mode];
  return {
    '--mode-accent': token.accentHex,
    '--mode-secondary': token.secondaryHex,
    '--mode-glow': token.glowRgba,
    '--mode-soft-tint': token.softTintRgba,
  };
}

export { MODE_THEMES, WORKSPACE_MODES };
