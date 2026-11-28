// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backoffDelayMs, startBackoffLoop } from '../backoff';

afterEach(() => vi.useRealTimers());

describe('retry and refresh loops', () => {
  const options = { baseMs: 1000, maxMs: 8000 };

  it('doubles the wait up to the cap', () => {
    expect([0, 1, 2, 3, 4, 50].map((n) => backoffDelayMs(n, options))).toEqual([
      1000, 2000, 4000, 8000, 8000, 8000,
    ]);
  });

  it('never runs twice at once, and waits longer after each run', async () => {
    vi.useFakeTimers();
    let active = 0;
    let most = 0;
    const startedAt: number[] = [];
    const stop = startBackoffLoop(async () => {
      startedAt.push(Date.now());
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      active -= 1;
      throw new Error('still down');
    }, options);
    const from = Date.now();

    await vi.advanceTimersByTimeAsync(40_000);
    stop();

    expect(most).toBe(1);
    expect(startedAt.map((t) => t - from)).toEqual([1000, 8000, 17_000, 30_000]);
  });

  it('stops for good and leaves no timer behind', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => {});
    const stop = startBackoffLoop(run, options);
    await vi.advanceTimersByTimeAsync(1000);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
