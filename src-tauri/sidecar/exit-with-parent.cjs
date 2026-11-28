// SPDX-License-Identifier: GPL-3.0-or-later
// Preloaded into the bundled daemon (`node --require`). The desktop shell keeps our stdin open;
// when the shell quits or crashes the pipe closes, and we run the daemon's own SIGTERM shutdown.
// Works on every OS, including Windows (no signals) and macOS (no parent-death signal).
'use strict';

if (process.env.DKG_MINI_EXIT_WITH_PARENT === '1') {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // Last resort if the daemon's shutdown hangs.
    setTimeout(() => process.exit(0), 5000).unref();
    if (process.listenerCount('SIGTERM') > 0) process.emit('SIGTERM', 'SIGTERM');
    else process.exit(0);
  };
  process.stdin.on('end', stop);
  process.stdin.on('close', stop);
  process.stdin.on('error', stop);
  process.stdin.resume();
}
