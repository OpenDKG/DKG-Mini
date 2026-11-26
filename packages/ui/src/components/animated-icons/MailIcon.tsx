import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  color?: string;
  size?: number;
}

export function MailIcon({ active, hovered, color = 'currentColor', size = 18 }: IconProps) {
  const animate = active || hovered;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="overflow-visible">
      <motion.g
        animate={animate ? { x: [0, 2.2, 0.8], y: [0, -2.2, -0.8], rotate: [0, -15, -6] } : { x: 0, y: 0, rotate: 0 }}
        transition={{ type: 'spring', stiffness: 400, damping: 20 }}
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
          fillOpacity={active ? 0.18 : 0}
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
        animate={{ opacity: animate ? [0, 0.9, 0.4] : 0, pathLength: animate ? [0.2, 1] : 0 }}
        transition={{ duration: 0.45 }}
      />
    </svg>
  );
}
