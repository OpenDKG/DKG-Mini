// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from 'react';

/**
 * A single check-mark stroke the moment a plan reaches 100%. A plan that is already
 * complete when it first appears shows the finished mark without drawing it again.
 */
export function PlanCompleteCheck({ complete, color }: { complete: boolean; color: string }) {
  const wasComplete = useRef(complete);
  const [draw, setDraw] = useState(false);

  useEffect(() => {
    if (complete && !wasComplete.current) setDraw(true);
    if (!complete) setDraw(false);
    wasComplete.current = complete;
  }, [complete]);

  if (!complete) return null;
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      role="img"
      aria-label="Plan complete"
      className="shrink-0"
    >
      <path
        d="M3 8.5L6.5 12L13 4.5"
        stroke={color}
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={draw ? 'dkg-check-stroke' : undefined}
      />
    </svg>
  );
}
