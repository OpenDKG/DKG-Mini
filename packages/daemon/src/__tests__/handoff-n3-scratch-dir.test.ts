// SPDX-License-Identifier: GPL-3.0-or-later
// Review N3: two handoff items must never share a scratch folder.
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getHandoffScratchDir } from '../sandbox.js';

describe('review N3: scratch folder per item', () => {
  it('ids that clean or cut to the same text get different folders', () => {
    const dir = '/tmp/dkg-n3';
    const long = 'x'.repeat(90);
    const pairs: Array<[string, string]> = [
      ['a.b', 'a_b'],
      ['item/1', 'item_1'],
      [`${long}A`, `${long}B`],
    ];
    for (const [a, b] of pairs) {
      expect(getHandoffScratchDir(dir, a), `${a} vs ${b}`).not.toBe(getHandoffScratchDir(dir, b));
    }
  });

  it('is stable for one id and stays inside handoff-workspaces', () => {
    const dir = '/tmp/dkg-n3';
    const a = getHandoffScratchDir(dir, 'item_abc');
    expect(a).toBe(getHandoffScratchDir(dir, 'item_abc'));
    expect(path.dirname(a).endsWith('handoff-workspaces')).toBe(true);
    expect(path.basename(getHandoffScratchDir(dir, '../../etc'))).not.toContain('/');
    expect(path.basename(getHandoffScratchDir(dir, 'z'.repeat(500))).length).toBeLessThanOrEqual(64 + 13);
  });
});
