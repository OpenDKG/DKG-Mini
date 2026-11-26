import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { MODE_THEMES, type BotMood, type WorkspaceMode } from '@dkg-mini/shared';
import type { DockSide } from '../../lib/tauri';
import { cn } from '../../lib/cn';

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

  useEffect(() => {
    if (mood !== 'idle' && mood !== 'listening' && mood !== 'peeking') return;
    let timeoutId: ReturnType<typeof setTimeout>;
    const scheduleBlink = () => {
      const delay = 3600 + Math.random() * 2400;
      timeoutId = setTimeout(() => {
        setBlinking(true);
        setTimeout(() => setBlinking(false), 140);
        scheduleBlink();
      }, delay);
    };
    scheduleBlink();
    return () => clearTimeout(timeoutId);
  }, [mood]);

  const peekOffsetX = mood === 'peeking' ? (dockSide === 'right' ? -6 : 6) : 0;
  const peekRotate = mood === 'peeking' ? (dockSide === 'right' ? -8 : 8) : 0;

  const bodyAnimate =
    mood === 'error'
      ? { x: [-3, 3, -2.5, 2.5, 0], y: 0, rotate: [0, -3, 3, -2, 0] }
      : mood === 'happy'
        ? { y: [0, -6, 0, -3, 0], scale: [1, 1.07, 0.98, 1.03, 1], rotate: 0, x: 0 }
        : mood === 'alert'
          ? { y: [0, -4, 0], rotate: [-4, 4, -3, 3, 0], x: 0 }
          : mood === 'sending'
            ? { y: [0, -3, 0], rotate: [0, 6, 0], x: [0, 2, 0] }
            : mood === 'peeking'
              ? { x: peekOffsetX, rotate: peekRotate, y: [0, -2, 0] }
              : { y: [0, -3, 0], x: 0, rotate: 0, scale: 1 };

  const bodyTransition =
    mood === 'idle' || mood === 'listening'
      ? { duration: 3, repeat: Infinity, ease: 'easeInOut' as const }
      : mood === 'alert'
        ? { duration: 0.7, repeat: Infinity, ease: 'easeInOut' as const }
        : mood === 'error'
          ? { duration: 0.5, repeat: 1, ease: 'easeInOut' as const }
          : mood === 'happy'
            ? { duration: 0.75, ease: 'easeOut' as const }
            : { type: 'spring' as const, stiffness: 420, damping: 22 };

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
    >
      {/* Ambient mode aura behind bot */}
      <motion.div
        className="pointer-events-none absolute inset-0 rounded-full blur-md"
        animate={{
          opacity:
            mood === 'thinking' || mood === 'alert' || mood === 'happy' || mood === 'listening'
              ? [0.45, 0.88, 0.45]
              : 0.45,
          scale: mood === 'thinking' || mood === 'listening' ? [0.92, 1.16, 0.92] : 1,
        }}
        transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
        style={{ background: glow }}
      />

      <motion.svg
        width={px}
        height={px}
        viewBox="0 0 64 64"
        fill="none"
        className="relative z-10 overflow-visible"
        animate={bodyAnimate}
        transition={bodyTransition}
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
        <motion.path
          d="M9 17V11H15M55 17V11H49M9 49V55H15M55 49V55H49"
          stroke={accent}
          strokeWidth="1.5"
          strokeLinecap="round"
          animate={{
            opacity: mood === 'thinking' || mood === 'listening' ? [0.35, 0.95, 0.35] : 0.32,
            scale: mood === 'thinking' ? [0.97, 1.04, 0.97] : 1,
          }}
          transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
          style={{ transformOrigin: '32px 32px' }}
        />

        {/* Movable glowing antenna */}
        <motion.g
          animate={{
            rotate:
              mood === 'peeking'
                ? [-8, 12, -8]
                : mood === 'thinking'
                  ? [-14, 14, -14]
                  : mood === 'alert'
                    ? [-10, 10, -10]
                    : [-2, 2, -2],
          }}
          transition={{
            duration: mood === 'thinking' || mood === 'alert' ? 0.6 : 2.8,
            repeat: Infinity,
            ease: 'easeInOut',
          }}
          style={{ transformOrigin: '32px 19px' }}
        >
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
          <motion.circle
            cx="32"
            cy="8.5"
            r="3.4"
            fill={mood === 'error' ? '#fb7185' : mood === 'alert' ? '#fbbf24' : accent}
            animate={{ scale: [1, 1.25, 1], opacity: [0.85, 1, 0.85] }}
            transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
            style={{ transformOrigin: '32px 8.5px' }}
          />
          <circle
            cx="32"
            cy="8.5"
            r="6"
            fill={mood === 'error' ? '#fb7185' : accent}
            fillOpacity="0.24"
          />
        </motion.g>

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
        <AnimatePresence>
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
              <motion.line
                x1="8.2"
                y1="31"
                x2="8.2"
                y2="39.5"
                stroke={accent}
                strokeWidth="1.6"
                strokeLinecap="round"
                animate={{ opacity: [0.5, 1, 0.5] }}
                transition={{ duration: 1.8, repeat: Infinity }}
              />
              <motion.line
                x1="55.8"
                y1="31"
                x2="55.8"
                y2="39.5"
                stroke={accent}
                strokeWidth="1.6"
                strokeLinecap="round"
                animate={{ opacity: [0.5, 1, 0.5] }}
                transition={{ duration: 1.8, repeat: Infinity }}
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
              <motion.circle
                key={idx}
                cx={25 + idx * 7}
                cy={35.5}
                r="2.2"
                fill={accent}
                animate={{ y: [0, -4, 0], opacity: [0.5, 1, 0.5] }}
                transition={{
                  duration: 0.75,
                  repeat: Infinity,
                  delay: idx * 0.14,
                  ease: 'easeInOut',
                }}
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
            <motion.ellipse
              cx={mood === 'listening' ? 25.8 : 25}
              cy={34.8}
              rx="2.6"
              ry={blinking ? 0.5 : mood === 'alert' ? 3.4 : 3.1}
              fill={eyeColor}
              animate={{
                cx: mood === 'listening' ? [24.4, 26.2, 25] : 25,
              }}
              transition={{ duration: 1.8, repeat: mood === 'listening' ? Infinity : 0 }}
            />
            <motion.ellipse
              cx={mood === 'listening' ? 39.8 : 39}
              cy={34.8}
              rx="2.6"
              ry={blinking ? 0.5 : mood === 'alert' ? 3.4 : 3.1}
              fill={eyeColor}
              animate={{
                cx: mood === 'listening' ? [38.4, 40.2, 39] : 39,
              }}
              transition={{ duration: 1.8, repeat: mood === 'listening' ? Infinity : 0 }}
            />
            {!blinking && (
              <>
                <circle cx="25.9" cy="33.5" r="0.9" fill="#ffffff" />
                <circle cx="39.9" cy="33.5" r="0.9" fill="#ffffff" />
              </>
            )}
            <path
              d={mood === 'alert' ? 'M29.5 40.5A2.5 2 0 1 1 34.5 40.5' : 'M29 39.8C30.8 41.4 33.2 41.4 35 39.8'}
              stroke={secondary}
              strokeWidth="1.8"
              strokeLinecap="round"
            />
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
              <motion.path
                d="M9 18L10.2 15L11.4 18L14.4 19.2L11.4 20.4L10.2 23.4L9 20.4L6 19.2Z"
                fill="#facc15"
                animate={{ scale: [0.8, 1.2, 0.8], opacity: [0.6, 1, 0.6] }}
                transition={{ duration: 0.9, repeat: Infinity }}
                style={{ transformOrigin: '10px 19px' }}
              />
              <motion.path
                d="M53 14L54 11.5L55 14L57.5 15L55 16L54 18.5L53 16L50.5 15Z"
                fill={accent}
                animate={{ scale: [0.9, 1.25, 0.9], opacity: [0.6, 1, 0.6] }}
                transition={{ duration: 0.8, repeat: Infinity, delay: 0.2 }}
                style={{ transformOrigin: '54px 15px' }}
              />
            </motion.g>
          )}
        </AnimatePresence>

        {/* Sending launch packet / paper plane spark */}
        <AnimatePresence>
          {mood === 'sending' && (
            <motion.g
              initial={{ opacity: 0, x: 0, y: 0, scale: 0.6 }}
              animate={{ opacity: [0, 1, 0], x: [0, 14, 22], y: [0, -14, -22], scale: [0.7, 1.1, 0.8] }}
              transition={{ duration: 0.8, repeat: Infinity }}
            >
              <path
                d="M44 20L54 15L49 25L47 21L44 20Z"
                fill={accent}
                stroke="#ffffff"
                strokeWidth="0.8"
              />
            </motion.g>
          )}
        </AnimatePresence>

        {/* Alert ringing bell beside head */}
        <AnimatePresence>
          {mood === 'alert' && (
            <motion.g
              initial={{ opacity: 0, scale: 0.5 }}
              animate={{ opacity: 1, scale: 1, rotate: [-12, 12, -12] }}
              exit={{ opacity: 0, scale: 0.5 }}
              transition={{ duration: 0.45, repeat: Infinity }}
              style={{ transformOrigin: '54px 16px' }}
            >
              <path
                d="M50 18C50 15.2 51.8 13.5 54 13.5C56.2 13.5 58 15.2 58 18V20.5L59.5 22H48.5L50 20.5V18Z"
                fill="#fbbf24"
                stroke="#fff7ed"
                strokeWidth="0.9"
              />
              <circle cx="54" cy="23.2" r="1.2" fill="#f97316" />
            </motion.g>
          )}
        </AnimatePresence>
      </motion.svg>
    </div>
  );
}
