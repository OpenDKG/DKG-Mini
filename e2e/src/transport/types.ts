// SPDX-License-Identifier: GPL-3.0-or-later
import type { TransportMode } from '../harness/env.js';

export interface WireEntry {
  at: number;
  method: string;
  path: string;
  status: number;
  /** Parsed JSON request body, or the raw text. Authorization headers are never recorded. */
  body: any;
}

export interface RelayFaults {
  /** Return every stored packet / result row twice. */
  duplicate: boolean;
  /** 'desc' returns the newest entries first. */
  order: 'asc' | 'desc';
  /** Drop every connection, like a stopped node. */
  down: boolean;
}

export interface Transport {
  mode: TransportMode;
  label: string;
  contextGraphId: string;
  endpoint(index: number): { url: string; token?: string };
  /** Every request the daemons sent. */
  wire: WireEntry[];
  /** Fault injection. Stand-in only. */
  faults?: RelayFaults;
  close(): Promise<void>;
}
