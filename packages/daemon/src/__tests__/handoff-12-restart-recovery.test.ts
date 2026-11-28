// SPDX-License-Identifier: GPL-3.0-or-later
// #12: runs interrupted by a daemon restart must not stay "running" forever,
// a paused step must survive a restart, and every unfinished run can be cancelled.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRunner, type AgentStepInput } from '../ai/runner.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { FakeOpenCode } from './helpers/fake-opencode.js';

const tempDirs: string[] = [];
const fakes: FakeOpenCode[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-h12-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (fakes.length) await fakes.pop()!.close();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function localHandoff(store: DaemonStore, title: string, instructions = 'Inspect the workspace') {
  const self = store.getSelfIdentity();
  return store.createItem({
    mode: 'handoff',
    title,
    body: instructions,
    handoff: {
      taskId: `task_${title.replace(/\W/g, '_')}`,
      sourceActorId: self.actorId,
      sourceHandle: self.handle,
      targetHandle: `${self.handle}/opencode`,
      targetAgentRuntime: 'opencode',
      instructions,
      contextNotes: [],
      maxSteps: 10,
      stepTimeoutMs: 30_000,
      requireApproval: false,
    },
    visibility: 'private',
  });
}

const waitUntil = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('#12 restart recovery and cancel', { timeout: 30_000 }, () => {
  it('a run that was running when the daemon stopped is failed as interrupted on restart and its item is failed', async () => {
    const dir = tempDir();
    const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
    const store1 = new DaemonStore(dir);
    const runner1 = new AgentRunner({
      store: store1,
      config,
      broadcast: () => {},
      executor: () => new Promise(() => {}), // never finishes: the process "dies" mid-run
    });
    const item = localHandoff(store1, 'Interrupted');
    const run = runner1.startRun(item);
    expect(run.status).toBe('running');
    await runner1.shutdown({ abortExecutors: false }); // the process dies: nothing more runs
    store1.close();

    const store2 = new DaemonStore(dir);
    try {
      const runner2 = new AgentRunner({ store: store2, config, broadcast: () => {}, executor: async () => ({ done: true }) });
      const after = store2.getHandoffRun(run.runId)!;
      expect(after.status).toBe('failed');
      expect(after.endReason).toBe('interrupted');
      expect(after.lastError).toMatch(/restart/i);
      expect(store2.getItemById(item.id)?.status).toBe('failed');
      // the handoff can be started again
      const again = runner2.startRun(store2.getItemById(item.id)!);
      expect(again.runId).not.toBe(run.runId);
      await runner2.waitForRun(again.runId);
      expect(store2.getHandoffRun(again.runId)?.status).toBe('completed');
    } finally {
      store2.close();
    }
  });

  it('a run paused on a step keeps its paused step across a restart and resumes that step on approve', async () => {
    const dir = tempDir();
    const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
    const seen: number[] = [];
    const executor = async ({ step }: AgentStepInput) => {
      seen.push(step);
      if (step === 1) return { done: false, output: 'looked around' };
      return { done: true, proposedCommand: 'git clean -fdx', output: 'cleaned' };
    };
    const store1 = new DaemonStore(dir);
    const runner1 = new AgentRunner({ store: store1, config, broadcast: () => {}, executor });
    const item = localHandoff(store1, 'Paused');
    const started = runner1.startRun(item);
    const paused = await runner1.waitForRun(started.runId);
    expect(paused?.status).toBe('awaiting_approval');
    expect(paused?.stepsUsed).toBe(1);
    await runner1.shutdown({ abortExecutors: false });
    store1.close();

    const store2 = new DaemonStore(dir);
    try {
      const runner2 = new AgentRunner({ store: store2, config, broadcast: () => {}, executor });
      expect(store2.getHandoffRun(started.runId)?.status).toBe('awaiting_approval');
      runner2.approveRun(started.runId);
      const finished = await runner2.waitForRun(started.runId);
      expect(finished?.status).toBe('completed');
      expect(finished?.stepsUsed).toBe(2);
      expect(seen).toEqual([1, 2, 2]);
    } finally {
      store2.close();
    }
  });

  it('cancel works on a running run: the executor is aborted and the run ends as cancelled', async () => {
    const dir = tempDir();
    const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
    const store = new DaemonStore(dir);
    try {
      let aborted = false;
      const runner = new AgentRunner({
        store,
        config,
        broadcast: () => {},
        executor: ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              resolve({ done: true, output: 'should be ignored' });
            });
          }),
      });
      const item = localHandoff(store, 'Cancel me');
      const run = runner.startRun(item);
      expect(run.status).toBe('running');
      const cancelled = runner.rejectRun(run.runId, 'Stop now');
      expect(cancelled.status).toBe('rejected');
      expect(cancelled.endReason).toBe('cancelled');
      await runner.waitForRun(run.runId);
      await waitUntil(() => aborted);
      const final = store.getHandoffRun(run.runId)!;
      expect(final.status).toBe('rejected');
      expect(final.output).toBeUndefined();
      expect(store.getItemById(item.id)?.status).toBe('failed');
    } finally {
      store.close();
    }
  });

  it('an OpenCode run interrupted by a restart is failed and the leftover OpenCode session is aborted', async () => {
    const fake = new FakeOpenCode({ steps: [{ tool: 'read', file: 'README.md', durationMs: 60_000 }], finalText: 'never' });
    fakes.push(fake);
    const url = await fake.listen();
    const dir = tempDir();
    const config = loadConfig({ DKG_MINI_DATA_DIR: dir, OPENCODE_URL: url });
    const store1 = new DaemonStore(dir);
    const runner1 = new AgentRunner({ store: store1, config, broadcast: () => {}, pollMs: 20 });
    const item = localHandoff(store1, 'OC restart');
    const run = runner1.startRun(item);
    await waitUntil(() => fake.executed.length === 1);
    const sessionId = [...fake.sessions.keys()][0];
    await runner1.shutdown({ abortExecutors: false }); // crash: the old process never aborts
    expect(fake.aborts).toEqual([]);
    store1.close();

    const store2 = new DaemonStore(dir);
    try {
      new AgentRunner({ store: store2, config, broadcast: () => {}, pollMs: 20 });
      expect(store2.getHandoffRun(run.runId)?.status).toBe('failed');
      expect(store2.getHandoffRun(run.runId)?.endReason).toBe('interrupted');
      await waitUntil(() => fake.aborts.includes(sessionId));
    } finally {
      store2.close();
    }
  });
});
