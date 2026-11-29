// SPDX-License-Identifier: GPL-3.0-or-later
// #6 review note: after a crash connection.json stays behind, and readers (dkg-mini-pair, the
// stdio bridge, the Vite dev proxy) sent its token to whatever now listens on that port.
// Readers now skip a file whose pid is not a running daemon.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findConnection, isDaemonProcessAlive, writeConnectionFile } from '../device-auth.js';

const dirs: string[] = [];
const kids: Array<ReturnType<typeof spawn>> = [];
afterEach(() => {
  for (const k of kids.splice(0)) k.kill();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function startProcess(...args: string[]) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...args], { stdio: 'ignore' });
  kids.push(child);
  return child;
}

describe('#6 a stale connection file is not trusted', () => {
  it('ignores a file whose pid has exited or is not a daemon; uses a live one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec06c-'));
    dirs.push(dir);
    const file = path.join(dir, 'connection.json');
    const env = { DKG_MINI_CONNECTION_FILE: file, HOME: dir, XDG_DATA_HOME: dir, LOCALAPPDATA: dir, USERPROFILE: dir };

    const gone = startProcess('/opt/dkg/daemon/dist/index.js');
    const gonePid = gone.pid!;
    gone.kill();
    await new Promise((r) => gone.once('exit', r));
    writeConnectionFile(file, { url: 'http://127.0.0.1:44821', token: 'stale-token', pid: gonePid });
    expect(isDaemonProcessAlive(gonePid)).toBe(false);
    expect(findConnection(env)).toBeNull();

    if (process.platform === 'linux') {
      const other = startProcess('unrelated-program');
      await new Promise((r) => setTimeout(r, 100));
      writeConnectionFile(file, { url: 'http://127.0.0.1:44821', token: 'stale-token', pid: other.pid! });
      expect(findConnection(env)).toBeNull();
    }

    const live = startProcess('/opt/dkg/daemon/dist/index.js');
    await new Promise((r) => setTimeout(r, 100));
    writeConnectionFile(file, { url: 'http://127.0.0.1:44821', token: 'live-token', pid: live.pid! });
    expect(findConnection(env)?.token).toBe('live-token');
  });
});
