// SPDX-License-Identifier: GPL-3.0-or-later
import net from 'node:net';

const taken = new Set<number>();
const RESERVED = new Set([43110, 9200]);

/**
 * Next port to try. With E2E_PORT_BASE set (shared hosts with assigned ranges) it comes from
 * [base, base + E2E_PORT_SPAN), split between vitest workers; otherwise 0 lets the OS choose.
 */
function candidate(): number {
  const base = Number(process.env.E2E_PORT_BASE || 0);
  if (!base) return 0;
  const span = Number(process.env.E2E_PORT_SPAN || 100);
  const workers = 4;
  const slot = (Number(process.env.VITEST_POOL_ID || 1) - 1) % workers;
  const width = Math.floor(span / workers);
  return base + slot * width + Math.floor(Math.random() * width);
}

/** Binds an in-process server atomically: no gap in which another process can take the port. */
export async function listenOnFreePort(server: net.Server, host: string): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const wanted = candidate();
    if (wanted && (taken.has(wanted) || RESERVED.has(wanted))) continue;
    const port = await new Promise<number | undefined>((resolve) => {
      const onError = () => resolve(undefined);
      server.once('error', onError);
      server.listen(wanted, host, () => {
        server.off('error', onError);
        const address = server.address();
        resolve(address && typeof address === 'object' ? address.port : undefined);
      });
    });
    if (port) {
      taken.add(port);
      return port;
    }
  }
  throw new Error('No free port found');
}

/** A port for a child process to bind. The caller must retry if the child reports it is in use. */
export async function freePort(host = '127.0.0.1'): Promise<number> {
  const probe = net.createServer();
  const port = await listenOnFreePort(probe, host);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}
