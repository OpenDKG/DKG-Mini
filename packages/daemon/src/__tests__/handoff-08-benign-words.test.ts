// SPDX-License-Identifier: GPL-3.0-or-later
// #8: ordinary coding tasks must not be blocked because of words in prose.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HandoffRun, WorkspaceItem } from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { inspectInstructionText } from '../sandbox.js';
import { BlackboxGuard } from '../security/blackbox.js';
import { createDaemonApp } from '../server.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const BENIGN = [
  'Rename the function getUser to fetchUser',
  'Move the helper into utils.ts',
  'Run prettier to format',
  'Add a del button to the list',
  'Add a graceful shutdown hook to server.ts',
  'Explain the difference between git reset --hard and --soft',
  'Format the date column as ISO 8601',
  'Remove the unused import and rename the variable',
];

describe('#8 benign coding words', { timeout: 30_000 }, () => {
  it('no benign task produces an instruction finding or a Blackbox block', () => {
    const guard = new BlackboxGuard();
    for (const text of BENIGN) {
      expect(inspectInstructionText(text), text).toEqual([]);
      for (const mode of ['strict', 'hitl', 'audit'] as const) {
        const scan = guard.scanSync({ text, source: 'handoff_input', mode, trustLevel: 'self' });
        expect(scan.action, `${text} (${mode})`).not.toBe('block');
      }
    }
  });

  it('benign handoffs are accepted by /api/items and run to completion locally', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-h08-'));
    tempDirs.push(dir);
    let executed = 0;
    const app = createDaemonApp({
      config: loadConfig({ DAEMON_HOST: '127.0.0.1', DAEMON_PORT: '0', DKG_MINI_DATA_DIR: dir, AI_PROVIDER: 'heuristic' }),
      dataDir: dir,
      startSchedulers: false,
      agentExecutor: async () => {
        executed += 1;
        return { done: true, output: 'refactored' };
      },
    });
    const addr = await app.listen();
    const base = `http://${addr.host}:${addr.port}`;
    try {
      const self = app.store.getSelfIdentity();
      for (const [i, text] of BENIGN.entries()) {
        const res = await fetch(`${base}/api/items`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${app.authToken}` },
          body: JSON.stringify({
            mode: 'handoff',
            title: text,
            body: text,
            visibility: 'private',
            handoff: {
              taskId: `task_benign_${i}`,
              sourceActorId: self.actorId,
              sourceHandle: self.handle,
              targetHandle: `${self.handle}/opencode`,
              targetAgentRuntime: 'opencode',
              instructions: text,
              contextNotes: [],
              maxSteps: 3,
              stepTimeoutMs: 5000,
              requireApproval: false,
            },
          }),
        });
        expect(res.status, text).toBe(201);
        const { item } = (await res.json()) as { item: WorkspaceItem };
        const runRes = await fetch(`${base}/api/handoffs/${item.id}/run`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${app.authToken}` },
        });
        const { run } = (await runRes.json()) as { run: HandoffRun };
        expect(run.status, text).toBe('running');
        const finished = await app.runner.waitForRun(run.runId);
        expect(finished?.status, text).toBe('completed');
      }
      expect(executed).toBe(BENIGN.length);
    } finally {
      await app.close();
    }
  });

  it('a command-shaped destructive instruction asks for approval instead of failing, and can be approved', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-h08b-'));
    tempDirs.push(dir);
    const app = createDaemonApp({
      config: loadConfig({ DAEMON_HOST: '127.0.0.1', DAEMON_PORT: '0', DKG_MINI_DATA_DIR: dir, AI_PROVIDER: 'heuristic' }),
      dataDir: dir,
      startSchedulers: false,
      agentExecutor: async () => ({ done: true, output: 'cleaned dist' }),
    });
    try {
      const self = app.store.getSelfIdentity();
      const item = app.store.createItem({
        mode: 'handoff',
        title: 'Clean build output',
        body: 'Run rm -rf dist and rebuild',
        visibility: 'private',
        handoff: {
          taskId: 'task_clean',
          sourceActorId: self.actorId,
          sourceHandle: self.handle,
          targetHandle: `${self.handle}/opencode`,
          targetAgentRuntime: 'opencode',
          instructions: 'Run rm -rf dist and rebuild',
          contextNotes: [],
          maxSteps: 3,
          stepTimeoutMs: 5000,
          requireApproval: false,
        },
      });
      const run = app.runner.startRun(item);
      expect(run.status).toBe('awaiting_approval');
      expect(run.requiresApprovalReason).toContain('rm -rf');
      expect(run.pendingApproval?.risk).toBe('destructive');
      app.runner.approveRun(run.runId);
      expect((await app.runner.waitForRun(run.runId))?.status).toBe('completed');
    } finally {
      await app.close();
    }
  });
});
