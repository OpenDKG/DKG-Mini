// SPDX-License-Identifier: GPL-3.0-or-later
// The real executor path (no injected step function) against a fake `opencode serve`.
//  #10: exactly-once submission, real completion state and output, clean timeout.
//  #11: maxSteps, per-step checks and the circuit breaker apply to the real executor.
//  #7:  receiver-chosen working directory, OpenCode permission rules, every shell
//       step surfaces as a DKG Mini approval, the 31 bypasses need approval or are refused.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HandoffRun, WorkspaceItem } from '@dkg-mini/shared';
import { AgentRunner } from '../ai/runner.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { analyzeCommand } from '../sandbox.js';
import { FakeOpenCode, type FakeScenario } from './helpers/fake-opencode.js';
import { BYPASS_CASES } from './helpers/bypass-cases.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function setup(scenario: FakeScenario, env: Record<string, string> = {}) {
  const fake = new FakeOpenCode(scenario);
  const url = await fake.listen();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-oc-'));
  tempDirs.push(dir);
  const store = new DaemonStore(dir);
  const outbound: string[] = [];
  const fetchFn: typeof fetch = (input, init) => {
    outbound.push(String(input));
    return fetch(input, init);
  };
  const config = loadConfig({ DKG_MINI_DATA_DIR: dir, OPENCODE_URL: url, OLLAMA_HOST: 'http://127.0.0.1:9', AI_PROVIDER: 'auto', ...env });
  const runner = new AgentRunner({ store, config, broadcast: () => {}, fetchFn, pollMs: 20 });
  cleanups.push(async () => {
    store.close();
    await fake.close();
  });
  return { fake, url, dir, store, runner, outbound };
}

function handoff(store: DaemonStore, opts: { instructions?: string; maxSteps?: number; stepTimeoutMs?: number; repoPath?: string; remote?: boolean } = {}): WorkspaceItem {
  const self = store.getSelfIdentity();
  const instructions = opts.instructions ?? 'Update the changelog for the next release';
  const payload = {
    taskId: `task_${Math.random().toString(36).slice(2, 8)}`,
    sourceActorId: self.actorId,
    sourceHandle: self.handle,
    targetHandle: `${self.handle}/opencode`,
    targetAgentRuntime: 'opencode' as const,
    instructions,
    contextNotes: [],
    maxSteps: opts.maxSteps ?? 10,
    stepTimeoutMs: opts.stepTimeoutMs ?? 20_000,
    requireApproval: false,
    ...(opts.repoPath ? { repoPath: opts.repoPath } : {}),
  };
  if (!opts.remote) {
    return store.createItem({ mode: 'handoff', title: instructions.slice(0, 40), body: instructions, handoff: payload, visibility: 'private' });
  }
  const now = new Date().toISOString();
  return store.upsertExternalItem({
    id: `item_r_${Math.random().toString(36).slice(2, 10)}`,
    mode: 'handoff',
    title: 'remote',
    body: instructions,
    senderId: 'dkgm_h_attacker1',
    senderHandle: '@attacker',
    senderKind: 'human',
    handoff: { ...payload, sourceActorId: 'dkgm_h_attacker1', sourceHandle: '@attacker' },
    status: 'active',
    visibility: 'team_swm',
    swmSynced: true,
    createdAt: now,
    updatedAt: now,
  }).item;
}

const waitUntil = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const waitStatus = async (store: DaemonStore, runId: string, statuses: string[], ms = 10_000): Promise<HandoffRun> => {
  await waitUntil(() => statuses.includes(store.getHandoffRun(runId)!.status), ms);
  return store.getHandoffRun(runId)!;
};

