// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { evaluateMicroTool } from '../microtools.js';

describe('/captures hint (#177)', () => {
  it('does not mention a developer drive letter', () => {
    const result = evaluateMicroTool('/captures');
    expect(result?.command).toBe('open_captures');
    expect(result?.detail).toBe('Opens your Captures folder');
    expect(result?.detail ?? '').not.toMatch(/\bH:/);
  });
});
