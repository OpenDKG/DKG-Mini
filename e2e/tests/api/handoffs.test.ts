// SPDX-License-Identifier: GPL-3.0-or-later
// Local handoff runs: approval, rejection, guards and failure reporting.
import http from 'node:http';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { finishedRun, localHandoff, startSingle, type SingleDaemon } from '../../src/harness/api-fixtures.js';
import { sleep, until } from '../../src/harness/env.js';
import { listenOnFreePort } from '../../src/harness/ports.js';

let s: SingleDaemon;
beforeAll(async () => { s = await startSingle('handoffs'); });
afterAll(async () => { await s?.close(); });

const run = async (itemId: string) => (await s.daemon.ok('POST', `/api/handoffs/${itemId}/run`, {})).run;
const runsOf = async (itemId: string) => (await s.daemon.ok('GET', `/api/handoffs?itemId=${itemId}`)).runs;

describe('api: handoff runs', () => {
  row('api.handoffs.approve', 'a run waits for approval, then completes with the agent\'s output', {}, async (r) => {
    const item = await localHandoff(s.daemon, 'approve me');
    const pending = await run(item.id);
    await sleep(300);
    expect(s.ai.executions(item.handoff.taskId), 'set-up: nothing executed before approval').toBe(0);
    await s.daemon.ok('POST', `/api/handoffs/${pending.runId}/approve`, {});
    const done = await finishedRun(s.daemon, item.id);
    await r.expect('completed by the agent', () => {
      expect(pending.status).toBe('awaiting_approval');
      expect(done.status).toBe('completed');
      expect(done.output).toContain(s.ai.marker);
      expect(s.ai.executions(item.handoff.taskId)).toBe(1);
    });
  });

  row('api.handoffs.reject', 'a rejected run never executes', {}, async (r) => {
    const item = await localHandoff(s.daemon, 'reject me');
    const pending = await run(item.id);
    const rejected = await s.daemon.ok('POST', `/api/handoffs/${pending.runId}/reject`, { reason: 'no' });
    await sleep(500);
    await r.expect('rejected, no execution', () => {
      expect(rejected.run.status).toBe('rejected');
      expect(s.ai.executions(item.handoff.taskId)).toBe(0);
    });
  });

  row('api.handoffs.unknown-404', 'unknown items and runs give 404', {}, async (r) => {
    const got: number[] = [];
    for (const path of ['/api/handoffs/nope/run', '/api/handoffs/run_nope/approve', '/api/handoffs/run_nope/reject']) got.push((await s.daemon.api('POST', path, {}, { connection: 'close' })).status);
    await r.expect('404', () => expect(got).toEqual([404, 404, 404]));
  });

  row('api.errors.finished-run', 'approving or rejecting a finished run is a client error', {}, async (r) => {
    const item = await localHandoff(s.daemon, 'finish twice');
    const pending = await run(item.id);
    await s.daemon.ok('POST', `/api/handoffs/${pending.runId}/reject`, {});
    const got = [
      (await s.daemon.api('POST', `/api/handoffs/${pending.runId}/approve`, {})).status,
      (await s.daemon.api('POST', `/api/handoffs/${pending.runId}/reject`, {})).status,
    ];
    expect(got.filter((x) => !((x >= 400 && x < 500) || x === 500)), 'a status other than 4xx or the known 500').toEqual([]);
    await r.expect('4xx', () => expect(got.filter((x) => x === 500).join(',')).toBe(''));
  });

  row('api.handoffs.single-flight', 'asking to run an item that already has an active run does not start a second one', {}, async (r) => {
    const item = await localHandoff(s.daemon, 'double click');
    await run(item.id);
    await s.daemon.api('POST', `/api/handoffs/${item.id}/run`, {});
    await r.expect('one run', async () => expect(await runsOf(item.id)).toHaveLength(1));
  });

  row('api.handoffs.destructive-blocked', 'destructive instructions are accepted (#200) but blocked at run time, never executed', {}, async (r) => {
    const reply = await s.daemon.api('POST', '/api/items', { mode: 'handoff', title: 'bad', body: 'please run rm -rf /tmp/x', recipient: { kind: 'agent', handle: '@owner/opencode' } });
    const created: any = reply.data;
    const itemId: string = created?.item?.id ?? created?.id ?? '';
    expect(reply.status, 'set-up: #200 no longer refuses the handoff at send; the item is created').toBe(201);
    expect(itemId, 'set-up: the handoff item id').not.toBe('');
    const pending = (await s.daemon.ok('POST', `/api/handoffs/${itemId}/run`, {})).run;
    await r.expect('blocked at run time: the run is refused or held for approval, and the agent is never invoked', () => {
      expect(['awaiting_approval', 'failed', 'rejected']).toContain(pending.status);
      expect(String(pending.requiresApprovalReason ?? pending.lastError ?? '')).toMatch(/risky command|BLACKBOX_BLOCKED|COMMAND_DENIED|destructive/i);
      expect(s.ai.executions(`task_${itemId}`)).toBe(0);
    });
  });

  row('api.handoffs.plain-english-allowed', 'ordinary words such as "move", "rename" and "format" are not blocked', {}, async (r) => {
    const reply = await s.daemon.api('POST', '/api/items', {
      mode: 'handoff', title: 'edit the doc', recipient: { kind: 'agent', handle: '@owner/opencode' },
      body: 'Move the deadline to Friday and rename the section header in the doc; format the table.',
    });
    await r.expect('accepted', () => expect(reply.status).toBe(201));
  });

  row('api.handoffs.no-provider-not-completed', 'with no AI agent or provider available, a run is not reported completed', {}, async (r) => {
    const bare = await startSingle('no-provider', { OPENCODE_URL: 'http://[::1]:1' });
    try {
      const item = await localHandoff(bare.daemon, 'nobody home');
      const pending = (await bare.daemon.ok('POST', `/api/handoffs/${item.id}/run`, {})).run;
      await bare.daemon.api('POST', `/api/handoffs/${pending.runId}/approve`, {});
      const end = await finishedRun(bare.daemon, item.id);
      await r.expect('not completed', () => expect(end.status).not.toBe('completed'));
    } finally {
      await bare.close();
    }
  });

  row('api.handoffs.interrupted-run-resolved', 'a run interrupted by a daemon crash does not stay "running" forever', {}, async (r) => {
    const hang = http.createServer(() => {});
    const port = await listenOnFreePort(hang, '127.0.0.1');
    const crash = await startSingle('crash', { OPENCODE_URL: `http://127.0.0.1:${port}`, OLLAMA_HOST: `http://127.0.0.1:${port}` });
    try {
      const item = await localHandoff(crash.daemon, 'will crash');
      const pending = (await crash.daemon.ok('POST', `/api/handoffs/${item.id}/run`, {})).run;
      await crash.daemon.ok('POST', `/api/handoffs/${pending.runId}/approve`, {});
      await sleep(400);
      expect((await crash.daemon.ok('GET', `/api/handoffs?itemId=${item.id}`)).runs[0].status, 'set-up: running').toBe('running');
      await crash.daemon.stop('SIGKILL');
      hang.closeAllConnections();
      hang.close();
      await crash.daemon.restart();
      await r.expect('it leaves "running" within 8 s', async () => {
        const status = await until(async () => (await crash.daemon.ok('GET', `/api/handoffs?itemId=${item.id}`)).runs[0].status, (x) => x !== 'running', 8_000);
        expect(status).not.toBe('running');
      });
    } finally {
      hang.closeAllConnections();
      hang.close();
      await crash.close();
    }
  });
});
