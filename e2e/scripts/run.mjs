// SPDX-License-Identifier: GPL-3.0-or-later
// pnpm --filter @dkg-mini/e2e run e2e [meta transport delivery api ui] [vitest options]
// With no suite named this is a full run: everything on the stand-in, or (with DKG_NODE_URLS) the
// transport-dependent suites on the real node.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize } from './report.mjs';

const e2eDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = path.resolve(process.env.E2E_ARTIFACTS_DIR || path.join(e2eDir, 'artifacts'));
const realNode = Boolean(process.env.DKG_NODE_URLS || process.env.DKG_NODE_URL);
const SUITES = ['meta', 'transport', 'delivery', 'api', 'ui'];

const args = process.argv.slice(2).filter((a) => a !== '--');
const named = args.filter((a) => SUITES.includes(a));
const options = args.filter((a) => !SUITES.includes(a));
const suites = named.length ? named : realNode ? ['meta', 'transport', 'delivery'] : SUITES;
const full = named.length === 0 && options.length === 0;

fs.rmSync(artifacts, { recursive: true, force: true });
fs.mkdirSync(artifacts, { recursive: true });

const require = createRequire(import.meta.url);
const vitest = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
const started = Date.now();
const run = spawnSync(
  process.execPath,
  [
    vitest, 'run', ...suites.map((s) => `tests/${s}/`),
    '--reporter=verbose', '--reporter=json', `--outputFile.json=${path.join(artifacts, 'vitest.json')}`,
    // One shared real node: run its test files one at a time.
    ...(realNode ? ['--no-file-parallelism'] : []),
    ...options,
  ],
  { cwd: e2eDir, stdio: 'inherit', windowsHide: true, env: { ...process.env, E2E_ARTIFACTS_DIR: artifacts } },
);

const problems = summarize({ e2eDir, artifacts, realNode, full, suites, seconds: Math.round((Date.now() - started) / 1000) });
process.exit(run.status === 0 && problems === 0 ? 0 : 1);
