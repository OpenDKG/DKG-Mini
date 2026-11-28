// SPDX-License-Identifier: GPL-3.0-or-later
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOT_MOODS } from '@dkg-mini/shared';
import { PocketBot } from '../components/mascot/PocketBot';
import { PEEK_TOAST_MS, PeekToast } from '../components/edge-pill/PeekToast';
import { PlanCompleteCheck } from '../components/workspace/PlanCompleteCheck';
import { DEFAULT_UI_CUSTOMIZATION } from '../lib/theme';
import { MotionPausedContext } from '../lib/visibility';
import { mount } from './helpers';

const views: Array<ReturnType<typeof mount>> = [];
const render = (node: Parameters<typeof mount>[0]) => {
  const view = mount(node);
  views.push(view);
  return view;
};
afterEach(() => {
  views.splice(0).forEach((v) => v.unmount());
  vi.useRealTimers();
});

describe('PocketBot', () => {
  it('gives every mood its own CSS state', () => {
    for (const mood of BOT_MOODS) {
      const { container } = render(<PocketBot mood={mood} mode="note" />);
      expect(container.querySelector(`.pb-body.pb-body--${mood}`)).not.toBeNull();
    }
  });

  it('gives listening and peeking visible differences from idle', () => {
    const html = (mood: 'idle' | 'listening' | 'peeking') =>
      render(<PocketBot mood={mood} mode="note" />).container;
    expect(html('listening').querySelector('.pb-arcs')).not.toBeNull();
    expect(html('idle').querySelector('.pb-arcs')).toBeNull();
    const eyeX = (c: HTMLElement) => c.querySelector('ellipse')!.getAttribute('cx');
    expect(eyeX(html('peeking'))).not.toBe(eyeX(html('idle')));
  });

  it('schedules no blink timer while motion is paused', () => {
    vi.useFakeTimers();
    render(
      <MotionPausedContext.Provider value={true}>
        <PocketBot mood="idle" mode="note" />
      </MotionPausedContext.Provider>,
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('PeekToast timer', () => {
  it('dismisses on time even when the parent keeps re-rendering', () => {
    vi.useFakeTimers();
    const dismissed = vi.fn();
    const toast = (
      <PeekToast
        notification={{ id: 't1', mode: 'message', title: 'Hi', body: '', timestamp: new Date().toISOString() }}
        dockSide="right"
        expanded
        tabsAtTop
        customization={DEFAULT_UI_CUSTOMIZATION}
        onFocusItem={() => {}}
        onDismiss={(id) => dismissed(id)}
      />
    );
    const view = render(toast);
    // A new onDismiss identity every second, as while recording.
    for (let i = 0; i < 7; i++) {
      act(() => vi.advanceTimersByTime(1000));
      view.rerender(
        <PeekToast {...toast.props} onDismiss={(id: string) => dismissed(id)} />,
      );
    }
    expect(1000 * 7).toBeGreaterThan(PEEK_TOAST_MS);
    expect(dismissed).toHaveBeenCalledWith('t1');
  });
});

describe('plan complete check', () => {
  const stroke = (c: HTMLElement) => c.querySelector('path');
  it('draws once when the plan reaches 100%', () => {
    const view = render(<PlanCompleteCheck complete={false} color="#fff" />);
    expect(stroke(view.container)).toBeNull();
    view.rerender(<PlanCompleteCheck complete color="#fff" />);
    expect(stroke(view.container)!.getAttribute('class')).toBe('dkg-check-stroke');
  });
  it('does not replay for a plan that was already complete', () => {
    const view = render(<PlanCompleteCheck complete color="#fff" />);
    expect(stroke(view.container)!.getAttribute('class')).toBeNull();
  });
});
