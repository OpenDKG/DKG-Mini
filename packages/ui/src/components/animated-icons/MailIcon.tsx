// SPDX-License-Identifier: GPL-3.0-or-later
import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  running?: boolean;
  color?: string;
  size?: number;
}

export function MailIcon({ active, hovered, running, color = 'currentColor', size = 18 }: IconProps) {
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
        animate={animate ? { x: [0, 2.5, 0.8], y: [0, -2.5, -0.8], rotate: [0, -16, -5] } : { x: 0, y: 0, rotate: 0 }}
        transition={{ type: 'spring', stiffness: 420, damping: 18 }}
        style={{ transformOrigin: '12px 12px' }}
      >
        <path
          d="M20.5 3.5L10.5 13.5"
          stroke={color}
          strokeWidth="1.75"
          strokeLinecap="round"
        />
        <path
          d="M20.5 3.5L14 20.5L10.5 13.5L3.5 10L20.5 3.5Z"
          fill={active ? color : 'none'}
          fillOpacity={active ? 0.20 : 0}
          stroke={color}
          strokeWidth="1.75"
          strokeLinejoin="round"
        />
      </motion.g>
      <motion.path
        d="M3.5 18.5L6.5 15.5"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
        initial={false}
        animate={{ opacity: animate ? [0, 0.95, 0.45] : 0, pathLength: animate ? [0.2, 1] : 0 }}
        transition={{ duration: 0.45 }}
      />
    </motion.svg>
  );
}
