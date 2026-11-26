import { motion } from 'motion/react';

interface IconProps {
  active?: boolean;
  hovered?: boolean;
  color?: string;
  size?: number;
}

export function HandoffIcon({ active, hovered, color = 'currentColor', size = 18 }: IconProps) {
  const animate = active || hovered;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="overflow-visible">
      <circle
        cx="6.5"
        cy="17"
        r="3"
        fill={active ? color : 'none'}
        fillOpacity={active ? 0.25 : 0}
        stroke={color}
        strokeWidth="1.75"
      />
      <circle
        cx="17.5"
        cy="7"
        r="3"
        fill={active ? color : 'none'}
        fillOpacity={active ? 0.25 : 0}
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
        r="2"
        fill={color}
        initial={false}
        animate={
          animate
            ? {
                cx: [6.5, 12, 17.5],
                cy: [17, 11.5, 7],
                opacity: [0.3, 1, 0.3],
                scale: [0.8, 1.25, 0.9],
              }
            : { cx: 12, cy: 12, opacity: 0 }
        }
        transition={{ duration: 0.85, repeat: animate ? Infinity : 0, ease: 'easeInOut' }}
      />
      <path
        d="M13 5.5H17.5V10"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeOpacity="0.6"
      />
    </svg>
  );
}
