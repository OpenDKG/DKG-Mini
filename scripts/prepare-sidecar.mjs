#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Stages the bundled daemon for `tauri build` / `tauri dev`:
//   src-tauri/binaries/dkg-mini-daemon-<target-triple>[.exe]   official Node binary, checksum-pinned
//   src-tauri/resources/daemon/dist/index.js                     esbuild bundle of packages/daemon
//   src-tauri/resources/daemon/dist/blackbox_shim.py             Umanitek Blackbox Python shim
//   src-tauri/resources/daemon/package.json, NODE_LICENSE
// Downloads are cached in src-tauri/.sidecar-cache. Set DKG_MINI_SIDECAR_NODE=/path/to/node to use a
// local Node binary instead (offline builds; it must be an official build of Node >= 22.13).

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE_VERSION = '22.23.5';
// From https://nodejs.org/dist/v22.23.5/SHASUMS256.txt
const NODE_DIST = {
  'x86_64-unknown-linux-gnu': ['linux-x64', 'tar.xz', 'cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8'],
  'aarch64-unknown-linux-gnu': ['linux-arm64', 'tar.xz', '2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09'],
  'x86_64-apple-darwin': ['darwin-x64', 'tar.gz', 'c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422'],
  'aarch64-apple-darwin': ['darwin-arm64', 'tar.gz', 'e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d'],
  'x86_64-pc-windows-msvc': ['win-x64', 'zip', '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3'],
  'aarch64-pc-windows-msvc': ['win-arm64', 'zip', 'c1856817f611738c77534efbff8a5a17990593eab24046bc8d2c23a77a160d13'],
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauriDir = path.join(root, 'src-tauri');
const cacheDir = path.join(tauriDir, '.sidecar-cache');
const binDir = path.join(tauriDir, 'binaries');
const resDir = path.join(tauriDir, 'resources', 'daemon');

function log(msg) {
  console.log(`[prepare-sidecar] ${msg}`);
}

function targetTriple() {
  const fromTauri = process.env.TAURI_ENV_TARGET_TRIPLE?.trim();
  if (fromTauri) return fromTauri;
  const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
  const host = out.split('\n').find((l) => l.startsWith('host:'));
  if (!host) throw new Error('cannot read host triple from `rustc -vV`');
  return host.slice('host:'.length).trim();
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function download(url, dest, expected) {
  if (fs.existsSync(dest) && sha256(dest) === expected) return;
  log(`downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  const tmp = `${dest}.part`;
  fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
  const got = sha256(tmp);
  if (got !== expected) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`checksum mismatch for ${url}: got ${got}, expected ${expected}`);
  }
  fs.renameSync(tmp, dest);
}

async function stageNode(triple) {
  const exe = triple.includes('windows') ? '.exe' : '';
  const out = path.join(binDir, `dkg-mini-daemon-${triple}${exe}`);
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });

  const local = process.env.DKG_MINI_SIDECAR_NODE?.trim();
  const npmArchiveDest = path.join(resDir, 'npm-runtime.tar.gz');
  if (local) {
    const version = execFileSync(local, ['--version'], { encoding: 'utf8' }).trim();
    const [maj, min] = version.replace(/^v/, '').split('.').map(Number);
    if (maj < 22 || (maj === 22 && min < 13)) throw new Error(`${local} is ${version}; need >= 22.13`);
    fs.copyFileSync(local, out);
    fs.chmodSync(out, 0o755);
    const localDir = path.dirname(local);
    const localNpm = [
      path.join(localDir, 'node_modules', 'npm'),
      path.join(localDir, '..', 'lib', 'node_modules', 'npm'),
    ].find((dir) => fs.existsSync(path.join(dir, 'bin', 'npm-cli.js')));
    if (localNpm) {
      packNpmRuntime(localNpm, npmArchiveDest);
    }
    log(`node ${version} from DKG_MINI_SIDECAR_NODE -> ${path.relative(root, out)}`);
    return;
  }

  const dist = NODE_DIST[triple];
  if (!dist) throw new Error(`no Node build pinned for target ${triple}`);
  const [plat, ext, hash] = dist;
  const base = `node-v${NODE_VERSION}-${plat}`;
  const archive = path.join(cacheDir, `${base}.${ext}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  await download(`https://nodejs.org/dist/v${NODE_VERSION}/${base}.${ext}`, archive, hash);

  const unpack = path.join(cacheDir, base);
  const member = exe ? `${base}/node.exe` : `${base}/bin/node`;
  const npmMember = exe ? `${base}/node_modules/npm` : `${base}/lib/node_modules/npm`;
  if (
    !fs.existsSync(path.join(cacheDir, member)) ||
    !fs.existsSync(path.join(cacheDir, npmMember, 'bin', 'npm-cli.js'))
  ) {
    // bsdtar (Windows, macOS) reads zip too; GNU tar handles the .tar.xz used on Linux.
    execFileSync('tar', ['-xf', archive, '-C', cacheDir, member, `${base}/LICENSE`, npmMember], {
      stdio: 'inherit',
    });
  }
  fs.copyFileSync(path.join(cacheDir, member), out);
  fs.chmodSync(out, 0o755);
  fs.copyFileSync(path.join(unpack, 'LICENSE'), path.join(resDir, 'NODE_LICENSE'));
  packNpmRuntime(path.join(cacheDir, npmMember), npmArchiveDest);
  log(`node v${NODE_VERSION} (${plat}, sha256 ok) -> ${path.relative(root, out)}`);
}

function packNpmRuntime(npmSrcDir, archiveDest) {
  if (!fs.existsSync(path.join(npmSrcDir, 'bin', 'npm-cli.js'))) {
    throw new Error(`npm-cli.js not found under ${npmSrcDir}`);
  }
  const tmpArchive = `${archiveDest}.part`;
  execFileSync(
    'tar',
    [
      '-czf',
      tmpArchive,
      '--exclude',
      'docs',
      '--exclude',
      'man',
      '-C',
      npmSrcDir,
      '.',
    ],
    { stdio: 'inherit' },
  );
  fs.renameSync(tmpArchive, archiveDest);
  const kb = (fs.statSync(archiveDest).size / 1024).toFixed(0);
  log(`bundled npm runtime (${kb} KiB) -> ${path.relative(root, archiveDest)}`);
}

function stageDaemon() {
  execFileSync('pnpm', ['--filter', '@dkg-mini/daemon', 'run', 'bundle'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  const daemonPkg = JSON.parse(fs.readFileSync(path.join(root, 'packages/daemon/package.json'), 'utf8'));
  fs.mkdirSync(path.join(resDir, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(root, 'packages/daemon/bundle/index.js'), path.join(resDir, 'dist', 'index.js'));
  // The Umanitek Blackbox Python shim is spawned as a sibling of the bundled entry point
  // (dist/index.js -> dist/blackbox_shim.py), so stage it next to index.js.
  const shimSrc = path.join(root, 'packages/daemon/bundle/blackbox_shim.py');
  if (!fs.existsSync(shimSrc)) {
    throw new Error(`missing ${path.relative(root, shimSrc)}; run \`pnpm --filter @dkg-mini/daemon run bundle\` first`);
  }
  const shimDest = path.join(resDir, 'dist', 'blackbox_shim.py');
  fs.copyFileSync(shimSrc, shimDest);
  try {
    fs.chmodSync(shimDest, 0o755);
  } catch {
    fs.chmodSync(shimDest, 0o644);
  }
  fs.copyFileSync(path.join(tauriDir, 'sidecar', 'exit-with-parent.cjs'), path.join(resDir, 'exit-with-parent.cjs'));
  // server.ts reads the version from ../package.json; "module" makes index.js ESM.
  const pkg = { name: daemonPkg.name, version: daemonPkg.version, private: true, type: 'module', license: daemonPkg.license };
  fs.writeFileSync(path.join(resDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  if (!fs.existsSync(path.join(resDir, 'NODE_LICENSE'))) {
    fs.writeFileSync(path.join(resDir, 'NODE_LICENSE'), 'Node.js is MIT licensed: https://github.com/nodejs/node/blob/main/LICENSE\n');
  }
  const size = fs.statSync(path.join(resDir, 'dist', 'index.js')).size;
  log(`daemon ${daemonPkg.version} bundle (${(size / 1024).toFixed(0)} KiB) -> ${path.relative(root, resDir)}`);
}

const triple = targetTriple();
await stageNode(triple);
stageDaemon();
