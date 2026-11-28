// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'vitest/config';

// Resolve @dkg-mini/shared to its TypeScript source so tests run on a clean checkout without a build.
// The rest is Vite's default server condition list, which setting this option replaces.
export default defineConfig({
  ssr: {
    resolve: { conditions: ['@dkg-mini/source', 'module', 'node', 'development|production'] },
  },
});
