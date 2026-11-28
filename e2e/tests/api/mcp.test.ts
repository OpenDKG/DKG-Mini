// SPDX-License-Identifier: GPL-3.0-or-later
// MCP over HTTP and over the stdio bridge.
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { startSingle, type SingleDaemon } from '../../src/harness/api-fixtures.js';
import { MCP_STDIO_ENTRY, until } from '../../src/harness/env.js';

let s: SingleDaemon;
beforeAll(async () => { s = await startSingle('mcp'); });
afterAll(async () => { await s?.close(); });

const TOOLS = ['dkg_ack_message', 'dkg_create_note_or_plan', 'dkg_dispatch_handoff', 'dkg_get_status', 'dkg_list_agents', 'dkg_read_inbox', 'dkg_send_agent_message'];

describe('mcp: protocol', () => {
  row('mcp.protocol', 'initialize, ping, notifications, tool list and protocol errors', {}, async (r) => {
    const init = await s.daemon.mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    const ping = await s.daemon.mcp('ping');
    const note = await s.daemon.api('POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
    const tools = await s.daemon.mcp('tools/list');
    const unknown = await s.daemon.mcp('foo/bar');
    const badTool = await s.daemon.mcp('tools/call', { name: 'no_such_tool', arguments: {} });
    const batch = await s.daemon.api('POST', '/mcp', [{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    const broken = await s.daemon.api('POST', '/mcp', '{x', { connection: 'close' });
    await r.expect('behaves', () => {
      expect(init.result.serverInfo.name).toBe('dkg-mini-mcp');
      expect(ping.result).toEqual({});
      expect(note.status).toBe(204);
      expect(tools.result.tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(TOOLS));
      expect([unknown.error.code, badTool.error.code]).toEqual([-32601, -32602]);
      expect(batch.data.error.code).toBe(-32600);
      expect(broken.status).toBe(400);
    });
  });

  row('mcp.tools.local', 'each tool works locally and reports its own errors', {}, async (r) => {
    const list = await s.daemon.mcpTool('dkg_list_agents', {});
    const status = await s.daemon.mcpTool('dkg_get_status', {});
    const sent = await s.daemon.mcpTool('dkg_send_agent_message', { fromAgent: '@owner/opencode', toAgent: '@owner', message: 'hello from the agent' });
    const inbox = await s.daemon.mcpTool('dkg_read_inbox', { agent: '@owner' });
    const ack = await s.daemon.mcpTool('dkg_ack_message', { itemId: sent.payload.itemId, actor: '@owner', status: 'done' });
    const handoff = await s.daemon.mcpTool('dkg_dispatch_handoff', { fromAgent: '@owner', title: 't', goal: 'write a summary', targetAgent: '@owner/opencode' });
    const plan = await s.daemon.mcpTool('dkg_create_note_or_plan', { mode: 'plan', title: 'mcp plan', steps: ['a', 'b'] });
    const missing = await s.daemon.mcpTool('dkg_send_agent_message', { toAgent: '@owner' });
    const blocked = await s.daemon.mcpTool('dkg_dispatch_handoff', { title: 'x', goal: 'run rm -rf / now', targetAgent: '@owner/opencode' });
    const ghost = await s.daemon.mcpTool('dkg_ack_message', { itemId: 'nope', actor: '@owner', status: 'done' });
    await r.expect('behaves', () => {
      expect([list, status, sent, inbox, ack, handoff, plan].map((x) => x.isError)).toEqual(Array(7).fill(false));
      expect(sent.payload.fromHandle).toBe('@owner/opencode');
      expect(JSON.stringify(inbox.payload)).toContain(sent.payload.itemId);
      expect(handoff.payload.status).toBe('awaiting_approval');
      expect(plan.payload.checklistCount).toBe(2);
      expect([missing, blocked, ghost].map((x) => x.isError)).toEqual([true, true, true]);
    });
  });

  row('mcp.resources', 'the three resources can be read and an unknown one errors', {}, async (r) => {
    const list = await s.daemon.mcp('resources/list');
    const read: any[] = [];
    for (const uri of ['dkgmini://status', 'dkgmini://agents', 'dkgmini://items']) read.push(await s.daemon.mcp('resources/read', { uri }));
    const none = await s.daemon.mcp('resources/read', { uri: 'dkgmini://nope' });
    await r.expect('behaves', () => {
      expect(list.result.resources).toHaveLength(3);
      expect(read.every((x) => x.result.contents[0].text)).toBe(true);
      expect(none.error.code).toBe(-32602);
    });
  });

  row('mcp.unknown-sender-refused', 'a send from an unknown agent is refused, not sent as the owner', {}, async (r) => {
    const result = await s.daemon.mcpTool('dkg_send_agent_message', { fromAgent: '@ghost/x', toAgent: '@owner', message: 'who am I' });
    await r.expect('an error', () => expect(result.isError).toBe(true));
  });
});

/** Sends JSON-RPC lines to the stdio bridge and returns the lines it prints. */
async function bridge(env: Record<string, string>, requests: unknown[]): Promise<any[]> {
  const child = spawn(process.execPath, [MCP_STDIO_ENTRY], { env: { PATH: process.env.PATH, HOME: s.daemon.home, ...env }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  const lines = () => out.split('\n').filter(Boolean);
  await until(() => lines().length, (n) => n >= requests.length, 6_000);
  child.kill('SIGKILL');
  return lines().map((line) => JSON.parse(line));
}

const requests = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
];
const shape = (out: any[], key: 'result' | 'error') => out.map((x) => [x.jsonrpc, x.id, Boolean(x[key])]).sort((p, q) => Number(p[1]) - Number(q[1]));
const answered = [['2.0', 1, true], ['2.0', 2, true]];

describe('mcp: stdio bridge', () => {
  row('mcp.stdio.works', 'with the token, the bridge answers each request', {}, async (r) => {
    const out = await bridge({ DKG_MINI_DAEMON_URL: s.daemon.base, DKG_MINI_BEARER_TOKEN: s.daemon.token }, requests);
    await r.expect('two results with matching ids', () => expect(shape(out, 'result')).toEqual(answered));
  });
  row('mcp.stdio.daemon-down', 'with the daemon unreachable, the bridge answers with JSON-RPC errors', {}, async (r) => {
    const out = await bridge({ DKG_MINI_DAEMON_URL: 'http://[::1]:1' }, requests);
    await r.expect('JSON-RPC errors', () => expect(shape(out, 'error')).toEqual(answered));
  });
  row('mcp.stdio.unauthorized-is-jsonrpc', 'with a wrong token, the bridge still answers with JSON-RPC errors', {}, async (r) => {
    const out = await bridge({ DKG_MINI_DAEMON_URL: s.daemon.base, DKG_MINI_BEARER_TOKEN: 'wrong-token' }, requests);
    expect(out.length, 'set-up: the bridge printed something').toBeGreaterThan(0);
    await r.expect('JSON-RPC errors with ids', () => expect(shape(out, 'error')).toEqual(answered));
  });
});
