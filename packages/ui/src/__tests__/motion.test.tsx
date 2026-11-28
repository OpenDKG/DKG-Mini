// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REVEAL_MS,
  STAGGER_CARD_MS,
  STAGGER_MAX_CARDS,
  STAGGER_STEP_MS,
  revealItemCard,
  slideFromComposer,
  staggerCards,
} from '../lib/motion';
import { whenInDom } from '../lib/useStageMotion';
import styles from '../index.css?raw';
import { setReducedMotion } from './helpers';

function cards(n: number) {
  const root = document.createElement('div');
  const calls: Array<{ id: string; frames: Keyframe[]; options: KeyframeAnimationOptions }> = [];
  for (let i = 0; i < n; i++) {
    const card = document.createElement('div');
    card.dataset.itemId = `item_${i}`;
    card.animate = ((frames: Keyframe[], options: KeyframeAnimationOptions) => {
      calls.push({ id: `item_${i}`, frames, options });
      return {} as Animation;
    }) as typeof card.animate;
    root.appendChild(card);
  }
  document.body.appendChild(root);
  return { root, calls };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('opening a search result', () => {
  it('scrolls to, expands, focuses and flashes the chosen card only', () => {
    vi.useFakeTimers();
    const { root } = cards(3);
    const target = root.children[2] as HTMLElement;
    const expand = document.createElement('button');
    expand.setAttribute('aria-label', 'Expand plan');
    const onExpand = vi.fn();
    expand.addEventListener('click', onExpand);
    target.appendChild(expand);
    const scroll = vi.fn();
    target.scrollIntoView = scroll;

    expect(revealItemCard(root, 'item_2', false)).toBe(true);
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' });
    expect(document.activeElement).toBe(target);
    expect(root.querySelectorAll('.dkg-reveal')).toHaveLength(1);
    vi.advanceTimersByTime(REVEAL_MS);
    expect(target.classList.contains('dkg-reveal')).toBe(false);
  });

  it('does not collapse a card that is already open', () => {
    const { root } = cards(1);
    const collapse = document.createElement('button');
    collapse.setAttribute('aria-label', 'Collapse plan');
    const onCollapse = vi.fn();
    collapse.addEventListener('click', onCollapse);
    root.children[0].appendChild(collapse);
    revealItemCard(root, 'item_0', false);
    expect(onCollapse).not.toHaveBeenCalled();
  });

  it('reports a card that is not there yet', () => {
    expect(revealItemCard(cards(1).root, 'missing', false)).toBe(false);
  });

  it('waits for a card that renders later', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const found = vi.fn();
    whenInDom(root, () => {
      if (!root.querySelector('[data-item-id="late"]')) return false;
      found();
      return true;
    });
    const card = document.createElement('div');
    card.dataset.itemId = 'late';
    root.appendChild(card);
    await vi.waitFor(() => expect(found).toHaveBeenCalledTimes(1));
  });
});

describe('reduced motion', () => {
  it('replaces the saved-card slide with a short fade', () => {
    const { root, calls } = cards(1);
    setReducedMotion(true);
    slideFromComposer(root.children[0] as HTMLElement, null);
    expect(JSON.stringify(calls[0].frames)).not.toContain('transform');
    expect(calls[0].options.duration).toBeLessThanOrEqual(150);
  });

  it('slides the saved card when motion is allowed', () => {
    const { root, calls } = cards(1);
    setReducedMotion(false);
    slideFromComposer(root.children[0] as HTMLElement, null);
    expect(JSON.stringify(calls[0].frames)).toContain('translateY');
  });

  it('removes the list stagger delay and movement', () => {
    const { root, calls } = cards(4);
    setReducedMotion(true);
    staggerCards(root);
    expect(calls.every((c) => c.options.delay === 0)).toBe(true);
    expect(JSON.stringify(calls.map((c) => c.frames))).not.toContain('transform');
  });

  it('has a stylesheet block that stops every CSS animation', () => {
    const block = styles.slice(styles.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(block).toMatch(/\*,\s*\*::before,\s*\*::after\s*\{\s*animation: none !important;/);
  });
});

describe('list stagger', () => {
  it('staggers only the first cards and finishes within 250 ms', () => {
    const { root, calls } = cards(12);
    expect(staggerCards(root, false)).toBe(STAGGER_MAX_CARDS);
    expect(calls).toHaveLength(STAGGER_MAX_CARDS);
    const last = (STAGGER_MAX_CARDS - 1) * STAGGER_STEP_MS + STAGGER_CARD_MS;
    expect(last).toBeLessThanOrEqual(250);
  });
});

describe('stylesheet loops', () => {
  it('loops forever only for real activity', () => {
    const infinite = styles
      .split('}')
      .filter((rule) => /animation[^;]*\binfinite\b/.test(rule))
      .map((rule) => rule.slice(0, rule.indexOf('{')).trim().split('\n').pop()!.trim());
    expect(infinite.sort()).toEqual(['.animate-pulse.dkg-live', '.pb-run-outline', '.pb-run-ring']);
  });

  it('freezes animations while the page or window is hidden', () => {
    expect(styles).toMatch(/html\[data-motion='paused'\] \*[\s\S]*animation-play-state: paused !important/);
  });
});
