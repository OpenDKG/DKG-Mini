import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonWsEvent, SandboxPolicy, StagedAttachment } from '@dkg-mini/shared';
import { AgentRunner } from '../ai/runner.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { checkHardSandboxViolation } from '../sandbox.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v02-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.2 Hard Non-Overridable Sandbox Policy', () => {
  it('blocks rm -rf, Remove-Item, move, and git push --force across instructions and steps even with requireApproval=false', async () => {
    expect(checkHardSandboxViolation('rm -rf /tmp/data')?.rule).toBe('rm');
    expect(checkHardSandboxViolation('Remove-Item -Recurse C:\\temp')?.rule).toBe('Remove-Item');
    expect(checkHardSandboxViolation('move a.txt b.txt')?.rule).toBe('move');
    expect(checkHardSandboxViolation('git push --force origin main')?.rule).toBe('git push --force');
    expect(checkHardSandboxViolation('git reset --hard HEAD~1')?.rule).toBe('git reset --hard');
    expect(checkHardSandboxViolation('format output as json')).toBeUndefined();

    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
      const events: DaemonWsEvent[] = [];
      let executed = false;

      const runner = new AgentRunner({
        store,
        config,
        broadcast: (ev) => events.push(ev),
        executor: async ({ step }) => {
          executed = true;
          if (step === 1) {
            return { done: false, proposedCommand: 'Remove-Item -Force ./secrets.txt' };
          }
          return { done: true, output: 'Should never reach' };
        },
      });

      const forbiddenCommands = [
        'Run rm -rf dist',
        'Execute Remove-Item -Recurse ./build',
        'move old.txt new.txt',
        'git push --force origin main',
      ];

      for (const [idx, cmd] of forbiddenCommands.entries()) {
        const item = store.createItem({
          mode: 'handoff',
          title: `Forbidden task ${idx}`,
          body: cmd,
          handoff: {
            taskId: `task_sb_${idx}`,
            sourceActorId: store.getSelfIdentity().actorId,
            sourceHandle: '@owner',
            targetHandle: '@owner/opencode',
            targetAgentRuntime: 'opencode',
            instructions: cmd,
            contextNotes: [],
            maxSteps: 5,
            stepTimeoutMs: 5000,
            requireApproval: false,
          },
          visibility: 'private',
        });

        const run = runner.startRun(item);
        expect(run.status).toBe('failed');
        expect(run.lastError).toContain('SANDBOX_FORBIDDEN');
        expect(executed).toBe(false);
        expect(store.getItemById(item.id)?.status).toBe('failed');
        expect(() => runner.approveRun(run.runId)).toThrow();
      }

      // Mid-step hard sandbox check even when initial instructions are clean and requireApproval=false
      const safeInitItem = store.createItem({
        mode: 'handoff',
        title: 'Clean init then forbidden step',
        body: 'Inspect repository status',
        handoff: {
          taskId: 'task_sb_step',
          sourceActorId: store.getSelfIdentity().actorId,
          sourceHandle: '@owner',
          targetHandle: '@owner/opencode',
          targetAgentRuntime: 'opencode',
          instructions: 'Inspect repository status',
          contextNotes: [],
          maxSteps: 5,
          stepTimeoutMs: 5000,
          requireApproval: false,
        },
        visibility: 'private',
      });

      const started = runner.startRun(safeInitItem);
      const finished = await runner.waitForRun(started.runId);
      expect(finished?.status).toBe('failed');
      expect(finished?.lastError).toContain('SANDBOX_FORBIDDEN');
      expect(store.getItemById(safeInitItem.id)?.status).toBe('failed');
      expect(events.some((e) => e.type === 'bot_mood' && e.mood === 'error')).toBe(true);
      expect(events.some((e) => e.type === 'peek_notification' && e.mode === 'handoff')).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe('v0.2 Staging, Clipboard Ring, Captures, and Selective History Clear', () => {
  it('stages uploads with SHA-256 addressing, extracts UTF-8 text, deletes cleanly, and enforces clipboard ring + sensitivity filter', async () => {
    const dir = createTempDir();
    const config = loadConfig({
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
      DKG_MINI_DATA_DIR: dir,
      AI_PROVIDER: 'heuristic',
    });

    const app = createDaemonApp({ config, dataDir: dir, startSchedulers: false });
    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    try {
      // 1. Health version 1.2.0 & sandbox policy
      const healthRes = await fetch(`${baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { version: string };
      expect(health.version).toBe('1.2.0');

      const policyRes = await fetch(`${baseUrl}/api/sandbox/policy`);
      expect(policyRes.status).toBe(200);
      const policy = (await policyRes.json()) as SandboxPolicy;
      expect(policy.forbiddenOperations).toContain('Remove-Item');
      expect(policy.stagingDir).toBe(path.join(dir, 'staging'));

      // 2. Staging upload -> SHA-256 file in os.tmpdir()/staging -> text extraction -> delete
      const noteText = '# Release Notes\nAll checks green.\n';
      const contentBuf = Buffer.from(noteText, 'utf8');
      const expectedSha = crypto.createHash('sha256').update(contentBuf).digest('hex');

      const uploadRes = await fetch(`${baseUrl}/api/staging/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'release-notes.md',
          mimeType: 'text/markdown',
          base64Data: contentBuf.toString('base64'),
          exifStripped: true,
        }),
      });
      expect(uploadRes.status).toBe(201);
      const { attachment } = (await uploadRes.json()) as { attachment: StagedAttachment };
      expect(attachment.sha256).toBe(expectedSha);
      expect(attachment.extractedText).toBe(noteText);
      expect(attachment.exifStripped).toBe(true);

      const expectedFilePath = path.join(dir, 'staging', `${expectedSha}.md`);
      expect(fs.existsSync(expectedFilePath)).toBe(true);

      const listRes = await fetch(`${baseUrl}/api/staging`);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { attachments: StagedAttachment[] };
      expect(listBody.attachments.map((a) => a.id)).toEqual([attachment.id]);

      // Attach staged file to a WorkspaceItem
      const createItemRes = await fetch(`${baseUrl}/api/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'note',
          title: 'Note with attachment',
          body: 'Attached release notes',
          attachments: [attachment],
          visibility: 'private',
        }),
      });
      expect(createItemRes.status).toBe(201);
      const createdItemBody = (await createItemRes.json()) as {
        item: { id: string; attachments?: StagedAttachment[] };
      };
      expect(createdItemBody.item.attachments).toHaveLength(1);
      expect(createdItemBody.item.attachments?.[0].sha256).toBe(expectedSha);

      // Delete staged attachment -> removes DB record and file
      const delStageRes = await fetch(`${baseUrl}/api/staging/${attachment.id}`, {
        method: 'DELETE',
      });
      expect(delStageRes.status).toBe(200);
      expect(fs.existsSync(expectedFilePath)).toBe(false);

      // 3. Clipboard history 20-item ring cap + sensitivity filter
      const secretRes = await fetch(`${baseUrl}/api/clipboard/history`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: ['ghp', '1234567890abcdefghijklmnopqr'].join('_'),
          source: 'clipboard',
        }),
      });
      expect(secretRes.status).toBe(200);
      const secretJson = (await secretRes.json()) as { skipped: boolean };
      expect(secretJson.skipped).toBe(true);

      for (let i = 1; i <= 25; i++) {
        const res = await fetch(`${baseUrl}/api/clipboard/history`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: `Clipboard snippet #${i}`, source: 'ui' }),
        });
        expect(res.status).toBe(201);
      }
      // Consecutive identical text should deduplicate
      const dupRes = await fetch(`${baseUrl}/api/clipboard/history`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Clipboard snippet #25', source: 'ui' }),
      });
      expect(dupRes.status).toBe(200);

      const clipListRes = await fetch(`${baseUrl}/api/clipboard/history`);
      const clipList = (await clipListRes.json()) as {
        entries: Array<{ text: string }>;
      };
      expect(clipList.entries).toHaveLength(20);
      expect(clipList.entries[0].text).toBe('Clipboard snippet #25');
      expect(clipList.entries[19].text).toBe('Clipboard snippet #6');

      const clipClearRes = await fetch(`${baseUrl}/api/clipboard/history`, {
        method: 'DELETE',
      });
      expect(clipClearRes.status).toBe(200);
      const clipAfterClear = (await (await fetch(`${baseUrl}/api/clipboard/history`)).json()) as {
        entries: unknown[];
      };
      expect(clipAfterClear.entries).toHaveLength(0);

      // 4. Open Captures endpoint ensures Captures dir without spawning explorer in test env
      const capturesRes = await fetch(`${baseUrl}/api/tools/open-captures`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ open: false }),
      });
      expect(capturesRes.status).toBe(200);
      const capturesJson = (await capturesRes.json()) as { path: string; opened: boolean };
      expect(capturesJson.path).toBe(path.join(dir, 'Captures'));
      expect(capturesJson.opened).toBe(false);
      expect(fs.existsSync(capturesJson.path)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('DELETE /api/history/:target removes targeted agent/channel history without touching unrelated notes', async () => {
    const dir = createTempDir();
    const config = loadConfig({
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
      DKG_MINI_DATA_DIR: dir,
      AI_PROVIDER: 'heuristic',
    });

    const app = createDaemonApp({
      config,
      dataDir: dir,
      startSchedulers: false,
      agentExecutor: async () => ({ done: true, output: 'Completed safely' }),
    });
    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    try {
      const keepNote = app.store.createItem({
        mode: 'note',
        title: 'Personal Architecture Note',
        body: 'Must never be deleted by history clear',
        visibility: 'private',
      });

      const targetMsg = app.store.createItem({
        mode: 'message',
        title: 'Chat with @ana',
        body: 'Hello Ana',
        recipient: { kind: 'human', handle: '@ana' },
        visibility: 'private',
      });

      const otherMsg = app.store.createItem({
        mode: 'message',
        title: 'Chat with @marko',
        body: 'Hello Marko',
        recipient: { kind: 'human', handle: '@marko' },
        visibility: 'private',
      });

      const targetHandoff = app.store.createItem({
        mode: 'handoff',
        title: 'Handoff to @owner/opencode',
        body: 'Run unit tests',
        handoff: {
          taskId: 'task_hist_1',
          sourceActorId: app.store.getSelfIdentity().actorId,
          sourceHandle: '@owner',
          targetHandle: '@owner/opencode',
          targetAgentRuntime: 'opencode',
          instructions: 'Run unit tests',
          contextNotes: [],
          maxSteps: 5,
          stepTimeoutMs: 5000,
          requireApproval: false,
        },
        visibility: 'private',
      });
      const run = app.runner.startRun(targetHandoff);
      await app.runner.waitForRun(run.runId);
      expect(app.store.listAgentLogs(run.runId).length).toBeGreaterThan(0);

      // Clear @ana history
      const clearAnaRes = await fetch(`${baseUrl}/api/history/${encodeURIComponent('@ana')}`, {
        method: 'DELETE',
      });
      expect(clearAnaRes.status).toBe(200);
      const clearAnaJson = (await clearAnaRes.json()) as { target: string; deletedCount: number };
      expect(clearAnaJson.deletedCount).toBe(1);
      expect(app.store.getItemById(targetMsg.id)).toBeUndefined();
      expect(app.store.getItemById(otherMsg.id)).toBeDefined();
      expect(app.store.getItemById(keepNote.id)).toBeDefined();

      // Clear @owner/opencode history -> deletes handoff + handoff_runs + agent_logs, keeps note & @marko
      const clearAgentRes = await fetch(
        `${baseUrl}/api/history/${encodeURIComponent('@owner/opencode')}`,
        { method: 'DELETE' },
      );
      expect(clearAgentRes.status).toBe(200);
      const clearAgentJson = (await clearAgentRes.json()) as { deletedCount: number };
      expect(clearAgentJson.deletedCount).toBe(1);
      expect(app.store.getItemById(targetHandoff.id)).toBeUndefined();
      expect(app.store.getHandoffRun(run.runId)).toBeUndefined();
      expect(app.store.listAgentLogs(run.runId)).toHaveLength(0);
      expect(app.store.getItemById(otherMsg.id)).toBeDefined();
      expect(app.store.getItemById(keepNote.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });
});
