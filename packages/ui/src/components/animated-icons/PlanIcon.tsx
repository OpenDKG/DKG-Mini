import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  color?: string;
  size?: number;
}

export function PlanIcon({ active, hovered, color = 'currentColor', size = 18 }: IconProps) {
  const animate = active || hovered;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="overflow-visible">
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="4"
        fill={active ? color : 'none'}
        fillOpacity={active ? 0.14 : 0}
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
    </svg>
  );
}
