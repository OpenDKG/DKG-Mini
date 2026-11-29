// SPDX-License-Identifier: GPL-3.0-or-later
//
// Capture storage for screenshots and screen recordings.
//
// Every byte is streamed to a temp file under `Captures/.partial/` and the
// finished file is moved into `Captures/` under a name that never replaces an
// existing file. Nothing here holds a whole capture in memory: request bodies
// are piped to disk with Node's default 64 KiB stream buffers and hashes are
// computed incrementally. Unfinished uploads are kept on disk and finalised as
// "-partial"/"-recovered" files instead of being dropped.

import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { patchWebmDurationFile } from './webm-duration.js';

/** Largest body accepted by one chunk `PUT`. The recorder sends ~1 s chunks (~320 KiB at 2.5 Mbps). */
export const MAX_CAPTURE_CHUNK_BYTES = 16 * 1024 * 1024;
/** Largest single-request binary capture (screenshots). Streamed, so this bounds disk use, not memory. */
export const MAX_SINGLE_CAPTURE_BYTES = 512 * 1024 * 1024;
/** Largest legacy JSON/base64 capture. This path buffers, so it stays small. */
export const MAX_LEGACY_JSON_CAPTURE_BYTES = 32 * 1024 * 1024;
/** Free space kept on the volume after every write. */
export const DISK_RESERVE_BYTES = 64 * 1024 * 1024;
/** Uploads without a write for this long are finalised as "-recovered" files. */
export const STALE_UPLOAD_MS = 30 * 60 * 1000;
/** Concurrent unfinished uploads allowed. */
export const MAX_ACTIVE_UPLOADS = 8;
/** Captures up to this size can be staged to the Drop Shelf (by reference, no copy). */
export const MAX_STAGE_BY_REFERENCE_BYTES = 25 * 1024 * 1024;

const UPLOAD_ID_RE = /^[a-f0-9]{24}$/;
const SMALL_JSON_BYTES = 64 * 1024;
const ALLOWED_EXT_RE = /\.(png|jpe?g|webp|webm|mp4|mkv)$/i;
const PARTIAL_DIR = '.partial';

export class CaptureError extends Error {
  public readonly status: number;
  public readonly details?: Record<string, unknown>;

  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CaptureError';
    this.status = status;
    this.details = details;
  }
}

export type CaptureKind = 'screenshot' | 'recording';

export interface CaptureMeta {
  name: string;
  kind: CaptureKind;
  mimeType: string;
  createdAt: string;
}

export interface FinalizedCapture {
  fileName: string;
  sizeBytes: number;
  partial: boolean;
  /** Absolute path, for daemon-internal use only. Never send it to clients. */
  absolutePath: string;
}

interface UploadSession {
  id: string;
  meta: CaptureMeta;
  partPath: string;
  metaPath: string;
  sizeBytes: number;
  hash: crypto.Hash | null;
  lastWriteMs: number;
  writing: boolean;
}

export const BeginCaptureUploadSchema = z.object({
  name: z.string().min(1).max(255),
  kind: z.enum(['screenshot', 'recording']),
  mimeType: z.string().min(1).max(128),
});

export const CompleteCaptureUploadSchema = z.object({
  partial: z.boolean().optional(),
  stageToDropShelf: z.boolean().optional(),
});

export const RegisterCaptureSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128).optional(),
  stageToDropShelf: z.boolean().optional(),
});

