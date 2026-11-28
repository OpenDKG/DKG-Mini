// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Standalone fake OpenCode for live runs against a real daemon process:
 *   node dist/__tests__/helpers/fake-opencode-server.js <port> <scenario.json> <log.jsonl>
 * The scenario file holds a FakeScenario; POST /__scenario replaces it at runtime.
 * Every request, executed command, permission reply and abort is appended to the log.
 */
import fs from 'node:fs';
import http from 'node:http';
import { FakeOpenCode, type FakeScenario } from './fake-opencode.js';

const port = Number(process.argv[2] ?? 44821);
const scenarioPath = process.argv[3];
const logPath = process.argv[4] ?? 'fake-opencode.log.jsonl';

const fake = new FakeOpenCode(
  scenarioPath ? (JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) as FakeScenario) : undefined,
);
const log = (o: unknown) => fs.appendFileSync(logPath, `${JSON.stringify({ t: new Date().toISOString(), ...(o as object) })}\n`);

const push = <T>(arr: T[], kind: string) => {
  const orig = arr.push.bind(arr);
  arr.push = (...items: T[]) => {
    for (const item of items) log({ kind, ...(item as object) });
    return orig(...items);
  };
};
push(fake.requests, 'request');
push(fake.executed, 'EXECUTED');
push(fake.replies, 'permission_reply');
const origAborts = fake.aborts.push.bind(fake.aborts);
fake.aborts.push = (...ids: string[]) => {
  for (const id of ids) log({ kind: 'abort', sessionId: id });
  return origAborts(...ids);
};

await fake.listen(port);
// Control endpoint on port+1 to swap scenarios between runs.
http
  .createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/__scenario') {
        fake.scenario = JSON.parse(b) as FakeScenario;
        log({ kind: 'scenario', scenario: fake.scenario });
        res.end('ok');
        return;
      }
      res.writeHead(404);
      res.end();
    });
  })
  .listen(port + 1, '127.0.0.1');
log({ kind: 'listening', url: fake.url });
console.log(`fake opencode on ${fake.url}, control on ${port + 1}`);
