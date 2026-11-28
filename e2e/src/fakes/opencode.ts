// SPDX-License-Identifier: GPL-3.0-or-later
// FAKE AI AGENT. Implements the two OpenCode "serve" calls the daemon makes, so a handoff can be
// executed deterministically and its result traced. If the runner moves to another OpenCode API
// (for example an async one for #10), update this fake in the same pull request.
import http from 'node:http';
import { listenOnFreePort } from '../harness/ports.js';

export interface FakeOpenCode {
  url: string;
  prompts: string[];
  /** How often a handoff run with this task id reached the agent (the text parser also calls it). */
  executions(taskId: string): number;
  marker: string;
  close(): Promise<void>;
}

export async function startFakeOpenCode(marker: string): Promise<FakeOpenCode> {
  const prompts: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && req.url === '/session') return reply(200, { id: `ses_${prompts.length + 1}` });
    if (req.method === 'POST' && /^\/session\/[^/]+\/message$/.test(req.url ?? '')) {
      prompts.push(raw);
      return reply(200, { parts: [{ type: 'text', text: marker }] });
    }
    return reply(404, { error: `fake opencode: no route ${req.method} ${req.url}` });
  });
  const port = await listenOnFreePort(server, '127.0.0.1');
  return {
    url: `http://127.0.0.1:${port}`,
    prompts,
    executions: (taskId) => prompts.filter((p) => p.includes(`Task ID: ${taskId}`)).length,
    marker,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
