// SPDX-License-Identifier: GPL-3.0-or-later
// Single-daemon fixtures for the contract tests. API behaviour does not depend on the transport,
// so these always use the stand-in or a closed port.
import { startFakeOpenCode, type FakeOpenCode } from '../fakes/opencode.js';
import { Daemon } from './daemon.js';
import { until } from './env.js';

export interface SingleDaemon {
  daemon: Daemon;
  ai: FakeOpenCode;
  close(): Promise<void>;
}

export async function startSingle(name: string, env: Record<string, string> = {}): Promise<SingleDaemon> {
  const ai = await startFakeOpenCode(`E2E-AGENT-RESULT ${name}`);
  const daemon = await Daemon.start({ name, env: { OPENCODE_URL: ai.url, ...env } });
  return { daemon, ai, close: async () => { await daemon.dispose(); await ai.close(); } };
}

export const b64 = (text: string) => Buffer.from(text).toString('base64');

export async function createItem(daemon: Daemon, body: Record<string, unknown>): Promise<any> {
  return (await daemon.ok('POST', '/api/items', body)).item;
}

/** A handoff to the daemon's own default agent, which runs after approval. */
export async function localHandoff(daemon: Daemon, title: string, instructions = 'write a short summary'): Promise<any> {
  const { agents } = await daemon.ok('GET', '/api/identity/self');
  return createItem(daemon, { mode: 'handoff', title, body: instructions, recipient: { kind: 'agent', handle: agents[0].handle, actorId: agents[0].actorId } });
}

export async function finishedRun(daemon: Daemon, itemId: string, timeoutMs = 20_000): Promise<any> {
  return until(
    async () => (await daemon.ok('GET', `/api/handoffs?itemId=${itemId}`)).runs[0],
    (run) => run && !['running', 'queued', 'awaiting_approval'].includes(run.status),
    timeoutMs,
  );
}
