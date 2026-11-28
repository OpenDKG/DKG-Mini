// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import {
  LocalRecordingSink,
  StreamingRecordingSink,
  normalizeSelection,
  regionToPixels,
  type CaptureTransport,
} from '../capture';

describe('area capture crop (#61)', () => {
  it('maps an overlay selection onto the captured frame at 150% scaling', () => {
    // Overlay covered a 1920x1080 CSS-px monitor; the frame is 2880x1620 physical px.
    const region = normalizeSelection({ x: 960, y: 540, width: 192, height: 108 }, { width: 1920, height: 1080 });
    expect(regionToPixels(region, 2880, 1620)).toEqual({ x: 1440, y: 810, width: 288, height: 162 });
  });

  it('does not depend on the window size at capture time', () => {
    // The old code divided by window.innerWidth after the window had shrunk to the
    // 76x128 pill, scaling the crop ~25x. Fractions are fixed when the selection ends.
    const region = normalizeSelection({ x: 100, y: 50, width: 200, height: 100 }, { width: 1280, height: 720 });
    expect(regionToPixels(region, 1280, 720)).toEqual({ x: 100, y: 50, width: 200, height: 100 });
    expect(regionToPixels(region, 2560, 1440)).toEqual({ x: 200, y: 100, width: 400, height: 200 });
  });

  it('handles 125% and 175% scaling within one pixel', () => {
    for (const scale of [1.25, 1.75, 2]) {
      const region = normalizeSelection({ x: 333, y: 211, width: 401, height: 97 }, { width: 1536, height: 864 });
      const px = regionToPixels(region, 1536 * scale, 864 * scale);
      expect(Math.abs(px.x - 333 * scale)).toBeLessThanOrEqual(1);
      expect(Math.abs(px.y - 211 * scale)).toBeLessThanOrEqual(1);
      expect(Math.abs(px.width - 401 * scale)).toBeLessThanOrEqual(1);
      expect(Math.abs(px.height - 97 * scale)).toBeLessThanOrEqual(1);
    }
  });

  it('clamps selections that run past the monitor edge and keeps at least one pixel', () => {
    const region = normalizeSelection({ x: 1900, y: -20, width: 500, height: 60 }, { width: 1920, height: 1080 });
    expect(region.x + region.width).toBeLessThanOrEqual(1);
    expect(region.y).toBe(0);
    const px = regionToPixels(region, 1920, 1080);
    expect(px).toEqual({ x: 1900, y: 0, width: 20, height: 40 });
    expect(regionToPixels({ x: 1, y: 1, width: 0, height: 0 }, 100, 100)).toEqual({ x: 99, y: 99, width: 1, height: 1 });
  });
});

