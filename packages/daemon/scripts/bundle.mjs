// SPDX-License-Identifier: GPL-3.0-or-later
// One-file ESM bundle of the daemon (with @dkg-mini/shared and zod) for the desktop installer.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await build({
  entryPoints: [path.join(here, 'src/index.ts')],
  // index.ts starts only when argv[1] ends with index.js, so keep that file name.
  outfile: path.join(here, 'bundle/index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.13',
  conditions: ['@dkg-mini/source'],
  legalComments: 'eof',
  logLevel: 'warning',
  // Bundled CommonJS dependencies may call require(); give them one.
  banner: {
    js: "import { createRequire as __dkgCreateRequire } from 'node:module';\nconst require = __dkgCreateRequire(import.meta.url);",
  },
});

// The Umanitek Blackbox Python shim cannot be inlined into index.js: it is spawned as a separate
// process by `blackbox-runtime.ts`, which resolves `blackbox_shim.py` next to the entry module.
// Ship it as a plain sidecar file beside the bundle so dist/index.js finds dist/blackbox_shim.py.
const shimSrc = path.join(here, 'src/security/blackbox_shim.py');
const shimDest = path.join(here, 'bundle/blackbox_shim.py');
if (!fs.existsSync(shimSrc)) {
  throw new Error(`missing Python shim at ${path.relative(here, shimSrc)} (required for packaging)`);
}
fs.mkdirSync(path.dirname(shimDest), { recursive: true });
fs.copyFileSync(shimSrc, shimDest);
