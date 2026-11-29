// SPDX-License-Identifier: GPL-3.0-or-later
import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  running?: boolean;
  color?: string;
  size?: number;
}

export function HandoffIcon({ active, hovered, running, color = 'currentColor', size = 18 }: IconProps) {
  const animate = active || hovered || running;
  return (
    <motion.svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className="overflow-visible"
      animate={
        hovered
          ? { rotate: [-6, 6, -2, 0], scale: 1.12 }
          : running || active
            ? { scale: [1, 1.06, 1] }
            : { rotate: 0, scale: 1 }
      }
      transition={
        hovered
          ? { type: 'spring', stiffness: 460, damping: 14 }
          : running || active
            ? { duration: 0.9, repeat: running ? Infinity : 1, ease: 'easeInOut' }
            : { duration: 0.2 }
      }
      style={active || running ? { filter: `drop-shadow(0 0 7px ${color}99)` } : undefined}
    >
      <circle
        cx="6.5"
        cy="17"
        r="3"
        fill={active ? color : 'none'}
        fillOpacity={active ? 0.28 : 0}
        stroke={color}
        strokeWidth="1.75"
      />
      <circle
        cx="17.5"
        cy="7"
        r="3"
        fill={active ? color : 'none'}
        fillOpacity={active ? 0.28 : 0}
        stroke={color}
        strokeWidth="1.75"
      />
      <path
        d="M8.8 14.8C10.5 12.2 12.6 10.3 15.2 9.1"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeDasharray="2.5 2.5"
      />
      <motion.circle
        r="2.1"
        fill={color}
        initial={false}
        animate={
          animate
            ? {
                cx: [6.5, 12, 17.5],
                cy: [17, 11.5, 7],
                opacity: [0.35, 1, 0.35],
                scale: [0.85, 1.3, 0.9],
              }
            : { cx: 12, cy: 12, opacity: 0 }
        }
        transition={{ duration: running ? 0.65 : 0.9, repeat: running ? Infinity : animate ? 1 : 0, ease: 'easeInOut' }}
      />
      <path
        d="M13 5.5H17.5V10"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.6"
      />
    </motion.svg>
  );
}
