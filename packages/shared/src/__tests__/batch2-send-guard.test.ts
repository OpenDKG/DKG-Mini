// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { evaluateMicroTool } from '../microtools.js';
import { isComposerSendBlocked } from '../send-guard.js';

const HINT = 'Choose who gets this';

describe('Chat send with no recipient (#142)', () => {
  it.each(['2+2', '10 km to mi', 'time in Tokyo'])('stays blocked for the instant result "%s"', (input) => {
    const result = evaluateMicroTool(input);
    expect(result).not.toBeNull();
    expect(isComposerSendBlocked(HINT, result)).toBe(true);
  });

  it('stays blocked for plain text', () => {
    expect(isComposerSendBlocked(HINT, evaluateMicroTool('hello there'))).toBe(true);
  });

  it('lets a slash command through', () => {
    expect(isComposerSendBlocked(HINT, evaluateMicroTool('/captures'))).toBe(false);
  });

  it('blocks nothing when there is no hint', () => {
    expect(isComposerSendBlocked(undefined, evaluateMicroTool('2+2'))).toBe(false);
  });
});
