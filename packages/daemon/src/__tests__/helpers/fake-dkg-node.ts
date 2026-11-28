// SPDX-License-Identifier: GPL-3.0-or-later
//
// Contract-faithful fake of the OriginTrail DKG V10 node HTTP API, for tests. Request validation,
// status codes, error codes and response bodies are copied from `@origintrail-official/dkg@10.1.3`
// (routes `knowledge-assets.js`, `query.js`, `status.js`, `context-graph.js`, `publisher.js`)
// and from recorded responses of a live 10.1.3 testnet node (2026-11-28). Unlike the old mocks it
// rejects anything the real node rejects: no `quads` => empty draft, no `sparql` => 400, unknown
// context graph => 400 CONTEXT_GRAPH_NOT_FOUND, `/api/health` => 404, no token => 401.
//
// Several fake nodes can join one `FakeDkgNetwork`; SWM shares in a context graph are gossiped to
// every member node, like the real curated-graph gossip after invite and approval.
import crypto from 'node:crypto';
import http from 'node:http';

export interface FakeQuad {
  subject: string;
  predicate: string;
  object: string;
  graph: string;
}

interface FakeAsset {
  name: string;
  contextGraphId: string;
  quads: FakeQuad[];
  sealed: boolean;
  swmShared: boolean;
  author: string;
}

interface SwmRecord {
  assetName: string;
  quads: FakeQuad[];
  receivedAt: number;
}

interface FakeContextGraph {
  id: string;
  curatorPeerId: string;
  members: Set<string>;
  joinRequests: Array<{ agentAddress: string; peerId: string; status: 'pending' | 'approved' }>;
}

export interface FakeRequestLogEntry {
  method: string;
  path: string;
  authorization?: string;
  body?: unknown;
}

export interface FakeNodeFaults {
  /** Every request fails like an unreachable host. */
  down?: boolean;
  /** Every request hangs until the caller aborts. */
  hang?: boolean;
  /** Next N SWM shares seal but do not share (real transient seen right after a join). */
  swmShareFailures?: number;
  /** Asset names matching this pattern are rejected with 400 (a permanently bad entry). */
  rejectAssetNames?: RegExp;
  /** VM publisher state; the real node reports `publisher_disabled` without funds/config. */
  publisherEnabled?: boolean;
  /** SWM entries older than this are no longer returned by queries (node TTL). */
  swmTtlMs?: number;
}

const NOT_FOUND = { error: 'Not found' };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const IRI_RE = /^<?[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"{}|\\^`]*>?$/;
const BLANK_RE = /^_:[A-Za-z0-9_-]+$/;
const LITERAL_RE = /^"(?:[^"\\]|\\.)*"(?:@[A-Za-z0-9-]+|\^\^<[^>]+>)?$/s;

function validateQuads(quads: unknown): string | undefined {
  if (!Array.isArray(quads)) return '"quads" must be an array';
  for (const [i, raw] of quads.entries()) {
    const q = raw as Partial<FakeQuad>;
    if (typeof q?.subject !== 'string' || !(IRI_RE.test(q.subject) || BLANK_RE.test(q.subject))) {
      return `quads[${i}].subject must be an absolute IRI or blank node`;
    }
    if (typeof q.predicate !== 'string' || !IRI_RE.test(q.predicate)) {
      return `quads[${i}].predicate must be an absolute IRI`;
    }
    if (
      typeof q.object !== 'string' ||
      !(LITERAL_RE.test(q.object) || BLANK_RE.test(q.object) || IRI_RE.test(q.object))
    ) {
      return `quads[${i}].object must be a quoted literal term, absolute IRI or blank node`;
    }
    if (q.graph !== undefined && typeof q.graph !== 'string') return `quads[${i}].graph must be a string`;
  }
  return undefined;
}

export class FakeDkgNetwork {
  public readonly nodes: FakeDkgNode[] = [];
  /** Gossip delay between nodes; 0 = synchronous. */
  public gossipDelayMs = 0;

  public createNode(options: { token?: string; url?: string } = {}): FakeDkgNode {
    const node = new FakeDkgNode(this, options);
    this.nodes.push(node);
    return node;
  }

  public byPeerId(peerId: string): FakeDkgNode | undefined {
    return this.nodes.find((n) => n.peerId === peerId);
  }

