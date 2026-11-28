// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, type RefObject } from 'react';
import { findItemCard, revealItemCard, slideFromComposer, staggerCards } from './motion';

/** One-shot request about a card; `nonce` makes a repeated request run again. */
export interface CardRequest {
  id: string;
  nonce: number;
}

const WAIT_FOR_CARD_MS = 1500;

/**
 * Runs `attempt` now and then on each DOM change until it succeeds or the wait expires.
 * Event driven on purpose: no frame loop and no polling.
 */
export function whenInDom(root: Node, attempt: () => boolean, timeoutMs = WAIT_FOR_CARD_MS) {
  if (attempt()) return () => {};
  const observer = new MutationObserver(() => {
    if (attempt()) stop();
  });
  const timer = window.setTimeout(() => stop(), timeoutMs);
  const stop = () => {
    observer.disconnect();
    window.clearTimeout(timer);
  };
  observer.observe(root, { childList: true, subtree: true });
  return stop;
}

/** Card motion inside the mode stage: first-show stagger, search reveal and saved-card slide. */
export function useStageMotion(
  stageRef: RefObject<HTMLElement | null>,
  options: {
    activeMode: string;
    stageMounted: boolean;
    reveal: CardRequest | null;
    saved: CardRequest | null;
  },
) {
  const { activeMode, stageMounted, reveal, saved } = options;
  const shownModes = useRef(new Set<string>());

  useEffect(() => {
    const stage = stageRef.current;
    if (!stageMounted || !stage || shownModes.current.has(activeMode)) return;
    return whenInDom(stage, () => {
      // During a mode switch the outgoing screen is still in the DOM; look only at the new one.
      const incoming = stage.querySelector<HTMLElement>(`[data-stage-mode="${activeMode}"]`);
      if (!incoming || staggerCards(incoming) === 0) return false;
      shownModes.current.add(activeMode);
      return true;
    });
  }, [activeMode, stageMounted, stageRef]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!reveal || !stage) return;
    return whenInDom(stage, () => revealItemCard(stage, reveal.id));
  }, [reveal, stageRef]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!saved || !stage) return;
    return whenInDom(stage, () => {
      const card = findItemCard(stage, saved.id);
      if (!card) return false;
      slideFromComposer(card, document.querySelector('[data-composer]'));
      return true;
    });
  }, [saved, stageRef]);
}
