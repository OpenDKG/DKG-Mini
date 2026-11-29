// SPDX-License-Identifier: GPL-3.0-or-later
import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  running?: boolean;
  color?: string;
  size?: number;
}

export function NoteIcon({ active, hovered, running, color = 'currentColor', size = 18 }: IconProps) {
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
          ? { rotate: [-6, 6, -3, 0], scale: 1.12 }
          : active || running
            ? { scale: [1, 1.05, 1] }
            : { rotate: 0, scale: 1 }
      }
      transition={
        hovered
          ? { type: 'spring', stiffness: 460, damping: 14 }
          : active || running
            ? { duration: 0.9, repeat: running ? Infinity : 1, ease: 'easeInOut' }
            : { duration: 0.2 }
      }
      style={
        active || running
          ? { filter: `drop-shadow(0 0 6px ${color}88)` }
          : undefined
      }
    >
      <rect
        x="4"
        y="3.5"
        width="14"
        height="17"
        rx="3"
        stroke={color}
        strokeWidth="1.75"
        strokeOpacity={active ? 1 : 0.85}
      />
      <motion.path
        d="M7.5 8.5H13.5"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        initial={false}
        animate={{ pathLength: animate ? [0.4, 1] : 1 }}
        transition={{ duration: 0.35 }}
      />
      <motion.path
        d="M7.5 12.5C8.7 11.7 9.9 13.3 11.1 12.5C12.3 11.7 13.5 13.1 14.5 12.5"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        initial={false}
        animate={{ pathLength: animate ? [0, 1] : 1 }}
        transition={{ duration: 0.45, ease: 'easeOut' }}
      />
      <motion.g
        animate={animate ? { rotate: [-14, 10, -4], x: [0, 1.2, 0], y: [0, -1.2, 0] } : { rotate: 0, x: 0, y: 0 }}
        transition={{ duration: 0.45, ease: 'easeOut' }}
        style={{ transformOrigin: '18px 15px' }}
      >
        <path
          d="M15.5 18.5L20.8 13.2C21.3 12.7 21.3 11.9 20.8 11.4L19.6 10.2C19.1 9.7 18.3 9.7 17.8 10.2L12.5 15.5L12 19L15.5 18.5Z"
          fill={active ? color : 'none'}
          fillOpacity={active ? 0.28 : 0}
          stroke={color}
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
      </motion.g>
    </motion.svg>
  );
}
