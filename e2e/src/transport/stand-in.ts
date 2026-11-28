// SPDX-License-Identifier: GPL-3.0-or-later
//
//   >>>  STAND-IN RELAY. THIS IS NOT A DKG NODE.  <<<
//
// A pass on this relay proves daemon-side logic only. It never proves that a real OriginTrail DKG
// node accepts the daemon's requests, stores anything, or gossips it to anyone.
//
// It answers the full V10 `DkgBridge` route surface (packages/daemon/src/dkg/client.ts): identity
// (info/status), context-graph exists/create + the join flow, knowledge-asset writes into WM/SWM
// with the already-finalized + discard lifecycle, WM read-back, async VM publishing + publisher
// jobs, and SPARQL over the same Oxigraph engine the node uses. Literal bindings are returned in
// the N-Triples form `parseRdfLiteral` (packages/daemon/src/dkg/rdf.ts) expects, so the daemon's
// `pollSwm` decodes every envelope cleanly.
//
// Legacy request shapes (9cade45: {content} writes, {subGraphs} queries, /api/sub-graph/create)
// are still answered so the recorded conformance answers keep matching.
import http from 'node:http';
import oxigraph from 'oxigraph';
import { listenOnFreePort } from '../harness/ports.js';
import type { RelayFaults, Transport, WireEntry } from './types.js';

const VIEWS = ['working-memory', 'shared-working-memory', 'verifiable-memory'] as const;
type View = (typeof VIEWS)[number];

const STANDIN_PEER_ID = '12D3KooWStandInNodePeerId';
const STANDIN_VERSION = 'stand-in-10.1.3';

type Bad = (status: number, error: string, code?: string) => { status: number; body: unknown };

interface DkgQuadLike {
  subject: string;
  predicate: string;
  object: string;
  graph?: string;
}

interface ContextGraph {
  subGraphs: Set<string>;
  stores: Record<View, InstanceType<typeof oxigraph.Store>>;
  legacy: unknown[];
  /** Asset names written and not yet discarded (sealed / finalized). */
  sealed: Set<string>;
  /** Working-memory quads per asset name, returned by GET …/wm/quads. */
  wmQuads: Map<string, DkgQuadLike[]>;
}

interface PublisherJob {
  id: string;
  kaUal: string;
  status: 'finalized';
}

const newGraph = (): ContextGraph => ({
  subGraphs: new Set(),
  stores: {
    'working-memory': new oxigraph.Store(),
    'shared-working-memory': new oxigraph.Store(),
    'verifiable-memory': new oxigraph.Store(),
  },
  legacy: [],
  sealed: new Set(),
  wmQuads: new Map(),
});

const isTerm = (value: string): boolean =>
  /^"(?:[^"\\]|\\.)*"(?:@[a-zA-Z0-9-]+|\^\^<[^<>\s]+>)?$/s.test(value) ||
  value.startsWith('_:') ||
  /^[a-zA-Z][\w+.-]*:\S+$/.test(value);

