// SPDX-License-Identifier: GPL-3.0-or-later
// #13: POST /api/handoffs/:id/run must not start a second parallel run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HandoffRun, WorkspaceItem } from '@dkg-mini/shared';
import type { AgentStepInput } from '../ai/runner.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { createDaemonApp } from '../server.js';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-h13-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('#13 one active run per handoff', { timeout: 30_000 }, () => {
  it('a second /run while the first is running returns 409 with the same run and executes once', async () => {
    const dir = tempDir();
    const calls: AgentStepInput[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const app = createDaemonApp({
      config: loadConfig({ DAEMON_HOST: '127.0.0.1', DAEMON_PORT: '0', DKG_MINI_DATA_DIR: dir, AI_PROVIDER: 'heuristic' }),
      dataDir: dir,
      startSchedulers: false,
      agentExecutor: async (input) => {
        calls.push(input);
        await gate;
        return { done: true, output: 'finished once' };
      },
    });
    const addr = await app.listen();
    const base = `http://${addr.host}:${addr.port}`;
    try {
      const self = app.store.getSelfIdentity();
      const item = app.store.createItem({
        mode: 'handoff',
        title: 'Long task',
        body: 'Run the test suite',
        handoff: {
          taskId: 'task_h13',
          sourceActorId: self.actorId,
          sourceHandle: self.handle,
          targetHandle: `${self.handle}/opencode`,
          targetAgentRuntime: 'opencode',
          instructions: 'Run the test suite',
          contextNotes: [],
          maxSteps: 5,
          stepTimeoutMs: 60_000,
          requireApproval: false,
        },
        visibility: 'private',
      });

      const first = await fetch(`${base}/api/handoffs/${item.id}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${app.authToken}` },
      });
      expect(first.status).toBe(202);
      const firstRun = ((await first.json()) as { run: HandoffRun }).run;
      expect(firstRun.status).toBe('running');

      const second = await fetch(`${base}/api/handoffs/${item.id}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${app.authToken}` },
      });
      expect(second.status).toBe(409);
      const secondBody = (await second.json()) as { run: HandoffRun; error: string };
      expect(secondBody.run.runId).toBe(firstRun.runId);

      // Concurrent burst: still one run
      const burst = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${base}/api/handoffs/${item.id}/run`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${app.authToken}` },
          }),
        ),
      );
      expect(burst.every((r) => r.status === 409)).toBe(true);

      release();
      const finished = await app.runner.waitForRun(firstRun.runId);
      expect(finished?.status).toBe('completed');
      expect(calls).toHaveLength(1);
      expect(app.store.listHandoffRuns(item.id)).toHaveLength(1);

      // After a terminal state a new run is allowed again
      const rerun = await fetch(`${base}/api/handoffs/${item.id}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${app.authToken}` },
      });
      expect(rerun.status).toBe(202);
    } finally {
      release();
      await app.close();
    }
  });

  it('the database refuses a second active run for the same item, and old duplicates are closed on upgrade', () => {
    const dir = tempDir();
    let store = new DaemonStore(dir);
    const item: WorkspaceItem = store.createItem({
      mode: 'handoff',
      title: 'DB rule',
      body: 'x',
      visibility: 'private',
    });
    store.createHandoffRun({ itemId: item.id, taskId: 't', targetHandle: '@a', status: 'awaiting_approval', maxSteps: 3 });
    expect(() =>
      store.createHandoffRun({ itemId: item.id, taskId: 't', targetHandle: '@a', status: 'running', maxSteps: 3 }),
    ).toThrow(/active run/);
    // terminal runs do not count
    store.createHandoffRun({ itemId: item.id, taskId: 't', targetHandle: '@a', status: 'failed', maxSteps: 3 });

    // Simulate a database written by an older build: no index, two active rows.
    store.db.exec('DROP INDEX idx_handoff_runs_one_active');
    const now = new Date().toISOString();
    store.db
      .prepare(
        `INSERT INTO handoff_runs (run_id, item_id, task_id, target_handle, status, steps_used, max_steps, started_at, updated_at)
         VALUES ('run_old_dup', ?, 't', '@a', 'running', 0, 3, ?, ?)`,
      )
      .run(item.id, '2000-01-01T00:00:00.000Z', now);
    store.close();

    store = new DaemonStore(dir);
    try {
      const active = store.listHandoffRuns(item.id).filter((r) => ['queued', 'awaiting_approval', 'accepted', 'running'].includes(r.status));
      expect(active).toHaveLength(1);
      expect(store.getHandoffRun('run_old_dup')?.status).toBe('failed');
      expect(() =>
        store.createHandoffRun({ itemId: item.id, taskId: 't', targetHandle: '@a', status: 'queued', maxSteps: 3 }),
      ).toThrow(/active run/);
    } finally {
      store.close();
    }
  });
});
