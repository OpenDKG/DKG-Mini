// SPDX-License-Identifier: GPL-3.0-or-later
// Does the daemon talk to a DKG node in a way a real node accepts? On the stand-in these rows check
// the request shape; on a real node they also check that data is really stored.
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { Cluster, ref, uid } from '../../src/harness/cluster.js';
import { Daemon } from '../../src/harness/daemon.js';
import { MODE, sleep, until } from '../../src/harness/env.js';
import { nodeCall } from '../../src/transport/dkg.js';

let cluster: Cluster;
let itemId = '';
let triplesBefore = 0;

async function sharedTriples(): Promise<number> {
  const res = await nodeCall(0, 'POST', '/api/query', { contextGraphId: cluster.transport.contextGraphId, view: 'shared-working-memory', sparql: 'SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }' });
  if (res.status !== 200) throw new Error(`node count query failed: ${res.status}`);
  return Number(/"(\d+)"/.exec(res.data.result.bindings[0].n)?.[1] ?? 0);
}

beforeAll(async () => {
  cluster = await Cluster.start(2);
  if (MODE === 'dkg') triplesBefore = await sharedTriples();
  itemId = (await cluster.send('alice', { title: uid('contract'), recipient: ref(cluster.get('bob').human) })).id;
  await cluster.settle();
});
afterAll(async () => {
  await cluster?.close();
});

// V10 request shape: POST /api/knowledge-assets bodies are `{ name, contextGraphId, quads, alsoShareSwm }`.
// A "shared" write is one that asks to mirror its quads into shared working memory (alsoShareSwm === true);
// the old `visibility: 'swm'` field no longer exists.
//
// The wire records `req.url`, which may carry a query string (`…/wm/quads?contextGraphId=…`, or a poll
// that appends paging parameters). Compare pathnames only so a route never falls out of the contract
// checks because of its query string.
const wirePath = (raw: string): string => raw.split('?')[0];

const assetWrites = () => cluster.transport.wire.filter((w) => wirePath(w.path) === '/api/knowledge-assets' && w.body && typeof w.body === 'object' && 'alsoShareSwm' in w.body);
const shares = () => assetWrites().filter((w) => w.body.alsoShareSwm === true);
// Polls are POST /api/query calls whose body carries a `sparql` string.
const queries = () => cluster.transport.wire.filter((w) => wirePath(w.path) === '/api/query' && w.body && typeof w.body === 'object' && 'sparql' in w.body);

describe('transport: request contract', () => {
  row('transport.contract.writes-carry-quads', 'shared writes carry RDF quads and ask the node to share them', {}, async (r) => {
    expect(shares().length, 'set-up: a shared write was captured').toBeGreaterThan(0);
    await r.expect('every one has quads and alsoShareSwm', () =>
      expect(shares().filter((w) => !Array.isArray(w.body.quads) || w.body.quads.length === 0 || w.body.alsoShareSwm !== true)).toHaveLength(0));
    await r.expect('every one names its asset and context graph', () =>
      expect(shares().filter((w) => typeof w.body.name !== 'string' || typeof w.body.contextGraphId !== 'string')).toHaveLength(0));
    // The node accepts a quad set only as `{ subject, predicate, object, graph }` N-Triples strings;
    // a non-string term would make the node reject the write (and the delivery rows never sync).
    await r.expect('every quad is a plain N-Triples string term', () =>
      expect(
        shares()
          .flatMap((w) => w.body.quads as Array<Record<string, unknown>>)
          .filter((q) => typeof q?.subject !== 'string' || typeof q?.predicate !== 'string' || typeof q?.object !== 'string'),
      ).toHaveLength(0));
    await r.expect('the node never failed a shared write outright', () =>
      expect(shares().filter((w) => w.status >= 500).map((w) => w.status)).toEqual([]));
  });

  row('transport.contract.poll-sends-sparql', 'polling sends SPARQL', {}, async (r) => {
    expect(queries().length, 'set-up: a poll was captured').toBeGreaterThan(0);
    await r.expect('every poll has a sparql string', () => expect(queries().filter((w) => typeof w.body?.sparql !== 'string')).toHaveLength(0));
    // `pollSwm` reads the team's shared working memory: the view and the graph must always be named,
    // otherwise the daemon would query the wrong memory and never see another machine's packets.
    await r.expect('every poll reads the team shared-working-memory view', () =>
      expect(queries().filter((w) => w.body.view !== 'shared-working-memory' || typeof w.body.contextGraphId !== 'string' || w.body.contextGraphId.length === 0)).toHaveLength(0));
    // A rejected poll aborts `pollSwm` (recorded as `lastPollError`), so no status packet ever lands.
    await r.expect('no poll is rejected', () => expect(queries().filter((w) => w.status >= 400).map((w) => w.status)).toEqual([]));
  });
});

