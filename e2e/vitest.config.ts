// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'vitest/config';

// Black-box suite: it drives built daemons over HTTP, WebSocket, MCP and a browser.
// It never imports product source, so it runs the same against any branch.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 90_000,
    hookTimeout: 180_000,
    retry: 0, // a retry would hide flakiness and could hide a row that started passing
    pool: 'forks',
    poolOptions: { forks: { maxForks: 4, minForks: 1 } },
    reporters: ['verbose'],
  },
});
