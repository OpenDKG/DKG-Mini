// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import { createFakeDkgHub } from './helpers/dkg-test-utils.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonWsEvent } from '@dkg-mini/shared';
import { AgentRunner, detectDestructiveCommand } from '../ai/runner.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { createDaemonApp } from '../server.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-runner-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AgentRunner Guardrails (Circuit-Breaker & HITL Approval)', () => {
  it('detects destructive commands accurately', () => {
    expect(detectDestructiveCommand('rm -rf /tmp/foo')).toBe('rm -rf');
    expect(detectDestructiveCommand('git push --force origin main')).toBe('git push --force');
    expect(detectDestructiveCommand('del /f C:\\temp\\x.txt')).toBe('del /f');
    expect(detectDestructiveCommand('format C: /q')).toBe('format');
    expect(detectDestructiveCommand('shutdown -h now')).toBe('shutdown');
    expect(detectDestructiveCommand('pnpm test && tsc --noEmit')).toBeUndefined();
  });

  it('trips circuit-breaker on 3 consecutive identical errors and emits bot_mood: error', async () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
      const events: DaemonWsEvent[] = [];
      let callCount = 0;

      const runner = new AgentRunner({
        store,
        config,
        broadcast: (e) => events.push(e),
        executor: async () => {
          callCount += 1;
          return { done: false, error: 'Database connection timeout' };
        },
      });

      const item = store.createItem({
        mode: 'handoff',
        title: 'Fix migration',
        body: 'Apply schema migration',
        handoff: {
          taskId: 'task_cb_1',
          sourceActorId: store.getSelfIdentity().actorId,
          sourceHandle: '@owner',
          targetHandle: '@owner/opencode',
          targetAgentRuntime: 'opencode',
          instructions: 'Apply schema migration',
          contextNotes: [],
          maxSteps: 15,
          stepTimeoutMs: 5000,
          requireApproval: false,
        },
        visibility: 'private',
      });

      const started = runner.startRun(item);
      const finished = await runner.waitForRun(started.runId);

      expect(callCount).toBe(3);
      expect(finished?.status).toBe('circuit_broken');
      expect(finished?.stepsUsed).toBe(3);
      expect(finished?.lastError).toContain('Circuit breaker tripped');
      expect(store.getItemById(item.id)?.status).toBe('failed');
      expect(events.some((e) => e.type === 'bot_mood' && e.mood === 'error')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('pauses destructive handoffs in awaiting_approval even when requireApproval=false and resumes on approve', async () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
      const events: DaemonWsEvent[] = [];
      let executed = false;

      const runner = new AgentRunner({
        store,
        config,
        broadcast: (e) => events.push(e),
        executor: async () => {
          executed = true;
          return { done: true, output: 'Cleaned after manual approval' };
        },
      });

      const item = store.createItem({
        mode: 'handoff',
        title: 'Write raw disk image',
        body: 'Run dd if=/dev/zero of=/tmp/test.img bs=1M count=1',
        handoff: {
          taskId: 'task_hitl_1',
          sourceActorId: store.getSelfIdentity().actorId,
          sourceHandle: '@owner',
          targetHandle: '@owner/opencode',
          targetAgentRuntime: 'opencode',
          instructions: 'Run dd if=/dev/zero of=/tmp/test.img bs=1M count=1',
          contextNotes: [],
          maxSteps: 10,
          stepTimeoutMs: 5000,
          requireApproval: false,
        },
        visibility: 'private',
      });

      const paused = runner.startRun(item);
      expect(paused.status).toBe('awaiting_approval');
      expect(paused.requiresApprovalReason).toContain('dd if=');
      expect(executed).toBe(false);

      const approved = runner.approveRun(paused.runId);
      expect(approved.status).toBe('running');
      const finished = await runner.waitForRun(paused.runId);
      expect(executed).toBe(true);
      expect(finished?.status).toBe('completed');
      expect(store.getItemById(item.id)?.status).toBe('done');
    } finally {
      store.close();
    }
  });

  it('pauses mid-run when requireApproval=false and a step returns a destructive proposedCommand, then resumes cleanly on approve', async () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
      const events: DaemonWsEvent[] = [];
      const seenSteps: number[] = [];

      const runner = new AgentRunner({
        store,
        config,
        broadcast: (e) => events.push(e),
        executor: async ({ step }) => {
          seenSteps.push(step);
          if (step === 1) {
            return { done: false, output: 'Inspected workspace' };
          }
          if (step === 2) {
            return {
              done: true,
              proposedCommand: 'dd if=/dev/zero of=/tmp/foo.img bs=1M count=1',
              output: 'Created image after approval',
            };
          }
          return { done: true, output: 'Done' };
        },
      });

      const item = store.createItem({
        mode: 'handoff',
        title: 'Inspect and image temp',
        body: 'Inspect workspace safely',
        handoff: {
          taskId: 'task_mid_hitl_1',
          sourceActorId: store.getSelfIdentity().actorId,
          sourceHandle: '@owner',
          targetHandle: '@owner/opencode',
          targetAgentRuntime: 'opencode',
          instructions: 'Inspect workspace safely',
          contextNotes: [],
          maxSteps: 10,
          stepTimeoutMs: 5000,
          requireApproval: false,
        },
        visibility: 'private',
      });

      const started = runner.startRun(item);
      const paused = await runner.waitForRun(started.runId);
      expect(paused?.status).toBe('awaiting_approval');
      expect(paused?.stepsUsed).toBe(1);
      expect(paused?.requiresApprovalReason).toContain('dd if=');
      expect(events.some((e) => e.type === 'bot_mood' && e.mood === 'alert')).toBe(true);

      const resumed = runner.approveRun(started.runId);
      expect(resumed.status).toBe('running');
      const finished = await runner.waitForRun(started.runId);
      expect(finished?.status).toBe('completed');
      expect(finished?.stepsUsed).toBe(2);
      expect(seenSteps).toEqual([1, 2, 2]);
      expect(store.getItemById(item.id)?.status).toBe('done');
    } finally {
      store.close();
    }
  });
});

