// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { MODE_THEMES, type BotMood, type WorkspaceMode } from '@dkg-mini/shared';
import type { DockSide } from '../../lib/tauri';
import { cn } from '../../lib/cn';
import { useMotionPaused } from '../../lib/visibility';

interface PocketBotProps {
  mood: BotMood;
  mode: WorkspaceMode;
  size?: 'sm' | 'md' | 'lg';
  dockSide?: DockSide;
  focusDnd?: boolean;
  accentHex?: string;
  secondaryHex?: string;
  glowRgba?: string;
  className?: string;
}

/*
 * Movement is plain CSS (see `pb-*` in index.css): idle plays two cycles and rests, and every
 * mood change is one short gesture. Nothing here runs JavaScript per frame. The body, the
 * antenna and the aura are separate HTML layers so their transforms stay on the compositor.
 */
const SIZE_MAP = {
  sm: 36,
  md: 46,
  lg: 64,
};

export function PocketBot({
  mood,
  mode,
  size = 'md',
  dockSide = 'right',
  focusDnd = false,
  accentHex,
  secondaryHex,
  glowRgba,
  className,
}: PocketBotProps) {
  const [blinking, setBlinking] = useState(false);
  const baseTheme = MODE_THEMES[mode];
  const accent = accentHex ?? baseTheme.accentHex;
  const secondary = secondaryHex ?? baseTheme.secondaryHex;
  const glow = glowRgba ?? baseTheme.glowRgba;
  const px = SIZE_MAP[size];
  const paused = useMotionPaused();
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    if (paused || reducedMotion) return;
    if (mood !== 'idle' && mood !== 'listening' && mood !== 'peeking') return;
    let timeoutId: ReturnType<typeof setTimeout>;
    let reopenId: ReturnType<typeof setTimeout>;
    const scheduleBlink = () => {
      const delay = 6000 + Math.random() * 4000;
      timeoutId = setTimeout(() => {
        setBlinking(true);
        reopenId = setTimeout(() => setBlinking(false), 140);
        scheduleBlink();
      }, delay);
    };
    scheduleBlink();
    return () => {
      clearTimeout(timeoutId);
      clearTimeout(reopenId);
      setBlinking(false);
    };
  }, [mood, paused, reducedMotion]);

  // Peeking leans and looks toward the screen, away from the docked edge.
  const peekSign = dockSide === 'right' ? -1 : 1;
  const gazeX = mood === 'peeking' ? peekSign * 2.2 : 0;
  const eyeRx = mood === 'listening' ? 3 : 2.6;
  const eyeRy = blinking ? 0.5 : mood === 'listening' ? 3.9 : mood === 'alert' ? 3.4 : 3.1;
  const antennaTip = mood === 'error' ? '#fb7185' : mood === 'alert' ? '#fbbf24' : accent;

  const eyeColor =
    mood === 'error'
      ? '#fb7185'
      : mood === 'alert'
        ? '#fbbf24'
        : accent;

  return (
    <div
      className={cn('relative inline-flex items-center justify-center select-none', className)}
      style={{ width: px, height: px }}
      aria-label={`PocketBot mood: ${mood}${focusDnd ? ' (Focus DND)' : ''}`}
      data-mood={mood}
    >
      {/* Ambient mode aura behind bot */}
      <div
        aria-hidden="true"
        className={cn('pointer-events-none absolute inset-0 rounded-full blur-md pb-aura', `pb-aura--${mood}`)}
        style={{ background: glow }}
      />

      <div
        className={cn('relative z-10 pb-body', `pb-body--${mood}`)}
        style={{ width: px, height: px, ['--pb-side' as string]: peekSign }}
      >
      {/* Movable glowing antenna, on its own layer behind the head */}
      <div aria-hidden="true" className={cn('pointer-events-none absolute inset-0 pb-antenna', `pb-antenna--${mood}`)}>
        <svg width={px} height={px} viewBox="0 0 64 64" fill="none" className="overflow-visible">
          <line
            x1="32"
            y1="19"
            x2="32"
            y2="10"
            stroke="#cbd5e1"
            strokeOpacity="0.85"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <circle cx="32" cy="8.5" r="3.4" fill={antennaTip} />
          <circle cx="32" cy="8.5" r="6" fill={mood === 'error' ? '#fb7185' : accent} fillOpacity="0.24" />
        </svg>
      </div>

      <svg
        width={px}
        height={px}
        viewBox="0 0 64 64"
        fill="none"
        className="relative overflow-visible"
      >
        <defs>
          <linearGradient id={`bot-shell-${mode}`} x1="12" y1="16" x2="52" y2="56" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#2d3559" />
            <stop offset="100%" stopColor="#161a30" />
          </linearGradient>
          <linearGradient id={`bot-visor-${mode}`} x1="16" y1="26" x2="48" y2="46" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#090d1a" />
            <stop offset="100%" stopColor="#12182e" />
          </linearGradient>
        </defs>

        {/* Axiom corner reticle ticks around bot when thinking or active */}
        <path
          d="M9 17V11H15M55 17V11H49M9 49V55H15M55 49V55H49"
          stroke={accent}
          strokeWidth="1.5"
          strokeLinecap="round"
          className={cn('pb-reticle', `pb-reticle--${mood}`)}
          opacity={mood === 'thinking' || mood === 'listening' ? 0.9 : 0.32}
        />

        {/* Listening pose: sound arcs arriving on both sides */}
        {mood === 'listening' && (
          <g className="pb-arcs" stroke={accent} strokeLinecap="round" fill="none">
            <path d="M6 29C3.6 33 3.6 39 6 43" strokeWidth="2.2" />
            <path d="M1.8 26C-2 32 -2 40 1.8 46" strokeWidth="1.8" strokeOpacity="0.6" />
            <path d="M58 29C60.4 33 60.4 39 58 43" strokeWidth="2.2" />
            <path d="M62.2 26C66 32 66 40 62.2 46" strokeWidth="1.8" strokeOpacity="0.6" />
          </g>
        )}

        {/* Side ear pods */}
        <rect x="8.5" y="30" width="4.5" height="12" rx="2.25" fill={secondary} fillOpacity="0.85" />
        <rect x="51" y="30" width="4.5" height="12" rx="2.25" fill={secondary} fillOpacity="0.85" />

        {/* Squircle bot head/body */}
        <rect
          x="12"
          y="19"
          width="40"
          height="34"
          rx="14"
          fill={`url(#bot-shell-${mode})`}
          stroke="rgba(255,255,255,0.24)"
          strokeWidth="1.5"
        />

        {/* Specular top highlight */}
        <path
          d="M21 21.5H43"
          stroke="rgba(255,255,255,0.35)"
          strokeWidth="1.2"
          strokeLinecap="round"
        />

        {/* Cute glowing Focus/DND Headphones */}
        <AnimatePresence initial={false}>
          {focusDnd && (
            <motion.g
              initial={{ opacity: 0, scale: 0.85 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.85 }}
              style={{ transformOrigin: '32px 34px' }}
            >
              {/* Over-ear headband */}
              <path
                d="M10.5 34C10.5 19.8 19.5 13 32 13C44.5 13 53.5 19.8 53.5 34"
                stroke="#e2e8f0"
                strokeWidth="2.8"
                strokeLinecap="round"
              />
              <path
                d="M11 33.5C11 20.5 19.8 13.8 32 13.8C44.2 13.8 53 20.5 53 33.5"
                stroke={accent}
                strokeWidth="1.1"
                strokeLinecap="round"
                strokeOpacity="0.9"
              />
              {/* Left & Right glowing cushioned earcups */}
              <rect
                x="5.5"
                y="27"
                width="7.5"
                height="16.5"
                rx="3.75"
                fill="#0f172a"
                stroke={accent}
                strokeWidth="1.8"
              />
              <rect
                x="51"
                y="27"
                width="7.5"
                height="16.5"
                rx="3.75"
                fill="#0f172a"
                stroke={accent}
                strokeWidth="1.8"
              />
              <line
                x1="8.2"
                y1="31"
                x2="8.2"
                y2="39.5"
                stroke={accent}
                strokeWidth="1.6"
                strokeLinecap="round"
              />
              <line
                x1="55.8"
                y1="31"
                x2="55.8"
                y2="39.5"
                stroke={accent}
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </motion.g>
          )}
        </AnimatePresence>

        {/* Dark glass visor */}
        <rect
          x="16.5"
          y="25.5"
          width="31"
          height="20.5"
          rx="8.5"
          fill={`url(#bot-visor-${mode})`}
          stroke={mood === 'error' ? '#fb7185' : accent}
          strokeOpacity="0.72"
          strokeWidth="1.3"
        />

        {/* Cheeks blush */}
        <circle cx="20.5" cy="40" r="2" fill="#f472b6" fillOpacity={mood === 'happy' ? 0.72 : 0.35} />
        <circle cx="43.5" cy="40" r="2" fill="#f472b6" fillOpacity={mood === 'happy' ? 0.72 : 0.35} />

        {/* Expressive visor face by mood */}
        {mood === 'thinking' ? (
          <g>
            {[0, 1, 2].map((idx) => (
              <circle
                key={idx}
                cx={25 + idx * 7}
                cy={35.5}
                r="2.2"
                fill={accent}
                className="pb-dot"
                style={{ animationDelay: `${idx * 140}ms` }}
              />
            ))}
          </g>
        ) : mood === 'happy' ? (
          <g>
            <path
              d="M22.5 35.5C23.8 32.8 26.8 32.8 28 35.5"
              stroke={accent}
              strokeWidth="2.3"
              strokeLinecap="round"
            />
            <path
              d="M36 35.5C37.2 32.8 40.2 32.8 41.5 35.5"
              stroke={accent}
              strokeWidth="2.3"
              strokeLinecap="round"
            />
            <path
              d="M28.5 39.5C30.5 41.8 33.5 41.8 35.5 39.5"
              stroke="#34d399"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </g>
        ) : mood === 'error' ? (
          <g>
            <path d="M23 32.5L27.5 37M27.5 32.5L23 37" stroke="#fb7185" strokeWidth="2" strokeLinecap="round" />
            <circle cx="38.5" cy="34.8" r="2.6" stroke="#fb7185" strokeWidth="1.8" />
            <circle cx="38.5" cy="34.8" r="0.8" fill="#fb7185" />
            <path d="M28 41Q32 38.8 36 41" stroke="#fb7185" strokeWidth="1.7" strokeLinecap="round" />
          </g>
        ) : (
          <g>
            <ellipse cx={25 + gazeX} cy={34.8} rx={eyeRx} ry={eyeRy} fill={eyeColor} />
            <ellipse cx={39 + gazeX} cy={34.8} rx={eyeRx} ry={eyeRy} fill={eyeColor} />
            {!blinking && (
              <>
                <circle cx={25.9 + gazeX * 1.3} cy={33.5} r="0.9" fill="#ffffff" />
                <circle cx={39.9 + gazeX * 1.3} cy={33.5} r="0.9" fill="#ffffff" />
              </>
            )}
            {mood === 'peeking' && (
              // One raised brow on the leading eye: curious, readable even at pill size.
              <path
                d={peekSign < 0 ? 'M19.8 30.2C21.4 28.4 24 28 26 28.8' : 'M38 28.8C40 28 42.6 28.4 44.2 30.2'}
                stroke={accent}
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            )}
            {mood === 'listening' ? (
              <ellipse cx="32" cy="41" rx="2.1" ry="1.9" stroke={secondary} strokeWidth="1.6" />
            ) : (
              <path
                d={mood === 'alert' ? 'M29.5 40.5A2.5 2 0 1 1 34.5 40.5' : 'M29 39.8C30.8 41.4 33.2 41.4 35 39.8'}
                stroke={secondary}
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            )}
          </g>
        )}

        {/* Happy sparkles */}
        <AnimatePresence>
          {mood === 'happy' && (
            <motion.g
              initial={{ opacity: 0, scale: 0.4 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.4 }}
            >
              <path
                d="M9 18L10.2 15L11.4 18L14.4 19.2L11.4 20.4L10.2 23.4L9 20.4L6 19.2Z"
                fill="#facc15"
                className="pb-spark"
              />
              <path
                d="M53 14L54 11.5L55 14L57.5 15L55 16L54 18.5L53 16L50.5 15Z"
                fill={accent}
                className="pb-spark"
                style={{ animationDelay: '120ms' }}
              />
            </motion.g>
          )}
        </AnimatePresence>

        {/* Sending launch packet / paper plane spark: one flight */}
        {mood === 'sending' && (
          <g className="pb-plane">
            <path d="M44 20L54 15L49 25L47 21L44 20Z" fill={accent} stroke="#ffffff" strokeWidth="0.8" />
          </g>
        )}

        {/* Alert ringing bell beside head */}
        <AnimatePresence>
          {mood === 'alert' && (
            <motion.g
              initial={{ opacity: 0, scale: 0.5 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.5 }}
              style={{ transformOrigin: '54px 16px' }}
            >
            <g className="pb-bell">
              <path
                d="M50 18C50 15.2 51.8 13.5 54 13.5C56.2 13.5 58 15.2 58 18V20.5L59.5 22H48.5L50 20.5V18Z"
                fill="#fbbf24"
                stroke="#fff7ed"
                strokeWidth="0.9"
              />
              <circle cx="54" cy="23.2" r="1.2" fill="#f97316" />
            </g>
            </motion.g>
          )}
        </AnimatePresence>
      </svg>
      </div>
    </div>
  );
}
