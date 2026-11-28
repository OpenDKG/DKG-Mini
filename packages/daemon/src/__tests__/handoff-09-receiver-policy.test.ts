// SPDX-License-Identifier: GPL-3.0-or-later
// #9: whether a human must approve is decided by the receiver, never by the payload.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HandoffPolicy, HandoffRun, WorkspaceItem } from '@dkg-mini/shared';
import { AgentRunner } from '../ai/runner.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { createDaemonApp } from '../server.js';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-h09-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function remoteHandoff(
  store: DaemonStore,
  sender: { actorId: string; handle: string },
  opts: { requireApproval: boolean; id?: string; repoPath?: string },
): WorkspaceItem {
  const now = new Date().toISOString();
  const self = store.getSelfIdentity();
  return store.upsertExternalItem({
    id: opts.id ?? `item_remote_${Math.random().toString(36).slice(2, 10)}`,
    mode: 'handoff',
    title: 'Remote task',
    body: 'Update the changelog',
    senderId: sender.actorId,
    senderHandle: sender.handle,
    senderKind: 'human',
    recipient: { kind: 'agent', handle: `${self.handle}/opencode` },
    handoff: {
      taskId: 'task_remote',
      sourceActorId: sender.actorId,
      sourceHandle: sender.handle,
      targetHandle: `${self.handle}/opencode`,
      targetAgentRuntime: 'opencode',
      instructions: 'Update the changelog',
      contextNotes: [],
      maxSteps: 5,
      stepTimeoutMs: 10_000,
      requireApproval: opts.requireApproval,
      ...(opts.repoPath ? { repoPath: opts.repoPath } : {}),
    },
    status: 'active',
    visibility: 'team_swm',
    swmSynced: true,
    createdAt: now,
    updatedAt: now,
  }).item;
}

function setup() {
  const dir = tempDir();
  const store = new DaemonStore(dir);
  const config = loadConfig({ DKG_MINI_DATA_DIR: dir });
  let executed = 0;
  const runner = new AgentRunner({
    store,
    config,
    broadcast: () => {},
    executor: async () => {
      executed += 1;
      return { done: true, output: 'ok' };
    },
  });
  return { dir, store, runner, executed: () => executed };
}

