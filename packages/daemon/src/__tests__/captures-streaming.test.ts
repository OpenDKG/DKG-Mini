// SPDX-License-Identifier: GPL-3.0-or-later
//
// Capture pipeline: streamed and chunked uploads (#57), no overwrite and no
// absolute paths (#25), native registration without a second copy (#60).
//
// Since #198 every API route requires a bearer token once `authToken` is set,
// so each request below carries `Authorization: Bearer <app.authToken>`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { CaptureStore, STALE_UPLOAD_MS, DISK_RESERVE_BYTES } from '../captures.js';
import { createDaemonApp, type DaemonApp } from '../server.js';

const tempDirs: string[] = [];
const apps: DaemonApp[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-captures-'));
  tempDirs.push(dir);
  return dir;
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function startApp(dir: string): Promise<{ app: DaemonApp; base: string }> {
  const config = loadConfig({ DKG_MINI_DATA_DIR: dir, DAEMON_HOST: '127.0.0.1', DAEMON_PORT: '0' });
  const app = createDaemonApp({ config, dataDir: dir, startSchedulers: false });
  apps.push(app);
  const addr = await app.listen();
  return { app, base: `http://${addr.host}:${addr.port}` };
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function begin(
  base: string,
  token: string,
  name: string,
  kind = 'recording',
  mimeType = 'video/webm',
) {
  const res = await fetch(`${base}/api/captures/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bearer(token) },
    body: JSON.stringify({ name, kind, mimeType }),
  });
  expect(res.status).toBe(201);
  return json<{ uploadId: string; maxChunkBytes: number; recovered: string[] }>(res);
}

function put(
  base: string,
  token: string,
  id: string,
  offset: number,
  body: NonNullable<RequestInit['body']>,
  extra: RequestInit = {},
) {
  return fetch(`${base}/api/captures/uploads/${id}?offset=${offset}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', ...bearer(token) },
    body,
    ...extra,
  });
}

function complete(base: string, token: string, id: string, body: Record<string, unknown> = {}) {
  return fetch(`${base}/api/captures/uploads/${id}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bearer(token) },
    body: JSON.stringify(body),
  });
}

/** A request body of `total` bytes produced 64 KiB at a time from one reused buffer. */
function syntheticStream(total: number, fill = 0x5a): ReadableStream<Uint8Array> {
  const block = new Uint8Array(64 * 1024).fill(fill);
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const n = Math.min(block.length, total - sent);
      sent += n;
      controller.enqueue(n === block.length ? block : block.subarray(0, n));
    },
  });
}

describe('capture uploads (#57, #25)', () => {
  it('assembles a chunked recording in order and returns no absolute path', async () => {
    const dir = tempDir();
    const { app, base } = await startApp(dir);
    const token = app.authToken;
    const { uploadId } = await begin(base, token, 'screen-rec');
    const parts = [Buffer.from('AAAA'), Buffer.from('BBBBBB'), Buffer.from('CC')];
    let offset = 0;
    for (const p of parts) {
      const r = await put(base, token, uploadId, offset, p);
      expect(r.status).toBe(200);
      offset += p.length;
      expect((await json<{ receivedBytes: number }>(r)).receivedBytes).toBe(offset);
    }
    const done = await complete(base, token, uploadId);
    expect(done.status).toBe(201);
    const body = await json<Record<string, unknown>>(done);
    expect(body).toEqual({ fileName: 'screen-rec.webm', sizeBytes: 12, partial: false });
    expect(JSON.stringify(body)).not.toContain(dir);
    expect(fs.readFileSync(path.join(dir, 'Captures', 'screen-rec.webm'), 'utf8')).toBe('AAAABBBBBBCC');
    expect(fs.readdirSync(path.join(dir, 'Captures', '.partial'))).toEqual([]);
  });

  it('rejects a chunk ahead of the data and replaces a retried chunk', async () => {
    const dir = tempDir();
    const { app, base } = await startApp(dir);
    const token = app.authToken;
    const { uploadId } = await begin(base, token, 'retry');
    expect((await put(base, token, uploadId, 0, Buffer.from('1111'))).status).toBe(200);

    const ahead = await put(base, token, uploadId, 10, Buffer.from('x'));
    expect(ahead.status).toBe(409);
    expect((await json<{ expectedOffset: number }>(ahead)).expectedOffset).toBe(4);

    // First attempt of chunk 2 "half-arrived"; the client resends from the same offset.
    expect((await put(base, token, uploadId, 4, Buffer.from('22'))).status).toBe(200);
    expect((await put(base, token, uploadId, 4, Buffer.from('2222'))).status).toBe(200);
    const done = await json<{ fileName: string; sizeBytes: number }>(
      await complete(base, token, uploadId),
    );
    expect(done.sizeBytes).toBe(8);
    expect(fs.readFileSync(path.join(dir, 'Captures', done.fileName), 'utf8')).toBe('11112222');
  });

  it('never overwrites an existing capture with the same name', async () => {
    const dir = tempDir();
    const { app, base } = await startApp(dir);
    const token = app.authToken;
    const names: string[] = [];
    for (const content of ['first', 'second', 'third']) {
      const res = await fetch(
        `${base}/api/captures?name=shot.png&kind=screenshot&mimeType=image/png`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', ...bearer(token) },
          body: content,
        },
      );
      expect(res.status).toBe(201);
      names.push((await json<{ fileName: string }>(res)).fileName);
    }
    expect(names).toEqual(['shot.png', 'shot-2.png', 'shot-3.png']);
    expect(fs.readFileSync(path.join(dir, 'Captures', 'shot.png'), 'utf8')).toBe('first');

    // The legacy JSON route follows the same rule and no longer returns `path`.
    const legacy = await fetch(`${base}/api/tools/save-capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(token) },
      body: JSON.stringify({
        name: 'shot.png',
        kind: 'screenshot',
        mimeType: 'image/png',
        base64Data: Buffer.from('fourth').toString('base64'),
      }),
    });
    expect(legacy.status).toBe(201);
    const legacyBody = await json<Record<string, unknown>>(legacy);
    expect(legacyBody.fileName).toBe('shot-4.png');
    expect(legacyBody).not.toHaveProperty('path');
    expect(fs.readFileSync(path.join(dir, 'Captures', 'shot.png'), 'utf8')).toBe('first');
  });

  it('answers an oversized chunk with 413 instead of a reset and keeps serving (#120)', async () => {
    const dir = tempDir();
    const { app, base } = await startApp(dir);
    const token = app.authToken;
    const { uploadId, maxChunkBytes } = await begin(base, token, 'too-big');
    await put(base, token, uploadId, 0, Buffer.from('ok'));

    // Declared too large (Content-Length) and streamed too large (no Content-Length).
    const declared = await put(base, token, uploadId, 2, new Uint8Array(maxChunkBytes + 1));
    expect(declared.status).toBe(413);
    expect((await json<{ error: string }>(declared)).error).toMatch(/exceeds/);
    const streamed = await put(base, token, uploadId, 2, syntheticStream(maxChunkBytes + 1024), {
      duplex: 'half',
    } as RequestInit);
    expect(streamed.status).toBe(413);

    const legacy = await fetch(`${base}/api/tools/save-capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(token) },
      body: JSON.stringify({ name: 'x', kind: 'recording', mimeType: 'video/webm', base64Data: 'A'.repeat(33 * 1024 * 1024) }),
    });
    expect(legacy.status).toBe(413);

    // The upload is intact and the daemon keeps answering.
    const st = await json<{ receivedBytes: number }>(
      await fetch(`${base}/api/captures/uploads/${uploadId}`, { headers: bearer(token) }),
    );
    expect(st.receivedBytes).toBe(2);
    expect((await fetch(`${base}/api/health`, { headers: bearer(token) })).status).toBe(200);
  });

  it('keeps a recording that ended early as a -partial file', async () => {
    const dir = tempDir();
    const { app, base } = await startApp(dir);
    const token = app.authToken;
    const { uploadId } = await begin(base, token, 'cut-short');
    await put(base, token, uploadId, 0, Buffer.from('data-so-far'));
    const done = await json<{ fileName: string; partial: boolean }>(
      await complete(base, token, uploadId, { partial: true }),
    );
    expect(done).toMatchObject({ fileName: 'cut-short-partial.webm', partial: true });
    expect(fs.readFileSync(path.join(dir, 'Captures', done.fileName), 'utf8')).toBe('data-so-far');
  });

  it('resumes an upload after a daemon restart', async () => {
    const dir = tempDir();
    const first = await startApp(dir);
    const { uploadId } = await begin(first.base, first.app.authToken, 'survives');
    await put(first.base, first.app.authToken, uploadId, 0, Buffer.from('before-'));
    await apps.pop()!.close();

    const second = await startApp(dir);
    const st = await fetch(`${second.base}/api/captures/uploads/${uploadId}`, {
      headers: bearer(second.app.authToken),
    });
    expect(st.status).toBe(200);
    expect((await json<{ receivedBytes: number }>(st)).receivedBytes).toBe(7);
    await put(second.base, second.app.authToken, uploadId, 7, Buffer.from('after'));
    const done = await json<{ fileName: string }>(
      await complete(second.base, second.app.authToken, uploadId),
    );
    expect(fs.readFileSync(path.join(dir, 'Captures', done.fileName), 'utf8')).toBe('before-after');
  });

  it('registers a native screenshot for the Drop Shelf without copying it (#60)', async () => {
    const dir = tempDir();
    const { app, base } = await startApp(dir);
    const token = app.authToken;
    fs.mkdirSync(path.join(dir, 'Captures'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Captures', 'screenshot-1.png'), Buffer.from('png-bytes'));

    const res = await fetch(`${base}/api/captures/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(token) },
      body: JSON.stringify({ fileName: 'screenshot-1.png', stageToDropShelf: true }),
    });
    expect(res.status).toBe(200);
    const body = await json<{ fileName: string; sizeBytes: number; attachment?: { name: string } }>(res);
    expect(body.attachment?.name).toBe('screenshot-1.png');
    expect(JSON.stringify(body)).not.toContain(dir);
    const stagingDir = path.join(dir, 'staging');
    expect(fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : []).toEqual([]);

    // Deleting the Drop Shelf entry must not delete the capture it points at.
    const staged = await json<{ attachments: Array<{ id: string }> }>(
      await fetch(`${base}/api/staging`, { headers: bearer(token) }),
    );
    expect(staged.attachments).toHaveLength(1);
    await fetch(`${base}/api/staging/${staged.attachments[0].id}`, {
      method: 'DELETE',
      headers: bearer(token),
    });
    expect(fs.existsSync(path.join(dir, 'Captures', 'screenshot-1.png'))).toBe(true);

    for (const bad of ['../db.sqlite', '..\\x.png', '.partial', 'a/b.png', 'secret.txt']) {
      const r = await fetch(`${base}/api/captures/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...bearer(token) },
        body: JSON.stringify({ fileName: bad }),
      });
      expect(r.status, bad).toBe(400);
    }
  });

  it('saves a 95 MiB recording in 16 MiB chunks (the #57 reproduction)', async () => {
    const dir = tempDir();
    const { app, base } = await startApp(dir);
    const token = app.authToken;
    const total = 95 * 1024 * 1024;
    const { uploadId, maxChunkBytes } = await begin(base, token, 'repro-95mib');
    for (let offset = 0; offset < total; offset += maxChunkBytes) {
      const n = Math.min(maxChunkBytes, total - offset);
      const r = await put(base, token, uploadId, offset, syntheticStream(n), { duplex: 'half' } as RequestInit);
      expect(r.status).toBe(200);
    }
    const done = await json<{ fileName: string; sizeBytes: number }>(
      await complete(base, token, uploadId),
    );
    expect(done.sizeBytes).toBe(total);
    expect(fs.statSync(path.join(dir, 'Captures', done.fileName)).size).toBe(total);
  }, 120_000);

  it('keeps memory flat while a 1 GiB recording streams in', async () => {
    const total = Number(process.env.CAPTURE_MEMORY_TEST_BYTES ?? 1024 * 1024 * 1024);
    const dir = tempDir();
    const { app, base } = await startApp(dir);
    const token = app.authToken;
    global.gc?.();
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 20);
    try {
      const { uploadId, maxChunkBytes } = await begin(base, token, 'one-gib');
      for (let offset = 0; offset < total; offset += maxChunkBytes) {
        const n = Math.min(maxChunkBytes, total - offset);
        const r = await put(base, token, uploadId, offset, syntheticStream(n), { duplex: 'half' } as RequestInit);
        expect(r.status).toBe(200);
      }
      const done = await json<{ sizeBytes: number; fileName: string }>(
        await complete(base, token, uploadId),
      );
      expect(done.sizeBytes).toBe(total);
      expect(fs.statSync(path.join(dir, 'Captures', done.fileName)).size).toBe(total);
    } finally {
      clearInterval(sampler);
    }
    const growthMiB = (peak - baseline) / (1024 * 1024);
    console.log(`[captures] ${total} bytes streamed, RSS growth ${growthMiB.toFixed(1)} MiB`);
    // Client and daemon share this process; both must stay far below the upload size.
    expect(growthMiB).toBeLessThan(128);
  }, 300_000);
});

describe('CaptureStore (#57)', () => {
  it('refuses to write when the disk is nearly full and keeps what it has', async () => {
    const dir = tempDir();
    let free = 10 * 1024 * 1024 * 1024;
    const store = new CaptureStore(() => path.join(dir, 'Captures'), { freeBytesFn: () => free });
    const { uploadId } = store.begin({ name: 'big', kind: 'recording', mimeType: 'video/webm' });
    const { Readable } = await import('node:stream');
    await store.appendChunk(uploadId, 0, Readable.from([Buffer.from('kept')]), 4);
    free = DISK_RESERVE_BYTES;
    await expect(
      store.appendChunk(uploadId, 4, Readable.from([Buffer.from('more')]), 4),
    ).rejects.toMatchObject({ status: 507 });
    const done = await store.complete(uploadId, { partial: true });
    expect(fs.readFileSync(done.absolutePath, 'utf8')).toBe('kept');
  });

  it('finalises an abandoned upload as -recovered instead of dropping it', async () => {
    const dir = tempDir();
    let now = Date.now();
    const capturesDir = () => path.join(dir, 'Captures');
    const { Readable } = await import('node:stream');
    const first = new CaptureStore(capturesDir, { now: () => now });
    const { uploadId } = first.begin({ name: 'crashed', kind: 'recording', mimeType: 'video/webm' });
    await first.appendChunk(uploadId, 0, Readable.from([Buffer.from('frames')]));

    // A new daemon process starts long after the UI disappeared.
    const partPath = path.join(dir, 'Captures', '.partial', `${uploadId}.part`);
    const old = new Date(now - STALE_UPLOAD_MS - 1000);
    fs.utimesSync(partPath, old, old);
    now = Date.now();
    const second = new CaptureStore(capturesDir, { now: () => now });
    const next = second.begin({ name: 'next', kind: 'recording', mimeType: 'video/webm' });
    expect(next.recovered).toEqual(['crashed-recovered.webm']);
    expect(fs.readFileSync(path.join(dir, 'Captures', 'crashed-recovered.webm'), 'utf8')).toBe('frames');
  });
});
