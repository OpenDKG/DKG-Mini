// SPDX-License-Identifier: GPL-3.0-or-later
// Preloaded into every daemon under test (node --import).
// 1. Keeps the suite hermetic: any non-loopback request is refused and logged, so tests never touch
//    production auth, GitHub or anything else, and "zero telemetry" can be asserted.
// 2. Ends the daemon if the test runner that started it goes away, so no process is left behind.
import fs from 'node:fs';
import net from 'node:net';

const LOG = process.env.E2E_NET_LOG;
const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const record = (target) => {
  if (LOG) fs.appendFileSync(LOG, `${target}\n`);
};

const realFetch = globalThis.fetch;
globalThis.fetch = async function guardedFetch(input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!LOOPBACK.has(url.hostname)) {
    record(`${(init?.method ?? 'GET').toUpperCase()} ${url.origin}${url.pathname}`);
    throw new TypeError('fetch failed: blocked by e2e netguard (non-loopback)');
  }
  return realFetch(input, init);
};

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' && first !== null ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
  if (host && !LOOPBACK.has(host)) {
    record(`SOCKET ${host}`);
    throw new Error('blocked by e2e netguard (non-loopback socket)');
  }
  return realConnect.apply(this, args);
};

const parent = Number(process.env.E2E_PARENT_PID || 0);
if (parent) {
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      process.exit(0);
    }
  }, 1000).unref();
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.prependListener(signal, () => console.log(`[e2e] ${signal} received at ${new Date().toISOString()}`));
}
