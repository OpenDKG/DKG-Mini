// SPDX-License-Identifier: GPL-3.0-or-later
// Review S3: a run must not store or broadcast unbounded agent output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonWsEvent } from '@dkg-mini/shared';
import { AgentRunner } from '../ai/runner.js';
import {
  MAX_LOG_LINE_BYTES,
  MAX_RUN_LOG_BYTES,
  MAX_RUN_OUTPUT_BYTES,
  truncateMiddle,
} from '../ai/output-limits.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function dirSize(dir: string): number {
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    total += st.isDirectory() ? dirSize(p) : st.size;
  }
  return total;
}

function localHandoff(store: DaemonStore, title: string) {
  const self = store.getSelfIdentity();
  return store.createItem({
    mode: 'handoff',
    title,
    body: 'Summarise the logs',
    visibility: 'private',
    handoff: {
      taskId: `task_${title}`,
      sourceActorId: self.actorId,
      sourceHandle: self.handle,
      targetHandle: `${self.handle}/opencode`,
      targetAgentRuntime: 'opencode',
      instructions: 'Summarise the logs',
      contextNotes: [],
      maxSteps: 5,
      stepTimeoutMs: 10_000,
      requireApproval: false,
    },
  });
}

describe('review S3: output size limits', { timeout: 60_000 }, () => {
  it('truncateMiddle keeps head and tail, says how much was omitted and never exceeds the limit', () => {
    const text = `HEAD-${'x'.repeat(200_000)}-${'é'.repeat(50_000)}-TAIL`;
    const out = truncateMiddle(text, 4096);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(4096);
    expect(out.startsWith('HEAD-')).toBe(true);
    expect(out.endsWith('-TAIL')).toBe(true);
    expect(out).toMatch(/…\[output truncated, \d+ bytes omitted\]…/);
    expect(out).not.toContain('�');
    expect(truncateMiddle('short', 4096)).toBe('short');
  });

  it('a 3 MB step output and final answer are stored once, capped, and broadcast capped', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-s3-'));
    tempDirs.push(dir);
    const store = new DaemonStore(dir);
    const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
    const huge = `BEGIN${'a'.repeat(3_000_000)}END`;
    let broadcastBytes = 0;
    let largestEvent = 0;
    let calls = 0;
    const runner = new AgentRunner({
      store,
      config,
      broadcast: (event: DaemonWsEvent) => {
        const size = Buffer.byteLength(JSON.stringify(event));
        broadcastBytes += size;
        largestEvent = Math.max(largestEvent, size);
      },
      executor: async () => {
        calls += 1;
        return calls === 1 ? { done: false, output: huge } : { done: true, output: huge };
      },
    });
    try {
      const before = dirSize(dir);
      const run = runner.startRun(localHandoff(store, 'big'));
      const finished = await runner.waitForRun(run.runId);
      expect(finished?.status).toBe('completed');

      const output = finished!.output ?? '';
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(MAX_RUN_OUTPUT_BYTES);
      expect(output.startsWith('BEGIN')).toBe(true);
      expect(output.endsWith('END')).toBe(true);
      expect(output).toMatch(/output truncated, \d+ bytes omitted/);

      const logs = store.listAgentLogs(run.runId);
      for (const entry of logs) expect(Buffer.byteLength(entry.line)).toBeLessThanOrEqual(MAX_LOG_LINE_BYTES);
      const logBytes = logs.reduce((n, e) => n + Buffer.byteLength(e.line), 0);
      // The output is stored once (in the run); the log holds previews only.
      expect(logBytes).toBeLessThan(8 * 1024);

      // One event never carries more than the capped output plus the run record.
      expect(largestEvent).toBeLessThan(MAX_RUN_OUTPUT_BYTES + 16 * 1024);
      expect(broadcastBytes).toBeLessThan(1024 * 1024);

      store.close();
      // Before the fix one such run grew the database by about 9 MB.
      expect(dirSize(dir) - before).toBeLessThan(1024 * 1024);
    } finally {
      try {
        store.close();
      } catch {
        // already closed
      }
    }
  });

  it('log lines are capped per line and per run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-s3b-'));
    tempDirs.push(dir);
    const store = new DaemonStore(dir);
    const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
    let calls = 0;
    const runner = new AgentRunner({
      store,
      config,
      broadcast: () => {},
      executor: async () => {
        calls += 1;
        return calls < 50 ? { done: false, error: `failure ${calls} ${'e'.repeat(20_000)}` } : { done: true, output: 'ok' };
      },
    });
    try {
      const item = localHandoff(store, 'noisy');
      const run = runner.startRun({ ...item, handoff: { ...item.handoff!, maxSteps: 50 } });
      await runner.waitForRun(run.runId);
      const logs = store.listAgentLogs(run.runId);
      const total = logs.reduce((n, e) => n + Buffer.byteLength(e.line), 0);
      expect(total).toBeLessThanOrEqual(MAX_RUN_LOG_BYTES);
      for (const entry of logs) expect(Buffer.byteLength(entry.line)).toBeLessThanOrEqual(MAX_LOG_LINE_BYTES);
    } finally {
      store.close();
    }
  });
});