describe('transport: real DKG node', () => {
  const real = { realNodeOnly: 'needs a real node', transport: false };

  row('transport.dkg.shared-data-is-stored', 'after a shared message the node holds triples in shared memory', real, async (r) => {
    await r.expect('the triple count grew', async () => expect(await until(sharedTriples, (n) => n > triplesBefore, 20_000, 1_000)).toBeGreaterThan(triplesBefore));
  });

  row('transport.dkg.poll-accepted', 'the node accepts every poll', real, async (r) => {
    expect(queries().length).toBeGreaterThan(0);
    await r.expect('no poll is rejected', () => expect(queries().filter((w) => w.status >= 400).map((w) => w.status)).toEqual([]));
  });

  row('transport.dkg.synced-means-stored', 'an item is only marked synced when the node really holds shared data', real, async (r) => {
    const item = await cluster.item('alice', itemId);
    const stored = (await sharedTriples()) > triplesBefore;
    await r.expect('swmSynced implies stored', () => expect(Boolean(item.swmSynced) && !stored).toBe(false));
  });

  row('transport.dkg.fresh-context-graph', 'on a node without the team context graph, the daemon creates or joins it and its writes succeed', real, async (r) => {
    const endpoint = cluster.transport.endpoint(0);
    const graph = uid('fresh').replace(/\s+/g, '-');
    const daemon = await Daemon.start({ name: 'fresh-graph', env: { DKG_API_URL: endpoint.url, DKG_CONTEXT_GRAPH_ID: graph, ...(endpoint.token ? { DKG_AUTH_TOKEN: endpoint.token } : {}), TEAM_SWM_PASSPHRASE: cluster.passphrase } });
    try {
      const from = cluster.transport.wire.length;
      await daemon.ok('POST', '/api/items', { mode: 'message', title: uid('fresh graph'), visibility: 'team_swm', recipient: { kind: 'team', handle: '@team' } });
      await until(
        async () => {
          await daemon.api('POST', '/api/dkg/sync', {});
          const status = await daemon.ok('GET', '/api/dkg/status');
          const attempts = cluster.transport.wire
            .slice(from)
            .filter((w) => w.path === '/api/knowledge-assets' && JSON.stringify(w.body).includes(graph));
          return attempts.length > 0 && status.queuedSyncCount === 0;
        },
        (done) => done,
        25_000,
        1_000,
      );
      const writes = cluster.transport.wire.slice(from).filter((w) => w.path === '/api/knowledge-assets' && JSON.stringify(w.body).includes(graph));
      expect(writes.length, 'set-up: a write was attempted').toBeGreaterThan(0);
      await r.expect('the last write is accepted and nothing stays queued', async () => {
        expect(writes.at(-1)!.status).toBeLessThan(300);
        expect((await daemon.ok('GET', '/api/dkg/status')).queuedSyncCount).toBe(0);
      });
    } finally {
      await daemon.dispose();
    }
  });
});

describe('transport: supervisor', () => {
  row('transport.supervisor.states', 'health goes offline or degraded when the node disappears and back to running when it returns', { standInOnly: 'the test cannot stop a real node' }, async (r) => {
    const alice = cluster.get('alice').daemon;
    const state = async () => { await alice.api('POST', '/api/services/repair', { target: 'dkg' }); return (await alice.ok('GET', '/api/services/health')).health.dkg.state as string; };
    await r.expect('running with the node up', async () => expect(await until(state, (s) => s === 'running', 20_000, 500)).toBe('running'));
    cluster.transport.faults!.down = true;
    try {
      await r.expect('not running with the node down', async () => expect(['offline', 'degraded']).toContain(await state()));
      await cluster.send('alice', { title: uid('while down'), recipient: ref(cluster.get('bob').human) });
      await sleep(500);
      await r.expect('degraded with work queued', async () => expect(await state()).toBe('degraded'));
    } finally {
      cluster.transport.faults!.down = false;
    }
    await r.expect('running again', async () => expect(await until(state, (s) => s === 'running', 20_000, 500)).toBe('running'));
  });
});