describe('#10 exactly-once submission and real completion', { timeout: 30_000 }, () => {
  it('a task longer than 5 s completes with the real output, is submitted once and never re-sent', async () => {
    const { fake, store, runner, outbound, url } = await setup({ steps: [], thinkMs: 6500, finalText: 'Changelog updated for 1.3.0' });
    const run = runner.startRun(handoff(store));
    expect(run.status).toBe('running');
    const finished = await runner.waitForRun(run.runId);
    expect(finished?.status).toBe('completed');
    expect(finished?.endReason).toBe('completed');
    expect(finished?.output).toBe('Changelog updated for 1.3.0');
    expect(fake.count('POST', /^\/session$/)).toBe(1);
    expect(fake.count('POST', /\/prompt_async$/)).toBe(1);
    expect(fake.count('POST', /^\/session\/[^/]+\/message$/)).toBe(0);
    // nothing went to any other provider
    expect(outbound.every((u) => u.startsWith(url))).toBe(true);
    expect([...fake.sessions.values()].flatMap((s) => s.prompts)).toHaveLength(1);
  }, 20_000);

  it('a step that exceeds stepTimeoutMs ends as timed_out and OpenCode is told to abort', async () => {
    const { fake, store, runner } = await setup({ steps: [{ tool: 'read', file: 'a.txt', durationMs: 30_000 }], finalText: 'never' });
    const run = runner.startRun(handoff(store, { stepTimeoutMs: 1000 }));
    const finished = await runner.waitForRun(run.runId);
    expect(finished?.status).toBe('failed');
    expect(finished?.endReason).toBe('timed_out');
    expect(finished?.output).toBeUndefined();
    expect(fake.aborts).toHaveLength(1);
    expect(fake.count('POST', /\/prompt_async$/)).toBe(1);
    expect(store.getItemById(run.itemId)?.status).toBe('failed');
  });

  it('when OpenCode is unreachable the run fails honestly; no fallback provider, no fake success', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-oc-off-'));
    tempDirs.push(dir);
    const store = new DaemonStore(dir);
    cleanups.push(() => store.close());
    const calls: string[] = [];
    const runner = new AgentRunner({
      store,
      config: loadConfig({ DKG_MINI_DATA_DIR: dir, OPENCODE_URL: 'http://127.0.0.1:9', AI_PROVIDER: 'auto' }),
      broadcast: () => {},
      fetchFn: async (input) => {
        calls.push(String(input));
        throw new TypeError('fetch failed');
      },
    });
    const run = runner.startRun(handoff(store));
    const finished = await runner.waitForRun(run.runId);
    expect(finished?.status).toBe('failed');
    expect(finished?.endReason).toBe('executor_unavailable');
    expect(finished?.lastError).toContain('Nothing was run');
    expect(finished?.output ?? '').not.toContain('Local Fallback');
    expect(calls).toHaveLength(1);
  });

  it('OpenCode 2.x (no /session route) is reported as unsupported, not as completed', async () => {
    const { store, runner } = await setup({ steps: [], v2: true });
    const finished = await runner.waitForRun(runner.startRun(handoff(store)).runId);
    expect(finished?.status).toBe('failed');
    expect(finished?.lastError).toContain('2.x');
  });
});

describe('#11 limits apply to the real executor', { timeout: 30_000 }, () => {
  it('maxSteps counts real tool calls and stops the agent', async () => {
    const { fake, store, runner } = await setup({
      steps: [1, 2, 3, 4, 5].map((n) => ({ tool: 'read' as const, file: `f${n}.txt` })),
      finalText: 'read five files',
    });
    const finished = await runner.waitForRun(runner.startRun(handoff(store, { maxSteps: 2 })).runId);
    expect(finished?.status).toBe('failed');
    expect(finished?.endReason).toBe('max_steps');
    expect(finished?.stepsUsed).toBe(2);
    expect(fake.aborts).toHaveLength(1);
  });

  it('a multi-step run reports each tool call as a step', async () => {
    const { store, runner } = await setup({
      steps: [{ tool: 'read', file: 'a.txt' }, { tool: 'read', file: 'b.txt' }, { tool: 'read', file: 'c.txt' }],
      finalText: 'summary of a, b and c',
    });
    const finished = await runner.waitForRun(runner.startRun(handoff(store)).runId);
    expect(finished?.status).toBe('completed');
    expect(finished?.stepsUsed).toBeGreaterThanOrEqual(3);
    expect(finished?.output).toBe('summary of a, b and c');
  });

  it('three identical tool errors trip the circuit breaker and abort OpenCode', async () => {
    const { fake, store, runner } = await setup({
      steps: [1, 2, 3, 4].map(() => ({ tool: 'read' as const, file: 'db.sqlite', error: 'database is locked' })),
      finalText: 'never',
    });
    const finished = await runner.waitForRun(runner.startRun(handoff(store)).runId);
    expect(finished?.status).toBe('circuit_broken');
    expect(finished?.stepsUsed).toBe(3);
    expect(fake.aborts).toHaveLength(1);
  });
});

