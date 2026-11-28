// SPDX-License-Identifier: GPL-3.0-or-later
//
// Live contract test against REAL OriginTrail DKG V10 nodes (`@origintrail-official/dkg` 10.1.x).
// Skipped unless the nodes are given:
//   DKG_LIVE_A_URL, DKG_LIVE_A_TOKEN          one node (WM/SWM round trip, anchor honesty)
//   DKG_LIVE_B_URL, DKG_LIVE_B_TOKEN          second node (team join + SWM both directions,
//                                              catch-up, TTL expiry)
// Run: pnpm --filter @dkg-mini/daemon test:live   (see docs/PROTOCOL.md §5, "Live node tests")
// Nothing is published on chain; the graphs are local (`register:false`).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SwmWirePacketV2Schema,
  decryptSwmPacketV2,
  deriveTeamKeyScrypt,
} from '@dkg-mini/shared/crypto';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import {
  DkgBridge,
  DkgRequestError,
  SWM_PREDICATES,
  buildWorkspaceItemQuads,
  parseRdfLiteral,
  sameQuadSet,
} from '../dkg/client.js';
import { TEST_TEAM_PASSPHRASE } from './helpers/dkg-test-utils.js';

const A = { url: process.env.DKG_LIVE_A_URL, token: process.env.DKG_LIVE_A_TOKEN };
const B = { url: process.env.DKG_LIVE_B_URL, token: process.env.DKG_LIVE_B_TOKEN };
const hasA = Boolean(A.url && A.token);
const hasB = hasA && Boolean(B.url && B.token);
const RUN = crypto.randomBytes(4).toString('hex');
const evidence: Record<string, unknown> = { run: RUN, startedAt: new Date().toISOString() };

const dirs: string[] = [];
const stores: DaemonStore[] = [];
afterAll(() => {
  while (stores.length) stores.pop()!.close();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  const out = process.env.DKG_LIVE_EVIDENCE;
  if (out) fs.writeFileSync(out, `${JSON.stringify({ ...evidence, finishedAt: new Date().toISOString() }, null, 2)}\n`);
});

function daemonFor(node: { url?: string; token?: string }, contextGraphId: string, passphrase: string | null = TEST_TEAM_PASSPHRASE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-live-'));
  dirs.push(dir);
  const store = new DaemonStore(dir);
  stores.push(store);
  const config = loadConfig({
    DKG_MINI_DATA_DIR: dir,
    ...(passphrase ? { TEAM_SWM_PASSPHRASE: passphrase } : {}),
    DKG_API_URL: node.url!,
    DKG_AUTH_TOKEN: node.token!,
    DKG_CONTEXT_GRAPH_ID: contextGraphId,
  });
  const bridge = new DkgBridge({ store, config, broadcast: () => {}, nodeHomeDir: null });
  return { store, config, bridge };
}

