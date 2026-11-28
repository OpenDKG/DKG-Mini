// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from 'vitest/config';

// Resolve @dkg-mini/shared to its TypeScript source so tests run on a clean checkout without a build.
// The rest is Vite's default server condition list, which setting this option replaces.
export default defineConfig({
  ssr: {
    resolve: { conditions: ['@dkg-mini/source', 'module', 'node', 'development|production'] },
  },
  test: {
    // Multi-daemon suites run real HTTP servers; the 5 s default flakes on a loaded host
    // (the unchanged baseline also times out there).
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Keep tests away from a developer's real DKG node home (`~/.dkg`): the bridge reads its
    // api.port/auth.token for zero-setup connection. Live-node tests set their own DKG_HOME.
    env: { DKG_HOME: '/nonexistent/dkg-mini-test-dkg-home' },
  },
});
