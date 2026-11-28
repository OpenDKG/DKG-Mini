// SPDX-License-Identifier: GPL-3.0-or-later
// The marker itself: an expected failure must never hide anything else, and a fix must be noticed.
import { describe, expect, it } from 'vitest';
import { evaluateRow, loadRegistry } from '../../src/known.js';

const listed = { own: [123], transport: [] };
const unlisted = { own: [], transport: [] };
const onNode = { own: [], transport: [80, 81] };

describe('expected-failure marker', () => {
  it('unlisted row: passes when correct', async () => {
    await expect(evaluateRow('x', unlisted, (r) => r.expect('w', () => expect(1).toBe(1)))).resolves.toEqual({ outcome: 'pass' });
  });
  it('unlisted row: a failed expectation fails the run', async () => {
    await expect(evaluateRow('x', unlisted, (r) => r.expect('w', () => expect(1).toBe(2)))).rejects.toThrow(/w: /);
  });
  it('listed row: a failed expectation is an expected failure', async () => {
    await expect(evaluateRow('x', listed, (r) => r.expect('w', () => expect(1).toBe(2)))).resolves.toMatchObject({ outcome: 'expected-fail' });
  });
  it('listed row: passing expectations FAIL the run and name the row', async () => {
    await expect(evaluateRow('the.row', listed, (r) => r.expect('w', () => expect(1).toBe(1)))).rejects.toThrow(/NOW PASSING: row "the\.row".*#123.*Remove "the\.row"/s);
  });
  it('listed row: a set-up assertion outside r.expect still fails the run', async () => {
    await expect(evaluateRow('x', listed, async () => { expect('set-up').toBe('broken'); })).rejects.toThrow(/set-up/);
  });
  it('listed row: a non-assertion error inside r.expect still fails the run', async () => {
    await expect(evaluateRow('x', listed, (r) => r.expect('w', () => { throw new TypeError('crash'); }))).rejects.toThrow('crash');
    await expect(evaluateRow('x', listed, (r) => r.expect('w', async () => { await Promise.reject(new Error('timeout')); }))).rejects.toThrow('timeout');
  });
  it('a row that checks nothing fails', async () => {
    await expect(evaluateRow('x', unlisted, async () => {})).rejects.toThrow(/checks nothing/);
  });
  it('delivery checks are hard on the stand-in, even in a listed row', async () => {
    await expect(evaluateRow('x', listed, (r) => r.arrives('d', () => expect(1).toBe(2)))).rejects.toThrow(/d: /);
  });
  it('delivery checks are expected to fail on a real node while the transport issues are open', async () => {
    await expect(evaluateRow('x', onNode, (r) => r.arrives('d', () => expect(1).toBe(2)))).resolves.toMatchObject({ outcome: 'expected-fail' });
  });
  it('registry entries are issue numbers', () => {
    const registry = loadRegistry();
    for (const [id, issues] of Object.entries(registry.rows)) {
      expect(issues.length, id).toBeGreaterThan(0);
      expect(issues.every((n) => Number.isInteger(n) && n > 0), id).toBe(true);
    }
  });
});
