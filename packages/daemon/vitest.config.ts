// SPDX-License-Identifier: GPL-3.0-or-later
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Resolve @dkg-mini/shared to its TypeScript source so tests run on a clean checkout without a build.
// The rest is Vite's default server condition list, which setting this option replaces.
export default defineConfig({
  test: {
    // Multi-daemon suites run real HTTP servers; the 5 s default flakes on a loaded host
    // (the unchanged baseline also times out there).
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // - Never touch the developer's real keyring: tests (and daemons they spawn) keep vault keys in
    //   files under a throw-away key directory. Key-store tests pass their own backends.
    // - Keep tests away from a developer's real DKG node home (`~/.dkg`): the bridge reads its
    //   api.port/auth.token for zero-setup connection. Live-node tests set their own DKG_HOME.
    env: {
      DKG_MINI_KEY_STORE: 'file',
      DKG_MINI_KEY_DIR: path.join(os.tmpdir(), `dkg-mini-test-keys-${process.pid}`),
      DKG_HOME: '/nonexistent/dkg-mini-test-dkg-home',
    },
  },
  ssr: {
    resolve: { conditions: ['@dkg-mini/source', 'module', 'node', 'development|production'] },
  },
});
