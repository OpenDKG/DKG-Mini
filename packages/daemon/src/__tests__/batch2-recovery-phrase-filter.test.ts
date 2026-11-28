// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { isSensitiveClipboardText } from '@dkg-mini/shared';
import { generateRecoveryPhrase } from '../key-auth.js';

describe('the app\'s own recovery phrase never enters clipboard history (#23)', () => {
  it('flags every generated phrase, as copied by the identity screen', () => {
    const missed: number[] = [];
    for (let i = 0; i < 500; i += 1) {
      if (!isSensitiveClipboardText(generateRecoveryPhrase())) missed.push(i);
    }
    expect(missed).toEqual([]);
  });
});
