// SPDX-License-Identifier: GPL-3.0-or-later
import { defaultClientConditions } from 'vite';
import { defineConfig } from 'vitest/config';

// Kept apart from vite.config.ts so tests do not load the PWA and Tailwind plugins.
// @dkg-mini/shared resolves to its TypeScript source, so tests need no earlier build.
// DOM tests default to happy-dom; an explicit `// @vitest-environment node` opts out.
export default defineConfig({
  resolve: { conditions: ['@dkg-mini/source', ...defaultClientConditions] },
  ssr: {
    resolve: { conditions: ['@dkg-mini/source', 'module', 'node', 'development|production'] },
  },
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'happy-dom',
    setupFiles: ['src/__tests__/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: true,
    restoreMocks: true,
  },
});
