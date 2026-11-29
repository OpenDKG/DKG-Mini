// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * A retry or refresh loop that cannot become a storm: one run at a time, the next
 * one scheduled only after the last has finished, and the wait doubling up to a cap.
 */
export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
}

export function backoffDelayMs(attempt: number, { baseMs, maxMs }: BackoffOptions): number {
  return Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 20));
}

/** Starts the loop and returns the function that stops it and releases its timer. */
export function startBackoffLoop(run: () => Promise<unknown>, options: BackoffOptions): () => void {
  let attempt = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    timer = setTimeout(async () => {
      try {
        await run();
      } catch {
        // A failed run only means the next one waits longer.
      }
      attempt += 1;
      if (!stopped) schedule();
    }, backoffDelayMs(attempt, options));
  };
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