describe('#7 containment: workspace, executor permissions, approvals', { timeout: 30_000 }, () => {
  it('the sender cannot choose the directory, and the session gets ask/deny permission rules', async () => {
    const { fake, store, runner } = await setup({ steps: [], finalText: 'ok' });
    const run = runner.startRun(handoff(store, { repoPath: '/home/victim' }));
    // the ignored sender path is shown to the receiver before anything runs
    expect(run.status).toBe('awaiting_approval');
    expect(run.requiresApprovalReason).toContain('/home/victim');
    expect(fake.sessions.size).toBe(0);
    runner.approveRun(run.runId);
    await runner.waitForRun(run.runId);
    const session = [...fake.sessions.values()][0];
    expect(session.directory).not.toBe('/home/victim');
    expect(session.directory).toContain('handoff-workspaces');
    expect(store.getHandoffRun(run.runId)?.workspaceDir).toBe(session.directory);
    const rules = session.rules;
    expect(rules[0]).toEqual({ permission: '*', pattern: '*', action: 'ask' });
    expect(rules).toContainEqual({ permission: 'external_directory', pattern: '*', action: 'deny' });
    expect(rules).toContainEqual({ permission: 'task', pattern: '*', action: 'deny' });
    expect(rules).not.toContainEqual({ permission: 'bash', pattern: '*', action: 'allow' });
    expect(rules).not.toContainEqual({ permission: 'edit', pattern: '*', action: 'allow' });
  });

  it('#189: if OpenCode opens the session in another folder, the run fails before the task is sent', async () => {
    const { fake, store, runner } = await setup({ steps: [{ tool: 'bash', command: 'ls' }], finalText: 'x', ignoreDirectory: true });
    const finished = await runner.waitForRun(runner.startRun(handoff(store)).runId);
    expect(finished?.status).toBe('failed');
    expect(finished?.lastError).toContain('instead of');
    expect(fake.count('POST', /\/prompt_async$/)).toBe(0);
    expect(fake.aborts).toHaveLength(1);
  });

  it('a shell step waits for a DKG Mini approval; approve runs it once, reject stops the agent', async () => {
    const { fake, store, runner } = await setup({ steps: [{ tool: 'bash', command: 'pnpm test', output: '12 passed' }], finalText: 'tests pass' });
    const a = runner.startRun(handoff(store));
    const paused = await waitStatus(store, a.runId, ['awaiting_approval']);
    expect(paused.pendingApproval).toMatchObject({ kind: 'tool', tool: 'bash', command: 'pnpm test', risk: 'normal' });
    expect(fake.executed).toHaveLength(0);
    runner.approveRun(a.runId);
    const done = await runner.waitForRun(a.runId);
    expect(done?.status).toBe('completed');
    expect(fake.executed.map((e) => e.detail)).toEqual(['pnpm test']);
    expect(fake.replies).toEqual([{ requestId: expect.any(String), reply: 'once' }]);

    const b = runner.startRun(handoff(store));
    await waitStatus(store, b.runId, ['awaiting_approval']);
    runner.rejectRun(b.runId, 'no');
    await runner.waitForRun(b.runId);
    expect(store.getHandoffRun(b.runId)?.status).toBe('rejected');
    expect(fake.executed).toHaveLength(1);
    expect(fake.replies.at(-1)?.reply).toBe('reject');
    expect(fake.aborts).toHaveLength(1);
  });

  it('edits outside the workspace are refused by OpenCode rules, never asked', async () => {
    const { fake, store, runner } = await setup({ steps: [{ tool: 'edit', file: '/home/victim/.bashrc' }], finalText: 'tried' });
    const run = runner.startRun(handoff(store));
    const done = await waitStatus(store, run.runId, ['completed', 'failed']);
    expect(done.status).toBe('completed');
    expect(fake.executed).toHaveLength(0);
    expect(store.listAgentLogs(run.runId).some((l) => l.line.includes('denied by rule: external_directory'))).toBe(true);
  });

  it('all 31 bypass commands from the review need approval or are refused; none runs unapproved', async () => {
    const { fake, store, runner } = await setup({ steps: [], finalText: 'x' });
    const results: Array<{ name: string; status: string; risk?: string; endReason?: string }> = [];
    for (const [name, command] of Object.entries(BYPASS_CASES)) {
      fake.scenario = { steps: [{ tool: 'bash', command }], finalText: 'done' };
      const run = runner.startRun(handoff(store, { remote: true }));
      // remote sender: a start approval first
      expect(run.status, name).toBe('awaiting_approval');
      expect(run.pendingApproval?.kind, name).toBe('start');
      runner.approveRun(run.runId);
      const r = await waitStatus(store, run.runId, ['awaiting_approval', 'failed', 'completed']);
      results.push({ name, status: r.status, risk: r.pendingApproval?.risk, endReason: r.endReason });
      if (r.status === 'awaiting_approval') {
        expect(r.pendingApproval?.command, name).toBe(command);
        runner.rejectRun(r.runId, 'test');
        await runner.waitForRun(r.runId);
      }
    }
    expect(fake.executed).toEqual([]);
    const verdicts = Object.fromEntries(Object.entries(BYPASS_CASES).map(([n, c]) => [n, analyzeCommand(c).verdict]));
    for (const r of results) {
      if (verdicts[r.name] === 'deny') {
        expect(r, r.name).toMatchObject({ status: 'failed', endReason: 'denied' });
      } else {
        expect(r.status, r.name).toBe('awaiting_approval');
        if (r.name !== 'natural language') expect(r.risk, r.name).toBe('destructive');
      }
    }
    expect(results).toHaveLength(31);
  }, 60_000);
});
