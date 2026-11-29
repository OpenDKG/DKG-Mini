// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { evaluateMicroTool, isSensitiveClipboardText } from '../microtools.js';

describe('@dkg-mini/shared v0.2 instant micro-tools', () => {
  it('evaluates math expressions safely without eval', () => {
    const r1 = evaluateMicroTool('(12 + 8) * 3 - 4^2');
    expect(r1?.kind).toBe('math');
    expect(r1?.value).toBe('44');

    const r2 = evaluateMicroTool('sqrt(144) + round(2.7)');
    expect(r2?.kind).toBe('math');
    expect(r2?.value).toBe('15');
  });

  it('evaluates currency, unit, and timezone conversions', () => {
    const cur = evaluateMicroTool('250 EUR in RSD');
    expect(cur?.kind).toBe('conversion');
    expect(cur?.value).toContain('RSD');

    const temp = evaluateMicroTool('72 F in C');
    expect(temp?.kind).toBe('conversion');
    expect(temp?.value).toContain('22.2222°C');

    const tz = evaluateMicroTool('time in Tokyo');
    expect(tz?.kind).toBe('timezone');
    expect(tz?.detail).toBe('Asia/Tokyo');
  });

  it('parses slash commands and ignores plain prose', () => {
    const cmd = evaluateMicroTool('/captures');
    expect(cmd?.kind).toBe('command');
    expect(cmd?.command).toBe('open_captures');

    expect(evaluateMicroTool('Podseti Marka sutra u 10h')).toBeNull();
    expect(evaluateMicroTool('42')).toBeNull();
  });
});

describe('@dkg-mini/shared v0.2 clipboard sensitivity filter', () => {
  it('blocks secrets, tokens, and private key headers', () => {
    const pemHeader = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
    expect(isSensitiveClipboardText(`${pemHeader}\nTESTDATA`)).toBe(true);
    expect(isSensitiveClipboardText(['sk', 'live', '1234567890abcdef'].join('_'))).toBe(true);
    expect(isSensitiveClipboardText(['ghp', '1234567890abcdefghijklmnopqr'].join('_'))).toBe(true);
    expect(isSensitiveClipboardText('password=MyTestValue99')).toBe(true);
    expect(isSensitiveClipboardText('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb')).toBe(true);
  });

  it('allows normal notes, snippets, and URLs', () => {
    expect(isSensitiveClipboardText('https://opendkg.org/donate/')).toBe(false);
    expect(isSensitiveClipboardText('Review PR #42 and run vitest')).toBe(false);
  });
});
