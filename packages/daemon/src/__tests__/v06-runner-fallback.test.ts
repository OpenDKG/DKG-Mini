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

describe('AgentRunner OpenCode Offline Fallback (v0.6)', () => {
  it('falls back to configured Ollama/API provider when opencodeUrl fails instead of tripping circuit breaker', async () => {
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
        fetchFn: async (input) => {
          const url = String(input);
          if (url.startsWith('http://127.0.0.1:4096')) {
            throw new TypeError('fetch failed');
          }
          if (url.startsWith('http://127.0.0.1:11434/api/chat')) {
            return new Response(
              JSON.stringify({
                message: {
                  content: JSON.stringify({
                    title: 'Health summary',
                    text: 'Completed via Ollama fallback without error.',
                  }),
                },
              }),
              { status: 200 },
            );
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

      expect(finished?.status).toBe('completed');
      expect(finished?.stepsUsed).toBe(1);
      expect(finished?.output).toContain('[ollama]');
      expect(finished?.output).toContain('Completed via Ollama fallback');
    } finally {
      store.close();
    }
  });

  it('completes cleanly with [Local Fallback] output when opencodeUrl and all external providers are offline', async () => {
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

      const item = store.createItem({
        mode: 'handoff',
        title: 'Inspect release checklist',
        body: 'Inspect release checklist and produce verification steps',
        handoff: {
          taskId: 'task_fallback_offline',
          sourceActorId: store.getSelfIdentity().actorId,
          sourceHandle: '@owner',
          targetHandle: '@owner/opencode',
          targetAgentRuntime: 'opencode',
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

      expect(finished?.status).toBe('completed');
      expect(finished?.stepsUsed).toBe(1);
      expect(finished?.output).toContain('[Local Fallback');
      expect(finished?.output).toContain('OpenCode server offline');
    } finally {
      store.close();
    }
  });
});
