// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps the stand-in honest. The expected answers below were recorded from a real
// @origintrail-official/dkg 10.1.3 node. The stand-in must give them on every run, and when a real
// node is configured the same sequence runs against it too.
import crypto from 'node:crypto';
import { describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { nodeCall } from '../../src/transport/dkg.js';
import { StandInNode } from '../../src/transport/stand-in.js';

type Call = (method: string, route: string, body?: unknown) => Promise<{ status: number; data: any }>;
const XSD_INT = 'http://www.w3.org/2001/XMLSchema#integer';

const summary = (res: { status: number; data: any }) => {
  const d = res.data ?? {};
  const bindings = d.result?.bindings;
  return {
    status: res.status,
    ...(d.code ? { code: d.code } : {}),
    ...(typeof d.status === 'string' ? { state: d.status } : {}),
    ...(d.written !== undefined ? { written: d.written } : {}),
    ...(bindings ? { bindings: bindings.map((b: any) => Object.keys(b).sort().map((k) => `${k}=${b[k]}`).join(' ')).sort() } : {}),
  };
};

async function script(call: Call): Promise<Record<string, unknown>> {
  const cg = `dkgm-conf-${crypto.randomBytes(5).toString('hex')}`;
  const out: Record<string, unknown> = {};
  const step = async (name: string, route: string, body: unknown) => { out[name] = summary(await call('POST', route, body)); };
  const quad = (s: string, p: string, o: string) => ({ subject: s, predicate: p, object: o, graph: '' });
  const asset = (name: string, quads: unknown[], extra: object = {}) => ({ name, contextGraphId: cg, quads, ...extra });
  const select = (view: string | undefined, sparql: string) => ({ contextGraphId: cg, ...(view ? { view } : {}), sparql });
  await step('write-unknown-graph', '/api/knowledge-assets', asset('a0', [quad('urn:q:0', 'urn:q:p', '"x"')]));
  await step('create-graph', '/api/context-graph/create', { id: cg, name: cg, register: false });
  await step('create-graph-again', '/api/context-graph/create', { id: cg, name: cg, register: false });
  await step('write-wm-only', '/api/knowledge-assets', asset('wm-1', [quad('urn:q:wm', 'urn:q:p', '"wm-only"')]));
  await step('write-shared', '/api/knowledge-assets', asset('ref-1', [quad('urn:q:1', 'urn:q:p', '"hello \\"q\\" \\n line"'), quad('urn:q:1', 'urn:q:p2', 'urn:q:obj')], { alsoShareSwm: true }));
  await step('write-same-name', '/api/knowledge-assets', asset('ref-1', [quad('urn:q:1', 'urn:q:p3', '"changed"')], { alsoShareSwm: true }));
  await step('write-unregistered-subgraph', '/api/knowledge-assets', asset('sg-1', [quad('urn:q:sg', 'urn:q:sgp', '"s"')], { alsoShareSwm: true, subGraphName: 'chat' }));
  await step('create-subgraph', '/api/sub-graph/create', { contextGraphId: cg, subGraphName: 'chat' });
  await step('write-subgraph', '/api/knowledge-assets', asset('sg-2', [quad('urn:q:sg2', 'urn:q:sgp', '"in-subgraph"')], { alsoShareSwm: true, subGraphName: 'chat' }));
  await step('write-bad-object', '/api/knowledge-assets', asset('bad', [quad('urn:q:b', 'urn:q:p', 'not an iri nor literal')], { alsoShareSwm: true }));
  await step('query-without-sparql', '/api/query', { contextGraphId: cg });
  await step('query-shared', '/api/query', select('shared-working-memory', 'SELECT ?s ?p ?o WHERE { ?s ?p ?o }'));
  await step('query-shared-count', '/api/query', select('shared-working-memory', 'SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }'));
  await step('query-working', '/api/query', select('working-memory', 'SELECT ?s ?o WHERE { ?s <urn:q:p> ?o }'));
  await step('query-no-view', '/api/query', select(undefined, 'SELECT ?s WHERE { ?s ?p ?o }'));
  await step('query-bad-view', '/api/query', select('nope', 'SELECT * WHERE { ?s ?p ?o }'));
  await step('query-not-sparql', '/api/query', select('shared-working-memory', 'SELEC nope'));
  await step('query-unknown-graph', '/api/query', { contextGraphId: `${cg}-missing`, view: 'shared-working-memory', sparql: 'SELECT * WHERE { ?s ?p ?o }' });
  return out;
}

const hello = '"hello \\"q\\" \\n line"';
const RECORDED: Record<string, unknown> = {
  'write-unknown-graph': { status: 400, code: 'CONTEXT_GRAPH_NOT_FOUND' },
  'create-graph': { status: 201, state: 'created' },
  'create-graph-again': { status: 409 },
  'write-wm-only': { status: 201, state: 'wm-sealed', written: 1 },
  'write-shared': { status: 201, state: 'swm-shared', written: 2 },
  'write-same-name': { status: 409, code: 'KA_ASSERTION_ALREADY_FINALIZED' },
  'write-unregistered-subgraph': { status: 400, code: 'SUB_GRAPH_NOT_FOUND' },
  'create-subgraph': { status: 200 },
  'write-subgraph': { status: 201, state: 'swm-shared', written: 1 },
  'write-bad-object': { status: 400 },
  'query-without-sparql': { status: 400 },
  'query-shared': { status: 200, bindings: [`o=${hello} p=urn:q:p s=urn:q:1`, 'o=urn:q:obj p=urn:q:p2 s=urn:q:1', 'o="in-subgraph" p=urn:q:sgp s=urn:q:sg2'].sort() },
  'query-shared-count': { status: 200, bindings: [`n="3"^^<${XSD_INT}>`] },
  'query-working': { status: 200, bindings: expect.arrayContaining(['o="wm-only" s=urn:q:wm']) },
  'query-no-view': { status: 200, bindings: [] },
  'query-bad-view': { status: 400 },
  'query-not-sparql': { status: 400 },
  'query-unknown-graph': { status: 200, bindings: [] },
};

describe('transport: stand-in conformance with the real node', () => {
  row('transport.conformance.stand-in', 'the stand-in gives the answers recorded from a real node', {}, async (r) => {
    const node = new StandInNode();
    const got = await script(async (method, route, body) => {
      const reply = node.handle(method, route, body, { duplicate: false, order: 'asc', down: false });
      return { status: reply.status, data: reply.body };
    });
    await r.expect('same answers', () => expect(got).toEqual(RECORDED));
  });

  row('transport.conformance.real-node', 'the real node still gives the recorded answers', { realNodeOnly: 'compares against the live node', timeout: 240_000 }, async (r) => {
    const got = await script((method, route, body) => nodeCall(0, method, route, body));
    await r.expect('same answers', () => expect(got).toEqual(RECORDED));
  });
});
