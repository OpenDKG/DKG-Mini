// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import { MODE } from '../harness/env.js';
import { startDkgTransport } from './dkg.js';
import { startStandIn } from './stand-in.js';
import type { Transport } from './types.js';

export type { Transport, WireEntry } from './types.js';

export function startTransport(): Promise<Transport> {
  const contextGraphId = `dkgm-e2e-${crypto.randomBytes(5).toString('hex')}`;
  return MODE === 'dkg' ? startDkgTransport(contextGraphId) : startStandIn(contextGraphId);
}
