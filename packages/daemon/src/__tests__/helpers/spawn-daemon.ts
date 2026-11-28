// SPDX-License-Identifier: GPL-3.0-or-later
// Spawns the real daemon entrypoint (src/index.ts through tsx) in an isolated cwd/HOME.

import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const daemonRoot = path.resolve(here, '..', '..', '..');
const entry = path.join(daemonRoot, 'src', 'index.ts');
// Resolve tsx from the daemon package, not from the isolated cwd the child runs in.
const tsxLoader = pathToFileURL(
  createRequire(path.join(daemonRoot, 'package.json')).resolve('tsx'),
).href;

export interface SpawnedDaemon {
  child: ChildProcess;
  output: () => string;
  /** Resolves with the listening base URL, or rejects with the process output if it exits first. */
  ready: Promise<string>;
  /** Resolves with the exit code once the process has exited. */
  exited: Promise<number | null>;
  stop: () => Promise<void>;
}

export function spawnDaemon(options: {
  cwd: string;
  home: string;
  env?: Record<string, string>;
  nodeArgs?: string[];
  pipeStdin?: boolean;
}): SpawnedDaemon {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: options.home,
    USERPROFILE: options.home,
    // Keep background integrations pointed at a closed port so the test never leaves the host.
    DKG_API_URL: 'http://127.0.0.1:9',
    DKG_AUTH_SERVICE_URL: 'http://127.0.0.1:9',
    OPENCODE_URL: 'http://127.0.0.1:9',
    OLLAMA_HOST: 'http://127.0.0.1:9',
    // Never the reserved default port 43110, whatever the test or a regression does.
    DAEMON_PORT: '0',
    ...options.env,
  };
  // Same source condition as vitest.config.ts and `pnpm dev`, so a clean checkout needs no build.
  const child = spawn(
    process.execPath,
    [...(options.nodeArgs ?? []), '--conditions=@dkg-mini/source', '--import', tsxLoader, entry],
    {
      cwd: options.cwd,
      env,
      stdio: [options.pipeStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const ready = new Promise<string>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const m = out.match(/listening on (http:\/\/[^\s]+:\d+)/);
      if (m) resolve(m[1]!);
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    void exited.then((code) => reject(new Error(`daemon exited (${code}) before listening:\n${out}`)));
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(timer);
    }
  };
  return { child, output: () => out, ready, exited, stop };
}
