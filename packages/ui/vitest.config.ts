// SPDX-License-Identifier: GPL-3.0-or-later
import { defaultClientConditions } from 'vite';
import { defineConfig } from 'vitest/config';

// Kept apart from vite.config.ts so tests do not load the PWA and Tailwind plugins.
export default defineConfig({
  resolve: { conditions: ['@dkg-mini/source', ...defaultClientConditions] },
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'happy-dom',
    setupFiles: ['src/__tests__/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: true,
    restoreMocks: true,
  },
});
