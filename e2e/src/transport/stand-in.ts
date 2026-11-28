// SPDX-License-Identifier: GPL-3.0-or-later
//
//   >>>  STAND-IN RELAY. THIS IS NOT A DKG NODE.  <<<
//
// A pass on this relay proves daemon-side logic only. It never proves that a real OriginTrail DKG
// node accepts the daemon's requests, stores anything, or gossips it to anyone.
//
// It speaks two request shapes:
//   * "legacy": what the daemon at 9cade45 sends ({content} writes, {subGraphs} queries). A real
//     node does NOT behave like this (#80, #81); the rows `transport.contract.*` track that.
//   * "v10": the parts of @origintrail-official/dkg 10.1.3 recorded from a real node (quads,
//     alsoShareSwm, context graphs, sub-graphs, SPARQL through the same Oxigraph engine the node
//     uses). tests/transport/conformance.test.ts holds the recorded answers and compares the
//     stand-in, and the real node when one is given, against them.
import http from 'node:http';
import oxigraph from 'oxigraph';
import { listenOnFreePort } from '../harness/ports.js';
import type { RelayFaults, Transport, WireEntry } from './types.js';

const VIEWS = ['working-memory', 'shared-working-memory', 'verifiable-memory'] as const;
type View = (typeof VIEWS)[number];

interface ContextGraph {
  subGraphs: Set<string>;
  assets: Map<string, { shared: boolean }>;
  stores: Record<View, InstanceType<typeof oxigraph.Store>>;
  legacy: unknown[];
}

const newGraph = (): ContextGraph => ({
  subGraphs: new Set(),
  assets: new Map(),
  stores: {
    'working-memory': new oxigraph.Store(),
    'shared-working-memory': new oxigraph.Store(),
    'verifiable-memory': new oxigraph.Store(),
  },
  legacy: [],
});

const isTerm = (value: string): boolean =>
  /^"(?:[^"\\]|\\.)*"(?:@[a-zA-Z-]+|\^\^<[^<>\s]+>)?$/s.test(value) || value.startsWith('_:') || /^[a-zA-Z][\w+.-]*:\S+$/.test(value);

function formatTerm(term: any): string {
  return term.termType === 'Literal' ? term.toString() : term.termType === 'BlankNode' ? `_:${term.value}` : term.value;
}

export class StandInNode {
  readonly graphs = new Map<string, ContextGraph>();
  private assetSeq = 0;

  private graph(id: string): ContextGraph {
    let g = this.graphs.get(id);
    if (!g) {
      g = newGraph();
      this.graphs.set(id, g);
    }
    return g;
  }

  private readonly created = new Set<string>();

  handle(method: string, route: string, body: any, faults: RelayFaults): { status: number; body: unknown } {
    const bad = (status: number, error: string, code?: string) => ({ status, body: { error, ...(code ? { code } : {}) } });
    if (method === 'GET' && route === '/api/info') {
      return { status: 200, body: { status: 'running', version: 'stand-in', peerId: 'STAND-IN-NOT-A-DKG-NODE' } };
    }
    if (method === 'POST' && route === '/api/context-graph/create') {
      const id = String(body?.id ?? '');
      if (!id) return bad(400, 'Missing "id"');
      if (this.created.has(id)) return bad(409, `Context graph "${id}" already exists`);
      this.created.add(id);
      this.graph(id);
      return { status: 200, body: { created: id, uri: `did:dkg:context-graph:${id}` } };
    }
    if (method === 'POST' && route === '/api/sub-graph/create') {
      this.graph(String(body?.contextGraphId)).subGraphs.add(String(body?.subGraphName));
      return { status: 200, body: { created: body?.subGraphName, contextGraphId: body?.contextGraphId } };
    }
    if (method === 'POST' && route === '/api/knowledge-assets') {
      if (!Array.isArray(body?.quads) && body?.content !== undefined) {
        // legacy shape (9cade45)
        if (body.visibility === 'swm') this.graph(String(body.contextGraphId)).legacy.push(body.content);
        return { status: 201, body: { ok: true, standInProfile: 'legacy' } };
      }
      return this.writeQuads(body, bad);
    }
    if (method === 'POST' && /^\/api\/knowledge-assets\/[^/]+\/vm\/publish-async$/.test(route)) {
      return { status: 202, body: { jobId: `standin-job-${++this.assetSeq}`, status: 'accepted', kaUal: 'did:dkg:stand-in:not-on-chain' } };
    }
    if (method === 'POST' && route === '/api/query') return this.query(body, faults, bad);
    return bad(404, `Not found: ${method} ${route}`);
  }