describe('#9 receiver-side approval policy', { timeout: 30_000 }, () => {
  it('a remote handoff from an external sender with requireApproval:false waits for approval and does not run', async () => {
    const { store, runner, executed } = setup();
    try {
      const item = remoteHandoff(store, { actorId: 'dkgm_h_stranger01', handle: '@stranger' }, { requireApproval: false });
      const run = runner.startRun(item);
      expect(run.status).toBe('awaiting_approval');
      expect(run.pendingApproval?.kind).toBe('start');
      expect(run.pendingApproval?.senderTrust).toBe('external');
      expect(run.pendingApproval?.workspaceDir).toBeTruthy();
      expect(run.pendingApproval?.runtime).toBe('custom');
      expect(run.requiresApprovalReason).toContain('@stranger');
      expect(run.requiresApprovalReason).toContain(run.workspaceDir!);
      await runner.waitForRun(run.runId);
      expect(executed()).toBe(0);
    } finally {
      store.close();
    }
  });

  it('a remote item that claims to come from you is treated as external', () => {
    const { store, runner, executed } = setup();
    try {
      const self = store.getSelfIdentity();
      const item = remoteHandoff(store, { actorId: self.actorId, handle: self.handle }, { requireApproval: false });
      const run = runner.startRun(item);
      expect(run.status).toBe('awaiting_approval');
      expect(run.pendingApproval?.senderTrust).toBe('external');
      expect(executed()).toBe(0);
    } finally {
      store.close();
    }
  });

  it('a payload source that differs from the item sender is treated as external', () => {
    const { store, runner } = setup();
    try {
      const trusted = store.addContact({ kind: 'human', handle: '@friend', displayName: 'Friend', trustLevel: 'trusted', autoAcceptHandoffs: true, capabilities: [] });
      const item = remoteHandoff(store, { actorId: 'dkgm_h_mallory01', handle: '@mallory' }, { requireApproval: false });
      const forged = store.upsertExternalItem({ ...item, senderId: trusted.actorId, senderHandle: trusted.handle }).item;
      const run = runner.startRun(forged);
      expect(run.status).toBe('awaiting_approval');
      expect(run.pendingApproval?.senderTrust).toBe('external');
    } finally {
      store.close();
    }
  });

  it('trusted contacts run without a start approval only when the receiver enabled auto-accept for them', async () => {
    const { store, runner, executed } = setup();
    try {
      const noAuto = store.addContact({ kind: 'human', handle: '@colleague', displayName: 'Colleague', trustLevel: 'trusted', autoAcceptHandoffs: false, capabilities: [] });
      const waiting = runner.startRun(remoteHandoff(store, noAuto, { requireApproval: false }));
      expect(waiting.status).toBe('awaiting_approval');

      const auto = store.addContact({ kind: 'human', handle: '@partner', displayName: 'Partner', trustLevel: 'trusted', autoAcceptHandoffs: true, capabilities: [] });
      const running = runner.startRun(remoteHandoff(store, auto, { requireApproval: false }));
      expect(running.status).toBe('running');
      await runner.waitForRun(running.runId);
      expect(executed()).toBe(1);

      // the sender can still ask for approval (it only adds approval)
      const asked = runner.startRun(remoteHandoff(store, auto, { requireApproval: true }));
      expect(asked.status).toBe('awaiting_approval');

      // the receiver can turn trusted auto-start off entirely
      store.setHandoffPolicy({ ...store.getHandoffPolicy(), autoStartTrustedContacts: false });
      const off = runner.startRun(remoteHandoff(store, auto, { requireApproval: false }));
      expect(off.status).toBe('awaiting_approval');

      // known contacts with auto-accept still need approval
      const known = store.addContact({ kind: 'human', handle: '@acquaint', displayName: 'Acquaintance', trustLevel: 'known', autoAcceptHandoffs: true, capabilities: [] });
      expect(runner.startRun(remoteHandoff(store, known, { requireApproval: false })).status).toBe('awaiting_approval');
    } finally {
      store.close();
    }
  });

  it('a remote item is trusted only through its senderId, never through a claimed handle (review S1)', async () => {
    const { store, runner, executed } = setup();
    try {
      const partner = store.addContact({ kind: 'human', handle: '@partner', displayName: 'Partner', trustLevel: 'trusted', autoAcceptHandoffs: true, capabilities: [] });
      // unknown id, trusted handle (and the same handle in upper case)
      for (const handle of ['@partner', '@PARTNER']) {
        const run = runner.startRun(remoteHandoff(store, { actorId: 'dkgm_h_unknown99', handle }, { requireApproval: false }));
        expect(run.status).toBe('awaiting_approval');
        expect(run.pendingApproval?.senderTrust).toBe('external');
      }
      // the trusted contact's id with somebody else's handle
      const mismatched = runner.startRun(remoteHandoff(store, { actorId: partner.actorId, handle: '@mallory' }, { requireApproval: false }));
      expect(mismatched.status).toBe('awaiting_approval');
      expect(mismatched.pendingApproval?.senderTrust).toBe('external');
      expect(executed()).toBe(0);
      // control: the real contact (id and handle, handle case-folded) still auto-starts
      const real = runner.startRun(remoteHandoff(store, { actorId: partner.actorId, handle: '@Partner' }, { requireApproval: false }));
      expect(real.status).toBe('running');
      await runner.waitForRun(real.runId);
      expect(executed()).toBe(1);
    } finally {
      store.close();
    }
  });

  it('local handoffs follow the receiver setting autoStartSelf', async () => {
    const { store, runner } = setup();
    try {
      const self = store.getSelfIdentity();
      const make = (title: string) =>
        store.createItem({
          mode: 'handoff',
          title,
          body: 'Format the code with prettier',
          handoff: {
            taskId: `task_${title}`,
            sourceActorId: self.actorId,
            sourceHandle: self.handle,
            targetHandle: `${self.handle}/opencode`,
            targetAgentRuntime: 'opencode',
            instructions: 'Format the code with prettier',
            contextNotes: [],
            maxSteps: 3,
            stepTimeoutMs: 5000,
            requireApproval: false,
          },
          visibility: 'private',
        });
      const auto = runner.startRun(make('auto'));
      expect(auto.status).toBe('running');
      await runner.waitForRun(auto.runId);
      store.setHandoffPolicy({ ...store.getHandoffPolicy(), autoStartSelf: false });
      expect(runner.startRun(make('ask')).status).toBe('awaiting_approval');
    } finally {
      store.close();
    }
  });

  it('GET/PUT /api/handoffs/policy validates workspace roots and is used by new runs', async () => {
    const dir = tempDir();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-root-'));
    tempDirs.push(root);
    fs.mkdirSync(path.join(root, 'project'));
    const app = createDaemonApp({
      config: loadConfig({ DAEMON_HOST: '127.0.0.1', DAEMON_PORT: '0', DKG_MINI_DATA_DIR: dir, AI_PROVIDER: 'heuristic' }),
      dataDir: dir,
      startSchedulers: false,
      agentExecutor: async () => ({ done: true, output: 'ok' }),
    });
    const addr = await app.listen();
    const base = `http://${addr.host}:${addr.port}`;
    try {
      const get = await fetch(`${base}/api/handoffs/policy`, {
        headers: { Authorization: `Bearer ${app.authToken}` },
      });
      expect(get.status).toBe(200);
      const def = ((await get.json()) as { policy: HandoffPolicy }).policy;
      expect(def).toEqual({ autoStartSelf: true, autoStartTrustedContacts: true, allowEditsWithoutAsking: false, workspaceRoots: [] });

      for (const bad of ['/', os.homedir(), 'relative/path', '/definitely/not/here']) {
        const res = await fetch(`${base}/api/handoffs/policy`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${app.authToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspaceRoots: [bad] }),
        });
        expect(res.status).toBe(400);
      }
      const ok = await fetch(`${base}/api/handoffs/policy`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${app.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceRoots: [root] }),
      });
      expect(ok.status).toBe(200);

      const inside = remoteHandoff(app.store, { actorId: 'dkgm_h_stranger02', handle: '@stranger2' }, { requireApproval: false, repoPath: path.join(root, 'project') });
      const run1 = (await (
        await fetch(`${base}/api/handoffs/${inside.id}/run`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${app.authToken}` },
        })
      ).json()) as { run: HandoffRun };
      expect(run1.run.workspaceDir).toBe(fs.realpathSync(path.join(root, 'project')));

      const outside = remoteHandoff(app.store, { actorId: 'dkgm_h_stranger03', handle: '@stranger3' }, { requireApproval: false, repoPath: '/etc' });
      const run2 = (await (
        await fetch(`${base}/api/handoffs/${outside.id}/run`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${app.authToken}` },
        })
      ).json()) as { run: HandoffRun };
      expect(run2.run.workspaceDir).not.toBe('/etc');
      expect(run2.run.workspaceDir).toContain('handoff-workspaces');
      expect(run2.run.requiresApprovalReason).toContain('not inside your workspace roots');
    } finally {
      await app.close();
    }
  });
});