  public gossip(from: FakeDkgNode, cgId: string, record: SwmRecord): void {
    const curator = this.nodes.find((n) => n.contextGraphs.get(cgId)?.curatorPeerId === n.peerId);
    const members = curator?.contextGraphs.get(cgId)?.members ?? new Set([from.peerId]);
    for (const node of this.nodes) {
      if (node === from || !members.has(node.peerId) || !node.contextGraphs.has(cgId)) continue;
      const deliver = () => node.receiveSwm(cgId, { ...record, receivedAt: Date.now() });
      if (this.gossipDelayMs > 0) setTimeout(deliver, this.gossipDelayMs);
      else deliver();
    }
  }
}

export class FakeDkgNode {
  public readonly peerId: string;
  public readonly agentAddress: string;
  public readonly token: string;
  public url: string;
  public faults: FakeNodeFaults = { publisherEnabled: false };
  public readonly requests: FakeRequestLogEntry[] = [];
  public readonly contextGraphs = new Map<string, FakeContextGraph>();
  public readonly assets = new Map<string, FakeAsset>();
  public readonly swm = new Map<string, SwmRecord[]>();
  public readonly jobs = new Map<string, { jobId: string; status: string; kaUal: string; name: string }>();
  private readonly network: FakeDkgNetwork;
  private server: http.Server | undefined;

  constructor(network: FakeDkgNetwork, options: { token?: string; url?: string }) {
    this.network = network;
    // 12D3KooW + 44 base58 chars, the shape of a libp2p Ed25519 peer id.
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const rnd = crypto.randomBytes(44);
    this.peerId = `12D3KooW${Array.from(rnd, (b) => alphabet[b % alphabet.length]).join('')}`;
    this.agentAddress = `0x${crypto.randomBytes(20).toString('hex')}`;
    this.token = options.token ?? `fake-node-token-${crypto.randomBytes(8).toString('hex')}`;
    this.url = options.url ?? `http://127.0.0.1:${44400 + network.nodes.length}`;
  }

  /** In-process `fetch` bound to this node (URL host is ignored, path is routed). */
  public readonly fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const authorization = headers.get('authorization') ?? undefined;
    let body: unknown;
    if (typeof init?.body === 'string' && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    this.requests.push({ method, path: url.pathname + url.search, authorization, body });
    if (this.faults.down) throw new TypeError('fetch failed');
    if (this.faults.hang) {
      await new Promise<void>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => {
          const err = new Error('This operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal?.aborted) abort();
        signal?.addEventListener('abort', abort);
      });
    }
    return this.route(method, url, authorization, body);
  };