  private writeQuads(body: any, bad: (s: number, e: string, c?: string) => { status: number; body: unknown }) {
    const cg = String(body?.contextGraphId ?? '');
    if (!this.created.has(cg)) {
      return bad(400, `Unknown contextGraphId "${cg}". Write operations must target an existing context graph.`, 'CONTEXT_GRAPH_NOT_FOUND');
    }
    const g = this.graph(cg);
    const sub: string | undefined = body.subGraphName;
    if (sub && !g.subGraphs.has(sub)) {
      return bad(400, `Sub-graph "${sub}" has not been registered in context graph "${cg}".`, 'SUB_GRAPH_NOT_FOUND');
    }
    const quads: any[] = Array.isArray(body.quads) ? body.quads : [];
    if (!quads.length) return { status: 201, body: { name: body.name, alreadyExists: false, status: 'draft-open' } };
    const bad_ = quads.findIndex((q) => !isTerm(String(q.object ?? '')));
    if (bad_ >= 0) return bad(400, `Invalid "quads[${bad_}].object": RDF object must be a quoted literal term, absolute IRI or blank node`);
    if (g.assets.get(body.name)) {
      return bad(409, `Assertion "${body.name}" is not an active Working Memory draft; reopen it before mutating it`, 'KA_WM_LIFECYCLE_REQUIRED');
    }
    const n = ++this.assetSeq;
    const lines = (layer: string) =>
      quads
        .map((q) => {
          const object = String(q.object);
          const o = object.startsWith('"') || object.startsWith('_:') ? object : `<${object}>`;
          return `<${q.subject}> <${q.predicate}> ${o} <did:dkg:context-graph:${cg}${sub ? `/${sub}` : ''}/${layer}/stand-in/${n}> .`;
        })
        .join('\n');
    try {
      g.stores['working-memory'].load(lines('_working_memory'), { format: 'application/n-quads' });
      if (body.alsoShareSwm) g.stores['shared-working-memory'].load(lines('_shared_memory'), { format: 'application/n-quads' });
    } catch (err) {
      return bad(400, `Invalid quads: ${(err as Error).message}`);
    }
    g.assets.set(body.name, { shared: Boolean(body.alsoShareSwm) });
    return {
      status: 201,
      body: { name: body.name, alreadyExists: false, status: body.alsoShareSwm ? 'swm-shared' : 'wm-sealed', written: quads.length },
    };
  }

  private query(body: any, faults: RelayFaults, bad: (s: number, e: string, c?: string) => { status: number; body: unknown }) {
    if (typeof body?.sparql !== 'string') {
      if (!Array.isArray(body?.subGraphs)) return bad(400, 'Missing "sparql"');
      let results = [...this.graph(String(body.contextGraphId)).legacy]; // legacy shape (9cade45)
      if (faults.order === 'desc') results.reverse();
      if (faults.duplicate) results = results.flatMap((r) => [r, r]);
      return { status: 200, body: { results } };
    }
    if (body.view !== undefined && !VIEWS.includes(body.view)) {
      return bad(400, `Invalid view "${body.view}". Supported: ${VIEWS.join(', ')}`);
    }
    if (!/^\s*(?:(?:PREFIX|BASE)\s+[^\n>]*>\s*)*(SELECT|CONSTRUCT|ASK|DESCRIBE)\b/i.test(body.sparql)) {
      return bad(400, 'SPARQL rejected: Query must start with SELECT, CONSTRUCT, ASK, or DESCRIBE.');
    }
    const g = this.graphs.get(String(body.contextGraphId));
    const view = body.view as View | undefined;
    let rows: Record<string, string>[] = [];
    if (g && view) {
      let result: any;
      try {
        result = g.stores[view].query(body.sparql, { use_default_graph_as_union: true });
      } catch (err) {
        return bad(400, `SPARQL rejected: ${(err as Error).message}`);
      }
      if (typeof result === 'boolean') {
        return { status: 200, body: { result: { type: 'boolean', value: result, bindings: [{ result: String(result) }] } } };
      }
      rows = (result as Map<string, unknown>[]).map((m) =>
        Object.fromEntries([...(m as Map<string, any>).entries()].map(([k, v]) => [k, formatTerm(v)])),
      );
    }
    if (faults.order === 'desc') rows.reverse();
    if (faults.duplicate) rows = rows.flatMap((r) => [r, r]);
    return { status: 200, body: { result: { type: 'bindings', bindings: rows } } };
  }
}

export async function startStandIn(contextGraphId: string): Promise<Transport> {
  const node = new StandInNode();
  const faults: RelayFaults = { duplicate: false, order: 'asc', down: false };
  const wire: WireEntry[] = [];
  node.handle('POST', '/api/context-graph/create', { id: contextGraphId }, faults);
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (faults.down) {
      req.socket.destroy();
      return;
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: any = raw;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      // keep raw
    }
    const reply = node.handle(req.method ?? 'GET', new URL(req.url ?? '/', 'http://x').pathname, body, faults);
    wire.push({ at: Date.now(), method: req.method ?? 'GET', path: req.url ?? '/', status: reply.status, body });
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  // [::1] keeps the daemon's localhost-only port rediscovery away from real services on this host.
  const port = await listenOnFreePort(server, '::1');
  const url = `http://[::1]:${port}`;
  return {
    mode: 'relay',
    label: 'STAND-IN RELAY (not a DKG node)',
    contextGraphId,
    endpoint: () => ({ url }),
    wire,
    faults,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