async function until<T>(fn: () => Promise<T | undefined>, timeoutMs: number, everyMs = 3_000): Promise<{ value: T; ms: number }> {
  const t0 = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== undefined) return { value, ms: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

async function nodeApi(node: { url?: string; token?: string }, method: string, route: string, body?: unknown) {
  const res = await fetch(`${node.url}${route}`, {
    method,
    headers: { Authorization: `Bearer ${node.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function pollUntilOk(bridge: DkgBridge): Promise<void> {
  try {
    await bridge.pollSwm();
  } catch (err) {
    // A brand-new curated graph can momentarily return 503 while authority metadata settles.
    if (err instanceof DkgRequestError && err.kind === 'transient') return;
    throw err;
  }
}

describe.skipIf(!hasA)('live DKG node: single node', () => {
  it('writes WM quads that read back identical, shares SWM, and never invents a UAL', async () => {
    const { store, bridge } = daemonFor(A, `dkgmini-live-${RUN}-a`);
    const first = await bridge.syncNow();
    expect(first.status.connected).toBe(true);
    expect(first.status.contextGraphReady).toBe(true);
    expect(first.status.healthState).toBe('running');

    const item = store.createItem({
      mode: 'note',
      title: `Live WM ${RUN} "quoted"`,
      body: 'line1\nline2 ünï 🙂',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    expect(await bridge.publishToWm(item)).toBe(true);
    const back = await bridge.readWmQuads(item.id);
    expect(sameQuadSet(back, buildWorkspaceItemQuads(item))).toBe(true);
    const edited = store.updateItem(item.id, { body: 'edited live body' })!;
    expect(await bridge.publishToWm(edited)).toBe(true);
    expect(sameQuadSet(await bridge.readWmQuads(item.id), buildWorkspaceItemQuads(edited))).toBe(true);

    expect(await bridge.publishToSwm(edited)).toBe(true);
    expect(store.getItemById(item.id)?.swmSynced).toBe(true);
    evidence.singleNode = { wmQuads: back.length, swmShared: true, status: first.status.summary };

    let anchorOutcome: string;
    try {
      const { anchor } = await bridge.anchorToVm(item.id);
      anchorOutcome = `pending job ${anchor.jobId}`;
      expect(anchor.state).toBe('pending');
    } catch (err) {
      anchorOutcome = (err as Error).message;
    }
    expect(store.getItemById(item.id)?.dkgUal).toBeUndefined();
    expect(store.getItemById(item.id)?.visibility).toBe('team_swm');
    evidence.anchor = anchorOutcome;
  }, 120_000);
});

describe.skipIf(!hasB)('live DKG nodes: two nodes over SWM gossip', () => {
  const cg = `dkgmini-live-${RUN}-team`;
  const a = hasB ? daemonFor(A, cg) : undefined!;
  const b = hasB ? daemonFor(B, `dkgmini-live-${RUN}-joiner`) : undefined!;

  it('joins B to A by invite and delivers a team item in both directions, encrypted on the wire', async () => {
    await a.bridge.syncNow();
    const invite = await a.bridge.createTeamInvite();
    await b.bridge.checkStatus({ force: true });
    await b.bridge.joinTeam(invite.inviteCode);
    const requests = await until(async () => {
      const list = (await a.bridge.listJoinRequests()) as Array<{ agentAddress: string }>;
      return list.length > 0 ? list : undefined;
    }, 60_000);
    for (const r of requests.value) await a.bridge.approveJoinRequest(r.agentAddress);
    const joined = await until(async () => {
      const s = await b.bridge.syncNow();
      return s.status.teamRole === 'member' && s.status.contextGraphReady ? s.status : undefined;
    }, 120_000);
    evidence.join = { approveToMemberMs: joined.ms, contextGraphId: joined.value.contextGraphId };

    const marker = `A-to-B ${RUN} plaintext marker`;
    const fromA = a.store.createItem({
      mode: 'message',
      title: marker,
      body: 'hello from node A',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    // Right after a join the node may seal without sharing; the queue retries with backoff.
    const sentA = await until(async () => {
      if (await a.bridge.publishToSwm(fromA)) return true;
      await a.bridge.flushSyncQueue();
      return a.store.getItemById(fromA.id)?.swmSynced ? true : undefined;
    }, 120_000, 5_000);
    const gotB = await until(async () => {
      await pollUntilOk(b.bridge);
      return b.store.getItemById(fromA.id);
    }, 120_000);
    expect(gotB.value.title).toBe(marker);

    // On the wire (B's node SWM view) the envelope is ciphertext only.
    const raw = await until(async () => {
      const res = await nodeApi(B, 'POST', '/api/query', {
        contextGraphId: cg,
        view: 'shared-working-memory',
        sparql: `SELECT ?env WHERE { ?s <${SWM_PREDICATES.envelope}> ?env }`,
      });
      if (res.status === 503) return undefined;
      expect(res.status).toBe(200);
      return res;
    }, 60_000);
    const envelopes = ((raw.value.body.result as { bindings: Array<{ env: string }> }).bindings ?? []).map(
      (x) => Buffer.from(parseRdfLiteral(x.env) ?? '', 'base64url').toString('utf8'),
    );
    expect(envelopes.length).toBeGreaterThan(0);
    expect(envelopes.some((e) => e.includes(marker))).toBe(false);
    expect(envelopes.some((e) => e.includes('"senderHandle"') || e.includes('"subGraph"'))).toBe(false);
    const decrypted = envelopes.map((e) => {
      const parsed = SwmWirePacketV2Schema.parse(JSON.parse(e));
      expect(parsed.v).toBe(2);
      expect(parsed.sigAlg).toBe('ed25519');
      expect(parsed.kdfSalt).toBeDefined();
      const key = deriveTeamKeyScrypt(TEST_TEAM_PASSPHRASE, Buffer.from(parsed.kdfSalt!, 'base64url'));
      return decryptSwmPacketV2(parsed, key);
    });
    expect(decrypted.some((d) => d.kind === 'item' && d.item.title === marker)).toBe(true);

    const fromB = b.store.createItem({
      mode: 'message',
      title: `B-to-A ${RUN}`,
      body: 'hello from node B',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    const sentB = await until(async () => {
      if (await b.bridge.publishToSwm(fromB)) return true;
      await b.bridge.flushSyncQueue();
      return b.store.getItemById(fromB.id)?.swmSynced ? true : undefined;
    }, 180_000, 5_000);
    const gotA = await until(async () => {
      await pollUntilOk(a.bridge);
      return a.store.getItemById(fromB.id);
    }, 120_000);
    expect(gotA.value.body).toBe('hello from node B');
    evidence.delivery = {
      aSendMs: sentA.ms,
      aToBArrivalMs: gotB.ms,
      bSendMs: sentB.ms,
      bToAArrivalMs: gotA.ms,
      envelopesSeenOnB: envelopes.length,
      plaintextMarkerInEnvelope: false,
    };
  }, 600_000);

  it('catches up a long backlog after the receiver was away', async () => {
    const before = b.store.listItems({ limit: 1000 }).length;
    const ids: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const it = a.store.createItem({
        mode: 'note',
        title: `Backlog ${RUN} #${i}`,
        body: `entry ${i}`,
        recipient: { kind: 'team', handle: '@team' },
        visibility: 'team_swm',
      });
      ids.push(it.id);
      await a.bridge.publishToSwm(it);
    }
    await until(async () => ((await a.bridge.flushSyncQueue()) >= 0 && a.store.countSyncQueue() === 0 ? true : undefined), 180_000, 5_000);
    const got = await until(async () => {
      await pollUntilOk(b.bridge);
      const have = ids.filter((id) => b.store.getItemById(id)).length;
      return have === ids.length ? have : undefined;
    }, 240_000, 5_000);
    expect(got.value).toBe(60);
    evidence.catchUp = { sent: 60, received: got.value, ms: got.ms, itemsBefore: before };
  }, 600_000);

  it('keeps received items after the node expires them from SWM (TTL)', async () => {
    const ttl = await nodeApi(B, 'GET', '/api/settings/shared-memory-ttl');
    const originalDays = Number(ttl.body.ttlDays ?? 30);
    // The node expires SWM in a sweep every 15 minutes; switching the TTL off and on runs the
    // sweep immediately (dkg-agent setSharedMemoryTtlMs), here with a 30 s TTL.
    expect((await nodeApi(B, 'PUT', '/api/settings/shared-memory-ttl', { ttlDays: 0 })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 31_000));
    const set = await nodeApi(B, 'PUT', '/api/settings/shared-memory-ttl', { ttlDays: 30 / 86_400 });
    expect(set.status).toBe(200);
    try {
      const swept = await until(async () => {
        const raw = await nodeApi(B, 'POST', '/api/query', {
          contextGraphId: cg,
          view: 'shared-working-memory',
          sparql: `SELECT (COUNT(?s) AS ?n) WHERE { ?s <${SWM_PREDICATES.envelope}> ?env }`,
        });
        const binding = (raw.body.result as { bindings: Array<{ n: string }> }).bindings[0];
        const count = Number(parseRdfLiteral(binding?.n ?? '"0"') ?? 0);
        return count === 0 ? count : undefined;
      }, 90_000);
      const n = swept.value;
      const kept = b.store.listItems({ limit: 1000 }).filter((i) => i.title.includes(RUN)).length;
      evidence.ttl = { swmEnvelopesVisibleAfterExpiry: n, itemsKeptLocally: kept };
      expect(n).toBe(0);
      expect(kept).toBeGreaterThanOrEqual(61);
    } finally {
      await nodeApi(B, 'PUT', '/api/settings/shared-memory-ttl', { ttlDays: originalDays });
    }
  }, 180_000);
});