/** In-memory daemon with the same offset rules as packages/daemon/src/captures.ts. */
function fakeDaemon(opts: { failPuts?: number; alwaysFail?: boolean; maxChunkBytes?: number } = {}) {
  let data: Uint8Array = new Uint8Array(0);
  let failures = opts.failPuts ?? 0;
  const puts: Array<{ offset: number; size: number }> = [];
  const completes: Array<{ partial: boolean }> = [];
  const transport: CaptureTransport = {
    begin: async () => ({ uploadId: 'u1', maxChunkBytes: opts.maxChunkBytes ?? 4 * 1024 * 1024 }),
    put: async (_id, offset, body) => {
      if (opts.alwaysFail) throw new Error('ECONNREFUSED');
      const bytes = new Uint8Array(await body.arrayBuffer());
      if (offset > data.length) throw new Error('409');
      if (failures > 0) {
        failures -= 1;
        // Half of the chunk lands before the connection drops.
        data = concat(data.subarray(0, offset), bytes.subarray(0, Math.floor(bytes.length / 2)));
        throw new Error('socket hang up');
      }
      puts.push({ offset, size: bytes.length });
      data = concat(data.subarray(0, offset), bytes);
      return { receivedBytes: data.length };
    },
    complete: async (_id, o) => {
      completes.push({ partial: o.partial });
      return { fileName: o.partial ? 'rec-partial.webm' : 'rec.webm', sizeBytes: data.length, partial: o.partial };
    },
  };
  return { transport, puts, completes, data: () => data };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function chunk(byte: number, size: number): Blob {
  return new Blob([new Uint8Array(size).fill(byte)]);
}

const noSleep = async () => {};

describe('streaming recording sink (#57)', () => {
  it('sends chunks in order as they arrive and saves the whole recording', async () => {
    const d = fakeDaemon({ maxChunkBytes: 1024 });
    const sink = await StreamingRecordingSink.start(d.transport, { name: 'rec.webm', mimeType: 'video/webm', sleep: noSleep });
    const expected: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      sink.push(chunk(i, 300));
      expected.push(...new Array(300).fill(i));
    }
    const result = await sink.finish();
    expect(result.kind).toBe('saved');
    expect(Array.from(d.data())).toEqual(expected);
    expect(d.completes).toEqual([{ partial: false }]);
    // Never more than one PUT's worth (here 1024 bytes) is sent at once.
    expect(Math.max(...d.puts.map((p) => p.size))).toBeLessThanOrEqual(1024);
  });

  it('resends from the confirmed offset after a dropped connection', async () => {
    const d = fakeDaemon({ failPuts: 2 });
    const sink = await StreamingRecordingSink.start(d.transport, { name: 'rec.webm', mimeType: 'video/webm', sleep: noSleep });
    sink.push(chunk(1, 1000));
    sink.push(chunk(2, 1000));
    const result = await sink.finish();
    expect(result.kind).toBe('saved');
    expect(d.data().length).toBe(2000);
    expect(d.data()[999]).toBe(1);
    expect(d.data()[1000]).toBe(2);
  });

  it('bounds memory: asks the caller to stop once too much is unsaved', async () => {
    const d = fakeDaemon({ alwaysFail: true });
    const onOverLimit = vi.fn();
    const downloads: Array<{ name: string; size: number }> = [];
    let now = 0;
    const sink = await StreamingRecordingSink.start(d.transport, {
      name: 'rec.webm',
      mimeType: 'video/webm',
      maxPendingBytes: 4096,
      giveUpMs: 1000,
      sleep: async (ms) => {
        now += ms;
      },
      now: () => now,
      onOverLimit,
      download: (blob, name) => downloads.push({ name, size: blob.size }),
    });
    for (let i = 0; i < 10; i += 1) sink.push(chunk(i, 512));
    expect(onOverLimit).toHaveBeenCalledTimes(1);
    const result = await sink.finish();
    // Nothing reached the daemon, so the whole recording is downloaded locally; no byte is lost.
    expect(result).toEqual({ kind: 'downloaded', localFileName: 'rec.webm', localBytes: 5120 });
    expect(downloads).toEqual([{ name: 'rec.webm', size: 5120 }]);
  });

  it('keeps what reached the daemon as -partial and downloads only the unsent tail', async () => {
    let fail = false;
    const d = fakeDaemon();
    const transport: CaptureTransport = {
      ...d.transport,
      put: async (...args) => {
        if (fail) throw new Error('ECONNREFUSED');
        return d.transport.put(...args);
      },
    };
    let now = 0;
    const downloads: Array<{ name: string; size: number }> = [];
    const sink = await StreamingRecordingSink.start(transport, {
      name: 'rec.webm',
      mimeType: 'video/webm',
      giveUpMs: 1000,
      sleep: async (ms) => {
        now += ms;
      },
      now: () => now,
      download: (blob, name) => downloads.push({ name, size: blob.size }),
    });
    sink.push(chunk(1, 700));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    fail = true;
    sink.push(chunk(2, 300));
    // The daemon comes back only for the final "complete" call.
    const finished = sink.finish();
    const result = await finished;
    expect(d.data().length).toBe(700);
    expect(downloads).toEqual([{ name: 'rec-unsaved-tail.webm', size: 300 }]);
    expect(result).toMatchObject({ kind: 'partial-local', localFileName: 'rec-unsaved-tail.webm', localBytes: 300 });
    expect(d.completes).toEqual([{ partial: true }]);
  });

  it('marks a recording that ended on an encoder error as partial', async () => {
    const d = fakeDaemon();
    const sink = await StreamingRecordingSink.start(d.transport, { name: 'rec.webm', mimeType: 'video/webm', sleep: noSleep });
    sink.push(chunk(7, 10));
    const result = await sink.finish({ partial: true });
    expect(result).toMatchObject({ kind: 'saved', capture: { partial: true } });
  });
});

describe('local recording sink (no daemon)', () => {
  it('downloads the recording and signals the memory bound', async () => {
    const onOverLimit = vi.fn();
    const downloads: number[] = [];
    const sink = new LocalRecordingSink({
      name: 'rec.webm',
      mimeType: 'video/webm',
      maxLocalBytes: 1000,
      onOverLimit,
      download: (blob) => downloads.push(blob.size),
    });
    sink.push(chunk(1, 600));
    sink.push(chunk(1, 600));
    expect(onOverLimit).toHaveBeenCalledWith('local');
    expect(await sink.finish()).toEqual({ kind: 'downloaded', localFileName: 'rec.webm', localBytes: 1200 });
    expect(downloads).toEqual([1200]);
  });

  it('reports an empty recording', async () => {
    expect(await new LocalRecordingSink({ name: 'x.webm', mimeType: 'video/webm' }).finish()).toEqual({ kind: 'empty' });
  });
});
