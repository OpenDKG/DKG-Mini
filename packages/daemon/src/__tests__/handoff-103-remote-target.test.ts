// SPDX-License-Identifier: GPL-3.0-or-later
// #103: a handoff addressed to an agent on another machine must never run on the sender.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HandoffRun } from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { createDaemonApp } from '../server.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('#103 remote targets never execute on the sender', { timeout: 30_000 }, () => {
  it('MCP-style and /run starts for a remote agent create no execution; local agents of the same item still run once each', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-h103-'));
    tempDirs.push(dir);
    const executedFor: string[] = [];
    const app = createDaemonApp({
      config: loadConfig({ DAEMON_HOST: '127.0.0.1', DAEMON_PORT: '0', DKG_MINI_DATA_DIR: dir, AI_PROVIDER: 'heuristic' }),
      dataDir: dir,
      startSchedulers: false,
      agentExecutor: async (input) => {
        executedFor.push(input.handoff.targetHandle);
        return { done: true, output: 'done' };
      },
    });
    const addr = await app.listen();
    const base = `http://${addr.host}:${addr.port}`;
    try {
      const self = app.store.getSelfIdentity();
      const eve = app.store.addContact({ kind: 'agent', handle: '@eve/ops', displayName: 'Eve Ops', trustLevel: 'trusted', autoAcceptHandoffs: true, capabilities: [] });
      const item = app.store.createItem({
        mode: 'handoff',
        title: 'Rotate staging cert',
        body: 'Rotate the staging certificate',
        visibility: 'team_swm',
        recipient: { kind: 'agent', actorId: eve.actorId, handle: eve.handle },
        handoff: {
          taskId: 'task_h103',
          sourceActorId: self.actorId,
          sourceHandle: self.handle,
          targetActorId: eve.actorId,
          targetHandle: eve.handle,
          targetAgentRuntime: 'opencode',
          instructions: 'Rotate the staging certificate',
          contextNotes: [],
          maxSteps: 5,
          stepTimeoutMs: 5000,
          requireApproval: false,
        },
      });

      // what the MCP dispatch hook does
      const record = app.runner.startRun(item);
      expect(record.executor).toBe('remote');
      expect(record.status).toBe('queued');
      expect(record.output).toContain('another machine');
      expect(() => app.runner.approveRun(record.runId)).toThrow(/another machine/);

      const res = await fetch(`${base}/api/handoffs/${item.id}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${app.authToken}` },
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { run: HandoffRun; remoteTarget: boolean };
      expect(body.remoteTarget).toBe(true);
      expect(body.run.runId).toBe(record.runId);
      const approve = await fetch(`${base}/api/handoffs/${record.runId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${app.authToken}` },
      });
      expect(approve.status).toBe(409);

      await new Promise((r) => setTimeout(r, 100));
      expect(executedFor).toEqual([]);

      // per-target runs: two local agents can each run the same item once
      const a = app.store.registerLocalAgent({ handle: `${self.handle}/alpha`, displayName: 'Alpha', agentRuntime: 'opencode', capabilities: [], autoAcceptHandoffs: false });
      const b = app.store.registerLocalAgent({ handle: `${self.handle}/beta`, displayName: 'Beta', agentRuntime: 'opencode', capabilities: [], autoAcceptHandoffs: false });
      const forAgent = (agent: typeof a) => ({ ...item, handoff: { ...item.handoff!, targetActorId: agent.actorId, targetHandle: agent.handle } });
      const ra = app.runner.startRunDetailed(forAgent(a));
      const rb = app.runner.startRunDetailed(forAgent(b));
      const ra2 = app.runner.startRunDetailed(forAgent(a));
      expect(ra.created && rb.created).toBe(true);
      expect(ra2.created).toBe(false);
      expect(ra2.run.runId).toBe(ra.run.runId);
      await app.runner.waitForRun(ra.run.runId);
      await app.runner.waitForRun(rb.run.runId);
      expect(executedFor.sort()).toEqual([a.handle, b.handle].sort());
    } finally {
      await app.close();
    }
  });
});
