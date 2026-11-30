// SPDX-License-Identifier: GPL-3.0-or-later
import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  running?: boolean;
  color?: string;
  size?: number;
}

export function GroupIcon({ active, hovered, running, color = 'currentColor', size = 18 }: IconProps) {
  const animate = active || hovered || running;
  return (
    <motion.svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className="overflow-visible"
      animate={hovered ? { scale: 1.12 } : active ? { scale: [1, 1.06, 1] } : { scale: 1 }}
      transition={
        hovered
          ? { type: 'spring', stiffness: 450, damping: 14 }
          : { duration: 0.5, ease: 'easeInOut' }
      }
      style={active || running ? { filter: `drop-shadow(0 0 6px ${color}88)` } : undefined}
    >
      <circle
        cx="9"
        cy="8.5"
        r="3.2"
        fill={active ? color : 'none'}
        fillOpacity={active ? 0.22 : 0}
        stroke={color}
        strokeWidth="1.75"
      />
      <path
        d="M3.5 19c0-2.8 2.4-4.5 5.5-4.5s5.5 1.7 5.5 4.5"
        stroke={color}
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <motion.g
        animate={animate ? { x: [0, 1.2, 0] } : { x: 0 }}
        transition={{ duration: 0.45 }}
      >
        <circle cx="16.5" cy="9.5" r="2.4" stroke={color} strokeWidth="1.6" />
        <path
          d="M16.5 14.5c2.2 0 4 1.3 4 3.5"
          stroke={color}
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </motion.g>
    </motion.svg>
  );
}