  /** Serves this fake over real HTTP on 127.0.0.1 (for daemon-level tests). */
  public async listen(port = 0): Promise<string> {
    this.server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const response = await this.fetch(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        ...(bodyText ? { body: bodyText } : {}),
      }).catch(() => json(503, { error: 'fake node down' }));
      res.statusCode = response.status;
      res.setHeader('Content-Type', 'application/json');
      res.end(await response.text());
    });
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', () => resolve()));
    const addr = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${addr.port}`;
    return this.url;
  }

  public get httpServer(): http.Server | undefined {
    return this.server;
  }

  public async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }

  public receiveSwm(cgId: string, record: SwmRecord): void {
    const list = this.swm.get(cgId) ?? [];
    list.push(record);
    this.swm.set(cgId, list);
  }

  /** Test hook: move a publisher job to a new state (`finalized`, `failed`, ...). */
  public setJobStatus(jobId: string, status: string): void {
    const job = this.jobs.get(jobId);
    if (job) job.status = status;
  }

  private assetKey(cg: string, name: string): string {
    return `${cg}\u0000${name}`;
  }

  private route(method: string, url: URL, authorization: string | undefined, body: unknown): Response {
    const path = url.pathname;
    if (method === 'GET' && path === '/api/status') {
      return json(200, {
        name: 'fake-node',
        version: '10.1.3',
        peerId: this.peerId,
        nodeRole: 'edge',
        networkConfig: 'testnet',
        networkName: 'DKG V10 Base Testnet',
      });
    }
    const token = authorization?.replace(/^Bearer\s+/i, '');
    if (token !== this.token) return json(401, { error: 'Unauthorized' });
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

    if (method === 'GET' && path === '/api/info') {
      return json(200, {
        status: 'running',
        version: '10.1.3',
        name: 'fake-node',
        peerId: this.peerId,
        nodeRole: 'edge',
        network: 'DKG V10 Base Testnet',
        contextGraphs: this.contextGraphs.size,
        auth: true,
      });
    }
    if (method === 'GET' && path === '/api/context-graph/exists') {
      const id = url.searchParams.get('id') ?? '';
      return json(200, { id, exists: this.contextGraphs.has(id) });
    }
    if (method === 'POST' && path === '/api/context-graph/create') {
      const id = (b.id ?? b.contextGraphId) as string | undefined;
      if (!id || !b.name) return json(400, { error: 'Missing "id" or "name"' });
      if (this.contextGraphs.has(id)) return json(409, { error: `Context graph "${id}" already exists` });
      this.contextGraphs.set(id, { id, curatorPeerId: this.peerId, members: new Set([this.peerId]), joinRequests: [] });
      return json(200, { created: id, uri: `did:dkg:context-graph:${id}` });
    }
    const cgRoute = /^\/api\/context-graph\/([^/]+)\/(sign-join|request-join|join-requests|approve-join)$/.exec(path);
    if (cgRoute) {
      const cgId = decodeURIComponent(cgRoute[1]);
      const verb = cgRoute[2];
      if (method === 'POST' && verb === 'sign-join') {
        return json(200, {
          ok: true,
          contextGraphId: cgId,
          delegation: {
            agentAddress: this.agentAddress,
            scope: `sync:deployment=base:84532:${cgId}`,
            delegateePeerId: this.peerId,
            signature: `0x${crypto.randomBytes(65).toString('hex')}`,
          },
        });
      }
      if (method === 'POST' && verb === 'request-join') {
        const curator = this.network.byPeerId(String(b.curatorPeerId ?? ''));
        const cg = curator?.contextGraphs.get(cgId);
        if (!curator || !cg) return json(503, { error: 'Curator not reachable' });
        const delegation = b.delegation as { agentAddress?: string } | undefined;
        if (!delegation?.agentAddress) return json(400, { error: 'Missing "delegation"' });
        cg.joinRequests.push({ agentAddress: delegation.agentAddress, peerId: this.peerId, status: 'pending' });
        return json(200, { ok: true, status: 'pending', delivered: 1 });
      }
      const cg = this.contextGraphs.get(cgId);
      if (!cg) return json(404, { error: `Context graph "${cgId}" does not exist` });
      if (method === 'GET' && verb === 'join-requests') {
        return json(200, {
          contextGraphId: cgId,
          requests: cg.joinRequests
            .filter((r) => r.status === 'pending')
            .map((r) => ({ agentAddress: r.agentAddress, signature: '0x00', timestamp: Date.now(), status: r.status })),
        });
      }
      if (method === 'POST' && verb === 'approve-join') {
        const req = cg.joinRequests.find((r) => r.agentAddress === b.agentAddress);
        if (!req) return json(404, { error: 'No pending join request for that agent' });
        req.status = 'approved';
        cg.members.add(req.peerId);
        const joiner = this.network.byPeerId(req.peerId);
        if (joiner && !joiner.contextGraphs.has(cgId)) {
          joiner.contextGraphs.set(cgId, { id: cgId, curatorPeerId: this.peerId, members: cg.members, joinRequests: [] });
          for (const record of this.swm.get(cgId) ?? []) joiner.receiveSwm(cgId, { ...record });
        }
        return json(200, { ok: true, status: 'approved', agentAddress: req.agentAddress });
      }
    }

    if (method === 'POST' && path === '/api/agent/publish-profile') return json(200, { ok: true, ual: null });
    if (method === 'POST' && path === '/api/knowledge-assets') return this.createAsset(b);
    const kaRoute = /^\/api\/knowledge-assets\/([^/]+)\/(wm\/discard|wm\/quads|vm\/publish-async)$/.exec(path);
    if (kaRoute) {
      const name = decodeURIComponent(kaRoute[1]);
      const cgId = String(b.contextGraphId ?? url.searchParams.get('contextGraphId') ?? '');
      const asset = this.assets.get(this.assetKey(cgId, name));
      if (method === 'POST' && kaRoute[2] === 'wm/discard') {
        if (!asset) return json(404, { error: `Knowledge Asset "${name}" not found` });
        this.assets.delete(this.assetKey(cgId, name));
        return json(200, { discarded: true });
      }
      if (method === 'GET' && kaRoute[2] === 'wm/quads') {
        const quads = asset?.quads ?? [];
        return json(200, { quads, count: quads.length });
      }
      if (method === 'POST' && kaRoute[2] === 'vm/publish-async') {
        if (!this.faults.publisherEnabled) {
          return json(503, {
            code: 'async_publisher_unavailable',
            error: 'The asynchronous publisher cannot accept jobs on this node.',
            reason: 'publisher_disabled',
            retryable: false,
            operatorActionRequired: true,
          });
        }
        if (!asset || !asset.sealed || !asset.swmShared) {
          return json(409, { code: 'VM_PUBLISH_PRECONDITION', error: 'Assertion must be finalized and present in SWM' });
        }
        const jobId = crypto.randomUUID();
        const kaUal = `did:dkg:base:84532/${this.agentAddress}/${this.assets.size}`;
        this.jobs.set(jobId, { jobId, status: 'accepted', kaUal, name });
        return json(202, { jobId, status: 'accepted', contextGraphId: cgId, name, kaUal, assertionVersion: '1' });
      }
    }
    if (method === 'GET' && path === '/api/publisher/job') {
      const id = url.searchParams.get('id');
      if (!id) return json(400, { error: 'Missing job id' });
      const job = this.jobs.get(id);
      if (!job) return json(404, { error: `Publisher job not found: ${id}` });
      return json(200, { job: { jobId: job.jobId, status: job.status, kaUal: job.kaUal }, retryState: {} });
    }
    if (method === 'POST' && path === '/api/query') return this.query(b);
    return json(404, NOT_FOUND);
  }

  private createAsset(b: Record<string, unknown>): Response {
    const { name, contextGraphId, quads, finalize, alsoShareSwm } = b;
    if (b.promote !== undefined) {
      return json(400, { error: '"promote" is retired; use "alsoShareSwm" for the WM to SWM lifecycle transition' });
    }
    if (!name) return json(400, { error: 'Missing "name"' });
    if (typeof name !== 'string') return json(400, { error: '"name" must be a string' });
    if (typeof contextGraphId !== 'string' || !this.contextGraphs.has(contextGraphId)) {
      return json(400, {
        code: 'CONTEXT_GRAPH_NOT_FOUND',
        error: `Unknown contextGraphId "${String(contextGraphId)}". Write operations must target an existing context graph.`,
      });
    }
    if (alsoShareSwm !== undefined && typeof alsoShareSwm !== 'boolean') {
      return json(400, { error: '"alsoShareSwm" must be a boolean when supplied' });
    }
    const hasQuads = Array.isArray(quads) && quads.length > 0;
    if (hasQuads) {
      const invalid = validateQuads(quads);
      if (invalid) return json(400, { error: invalid });
    }
    const shouldFinalize = hasQuads && finalize !== false;
    if (!shouldFinalize && alsoShareSwm === true) {
      return json(400, {
        error: '"alsoShareSwm"/"alsoPublishVm" require a finalized assertion (non-empty "quads" and "finalize" !== false)',
      });
    }
    if (this.faults.rejectAssetNames?.test(name)) {
      return json(400, { error: `Invalid "name": rejected by test fault` });
    }
    const key = this.assetKey(contextGraphId, name);
    const existing = this.assets.get(key);
    if (existing?.sealed) {
      return json(409, {
        code: 'KA_ASSERTION_ALREADY_FINALIZED',
        error: `Knowledge Asset "${name}" is already finalized. Resume sharing or publishing the existing assertion; to change its content, reopen it with wm/pull-from or discard an unpublished draft before recreating it.`,
        retryAction: 'resume_existing_knowledge_asset',
        retryKnowledgeAssetName: name,
      });
    }
    const asset: FakeAsset = existing ?? {
      name,
      contextGraphId,
      quads: [],
      sealed: false,
      swmShared: false,
      author: this.agentAddress,
    };
    // Like the real store: IRIs come back bare (`<…>` stripped), graph "" for the default graph.
    const bare = (t: string) => (/^<[^>]*>$/.test(t) ? t.slice(1, -1) : t);
    if (hasQuads) {
      asset.quads.push(
        ...(quads as FakeQuad[]).map((q) => ({
          subject: bare(q.subject),
          predicate: bare(q.predicate),
          object: bare(q.object),
          graph: q.graph ?? '',
        })),
      );
    }
    asset.sealed = shouldFinalize;
    this.assets.set(key, asset);
    const base = {
      name,
      assertionUri: `did:dkg:context-graph:${contextGraphId}/_working_memory/${this.agentAddress}/${this.assets.size - 1}`,
      alreadyExists: Boolean(existing),
    };
    if (!hasQuads) return json(201, { ...base, status: 'draft-open' });
    if (alsoShareSwm === true) {
      if ((this.faults.swmShareFailures ?? 0) > 0) {
        this.faults.swmShareFailures! -= 1;
        return json(201, { ...base, created: true, status: 'wm-sealed', written: (quads as unknown[]).length });
      }
      asset.swmShared = true;
      const record = { assetName: name, quads: asset.quads.map((q) => ({ ...q })), receivedAt: Date.now() };
      this.receiveSwm(contextGraphId, record);
      this.network.gossip(this, contextGraphId, record);
      return json(201, {
        ...base,
        status: 'swm-shared',
        written: (quads as unknown[]).length,
        swmShared: true,
        promotedCount: 1,
        sealed: true,
        publishReady: true,
        kaUal: `did:dkg:base:84532/${this.agentAddress}/${this.assets.size}`,
      });
    }
    return json(201, { ...base, status: shouldFinalize ? 'wm-sealed' : 'draft-open', written: (quads as unknown[]).length });
  }

  /**
   * Supports the SPARQL shape DKG Mini sends; any other query fails loudly so a client change
   * cannot silently pass against the fake.
   */
  private query(b: Record<string, unknown>): Response {
    const sparql = b.sparql;
    if (!sparql) return json(400, { error: 'Missing "sparql"' });
    if (typeof sparql !== 'string') return json(400, { error: '"sparql" must be a string' });
    const cgId = String(b.contextGraphId ?? '');
    if (!this.contextGraphs.has(cgId)) {
      return json(400, { code: 'CONTEXT_GRAPH_NOT_FOUND', error: `Unknown contextGraphId "${cgId}"` });
    }
    const m =
      /^SELECT \?s \?env \?ts WHERE \{ \?s <([^>]+)> \?env \. \?s <([^>]+)> \?ts \. FILTER\(STR\(\?ts\) >= "([^"]*)"\) \} ORDER BY \?ts \?s LIMIT (\d+) OFFSET (\d+)$/.exec(
        sparql,
      );
    if (!m || b.view !== 'shared-working-memory') {
      return json(400, { error: `fake DKG node: unsupported query shape: ${sparql.slice(0, 120)}` });
    }
    const [, envPred, tsPred, since, limit, offset] = m;
    const ttl = this.faults.swmTtlMs;
    const now = Date.now();
    const rows: Array<{ s: string; env: string; ts: string }> = [];
    for (const record of this.swm.get(cgId) ?? []) {
      if (ttl !== undefined && now - record.receivedAt > ttl) continue;
      const bySubject = new Map<string, { env?: string; ts?: string }>();
      for (const q of record.quads) {
        const row = bySubject.get(q.subject) ?? {};
        if (q.predicate === envPred) row.env = q.object;
        if (q.predicate === tsPred) row.ts = q.object;
        bySubject.set(q.subject, row);
      }
      for (const [s, row] of bySubject) {
        if (!row.env || !row.ts) continue;
        const tsValue = /^"((?:[^"\\]|\\.)*)"/.exec(row.ts)?.[1] ?? '';
        if (tsValue >= since) rows.push({ s, env: row.env, ts: row.ts });
      }
    }
    rows.sort((a, b2) => (a.ts === b2.ts ? (a.s < b2.s ? -1 : 1) : a.ts < b2.ts ? -1 : 1));
    const page = rows.slice(Number(offset), Number(offset) + Number(limit));
    return json(200, { result: { type: 'bindings', bindings: page }, semantics: 'per-asset' });
  }
}
