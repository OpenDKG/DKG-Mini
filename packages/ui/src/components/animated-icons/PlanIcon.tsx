// SPDX-License-Identifier: GPL-3.0-or-later
import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  running?: boolean;
  color?: string;
  size?: number;
}

export function PlanIcon({ active, hovered, running, color = 'currentColor', size = 18 }: IconProps) {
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
          ? { rotate: [-5, 5, -2, 0], scale: 1.12 }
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
      style={active || running ? { filter: `drop-shadow(0 0 6px ${color}88)` } : undefined}
    >
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="4"
        fill={active ? color : 'none'}
        fillOpacity={active ? 0.16 : 0}
        stroke={color}
        strokeWidth="1.75"
      />
      <motion.path
        d="M7.5 9.5L9.2 11.2L12.5 7.8"
        stroke={color}
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={false}
        animate={{ pathLength: animate ? [0, 1] : 1 }}
        transition={{ duration: 0.35 }}
      />
      <path d="M14.5 9.5H17" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
      <motion.path
        d="M7.5 14.8L9.2 16.5L12.5 13.1"
        stroke={color}
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={false}
        animate={{ pathLength: animate ? [0, 1] : 1 }}
        transition={{ duration: 0.35, delay: 0.15 }}
      />
      <path d="M14.5 14.8H17" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
    </motion.svg>
  );
}