/** N-Triples quoted literal; identical to `rdfLiteral` in packages/daemon/src/dkg/rdf.ts. */
function rdfLiteral(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/** Encodes an Oxigraph RDF/JS term the way `parseRdfLiteral` expects to read it back. */
function formatTerm(term: any): string {
  if (term == null) return '';
  if (term.termType === 'Literal') {
    let s = '';
    try {
      s = typeof term.toString === 'function' ? String(term.toString()) : '';
    } catch {
      s = '';
    }
    // `Literal.toString()` in oxigraph already yields an N-Triples literal (`"…"` / `"…"^^<…>`).
    // Fall back to an explicit encoding if a build ever returns a bare value.
    return s.startsWith('"') ? s : rdfLiteral(String(term.value ?? ''));
  }
  if (term.termType === 'BlankNode') return `_:${String(term.value ?? '')}`;
  return typeof term.value === 'string' ? term.value : String(term.value ?? '');
}

/** Oxigraph 0.5.x SELECT rows are Maps; other builds/scripts may yield plain objects. */
function bindingEntries(row: any): Array<[string, any]> {
  if (row == null) return [];
  if (typeof row.entries === 'function') return [...(row.entries() as Iterable<[string, any]>)];
  if (typeof row === 'object') return Object.entries(row as Record<string, any>);
  return [];
}

export class StandInNode {
  readonly graphs = new Map<string, ContextGraph>();
  private readonly created = new Set<string>();
  private readonly jobs = new Map<string, PublisherJob>();
  private assetSeq = 0;

  private graph(id: string): ContextGraph {
    let g = this.graphs.get(id);
    if (!g) {
      g = newGraph();
      this.graphs.set(id, g);
    }
    return g;
  }

  private nextSeq(): number {
    return ++this.assetSeq;
  }

  handle(method: string, route: string | URL, body: any, faults: RelayFaults): { status: number; body: unknown } {
    const url = typeof route === 'string' ? new URL(route, 'http://x') : route;
    const pathname = url.pathname;
    const bad: Bad = (status, error, code) => ({ status, body: { error, ...(code ? { code } : {}) } });

    // --- identity (authenticated `/api/info` + public `/api/status`) -----------
    if (method === 'GET' && (pathname === '/api/info' || pathname === '/api/status')) {
      return {
        status: 200,
        body: { peerId: STANDIN_PEER_ID, version: STANDIN_VERSION, status: 'running' },
      };
    }

    // --- context graph presence / creation -----------------------------------
    if (method === 'GET' && pathname === '/api/context-graph/exists') {
      const id = url.searchParams.get('id') ?? '';
      return { status: 200, body: { exists: this.created.has(id) } };
    }
    if (method === 'POST' && pathname === '/api/context-graph/create') {
      const id = String(body?.id ?? '');
      if (!id) return bad(400, 'Missing "id"');
      if (this.created.has(id)) {
        // The real node refuses a second create; the recorded answer captures only HTTP 409.
        return bad(409, 'Context graph already exists');
      }
      this.created.add(id);
      this.graph(id);
      return { status: 201, body: { id, status: 'created' } };
    }

    // --- join flow -----------------------------------------------------------
    const cgAction = /^\/api\/context-graph\/([^/]+)\/(sign-join|request-join|join-requests|approve-join)$/.exec(
      pathname,
    );
    if (cgAction) {
      const action = cgAction[2];
      if (method === 'POST' && action === 'sign-join') {
        return { status: 200, body: { delegation: 'standin-delegation' } };
      }
      if (method === 'POST' && action === 'request-join') {
        return { status: 200, body: { status: 'requested' } };
      }
      if (method === 'GET' && action === 'join-requests') {
        return { status: 200, body: { requests: [] } };
      }
      if (method === 'POST' && action === 'approve-join') {
        return { status: 200, body: { approved: true } };
      }
      return bad(404, `Not found: ${method} ${pathname}`);
    }

    // --- agent profile -------------------------------------------------------
    if (method === 'POST' && pathname === '/api/agent/publish-profile') {
      return { status: 200, body: { ok: true } };
    }

    // --- legacy sub-graph registration --------------------------------------
    if (method === 'POST' && pathname === '/api/sub-graph/create') {
      this.graph(String(body?.contextGraphId)).subGraphs.add(String(body?.subGraphName));
      return { status: 200, body: { created: body?.subGraphName, contextGraphId: body?.contextGraphId } };
    }

    // --- knowledge assets ----------------------------------------------------
    if (method === 'POST' && pathname === '/api/knowledge-assets') {
      return this.writeQuads(body, bad);
    }

    const kaAction = /^\/api\/knowledge-assets\/([^/]+)\/(wm\/discard|wm\/quads|vm\/publish-async)$/.exec(pathname);
    if (kaAction) {
      const name = decodeURIComponent(kaAction[1]);
      const action = kaAction[2];
      if (method === 'POST' && action === 'wm/discard') {
        const cg = String(body?.contextGraphId ?? '');
        const g = this.graphs.get(cg);
        if (g) {
          g.sealed.delete(name);
          g.wmQuads.delete(name);
        }
        return { status: 200, body: { discarded: true } };
      }
      if (method === 'GET' && action === 'wm/quads') {
        const cg = url.searchParams.get('contextGraphId') ?? String(body?.contextGraphId ?? '');
        const quads = this.graphs.get(cg)?.wmQuads.get(name) ?? [];
        return { status: 200, body: { quads } };
      }
      if (method === 'POST' && action === 'vm/publish-async') {
        const cg = String(body?.contextGraphId ?? '');
        const jobId = `standin-job-${this.nextSeq()}`;
        const kaUal = `did:dkg:stand-in:${cg}:${name}`;
        this.jobs.set(jobId, { id: jobId, kaUal, status: 'finalized' });
        return { status: 202, body: { jobId, kaUal } };
      }
      return bad(404, `Not found: ${method} ${pathname}`);
    }

    // --- publisher jobs ------------------------------------------------------
    if (method === 'GET' && pathname === '/api/publisher/job') {
      const id = url.searchParams.get('id') ?? '';
      const job = this.jobs.get(id);
      if (!job) return bad(404, `Unknown publisher job "${id}"`);
      return { status: 200, body: { job: { id: job.id, status: job.status, kaUal: job.kaUal } } };
    }

    // --- SPARQL query --------------------------------------------------------
    if (method === 'POST' && pathname === '/api/query') {
      return this.query(body, faults, bad);
    }

    return bad(404, `Not found: ${method} ${pathname}`);
  }

  private writeQuads(body: any, bad: Bad): { status: number; body: unknown } {
    const cg = String(body?.contextGraphId ?? '');
    if (!this.created.has(cg)) {
      return bad(
        400,
        `Unknown contextGraphId "${cg}". Write operations must target an existing context graph.`,
        'CONTEXT_GRAPH_NOT_FOUND',
      );
    }
    const g = this.graph(cg);

    // Legacy (9cade45) shape: raw `content` instead of quads.
    if (!Array.isArray(body?.quads) && body?.content !== undefined) {
      if (body.visibility === 'swm') g.legacy.push(body.content);
      return { status: 201, body: { ok: true, standInProfile: 'legacy' } };
    }

    const name = String(body?.name ?? '');
    const quads: any[] = Array.isArray(body?.quads) ? body.quads : [];
    const alsoShareSwm = Boolean(body?.alsoShareSwm);

    // A sealed WM mirror must be discarded (`wm/discard`) before it can be rewritten.
    if (g.sealed.has(name)) {
      return bad(409, 'Already finalized', 'KA_ASSERTION_ALREADY_FINALIZED');
    }

    const sub: string | undefined = body?.subGraphName;
    if (sub && !g.subGraphs.has(sub)) {
      return bad(
        400,
        `Sub-graph "${sub}" has not been registered in context graph "${cg}".`,
        'SUB_GRAPH_NOT_FOUND',
      );
    }

    const badIdx = quads.findIndex((q) => !isTerm(String(q?.object ?? '')));
    if (badIdx >= 0) {
      return bad(
        400,
        `Invalid "quads[${badIdx}].object": RDF object must be a quoted literal term, absolute IRI or blank node`,
      );
    }

    const lineId = this.nextSeq();
    const lines = (layer: string) =>
      quads
        .map((q) => {
          const subject = String(q.subject);
          const predicate = String(q.predicate);
          const object = String(q.object);
          const s = subject.startsWith('<') ? subject : `<${subject}>`;
          const p = predicate.startsWith('<') ? predicate : `<${predicate}>`;
          const o =
            object.startsWith('"') || object.startsWith('_:') || object.startsWith('<') ? object : `<${object}>`;
          const graph = `<did:dkg:context-graph:${cg}${sub ? `/${sub}` : ''}/${layer}/stand-in/${lineId}>`;
          return `${s} ${p} ${o} ${graph} .`;
        })
        .join('\n');

    if (quads.length > 0) {
      try {
        g.stores['working-memory'].load(lines('_working_memory'), { format: 'application/n-quads' });
        if (alsoShareSwm) {
          g.stores['shared-working-memory'].load(lines('_shared_memory'), { format: 'application/n-quads' });
        }
      } catch (err) {
        return bad(400, `Invalid quads: ${(err as Error).message}`);
      }
    }

    g.wmQuads.set(
      name,
      quads.map((q) => ({
        subject: String(q.subject),
        predicate: String(q.predicate),
        object: String(q.object),
        graph: String(q.graph ?? ''),
      })),
    );
    g.sealed.add(name);

    return {
      status: 201,
      body: {
        name,
        status: alsoShareSwm ? 'swm-shared' : 'wm-sealed',
        written: quads.length,
        ...(alsoShareSwm ? { swmShared: true } : {}),
      },
    };
  }

  private query(body: any, faults: RelayFaults, bad: Bad): { status: number; body: unknown } {
    if (typeof body?.sparql !== 'string') {
      // Legacy (9cade45) query shape: { contextGraphId, subGraphs }.
      if (!Array.isArray(body?.subGraphs)) return bad(400, 'Missing "sparql"');
      let results = [...this.graph(String(body.contextGraphId)).legacy];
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
    let rows: Array<Record<string, string>> = [];
    if (g && view) {
      let result: any;
      try {
        result = g.stores[view].query(body.sparql, { use_default_graph_as_union: true });
      } catch {
        try {
          result = g.stores[view].query(body.sparql);
        } catch (err) {
          return bad(400, `SPARQL rejected: ${(err as Error).message}`);
        }
      }
      if (typeof result === 'boolean') {
        return {
          status: 200,
          body: { result: { type: 'boolean', value: result, bindings: [{ result: String(result) }] } },
        };
      }
      const list: any[] = Array.isArray(result) ? result : Array.from(result as Iterable<any>);
      rows = list.map((m: any) => {
        const obj: Record<string, string> = {};
        for (const [k, v] of bindingEntries(m)) obj[k] = formatTerm(v);
        return obj;
      });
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
  node.handle('POST', new URL('/api/context-graph/create', 'http://x'), { id: contextGraphId }, faults);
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
    const requestUrl = new URL(req.url ?? '/', 'http://x');
    const reply = node.handle(req.method ?? 'GET', requestUrl, body, faults);
    wire.push({ at: Date.now(), method: req.method ?? 'GET', path: req.url ?? '/', status: reply.status, body });
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  // [::1] keeps the daemon's localhost-only port rediscovery away from real services on this host.
  const port = await listenOnFreePort(server, '::1');
  const endpointUrl = `http://[::1]:${port}`;
  return {
    mode: 'relay',
    label: 'STAND-IN RELAY (not a DKG node)',
    contextGraphId,
    endpoint: () => ({ url: endpointUrl }),
    wire,
    faults,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
