import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  color?: string;
  size?: number;
}

export function StickyIcon({ active, hovered, color = 'currentColor', size = 18 }: IconProps) {
  const animate = active || hovered;
  return (
    <motion.svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className="overflow-visible"
      animate={animate ? { rotate: [-3, 3, -2] } : { rotate: 0 }}
      transition={{ type: 'spring', stiffness: 420, damping: 18 }}
      style={{ transformOrigin: '12px 6px' }}
    >
      <path
        d="M5 4.5C5 3.67 5.67 3 6.5 3H17.5C18.33 3 19 3.67 19 4.5V14.5L14.5 19H6.5C5.67 19 5 18.33 5 17.5V4.5Z"
        fill={active ? color : 'none'}
        fillOpacity={active ? 0.16 : 0}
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
        animate={animate ? { scale: [1, 1.15, 1] } : { scale: 1 }}
        transition={{ duration: 0.35 }}
        style={{ transformOrigin: '16.5px 16.5px' }}
      />
      <motion.circle
        cx="12"
        cy="6.5"
        r="1.7"
        fill={color}
        animate={animate ? { y: [-1.5, 0], scale: [1.25, 1] } : { y: 0, scale: 1 }}
        transition={{ type: 'spring', stiffness: 500, damping: 15 }}
      />
    </motion.svg>
  );
}
