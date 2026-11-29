// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRunner } from '../ai/runner.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-runner-fallback-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// #10: these two tests used to assert that an unreachable OpenCode silently
// re-sent the task to another provider and reported "completed". That was the
// defect. The runner now reports failure and never re-sends the task.
describe('AgentRunner OpenCode offline: honest failure, no re-send (reworked for #10)', () => {
  it('does not fall back to Ollama/API providers when OpenCode is unreachable; the run fails and nothing else is called', async () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const config = loadConfig({
        DKG_MINI_DATA_DIR: dir,
        OPENCODE_URL: 'http://127.0.0.1:4096',
        OLLAMA_HOST: 'http://127.0.0.1:11434',
      });
      const called: string[] = [];

      const runner = new AgentRunner({
        store,
        config,
        broadcast: () => {},
        fetchFn: async (input) => {
          const url = String(input);
          called.push(url);
          if (url.startsWith('http://127.0.0.1:4096')) {
            throw new TypeError('fetch failed');
          }
          if (url.startsWith('http://127.0.0.1:11434/api/chat')) {
            return new Response(JSON.stringify({ message: { content: 'should never be asked' } }), { status: 200 });
          }
          return new Response('{}', { status: 404 });
        },
      });

      const item = store.createItem({
        mode: 'handoff',
        title: 'Summarize repository checks',
        body: 'Summarize repository checks cleanly',
        handoff: {
          taskId: 'task_fallback_ollama',
          sourceActorId: store.getSelfIdentity().actorId,
          sourceHandle: '@owner',
          targetHandle: '@owner/opencode',
          targetAgentRuntime: 'opencode',
          instructions: 'Summarize repository checks cleanly',
          contextNotes: [],
          maxSteps: 10,
          stepTimeoutMs: 5000,
          requireApproval: false,
        },
        visibility: 'private',
      });

      const run = runner.startRun(item, { bypassApproval: true });
      const finished = await runner.waitForRun(run.runId);

      expect(finished?.status).toBe('failed');
      expect(finished?.endReason).toBe('executor_unavailable');
      expect(finished?.lastError).toContain('No agent runtime is reachable');
      expect(finished?.lastError).toContain('opencode serve');
      expect(called.some((u) => u.includes('11434'))).toBe(false);
      expect(store.getItemById(item.id)?.status).toBe('failed');
    } finally {
      store.close();
    }
  });

  it('never reports a [Local Fallback] template as a completed run when everything is offline', async () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const config = loadConfig({
        DKG_MINI_DATA_DIR: dir,
        OPENCODE_URL: 'http://127.0.0.1:4096',
        OLLAMA_HOST: 'http://127.0.0.1:11434',
      });

      const runner = new AgentRunner({
        store,
        config,
        broadcast: () => {},
        fetchFn: async () => {
          throw new TypeError('fetch failed');
        },
      });

      for (const runtime of ['opencode', 'ollama'] as const) {
        const item = store.createItem({
          mode: 'handoff',
          title: `Inspect release checklist (${runtime})`,
          body: 'Inspect release checklist and produce verification steps',
          handoff: {
            taskId: `task_fallback_offline_${runtime}`,
            sourceActorId: store.getSelfIdentity().actorId,
            sourceHandle: '@owner',
            targetHandle: '@owner/opencode',
            targetAgentRuntime: runtime,
            instructions: 'Inspect release checklist and produce verification steps',
            contextNotes: [],
            maxSteps: 10,
            stepTimeoutMs: 5000,
            requireApproval: false,
          },
          visibility: 'private',
        });

        const run = runner.startRun(item, { bypassApproval: true });
        const finished = await runner.waitForRun(run.runId);

        expect(finished?.status, runtime).toBe('failed');
        expect(finished?.output ?? '', runtime).not.toContain('Local Fallback');
        expect(finished?.lastError, runtime).toContain('Nothing was run');
      }
    } finally {
      store.close();
    }
  });

  it('the explicit Ollama runtime returns its text answer, labelled as not executed', async () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const runner = new AgentRunner({
        store,
        config: loadConfig({ DKG_MINI_DATA_DIR: dir, OLLAMA_HOST: 'http://127.0.0.1:11434' }),
        broadcast: () => {},
        fetchFn: async () => new Response(JSON.stringify({ message: { content: 'Step 1: check CI.' } }), { status: 200 }),
      });
      const item = store.createItem({
        mode: 'handoff',
        title: 'Ollama plan',
        body: 'Plan the release checks',
        handoff: {
          taskId: 'task_ollama_text',
          sourceActorId: store.getSelfIdentity().actorId,
          sourceHandle: '@owner',
          targetHandle: '@owner/ollama',
          targetAgentRuntime: 'ollama',
          instructions: 'Plan the release checks',
          contextNotes: [],
          maxSteps: 3,
          stepTimeoutMs: 5000,
          requireApproval: false,
        },
        visibility: 'private',
      });
      const finished = await runner.waitForRun(runner.startRun(item).runId);
      expect(finished?.status).toBe('completed');
      expect(finished?.executor).toBe('ollama-text');
      expect(finished?.output).toContain('nothing was executed');
      expect(finished?.output).toContain('Step 1: check CI.');
    } finally {
      store.close();
    }
  });
});
