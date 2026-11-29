// SPDX-License-Identifier: GPL-3.0-or-later
import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  running?: boolean;
  color?: string;
  size?: number;
}

export function ReminderIcon({ active, hovered, running, color = 'currentColor', size = 18 }: IconProps) {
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
          ? { scale: 1.12 }
          : active || running
            ? { scale: [1, 1.05, 1] }
            : { scale: 1 }
      }
      transition={
        hovered
          ? { type: 'spring', stiffness: 450, damping: 14 }
          : active || running
            ? { duration: 0.9, repeat: running ? Infinity : 1, ease: 'easeInOut' }
            : { duration: 0.2 }
      }
      style={active || running ? { filter: `drop-shadow(0 0 6px ${color}88)` } : undefined}
    >
      <motion.g
        animate={animate ? { rotate: [0, -16, 16, -10, 8, 0] } : { rotate: 0 }}
        transition={{ duration: 0.7, ease: 'easeInOut', repeat: running ? Infinity : 0, repeatDelay: 1.2 }}
        style={{ transformOrigin: '12px 4px' }}
      >
        <path
          d="M6.5 10C6.5 6.96 8.96 4.5 12 4.5C15.04 4.5 17.5 6.96 17.5 10V14.5L19.5 17H4.5L6.5 14.5V10Z"
          fill={active ? color : 'none'}
          fillOpacity={active ? 0.20 : 0}
          stroke={color}
          strokeWidth="1.75"
          strokeLinejoin="round"
        />
        <path
          d="M10 19.5C10.45 20.4 11.18 21 12 21C12.82 21 13.55 20.4 14 19.5"
          stroke={color}
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </motion.g>
      <motion.path
        d="M19.8 6.8C20.8 7.9 21.3 9.3 21.3 10.8"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        initial={false}
        animate={{ opacity: animate ? [0.2, 1, 0.2] : 0, scale: animate ? [0.9, 1.1, 0.9] : 0.9 }}
        transition={{ duration: 0.75, repeat: running ? Infinity : animate ? 1 : 0 }}
      />
      <motion.path
        d="M4.2 6.8C3.2 7.9 2.7 9.3 2.7 10.8"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        initial={false}
        animate={{ opacity: animate ? [0.2, 1, 0.2] : 0, scale: animate ? [0.9, 1.1, 0.9] : 0.9 }}
        transition={{ duration: 0.75, repeat: running ? Infinity : animate ? 1 : 0 }}
      />
    </motion.svg>
  );
}
