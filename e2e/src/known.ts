// SPDX-License-Identifier: GPL-3.0-or-later
// Rows and expected failures.
//
// Every row states the CORRECT behaviour. A row that fails today is listed in known-failures.json
// with the issue it waits on. A listed row:
//   * passes the run only when an assertion inside r.expect() (or r.arrives()) fails;
//   * still fails the run on any other error: a broken set-up step, a crash, a timeout, a TypeError;
//   * FAILS THE RUN WHEN ITS EXPECTATIONS PASS, so the fix is noticed and the entry removed.
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { ARTIFACTS_DIR, E2E_DIR, MODE, type TransportMode } from './harness/env.js';

export interface Registry {
  dkgTransport: number[];
  rows: Record<string, number[]>;
}

export function loadRegistry(): Registry {
  return JSON.parse(fs.readFileSync(path.join(E2E_DIR, 'known-failures.json'), 'utf8')) as Registry;
}

export class KnownFailure extends Error {
  constructor(readonly what: string, readonly detail: string) {
    super(`${what}: ${detail}`);
  }
}

export interface RowContext {
  /** The correct behaviour. May fail only while the row is listed in known-failures.json. */
  expect(what: string, assertion: () => unknown | Promise<unknown>): Promise<void>;
  /**
   * A delivery between daemons that works on the stand-in, so it is a hard check there. On a real
   * node it counts as part of the expectation while the "dkgTransport" issues are open.
   */
  arrives(what: string, assertion: () => unknown | Promise<unknown>): Promise<void>;
}

export interface RowIssues {
  own: number[];
  transport: number[];
}

export interface RowResult {
  outcome: 'pass' | 'expected-fail';
  why?: string;
}

const isAssertion = (err: unknown): err is Error => err instanceof Error && err.name === 'AssertionError';

/** Pure marker logic, unit tested in tests/meta/known.test.ts. */
export async function evaluateRow(id: string, issues: RowIssues, body: (r: RowContext) => Promise<void>): Promise<RowResult> {
  const all = [...new Set([...issues.transport, ...issues.own])];
  let checks = 0;
  const soft = async (what: string, assertion: () => unknown, mayFail: boolean) => {
    checks += 1;
    try {
      await assertion();
    } catch (err) {
      if (mayFail && isAssertion(err)) throw new KnownFailure(what, err.message);
      if (isAssertion(err)) err.message = `${what}: ${err.message}`;
      throw err;
    }
  };
  const context: RowContext = {
    expect: (what, assertion) => soft(what, assertion, all.length > 0),
    arrives: (what, assertion) => soft(what, assertion, issues.transport.length > 0),
  };
  try {
    await body(context);
  } catch (err) {
    if (err instanceof KnownFailure) {
      return { outcome: 'expected-fail', why: err.message.replace(/\s+/g, ' ').slice(0, 300) };
    }
    throw err;
  }
  if (checks === 0) throw new Error(`Row "${id}" has no r.expect() or r.arrives(): it checks nothing.`);
  if (all.length > 0) {
    throw new Error(
      `NOW PASSING: row "${id}" meets the correct behaviour but is still listed as waiting on ${all.map((n) => `#${n}`).join(', ')}. ` +
        (issues.own.length ? `Remove "${id}" from e2e/known-failures.json. ` : '') +
        (issues.transport.length ? 'If the DKG transport issues are fixed, empty "dkgTransport" in e2e/known-failures.json. ' : '') +
        'From then on this row guards the fix.',
    );
  }
  return { outcome: 'pass' };
}

export function recordRow(entry: Record<string, unknown>): void {
  const dir = path.join(ARTIFACTS_DIR, 'rows');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${process.pid}.jsonl`), `${JSON.stringify(entry)}\n`);
}

export interface RowOptions {
  /** The row needs a daemon-to-daemon delivery, so on a real node it also waits on "dkgTransport". */
  transport?: boolean;
  /** Reason the row only runs on the stand-in (for example fault injection). */
  standInOnly?: string;
  /** Reason the row only runs against a real node. */
  realNodeOnly?: string;
  /** Reason the row cannot run at all. */
  skip?: string;
  timeout?: number;
}

export function row(id: string, title: string, options: RowOptions, body: (r: RowContext) => Promise<void>, mode: TransportMode = MODE): void {
  const skip =
    options.skip ??
    (mode === 'dkg' && options.standInOnly ? `stand-in only: ${options.standInOnly}` : undefined) ??
    (mode === 'relay' && options.realNodeOnly ? `real DKG node only: ${options.realNodeOnly}` : undefined);
  const registry = loadRegistry();
  const issues: RowIssues = {
    own: registry.rows[id] ?? [],
    transport: mode === 'dkg' && options.transport ? registry.dkgTransport : [],
  };
  const waitsOn = [...new Set([...issues.transport, ...issues.own])];
  const label = `[${id}] ${title}${waitsOn.length ? ` (expected to fail: ${waitsOn.map((n) => `#${n}`).join(' ')})` : ''}`;
  if (skip) {
    recordRow({ id, title, outcome: 'skipped', waitsOn, why: skip });
    test.skip(label, () => {});
    return;
  }
  test(label, { timeout: options.timeout ?? 90_000 }, async () => {
    const started = Date.now();
    try {
      const result = await evaluateRow(id, issues, body);
      recordRow({ id, title, waitsOn, ms: Date.now() - started, ...result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      recordRow({
        id, title, waitsOn, ms: Date.now() - started,
        outcome: message.startsWith('NOW PASSING') ? 'now-passing' : 'failed',
        why: message.replace(/\s+/g, ' ').slice(0, 500),
      });
      throw err;
    }
  });
}