describe('HTTP + WebSocket Server Integration', () => {
  it('enforces DEVICE_BEARER_TOKEN auth, serves REST endpoints, and broadcasts WS events', async () => {
    const dir = createTempDir();
    const hub = createFakeDkgHub();
    hub.node.faults.publisherEnabled = true;
    const config = loadConfig({
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
      DKG_MINI_DATA_DIR: dir,
      DEVICE_BEARER_TOKEN: 'dev-secret-token-42',
      AI_PROVIDER: 'heuristic',
      ...hub.env,
    });

    const app = createDaemonApp({
      config,
      dataDir: dir,
      startSchedulers: false,
      fetchFn: hub.fetch,
      agentExecutor: async () => ({ done: true, output: 'Verified via API' }),
    });

    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer dev-secret-token-42',
    };

    try {
      // Health endpoint works and reports authRequired
      const healthRes = await fetch(`${baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; authRequired: boolean };
      expect(health.ok).toBe(true);
      expect(health.authRequired).toBe(true);

      // Unauthenticated /api/items returns 401
      const unauthRes = await fetch(`${baseUrl}/api/items`);
      expect(unauthRes.status).toBe(401);

      // A long-lived token in the URL is refused (#24); browsers use a one-time ticket instead
      const queryTokenWs = await new Promise<string>((resolve) => {
        const probe = new WebSocket(`ws://${addr.host}:${addr.port}/ws?token=dev-secret-token-42`);
        probe.addEventListener('open', () => { probe.close(); resolve('open'); }, { once: true });
        probe.addEventListener('error', () => resolve('error'), { once: true });
      });
      expect(queryTokenWs).toBe('error');
      const ticketRes = await fetch(`${baseUrl}/api/ws/ticket`, { method: 'POST', headers: authHeaders });
      expect(ticketRes.status).toBe(201);
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const wsEvents: DaemonWsEvent[] = [];
      const ws = new WebSocket(`ws://${addr.host}:${addr.port}/ws?ticket=${encodeURIComponent(ticket)}`);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', (err) => reject(err), { once: true });
      });
      ws.addEventListener('message', (msg) => {
        wsEvents.push(JSON.parse(String(msg.data)) as DaemonWsEvent);
      });

      // Parse + autoSave via POST /api/parse
      const parseRes = await fetch(`${baseUrl}/api/parse`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          text: 'Ask @owner/opencode to run tests',
          visibility: 'private',
          autoSave: true,
        }),
      });
      expect(parseRes.status).toBe(200);
      const parseBody = (await parseRes.json()) as {
        parsed: { mode: string };
        item: { id: string; mode: string };
      };
      expect(parseBody.parsed.mode).toBe('handoff');
      expect(parseBody.item.mode).toBe('handoff');

      // Start handoff run -> pauses for HITL -> approve -> completes
      const runRes = await fetch(`${baseUrl}/api/handoffs/${parseBody.item.id}/run`, {
        method: 'POST',
        headers: authHeaders,
      });
      expect(runRes.status).toBe(202);
      const { run } = (await runRes.json()) as { run: { runId: string; status: string } };
      expect(run.status).toBe('awaiting_approval');

      const approveRes = await fetch(`${baseUrl}/api/handoffs/${run.runId}/approve`, {
        method: 'POST',
        headers: authHeaders,
      });
      expect(approveRes.status).toBe(200);
      const finished = await app.runner.waitForRun(run.runId);
      expect(finished?.status).toBe('completed');

      // Anchor to VM
      const vmRes = await fetch(`${baseUrl}/api/items/${parseBody.item.id}/anchor-vm`, {
        method: 'POST',
        headers: authHeaders,
      });
      // Accepted as a pending on-chain job; the UAL only counts once the job is finalized.
      expect(vmRes.status).toBe(202);
      const vmBody = (await vmRes.json()) as { anchor: { state: string; jobId: string; kaUal: string } };
      expect(vmBody.anchor.state).toBe('pending');
      expect(app.store.getItemById(parseBody.item.id)?.dkgUal).toBeUndefined();
      hub.node.setJobStatus(vmBody.anchor.jobId, 'finalized');
      await app.dkg.syncNow();
      expect(app.store.getItemById(parseBody.item.id)?.dkgUal).toBe(vmBody.anchor.kaUal);

      // Wait briefly for WS frames to flush
      await new Promise((r) => setTimeout(r, 50));
      expect(wsEvents.some((e) => e.type === 'item_created')).toBe(true);
      expect(wsEvents.some((e) => e.type === 'handoff_status')).toBe(true);
      expect(wsEvents.some((e) => e.type === 'bot_mood' && e.mood === 'happy')).toBe(true);

      ws.close();
    } finally {
      await app.close();
    }
  });
});