describe.skipIf(!hasB)('live DKG nodes: zero-setup random 256-bit key team join', () => {
  const cg = `dkgmini-live-${RUN}-zerosetup`;
  const a = hasB ? daemonFor(A, cg, null) : undefined!;
  const b = hasB ? daemonFor(B, `dkgmini-live-${RUN}-zerosetup-joiner`, null) : undefined!;

  it('delivers v2 packets across zero-setup nodes using the random invite key with no passphrase configured', async () => {
    await a.bridge.syncNow();
    expect(a.bridge.getActiveSendKey().kdfSalt).toBeUndefined();
    const invite = await a.bridge.createTeamInvite();
    expect(invite.inviteCode.startsWith('dkgmini-team:v2:')).toBe(true);

    await b.bridge.checkStatus({ force: true });
    await b.bridge.joinTeam(invite.inviteCode);
    expect(b.bridge.getKeyRingSummary().keys.some((k) => k.kid === a.bridge.getActiveSendKey().kid)).toBe(true);

    const requests = await until(async () => {
      const list = (await a.bridge.listJoinRequests()) as Array<{ agentAddress: string }>;
      return list.length > 0 ? list : undefined;
    }, 60_000);
    for (const r of requests.value) await a.bridge.approveJoinRequest(r.agentAddress);
    await until(async () => {
      const s = await b.bridge.syncNow();
      return s.status.teamRole === 'member' && s.status.contextGraphReady ? s.status : undefined;
    }, 120_000);

    const marker = `ZeroSetup ${RUN} secret`;
    const item = a.store.createItem({
      mode: 'note',
      title: marker,
      body: 'Zero-setup invite key exchange',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    await until(async () => {
      if (await a.bridge.publishToSwm(item)) return true;
      await a.bridge.flushSyncQueue();
      return a.store.getItemById(item.id)?.swmSynced ? true : undefined;
    }, 120_000, 5_000);
    const gotB = await until(async () => {
      await pollUntilOk(b.bridge);
      return b.store.getItemById(item.id);
    }, 120_000);
    expect(gotB.value.title).toBe(marker);
    evidence.zeroSetup = { kid: a.bridge.getActiveSendKey().kid, delivered: true };
  }, 600_000);
});
