// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeWebmDurationMs, encodeEbmlSizeVint, patchWebmDurationFile } from '../webm-duration.js';

function ebmlElement(idHex: string, payload: Buffer, unknownSize = false): Buffer {
  const id = Buffer.from(idHex, 'hex');
  const size = unknownSize
    ? Buffer.from('01ffffffffffffff', 'hex')
    : encodeEbmlSizeVint(payload.length);
  return Buffer.concat([id, size, payload]);
}

function buildUint(value: number): Buffer {
  if (value <= 0xff) return Buffer.from([value]);
  if (value <= 0xffff) {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(value, 0);
    return b;
  }
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value, 0);
  return b;
}

function simpleBlock(relTimecode: number, payloadSize = 8): Buffer {
  const head = Buffer.from([0x81, 0x00, 0x00, 0x80]); // track 1 + rel tc + keyframe
  head.writeInt16BE(relTimecode, 1);
  return Buffer.concat([head, Buffer.alloc(payloadSize, 0xaa)]);
}

function makeSampleWebm(opts: { unknownSegment?: boolean; unknownCluster?: boolean; withExistingDuration?: boolean } = {}): Buffer {
  const ebml = ebmlElement('1a45dfa3', Buffer.from('428681014282847765626d', 'hex'));
  const infoChildren = [
    ebmlElement('2ad7b1', Buffer.from('0f4240', 'hex')), // 1_000_000 ns
    ebmlElement('4d80', Buffer.from('Chrome', 'utf8')),
  ];
  if (opts.withExistingDuration) {
    const d = Buffer.alloc(8);
    d.writeDoubleBE(5000, 0);
    infoChildren.push(ebmlElement('4489', d));
  }
  const info = ebmlElement('1549a966', Buffer.concat(infoChildren));
  const tracks = ebmlElement('1654ae6b', Buffer.from('ae83810186', 'hex'));

  const cluster0 = ebmlElement(
    '1f43b675',
    Buffer.concat([
      ebmlElement('e7', buildUint(0)),
      ebmlElement('a3', simpleBlock(0)),
      ebmlElement('a3', simpleBlock(1000)),
    ]),
    Boolean(opts.unknownCluster),
  );
  const cluster1 = ebmlElement(
    '1f43b675',
    Buffer.concat([
      ebmlElement('e7', buildUint(4000)),
      ebmlElement('a3', simpleBlock(250)),
    ]),
    Boolean(opts.unknownCluster),
  );

  const segment = ebmlElement(
    '18538067',
    Buffer.concat([info, tracks, cluster0, cluster1]),
    Boolean(opts.unknownSegment),
  );
  return Buffer.concat([ebml, segment]);
}

describe('webm duration metadata patcher', () => {
  it('patches unknown-size MediaRecorder WebM files with Duration matching clusters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dkg-webm-'));
    try {
      const filePath = join(dir, 'rec.webm');
      const raw = makeSampleWebm({ unknownSegment: true, unknownCluster: true });
      writeFileSync(filePath, raw);

      expect(raw.includes(Buffer.from('4489', 'hex'))).toBe(false);
      const patched = await patchWebmDurationFile(filePath);
      expect(patched).toBe(true);

      const updated = readFileSync(filePath);
      expect(updated.includes(Buffer.from('448988', 'hex'))).toBe(true);
      const ms = computeWebmDurationMs(updated);
      expect(ms).not.toBeNull();
      // Last frame at 4000 + 250 + ~33 ms tail frame = ~4283 ms
      expect(ms!).toBeGreaterThanOrEqual(4270);
      expect(ms!).toBeLessThanOrEqual(4320);

      // Second pass must be a safe no-op.
      expect(await patchWebmDurationFile(filePath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates finite Segment and expanding Info VINT cleanly across 126->127 boundary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dkg-webm-finite-'));
    try {
      const filePath = join(dir, 'finite.webm');
      // Build Info close to 1-byte VINT max (126 bytes) so adding 11 bytes forces 2-byte VINT.
      const ebml = ebmlElement('1a45dfa3', Buffer.from('4282847765626d', 'hex'));
      const info = ebmlElement(
        '1549a966',
        Buffer.concat([
          ebmlElement('2ad7b1', Buffer.from('0f4240', 'hex')),
          ebmlElement('4d80', Buffer.alloc(110, 0x41)),
        ]),
      );
      const cluster = ebmlElement(
        '1f43b675',
        Buffer.concat([ebmlElement('e7', buildUint(1500)), ebmlElement('a3', simpleBlock(500))]),
      );
      const segment = ebmlElement('18538067', Buffer.concat([info, cluster]), false);
      writeFileSync(filePath, Buffer.concat([ebml, segment]));

      const patched = await patchWebmDurationFile(filePath);
      expect(patched).toBe(true);
      const updated = readFileSync(filePath);
      const ms = computeWebmDurationMs(updated);
      expect(ms).not.toBeNull();
      expect(ms!).toBeGreaterThanOrEqual(2020);
      expect(ms!).toBeLessThanOrEqual(2050);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores non-WebM buffers and files that already declare Duration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dkg-webm-noop-'));
    try {
      const junk = join(dir, 'junk.webm');
      writeFileSync(junk, Buffer.from('not a webm file at all'));
      expect(await patchWebmDurationFile(junk)).toBe(false);

      const hasDur = join(dir, 'has-dur.webm');
      writeFileSync(hasDur, makeSampleWebm({ withExistingDuration: true, unknownSegment: true }));
      expect(await patchWebmDurationFile(hasDur)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