/** Turns a client-supplied name into a safe base name plus extension for `kind`. */
export function sanitizeCaptureName(name: string, kind: CaptureKind): { base: string; ext: string } {
  const raw = path
    .basename(String(name).replace(/\\/g, '/'))
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 160);
  const match = ALLOWED_EXT_RE.exec(raw);
  const ext = match ? match[0].toLowerCase() : kind === 'screenshot' ? '.png' : '.webm';
  let base = match ? raw.slice(0, raw.length - match[0].length) : raw;
  base = base.trim();
  if (!base || base === '.' || base === '..') {
    base = `capture-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  }
  return { base, ext };
}

class CountingHashTransform extends Transform {
  public bytes = 0;

  constructor(
    private readonly limit: number,
    private readonly hash: crypto.Hash | null,
  ) {
    super();
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.limit) {
      cb(new CaptureError(413, `Capture chunk exceeds ${this.limit} bytes`));
      return;
    }
    this.hash?.update(chunk);
    cb(null, chunk);
  }
}

function freeBytes(dir: string): number | null {
  try {
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), async function* (source) {
    for await (const chunk of source) hash.update(chunk as Buffer);
  });
  return hash.digest('hex');
}

function fsyncFile(filePath: string): void {
  const fd = fs.openSync(filePath, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Pipes `body` through `counter` into `filePath` (append). Unlike
 * `stream.pipeline`, a failure never destroys `body`: the request stays
 * readable so the route can drain it and answer, keeping the connection
 * usable (#120). Resolves only after the file is closed.
 */
function streamInto(body: NodeJS.ReadableStream, counter: Transform, filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath, { flags: 'a' });
    let failed: unknown = null;
    let closed = false;
    const fail = (err: unknown) => {
      if (failed || closed) return;
      failed = err ?? new Error('stream failed');
      body.unpipe(counter);
      counter.unpipe(out);
      out.end();
    };
    body.on('error', fail);
    const readable = body as NodeJS.ReadableStream & { readableEnded?: boolean };
    body.on('close', () => {
      if (!readable.readableEnded) fail(new CaptureError(400, 'Capture upload was interrupted'));
    });
    counter.on('error', fail);
    out.on('error', fail);
    out.on('close', () => {
      closed = true;
      if (failed) reject(failed);
      else resolve();
    });
    body.pipe(counter).pipe(out);
  });
}

/**
 * Reads a JSON body of at most `maxBytes`. An oversized body is still read to
 * the end (and discarded) before the 413, so the keep-alive connection is not
 * reset (#120). Memory use is bounded by `maxBytes`.
 */
export async function readJsonBounded(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buf);
  }
  if (tooLarge) throw new CaptureError(413, 'Request payload too large');
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new CaptureError(400, 'Invalid JSON request body');
  }
}

/**
 * Moves `src` into `dir` as `<base><ext>`, `<base>-2<ext>`, ... without ever
 * replacing an existing file. Uses a hard link (atomic, fails on EEXIST) and
 * falls back to exists-check + rename on volumes without hard links.
 */
function moveIntoPlaceUnique(src: string, dir: string, base: string, ext: string): string {
  for (let i = 1; i < 10_000; i += 1) {
    const fileName = i === 1 ? `${base}${ext}` : `${base}-${i}${ext}`;
    const target = path.join(dir, fileName);
    try {
      fs.linkSync(src, target);
      fs.unlinkSync(src);
      return fileName;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EMLINK' || code === 'ENOSYS') {
        if (fs.existsSync(target)) continue;
        fs.renameSync(src, target);
        return fileName;
      }
      throw err;
    }
  }
  throw new CaptureError(500, 'Could not find a free capture file name');
}

export interface CaptureStoreOptions {
  now?: () => number;
  /** Override the free-space probe (tests). */
  freeBytesFn?: (dir: string) => number | null;
}

export class CaptureStore {
  private readonly sessions = new Map<string, UploadSession>();
  private readonly now: () => number;
  private readonly freeBytesFn: (dir: string) => number | null;
  private recoveredSinceLastBegin: string[] = [];

  constructor(
    private readonly capturesDirFn: () => string,
    options: CaptureStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.freeBytesFn = options.freeBytesFn ?? freeBytes;
    this.loadSessionsFromDisk();
  }

  get capturesDir(): string {
    const dir = this.capturesDirFn();
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private get partialDir(): string {
    const dir = path.join(this.capturesDir, PARTIAL_DIR);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Re-attaches uploads that were in progress when the daemon stopped, so the UI can resume them. */
  private loadSessionsFromDisk(): void {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.partialDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const id = entry.slice(0, -5);
      if (!UPLOAD_ID_RE.test(id)) continue;
      const metaPath = path.join(this.partialDir, entry);
      const partPath = path.join(this.partialDir, `${id}.part`);
      try {
        const meta = BeginCaptureUploadSchema.extend({ createdAt: z.string() }).parse(
          JSON.parse(fs.readFileSync(metaPath, 'utf8')),
        );
        const st = fs.statSync(partPath);
        this.sessions.set(id, {
          id,
          meta,
          partPath,
          metaPath,
          sizeBytes: st.size,
          hash: null,
          lastWriteMs: st.mtimeMs,
          writing: false,
        });
      } catch {
        // Unreadable leftovers stay on disk untouched for manual recovery.
      }
    }
    this.recoverStale();
  }

  /** Finalises uploads with no write for STALE_UPLOAD_MS as "-recovered" files. */
  recoverStale(): string[] {
    const recovered: string[] = [];
    const cutoff = this.now() - STALE_UPLOAD_MS;
    for (const session of [...this.sessions.values()]) {
      if (session.writing || session.lastWriteMs > cutoff) continue;
      if (session.sizeBytes === 0) {
        this.discardEmpty(session);
        continue;
      }
      recovered.push(this.finalizeSession(session, 'recovered').fileName);
    }
    this.recoveredSinceLastBegin.push(...recovered);
    return recovered;
  }

  begin(input: z.infer<typeof BeginCaptureUploadSchema>): {
    uploadId: string;
    maxChunkBytes: number;
    recovered: string[];
  } {
    this.recoverStale();
    if (this.sessions.size >= MAX_ACTIVE_UPLOADS) {
      throw new CaptureError(429, `Too many unfinished capture uploads (max ${MAX_ACTIVE_UPLOADS})`);
    }
    const id = crypto.randomBytes(12).toString('hex');
    const meta: CaptureMeta = { ...input, createdAt: new Date(this.now()).toISOString() };
    const partPath = path.join(this.partialDir, `${id}.part`);
    const metaPath = path.join(this.partialDir, `${id}.json`);
    fs.writeFileSync(partPath, Buffer.alloc(0), { flag: 'wx' });
    fs.writeFileSync(metaPath, JSON.stringify(meta), { flag: 'wx' });
    this.sessions.set(id, {
      id,
      meta,
      partPath,
      metaPath,
      sizeBytes: 0,
      hash: crypto.createHash('sha256'),
      lastWriteMs: this.now(),
      writing: false,
    });
    const recovered = this.recoveredSinceLastBegin;
    this.recoveredSinceLastBegin = [];
    return { uploadId: id, maxChunkBytes: MAX_CAPTURE_CHUNK_BYTES, recovered };
  }

  private getSession(id: string): UploadSession {
    if (!UPLOAD_ID_RE.test(id)) throw new CaptureError(400, 'Invalid capture upload id');
    const session = this.sessions.get(id);
    if (!session) throw new CaptureError(404, `Capture upload ${id} not found`);
    return session;
  }

  mimeTypeOf(id: string): string {
    return this.getSession(id).meta.mimeType;
  }

  status(id: string): { uploadId: string; receivedBytes: number } {
    const session = this.getSession(id);
    return { uploadId: id, receivedBytes: session.sizeBytes };
  }

  /**
   * Appends one chunk read from `body` at byte `offset`.
   * - `offset === received`: append.
   * - `offset < received`: a retried chunk; the file is cut back to `offset` first.
   * - `offset > received`: 409 with the expected offset; nothing is written.
   */
  async appendChunk(
    id: string,
    offset: number,
    body: NodeJS.ReadableStream,
    declaredLength?: number,
  ): Promise<{ receivedBytes: number }> {
    const session = this.getSession(id);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new CaptureError(400, 'offset must be a non-negative integer');
    }
    if (session.writing) throw new CaptureError(409, 'A chunk for this upload is already being written');
    if (offset > session.sizeBytes) {
      throw new CaptureError(409, 'Chunk offset is ahead of the received data', {
        expectedOffset: session.sizeBytes,
      });
    }
    if (declaredLength !== undefined && declaredLength > MAX_CAPTURE_CHUNK_BYTES) {
      throw new CaptureError(413, `Capture chunk exceeds ${MAX_CAPTURE_CHUNK_BYTES} bytes`);
    }
    this.ensureDiskSpace(declaredLength ?? 0);

    session.writing = true;
    try {
      if (offset < session.sizeBytes) {
        fs.truncateSync(session.partPath, offset);
        session.sizeBytes = offset;
        session.hash = null; // recomputed from disk on completion
      }
      const counter = new CountingHashTransform(MAX_CAPTURE_CHUNK_BYTES, session.hash);
      try {
        await streamInto(body, counter, session.partPath);
      } catch (err) {
        session.hash = null;
        if (err instanceof CaptureError && err.status === 413) {
          // A rejected chunk leaves nothing behind.
          fs.truncateSync(session.partPath, offset);
        }
        // Otherwise whatever reached the disk stays; the client retries from `offset`.
        session.sizeBytes = fs.statSync(session.partPath).size;
        session.lastWriteMs = this.now();
        if (err instanceof CaptureError) throw err;
        throw new CaptureError(400, 'Capture chunk upload was interrupted', {
          receivedBytes: session.sizeBytes,
        });
      }
      session.sizeBytes += counter.bytes;
      session.lastWriteMs = this.now();
      return { receivedBytes: session.sizeBytes };
    } finally {
      session.writing = false;
    }
  }

  private ensureDiskSpace(incoming: number): void {
    const free = this.freeBytesFn(this.capturesDir);
    if (free !== null && free < incoming + DISK_RESERVE_BYTES) {
      throw new CaptureError(507, 'Not enough free disk space to keep recording', { freeBytes: free });
    }
  }

  /** Finishes an upload. `partial` marks a recording that ended early (error, crash, disk full). */
  async complete(
    id: string,
    options: { partial?: boolean } = {},
  ): Promise<FinalizedCapture & { sha256: string | null }> {
    const session = this.getSession(id);
    if (session.writing) throw new CaptureError(409, 'A chunk for this upload is still being written');
    if (session.sizeBytes === 0) {
      this.discardEmpty(session);
      throw new CaptureError(422, 'Capture is empty');
    }
    const { ext } = sanitizeCaptureName(session.meta.name, session.meta.kind);
    let sha256: string | null = null;
    if (session.meta.kind === 'recording' && ext === '.webm') {
      const patched = await patchWebmDurationFile(session.partPath);
      if (patched) {
        session.sizeBytes = fs.statSync(session.partPath).size;
        sha256 = await hashFile(session.partPath);
        session.hash = null;
      }
    }
    if (sha256 === null) {
      sha256 = session.hash ? session.hash.digest('hex') : null;
      session.hash = null;
    }
    const finalized = this.finalizeSession(session, options.partial ? 'partial' : null);
    return { ...finalized, sha256 };
  }

  private discardEmpty(session: UploadSession): void {
    fs.rmSync(session.partPath, { force: true });
    fs.rmSync(session.metaPath, { force: true });
    this.sessions.delete(session.id);
  }

  private finalizeSession(session: UploadSession, suffix: 'partial' | 'recovered' | null): FinalizedCapture {
    fsyncFile(session.partPath);
    const { base, ext } = sanitizeCaptureName(session.meta.name, session.meta.kind);
    const fileName = moveIntoPlaceUnique(
      session.partPath,
      this.capturesDir,
      suffix ? `${base}-${suffix}` : base,
      ext,
    );
    fs.rmSync(session.metaPath, { force: true });
    this.sessions.delete(session.id);
    return {
      fileName,
      sizeBytes: session.sizeBytes,
      partial: suffix !== null,
      absolutePath: path.join(this.capturesDir, fileName),
    };
  }

  /** Stores a whole capture from one streamed request body. */
  async saveStream(
    input: z.infer<typeof BeginCaptureUploadSchema>,
    body: NodeJS.ReadableStream,
    declaredLength?: number,
  ): Promise<FinalizedCapture & { sha256: string | null }> {
    if (declaredLength !== undefined && declaredLength > MAX_SINGLE_CAPTURE_BYTES) {
      throw new CaptureError(413, `Capture exceeds ${MAX_SINGLE_CAPTURE_BYTES} bytes`);
    }
    this.ensureDiskSpace(declaredLength ?? 0);
    const { uploadId } = this.begin(input);
    const session = this.getSession(uploadId);
    const counter = new CountingHashTransform(MAX_SINGLE_CAPTURE_BYTES, session.hash);
    session.writing = true;
    try {
      await streamInto(body, counter, session.partPath);
    } catch (err) {
      session.writing = false;
      session.sizeBytes = fs.statSync(session.partPath).size;
      if (session.sizeBytes === 0) this.discardEmpty(session);
      else this.finalizeSession(session, 'partial');
      if (err instanceof CaptureError) throw err;
      throw new CaptureError(400, 'Capture upload was interrupted');
    }
    session.writing = false;
    session.sizeBytes = counter.bytes;
    return this.complete(uploadId);
  }

  /** Stores a small capture that arrived as a buffer (legacy JSON/base64 route). */
  saveBuffer(input: z.infer<typeof BeginCaptureUploadSchema>, data: Buffer): FinalizedCapture {
    if (data.length === 0) throw new CaptureError(422, 'Capture is empty');
    this.ensureDiskSpace(data.length);
    const { uploadId } = this.begin(input);
    const session = this.getSession(uploadId);
    fs.writeFileSync(session.partPath, data);
    session.sizeBytes = data.length;
    return this.finalizeSession(session, null);
  }

  /** Resolves a capture that another process (the Tauri shell) already wrote into Captures/. */
  resolveExisting(fileName: string): { absolutePath: string; fileName: string; sizeBytes: number } {
    if (
      fileName !== path.basename(fileName) ||
      fileName.includes('\\') ||
      fileName.startsWith('.') ||
      !ALLOWED_EXT_RE.test(fileName)
    ) {
      throw new CaptureError(400, 'Invalid capture file name');
    }
    const absolutePath = path.join(this.capturesDir, fileName);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(absolutePath);
    } catch {
      throw new CaptureError(404, `Capture ${fileName} not found`);
    }
    if (!st.isFile()) throw new CaptureError(400, 'Capture is not a regular file');
    return { absolutePath, fileName, sizeBytes: st.size };
  }

  async sha256Of(absolutePath: string): Promise<string> {
    return hashFile(absolutePath);
  }
}

// ---------------------------------------------------------------------------
// HTTP routes. Kept here so server.ts only dispatches into this module.
// ---------------------------------------------------------------------------

export interface StagedRef {
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  storagePath: string;
}

export interface CaptureRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  pathname: string;
  url: URL;
  captures: CaptureStore;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  /** Adds a Drop Shelf entry that points at the capture file (no copy) and broadcasts the change. */
  stageByReference: (ref: StagedRef) => unknown;
}

const SingleCaptureQuerySchema = z.object({
  name: z.string().min(1).max(255),
  kind: z.enum(['screenshot', 'recording']),
  mimeType: z.string().min(1).max(128),
  stage: z.enum(['0', '1']).optional(),
});

const LegacySaveCaptureSchema = BeginCaptureUploadSchema.extend({
  base64Data: z.string().min(1),
  stageToDropShelf: z.boolean().optional(),
});

function declaredLengthOf(req: IncomingMessage): number | undefined {
  const raw = req.headers['content-length'];
  if (raw === undefined) return undefined;
  const n = Number.parseInt(String(raw), 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

async function maybeStage(
  ctx: CaptureRouteContext,
  wanted: boolean | undefined,
  file: { absolutePath: string; fileName: string; sizeBytes: number },
  mimeType: string,
  knownSha256: string | null,
): Promise<unknown> {
  if (!wanted || file.sizeBytes > MAX_STAGE_BY_REFERENCE_BYTES) return undefined;
  const sha256 = knownSha256 ?? (await ctx.captures.sha256Of(file.absolutePath));
  return ctx.stageByReference({
    name: file.fileName,
    mimeType,
    sizeBytes: file.sizeBytes,
    sha256,
    storagePath: file.absolutePath,
  });
}

function publicResult(
  f: { fileName: string; sizeBytes: number; partial?: boolean },
  attachment: unknown,
): Record<string, unknown> {
  return {
    fileName: f.fileName,
    sizeBytes: f.sizeBytes,
    ...(f.partial !== undefined ? { partial: f.partial } : {}),
    ...(attachment ? { attachment } : {}),
  };
}

/**
 * Drains a rejected request body up to `maxBytes` / `timeoutMs` so Windows loopback
 * clients (e.g. undici `fetch`) can finish reading an HTTP 413/400 response instead
 * of hitting `ECONNRESET` on an aborted keep-alive upload.
 */
function drainRequest(
  req: IncomingMessage,
  maxBytes = 64 * 1024 * 1024,
  timeoutMs = 2000,
): Promise<boolean> {
  if (req.readableEnded || req.destroyed) return Promise.resolve(true);
  return new Promise((resolve) => {
    let drained = 0;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
      req.off('error', onError);
      resolve(ok);
    };
    const onData = (chunk: Buffer | string) => {
      drained += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (drained > maxBytes) {
        req.pause();
        finish(false);
      }
    };
    const onEnd = () => finish(true);
    const onClose = () => finish(Boolean(req.readableEnded));
    const onError = () => finish(false);
    const timer = setTimeout(() => {
      req.pause();
      finish(false);
    }, timeoutMs);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
    req.on('error', onError);
    req.resume();
  });
}

/** Handles `/api/captures*` and the legacy `/api/tools/save-capture`. Returns false when the route is not ours. */
export async function handleCaptureRoute(ctx: CaptureRouteContext): Promise<boolean> {
  const { req, res, method, pathname, captures, sendJson } = ctx;
  const isOurs = pathname === '/api/tools/save-capture' || pathname.startsWith('/api/captures');
  if (!isOurs) return false;

  try {
    if (method === 'POST' && pathname === '/api/tools/save-capture') {
      const input = LegacySaveCaptureSchema.parse(
        await readJsonBounded(req, MAX_LEGACY_JSON_CAPTURE_BYTES),
      );
      const stripped = input.base64Data.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      if (!stripped || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(stripped)) {
        throw new CaptureError(400, 'Invalid base64Data payload');
      }
      const buf = Buffer.from(stripped.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      const saved = captures.saveBuffer(input, buf);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const attachment = await maybeStage(ctx, input.stageToDropShelf, saved, input.mimeType, sha);
      sendJson(res, 201, publicResult(saved, attachment));
      return true;
    }

    if (method === 'POST' && pathname === '/api/captures') {
      const q = SingleCaptureQuerySchema.parse(Object.fromEntries(ctx.url.searchParams));
      const saved = await captures.saveStream(q, req, declaredLengthOf(req));
      const attachment = await maybeStage(ctx, q.stage === '1', saved, q.mimeType, saved.sha256);
      sendJson(res, 201, publicResult(saved, attachment));
      return true;
    }

    if (method === 'POST' && pathname === '/api/captures/register') {
      const input = RegisterCaptureSchema.parse(await readJsonBounded(req, SMALL_JSON_BYTES));
      const file = captures.resolveExisting(input.fileName);
      const mime = input.mimeType ?? (/\.png$/i.test(file.fileName) ? 'image/png' : 'application/octet-stream');
      const attachment = await maybeStage(ctx, input.stageToDropShelf, file, mime, null);
      sendJson(res, 200, publicResult(file, attachment));
      return true;
    }

    if (method === 'POST' && pathname === '/api/captures/uploads') {
      const input = BeginCaptureUploadSchema.parse(await readJsonBounded(req, SMALL_JSON_BYTES));
      sendJson(res, 201, captures.begin(input));
      return true;
    }

    const uploadMatch = pathname.match(/^\/api\/captures\/uploads\/([^/]+)(\/complete)?$/);
    if (uploadMatch) {
      const id = decodeURIComponent(uploadMatch[1]);
      if (!uploadMatch[2] && method === 'GET') {
        sendJson(res, 200, captures.status(id));
        return true;
      }
      if (!uploadMatch[2] && method === 'PUT') {
        const offset = Number(ctx.url.searchParams.get('offset') ?? 'NaN');
        const result = await captures.appendChunk(id, offset, req, declaredLengthOf(req));
        sendJson(res, 200, { uploadId: id, ...result });
        return true;
      }
      if (uploadMatch[2] && method === 'POST') {
        const input = CompleteCaptureUploadSchema.parse(await readJsonBounded(req, SMALL_JSON_BYTES));
        const mime = captures.mimeTypeOf(id);
        const done = await captures.complete(id, { partial: input.partial });
        const attachment = await maybeStage(ctx, input.stageToDropShelf, done, mime, done.sha256);
        sendJson(res, 201, publicResult(done, attachment));
        return true;
      }
    }

    sendJson(res, 404, { error: `No capture route for ${method} ${pathname}` });
    return true;
  } catch (err) {
    if (err instanceof CaptureError || err instanceof z.ZodError) {
      // A rejected body may still be streaming (e.g. 413 before reading all bytes).
      // Drain bounded leftovers first so clients read the JSON error instead of ECONNRESET.
      const drained = await drainRequest(req);
      if (!drained && !req.destroyed) {
        res.setHeader('Connection', 'close');
      }
      if (err instanceof CaptureError) {
        sendJson(res, err.status, { error: err.message, ...(err.details ?? {}) });
      } else {
        sendJson(res, 400, { error: 'Validation error', issues: err.issues });
      }
      return true;
    }
    throw err;
  }
}
