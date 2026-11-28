// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * Small one-shot animations done with the Web Animations API, using only transform and
 * opacity so the compositor can run them without per-frame JavaScript. Each helper plays
 * once and leaves nothing running. With "reduce motion" on, movement becomes a short fade.
 */

export const REDUCED_FADE_MS = 120;
export const REVEAL_MS = 1600;
/** Only the first cards stagger, and the last one still finishes within 240 ms. */
export const STAGGER_MAX_CARDS = 6;
export const STAGGER_STEP_MS = 20;
export const STAGGER_CARD_MS = 140;

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function findItemCard(root: ParentNode, itemId: string): HTMLElement | null {
  const cards = Array.from(root.querySelectorAll<HTMLElement>('[data-item-id]'));
  return cards.find((el) => el.dataset.itemId === itemId) ?? null;
}

export function staggerCards(root: ParentNode, reduced = prefersReducedMotion()): number {
  const cards = Array.from(root.querySelectorAll<HTMLElement>('[data-item-id]')).slice(
    0,
    STAGGER_MAX_CARDS,
  );
  cards.forEach((card, index) => {
    card.animate?.(
      reduced
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: 'translateY(6px)' },
            { opacity: 1, transform: 'translateY(0)' },
          ],
      {
        duration: reduced ? REDUCED_FADE_MS : STAGGER_CARD_MS,
        delay: reduced ? 0 : index * STAGGER_STEP_MS,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'backwards',
      },
    );
  });
  return cards.length;
}

/** A just-saved card travels from the composer to its place in the list. */
export function slideFromComposer(
  card: HTMLElement,
  composer: Element | null,
  reduced = prefersReducedMotion(),
): void {
  if (reduced) {
    card.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: REDUCED_FADE_MS });
    return;
  }
  const distance = composer
    ? composer.getBoundingClientRect().top - card.getBoundingClientRect().top
    : 48;
  // Capped, so a card far above the composer does not fly across the whole panel.
  const offset = Math.max(24, Math.min(160, distance));
  card.animate?.(
    [
      { opacity: 0, transform: `translateY(${offset}px) scale(0.96)` },
      { opacity: 1, transform: 'translateY(0) scale(1)' },
    ],
    { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
  );
}

/** Scroll a search result into view, expand it when it has an expand control, and flash it once. */
export function revealItemCard(
  root: ParentNode,
  itemId: string,
  reduced = prefersReducedMotion(),
): boolean {
  const card = findItemCard(root, itemId);
  if (!card) return false;
  card.querySelector<HTMLElement>('[aria-label^="Expand "]')?.click();
  card.scrollIntoView?.({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  card.setAttribute('tabindex', '-1');
  card.focus?.({ preventScroll: true });
  card.classList.remove('dkg-reveal');
  // Reading layout restarts the CSS animation when the same card is revealed twice.
  void card.offsetWidth;
  card.classList.add('dkg-reveal');
  window.setTimeout(() => card.classList.remove('dkg-reveal'), REVEAL_MS);
  return true;
}
