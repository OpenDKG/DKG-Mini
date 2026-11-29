// SPDX-License-Identifier: GPL-3.0-or-later
import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  running?: boolean;
  color?: string;
  size?: number;
}

export function StickyIcon({ active, hovered, running, color = 'currentColor', size = 18 }: IconProps) {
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
          ? { rotate: [-8, 8, -4], scale: 1.12 }
          : active || running
            ? { rotate: [-2, 2, -2], scale: [1, 1.04, 1] }
            : { rotate: 0, scale: 1 }
      }
      transition={
        hovered
          ? { type: 'spring', stiffness: 460, damping: 14 }
          : active || running
            ? { duration: 0.9, repeat: running ? Infinity : 1, ease: 'easeInOut' }
            : { duration: 0.2 }
      }
      style={{
        transformOrigin: '12px 6px',
        ...(active || running ? { filter: `drop-shadow(0 0 6px ${color}88)` } : {}),
      }}
    >
      <path
        d="M5 4.5C5 3.67 5.67 3 6.5 3H17.5C18.33 3 19 3.67 19 4.5V14.5L14.5 19H6.5C5.67 19 5 18.33 5 17.5V4.5Z"
        fill={active ? color : 'none'}
        fillOpacity={active ? 0.20 : 0}
        stroke={color}
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <motion.path
        d="M14.5 19V15C14.5 14.45 14.95 14 15.5 14H19"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        animate={animate ? { scale: [1, 1.18, 1] } : { scale: 1 }}
        transition={{ duration: 0.35 }}
        style={{ transformOrigin: '16.5px 16.5px' }}
      />
      <motion.circle
        cx="12"
        cy="6.5"
        r="1.7"
        fill={color}
        animate={animate ? { y: [-1.8, 0], scale: [1.3, 1] } : { y: 0, scale: 1 }}
        transition={{ type: 'spring', stiffness: 520, damping: 14 }}
      />
    </motion.svg>
  );
}
