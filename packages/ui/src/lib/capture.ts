// SPDX-License-Identifier: GPL-3.0-or-later
//
// Capture helpers: crop maths (#61), binary screenshot upload (#60) and a
// streaming recording sink (#57) that sends MediaRecorder chunks to the
// daemon as they arrive instead of keeping the whole recording in memory.

import type { StagedAttachment } from '@dkg-mini/shared';
import { apiFetch } from './api';

// ---------------------------------------------------------------------------
// Crop maths (#61)
// ---------------------------------------------------------------------------

export interface CssRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The overlay's CSS viewport at the moment the user finished the selection. */
export interface SelectionViewport {
  width: number;
  height: number;
}

/** A selection in 0..1 units of the overlay, which covers exactly one monitor. DPI-independent. */
export interface NormalizedRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/**
 * Converts a selection made on the full-monitor overlay into monitor fractions.
 * It must be called with the overlay's own viewport, measured when the selection
 * ends: by the time the capture runs the window may already be the 76x128 pill.
 */
export function normalizeSelection(rect: CssRect, viewport: SelectionViewport): NormalizedRegion {
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const x0 = clamp01(rect.x / vw);
  const y0 = clamp01(rect.y / vh);
  const x1 = clamp01((rect.x + Math.max(0, rect.width)) / vw);
  const y1 = clamp01((rect.y + Math.max(0, rect.height)) / vh);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Maps monitor fractions onto a captured frame (or a monitor) of `frameWidth` x `frameHeight` pixels. */
export function regionToPixels(region: NormalizedRegion, frameWidth: number, frameHeight: number): PixelRect {
  const fw = Math.max(1, Math.round(frameWidth));
  const fh = Math.max(1, Math.round(frameHeight));
  const x = Math.min(fw - 1, Math.max(0, Math.round(region.x * fw)));
  const y = Math.min(fh - 1, Math.max(0, Math.round(region.y * fh)));
  const right = Math.min(fw, Math.max(x + 1, Math.round((region.x + region.width) * fw)));
  const bottom = Math.min(fh, Math.max(y + 1, Math.round((region.y + region.height) * fh)));
  return { x, y, width: right - x, height: bottom - y };
}

// ---------------------------------------------------------------------------
// Web screenshot fallback (#60, #61): one binary PNG, uploaded once.
// ---------------------------------------------------------------------------

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not encode PNG'))), 'image/png');
  });
}

/**
 * Grabs one frame via getDisplayMedia and returns it as a PNG Blob, optionally
 * cropped to `region`. Returns null when screen sharing is unavailable.
 */
export async function captureDisplayFramePng(region?: NormalizedRegion): Promise<Blob | null> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) return null;
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  try {
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    await new Promise((r) => setTimeout(r, 120));
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) throw new Error('Screen frame has no size');
    const src = region ? regionToPixels(region, vw, vh) : { x: 0, y: 0, width: vw, height: vh };
    const canvas = document.createElement('canvas');
    canvas.width = src.width;
    canvas.height = src.height;
    canvas.getContext('2d')?.drawImage(video, src.x, src.y, src.width, src.height, 0, 0, src.width, src.height);
    video.srcObject = null;
    const blob = await canvasToPngBlob(canvas);
    canvas.width = 0;
    canvas.height = 0;
    return blob;
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}

export interface SavedCapture {
  fileName: string;
  sizeBytes: number;
  partial?: boolean;
  attachment?: StagedAttachment;
}

