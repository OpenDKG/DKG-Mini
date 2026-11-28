// SPDX-License-Identifier: GPL-3.0-or-later
// FAKE AI AGENT. Implements the OpenCode 1.x "serve" HTTP API that the daemon's OpenCode driver
// (packages/daemon/src/ai/opencode-driver.ts) calls, so a handoff can be executed
// deterministically and its result traced. If the runner moves to another OpenCode API, update
// this fake in the same pull request.
//
// Routes implemented (all with an optional ?directory=… query that is safely ignored):
//   POST /session                              -> 200 { id }
//   POST /session/:id/prompt_async             -> 204 (records the submitted task)
//   POST /session/:id/message                  -> 200 { parts } (legacy prompt path)
//   GET  /session/:id/message                  -> 200 [ completed assistant message ]
//   GET  /session/status                       -> 200 { [id]: { type: 'idle' } }
//   GET  /permission                           -> 200 []
//   POST /permission/:requestID/reply          -> 200 {}
//   POST /session/:id/abort                    -> 200 {}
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
  // Sessions created by POST /session. A session becomes "ready" (its assistant reply is complete)
  // once its task is submitted via prompt_async (or the legacy /message POST).
  const sessions = new Map<string, { ready: boolean }>();
  let sessionCounter = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const noContent = (status: number) => {
      res.writeHead(status);
      res.end();
    };

    // Parse the pathname so `?directory=…` query params never break routing.
    const { pathname } = new URL(req.url ?? '/', 'http://x');

    // OpenCode 1.x: create a session. The driver sends { title, permission } but the fake only
    // needs to hand back a unique id. We omit `directory` so the driver does not compare working
    // directories (it treats a missing directory as "use the requested one").
    if (req.method === 'POST' && pathname === '/session') {
      sessionCounter += 1;
      const id = `ses_${sessionCounter}`;
      sessions.set(id, { ready: false });
      return reply(200, { id });
    }

    const messagePath = pathname.match(/^\/session\/([^/]+)\/message$/);

    // OpenCode 1.x: submit the task asynchronously. This is the one and only submission.
    const promptAsyncPath = pathname.match(/^\/session\/([^/]+)\/prompt_async$/);
    if (req.method === 'POST' && promptAsyncPath) {
      const id = decodeURIComponent(promptAsyncPath[1]!);
      prompts.push(raw);
      const session = sessions.get(id) ?? { ready: false };
      session.ready = true;
      sessions.set(id, session);
      // The driver treats any 2xx as "accepted"; 204 matches real OpenCode.
      return noContent(204);
    }

    // Legacy POST prompt endpoint (kept so older callers/tests keep working).
    if (req.method === 'POST' && messagePath) {
      const id = decodeURIComponent(messagePath[1]!);
      prompts.push(raw);
      const session = sessions.get(id) ?? { ready: false };
      session.ready = true;
      sessions.set(id, session);
      return reply(200, { parts: [{ type: 'text', text: marker }] });
    }

    // Read back the session's messages. Once the task is submitted the last (assistant) message is
    // complete, so the driver reports the run as finished with the marker text.
    if (req.method === 'GET' && messagePath) {
      const id = decodeURIComponent(messagePath[1]!);
      const session = sessions.get(id);
      if (!session?.ready) return reply(200, []);
      return reply(200, [
        {
          info: { role: 'assistant', time: { created: Date.now(), completed: Date.now() } },
          parts: [{ type: 'text', text: marker }],
        },
      ]);
    }

    // OpenCode 1.x: session statuses. Everything the fake knows about is idle (the run is done).
    if (req.method === 'GET' && pathname === '/session/status') {
      const statuses: Record<string, { type: string }> = {};
      for (const id of sessions.keys()) statuses[id] = { type: 'idle' };
      return reply(200, statuses);
    }

    // OpenCode 1.x: permission requests. The fake never asks for approval.
    if (req.method === 'GET' && pathname === '/permission') {
      return reply(200, []);
    }

    // OpenCode 1.x: answer a permission request (best effort).
    if (req.method === 'POST' && /^\/permission\/[^/]+\/reply$/.test(pathname)) {
      return reply(200, {});
    }

    // OpenCode 1.x: abort a session.
    if (req.method === 'POST' && /^\/session\/[^/]+\/abort$/.test(pathname)) {
      return reply(200, {});
    }

    return reply(404, { error: `fake opencode: no route ${req.method} ${pathname}` });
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
