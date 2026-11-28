// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'vitest/config';

// Pure-logic UI tests run in Node; they do not load the Vite app plugins.
// A test that needs a DOM says so with `// @vitest-environment happy-dom`.
// @dkg-mini/shared resolves to its TypeScript source, so tests need no earlier build.
export default defineConfig({
  resolve: { conditions: ['@dkg-mini/source', 'module', 'browser', 'development|production'] },
  ssr: {
    resolve: { conditions: ['@dkg-mini/source', 'module', 'node', 'development|production'] },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