/** Streams one finished capture (e.g. a screenshot) to the daemon as raw bytes. */
export function uploadCaptureBlob(
  blob: Blob,
  meta: { name: string; kind: 'screenshot' | 'recording'; mimeType: string; stageToDropShelf?: boolean },
): Promise<SavedCapture> {
  const qs = new URLSearchParams({
    name: meta.name,
    kind: meta.kind,
    mimeType: meta.mimeType,
    stage: meta.stageToDropShelf ? '1' : '0',
  });
  return apiFetch<SavedCapture>(`/api/captures?${qs.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: blob,
  });
}

/** Tells the daemon about a screenshot the desktop shell already wrote into Captures/. */
export function registerNativeCapture(fileName: string, stageToDropShelf: boolean): Promise<SavedCapture> {
  return apiFetch<SavedCapture>('/api/captures/register', {
    method: 'POST',
    body: JSON.stringify({ fileName, mimeType: 'image/png', stageToDropShelf }),
  });
}

/** Saves a Blob through the browser's download flow (no daemon available). */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function captureFileStamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

// ---------------------------------------------------------------------------
// Streaming recording sink (#57)
// ---------------------------------------------------------------------------

/** Largest amount of recorded-but-not-yet-saved video kept in the webview. */
export const MAX_PENDING_RECORDING_BYTES = 64 * 1024 * 1024;
/** Chunks are grouped into PUTs of up to this size. */
export const TARGET_PUT_BYTES = 4 * 1024 * 1024;
/** Without a daemon, recordings are kept in memory up to this size and then downloaded. */
export const MAX_LOCAL_RECORDING_BYTES = 256 * 1024 * 1024;
/** Give up on an unreachable daemon after this long and save the unsent tail locally. */
export const UPLOAD_GIVE_UP_MS = 60_000;

export interface CaptureTransport {
  begin(meta: { name: string; kind: 'recording'; mimeType: string }): Promise<{ uploadId: string; maxChunkBytes: number; recovered?: string[] }>;
  put(uploadId: string, offset: number, body: Blob): Promise<{ receivedBytes: number }>;
  complete(uploadId: string, opts: { partial: boolean; stageToDropShelf?: boolean }): Promise<SavedCapture>;
}

export const daemonCaptureTransport: CaptureTransport = {
  begin: (meta) =>
    apiFetch('/api/captures/uploads', { method: 'POST', body: JSON.stringify(meta) }),
  put: (uploadId, offset, body) =>
    apiFetch(`/api/captures/uploads/${encodeURIComponent(uploadId)}?offset=${offset}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
    }),
  complete: (uploadId, opts) =>
    apiFetch(`/api/captures/uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
};

export type RecordingSinkResult =
  | { kind: 'saved'; capture: SavedCapture; recovered: string[] }
  /** Some or all data could not reach the daemon; it was downloaded locally as `localFileName`. */
  | { kind: 'partial-local'; capture?: SavedCapture; localFileName: string; localBytes: number }
  | { kind: 'downloaded'; localFileName: string; localBytes: number }
  /** All data reached the daemon but finalising failed; the daemon saves it as "-recovered" later. */
  | { kind: 'kept-by-daemon'; confirmedBytes: number }
  | { kind: 'empty' };

export interface RecordingSink {
  /** Bytes recorded but not yet confirmed saved. Never above the sink's bound. */
  readonly pendingBytes: number;
  push(chunk: Blob): void;
  /** Flushes everything, then finalises. `partial` marks a recording that ended on an error. */
  finish(opts?: { partial?: boolean }): Promise<RecordingSinkResult>;
}

export interface RecordingSinkOptions {
  name: string;
  mimeType: string;
  /** Called once when the bound is reached; the caller must stop the recorder. */
  onOverLimit?: (reason: 'pending' | 'local') => void;
  /** Non-fatal status for the UI (e.g. "daemon unreachable, retrying"). */
  onWarning?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  download?: (blob: Blob, fileName: string) => void;
  maxPendingBytes?: number;
  maxLocalBytes?: number;
  giveUpMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Keeps the recording in memory (bounded) and downloads it at the end. Used without a daemon. */
export class LocalRecordingSink implements RecordingSink {
  private chunks: Blob[] = [];
  private bytes = 0;
  private overLimitSent = false;

  constructor(private readonly opts: RecordingSinkOptions) {}

  get pendingBytes(): number {
    return this.bytes;
  }

  push(chunk: Blob): void {
    if (!chunk.size) return;
    this.chunks.push(chunk);
    this.bytes += chunk.size;
    if (!this.overLimitSent && this.bytes >= (this.opts.maxLocalBytes ?? MAX_LOCAL_RECORDING_BYTES)) {
      this.overLimitSent = true;
      this.opts.onOverLimit?.('local');
    }
  }

  async finish(): Promise<RecordingSinkResult> {
    if (this.bytes === 0) return { kind: 'empty' };
    const blob = new Blob(this.chunks, { type: this.opts.mimeType });
    this.chunks = [];
    (this.opts.download ?? downloadBlob)(blob, this.opts.name);
    const localBytes = this.bytes;
    this.bytes = 0;
    return { kind: 'downloaded', localFileName: this.opts.name, localBytes };
  }
}

/**
 * Sends recorder chunks to the daemon in order, one PUT at a time, and keeps at
 * most `maxPendingBytes` in memory. A failed PUT is retried from the daemon's
 * confirmed offset with backoff. If the daemon stays unreachable for `giveUpMs`
 * after the recording stopped, the unsent tail is downloaded locally and the
 * daemon side is finalised as a "-partial" file once possible, so no recorded
 * byte is thrown away.
 */
export class StreamingRecordingSink implements RecordingSink {
  private queue: Blob[] = [];
  private queuedBytes = 0;
  private inflightBytes = 0;
  private offset = 0;
  private draining: Promise<void> | null = null;
  private failedSinceMs: number | null = null;
  private overLimitSent = false;
  private finished = false;
  private stopRequested = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  private constructor(
    private readonly transport: CaptureTransport,
    private readonly uploadId: string,
    private readonly maxChunkBytes: number,
    private readonly recovered: string[],
    private readonly opts: RecordingSinkOptions,
  ) {
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
  }

  static async start(transport: CaptureTransport, opts: RecordingSinkOptions): Promise<StreamingRecordingSink> {
    const res = await transport.begin({ name: opts.name, kind: 'recording', mimeType: opts.mimeType });
    return new StreamingRecordingSink(
      transport,
      res.uploadId,
      Math.max(1, Math.min(res.maxChunkBytes || TARGET_PUT_BYTES, TARGET_PUT_BYTES)),
      res.recovered ?? [],
      opts,
    );
  }

  get pendingBytes(): number {
    return this.queuedBytes + this.inflightBytes;
  }

  get confirmedBytes(): number {
    return this.offset;
  }

  push(chunk: Blob): void {
    if (this.finished || !chunk.size) return;
    this.queue.push(chunk);
    this.queuedBytes += chunk.size;
    if (!this.overLimitSent && this.pendingBytes >= (this.opts.maxPendingBytes ?? MAX_PENDING_RECORDING_BYTES)) {
      this.overLimitSent = true;
      this.opts.onOverLimit?.('pending');
    }
    this.kick();
  }

  private kick(): void {
    if (!this.draining) {
      this.draining = this.drain().finally(() => {
        this.draining = null;
        if (this.queue.length > 0 && !this.stopRequested) this.kick();
      });
    }
  }

  /** Takes queued chunks up to the PUT size; a single larger chunk is split. */
  private takeBatch(): Blob {
    const parts: Blob[] = [];
    let size = 0;
    while (this.queue.length > 0 && size < this.maxChunkBytes) {
      const head = this.queue[0];
      const room = this.maxChunkBytes - size;
      if (head.size <= room) {
        parts.push(head);
        size += head.size;
        this.queue.shift();
      } else {
        parts.push(head.slice(0, room));
        this.queue[0] = head.slice(room);
        size += room;
      }
    }
    this.queuedBytes -= size;
    this.inflightBytes = size;
    return new Blob(parts);
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.takeBatch();
      let attempt = 0;
      for (;;) {
        try {
          const res = await this.transport.put(this.uploadId, this.offset, batch);
          this.offset = res.receivedBytes;
          this.inflightBytes = 0;
          this.failedSinceMs = null;
          break;
        } catch {
          attempt += 1;
          this.failedSinceMs ??= this.now();
          if (attempt === 2) this.opts.onWarning?.('Saving the recording is retrying; the daemon is not answering.');
          if (this.stopRequested && this.now() - this.failedSinceMs >= (this.opts.giveUpMs ?? UPLOAD_GIVE_UP_MS)) {
            // Put the batch back so finish() can save it locally.
            this.queue.unshift(batch);
            this.queuedBytes += batch.size;
            this.inflightBytes = 0;
            return;
          }
          // Resend the same bytes from the last confirmed offset; the daemon
          // cuts back anything a failed attempt half-wrote.
          await this.sleep(Math.min(5000, 250 * 2 ** Math.min(attempt, 5)));
        }
      }
    }
  }

  async finish(opts: { partial?: boolean } = {}): Promise<RecordingSinkResult> {
    if (this.finished) return { kind: 'empty' };
    this.finished = true;
    this.stopRequested = true;
    while (this.draining || this.queue.length > 0) {
      if (this.draining) await this.draining;
      else if (this.queue.length > 0) {
        const before = this.pendingBytes;
        this.kick();
        await this.draining;
        if (this.pendingBytes === before) break; // gave up: daemon unreachable
      }
    }

    let local: { name: string; bytes: number } | null = null;
    if (this.queue.length > 0) {
      const tail = new Blob(this.queue, { type: this.opts.mimeType });
      this.queue = [];
      this.queuedBytes = 0;
      const dot = this.opts.name.lastIndexOf('.');
      const name =
        this.offset > 0
          ? `${dot > 0 ? this.opts.name.slice(0, dot) : this.opts.name}-unsaved-tail${dot > 0 ? this.opts.name.slice(dot) : ''}`
          : this.opts.name;
      (this.opts.download ?? downloadBlob)(tail, name);
      local = { name, bytes: tail.size };
    }

    if (this.offset === 0) {
      return local ? { kind: 'downloaded', localFileName: local.name, localBytes: local.bytes } : { kind: 'empty' };
    }

    let capture: SavedCapture | undefined;
    try {
      capture = await this.transport.complete(this.uploadId, { partial: Boolean(opts.partial || local) });
    } catch {
      // The daemon keeps the file and finalises it as "-recovered" on its next start.
      capture = undefined;
    }
    if (local) return { kind: 'partial-local', capture, localFileName: local.name, localBytes: local.bytes };
    if (!capture) return { kind: 'kept-by-daemon', confirmedBytes: this.offset };
    return { kind: 'saved', capture, recovered: this.recovered };
  }
}

/** Picks the streaming sink when the daemon answers, else the bounded in-memory fallback. */
export async function createRecordingSink(
  daemonOnline: boolean,
  opts: RecordingSinkOptions,
  transport: CaptureTransport = daemonCaptureTransport,
): Promise<RecordingSink> {
  if (daemonOnline) {
    try {
      return await StreamingRecordingSink.start(transport, opts);
    } catch {
      opts.onWarning?.('Daemon unavailable: this recording is kept in memory and downloaded when it ends.');
    }
  }
  return new LocalRecordingSink(opts);
}
