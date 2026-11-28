// SPDX-License-Identifier: GPL-3.0-or-later
//
// Stage 3 transport regressions (#80 #81 #84 #85 #86 #87 #88 #92 #93 #100 #129 #131), run against
// the contract-faithful fake node in helpers/fake-dkg-node.ts. Each `describe` names its issue.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeKeyId,
  deriveTeamKeyScrypt,
  encryptSwmPacketV2,
  generateSwmSalt,
  generateSwmSigningKeypair,
} from '@dkg-mini/shared/crypto';
import { loadConfig } from '../config.js';
import { DaemonStore, SYNC_QUEUE_MAX_PENDING } from '../db.js';
import {
  DkgBridge,
  buildWorkspaceItemQuads,
  sameQuadSet,
  isAllowedNodeUrl,
} from '../dkg/client.js';
import { syncRetryDelayMs } from '../dkg/errors.js';
import { ServiceHealthSupervisor } from '../health-supervisor.js';
import { BlackboxGuard } from '../security/blackbox.js';
import { createDaemonApp } from '../server.js';
import { FakeDkgNetwork, type FakeDkgNode } from './helpers/fake-dkg-node.js';
import { TEST_TEAM_PASSPHRASE, injectSwmPacket, joinTeam, nodeConfig } from './helpers/dkg-test-utils.js';

const dirs: string[] = [];
const stores: DaemonStore[] = [];
function tmp(prefix = 'dkg-mini-transport-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(node: FakeDkgNode, extra: Record<string, string> = {}) {
  const dir = tmp();
  const store = new DaemonStore(dir);
  stores.push(store);
  const config = nodeConfig(dir, node, extra);
  const events: Array<{ type: string }> = [];
  const bridge = new DkgBridge({
    store,
    config,
    broadcast: (e) => events.push(e),
    fetchFn: node.fetch,
    nodeHomeDir: null,
  });
  return { dir, store, config, bridge, events };
}

function teamItem(store: DaemonStore, title = 'Team note', body = 'body text') {
  return store.createItem({
    mode: 'note',
    title,
    body,
    recipient: { kind: 'team', handle: '@team' },
    visibility: 'team_swm',
  });
}

function creates(node: FakeDkgNode) {
  return node.requests.filter((r) => r.method === 'POST' && r.path === '/api/knowledge-assets');
}

describe('#80 WM and SWM writes send real quads and are confirmed by the node', () => {
  it('stores the item as quads in WM that read back identical, including after an edit', async () => {
    const node = new FakeDkgNetwork().createNode();
    const { store, bridge } = setup(node);
    const item = teamItem(store, 'Quote "this"\nand a newline', 'ünï 🙂 back\\slash');
    expect(await bridge.publishToWm(item)).toBe(true);
    expect(sameQuadSet(await bridge.readWmQuads(item.id), buildWorkspaceItemQuads(item))).toBe(true);

    const edited = store.updateItem(item.id, { body: 'edited body' })!;
    expect(await bridge.publishToWm(edited)).toBe(true);
    const back = await bridge.readWmQuads(item.id);
    expect(sameQuadSet(back, buildWorkspaceItemQuads(edited))).toBe(true);
  });

  it('marks an item synced only after the node reports swmShared, and retries a sealed-but-unshared packet', async () => {
    const node = new FakeDkgNetwork().createNode();
    const { store, bridge, config } = setup(node);
    await bridge.checkStatus();
    node.faults.swmShareFailures = 1; // real 10.1.3 transient right after a join
    const item = teamItem(store);
    expect(await bridge.publishToSwm(item)).toBe(false);
    expect(store.getItemById(item.id)?.swmSynced).toBe(false);
    expect(store.countSyncQueue()).toBe(1);

    expect(await bridge.flushSyncQueue()).toBe(1);
    expect(store.getItemById(item.id)?.swmSynced).toBe(true);
    expect(node.swm.get(config.dkgContextGraphId)).toHaveLength(1);
    // The retry used a fresh asset name (a sealed asset cannot be reshared under its old name).
    const names = creates(node).map((r) => (r.body as { name: string }).name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('#81 SWM polling uses SPARQL over the shared-working-memory view', () => {
  it('imports every packet from a teammate, paging past 100 results, and dedupes on re-poll', async () => {
    const network = new FakeDkgNetwork();
    const curatorNode = network.createNode();
    const memberNode = network.createNode();
    const curator = setup(curatorNode);
    const member = setup(memberNode);
    curator.store.updateSelfIdentity({ handle: '@curator', displayName: 'Curator' });
    member.store.updateSelfIdentity({ handle: '@member', displayName: 'Member' });
    await joinTeam(curator.bridge, member.bridge, curatorNode);

    for (let i = 0; i < 130; i += 1) {
      await curator.bridge.publishToSwm(teamItem(curator.store, `Standup ${i}`, `update ${i}`));
    }
    expect(await member.bridge.pollSwm()).toBe(130);
    expect(await member.bridge.pollSwm()).toBe(0);
    const queries = memberNode.requests.filter((r) => r.path === '/api/query');
    expect(queries.length).toBeGreaterThanOrEqual(2);
    for (const q of queries) {
      const body = q.body as { sparql?: string; view?: string };
      expect(body.view).toBe('shared-working-memory');
      expect(body.sparql).toMatch(/^SELECT \?s \?env \?ts WHERE/);
    }
  });

  it('reports a failing poll as degraded instead of connected and healthy', async () => {
    const node = new FakeDkgNetwork().createNode();
    const { bridge } = setup(node);
    await bridge.syncNow();
    node.contextGraphs.clear(); // node lost the graph: query answers 400 CONTEXT_GRAPH_NOT_FOUND
    await expect(bridge.pollSwm()).rejects.toThrow(/CONTEXT_GRAPH_NOT_FOUND/);
    const status = bridge.getCachedStatus();
    expect(status.healthState).toBe('degraded');
  });
});

describe('#84 the team context graph is created or joined without manual steps', () => {
  it('creates a unique, curated, off-chain graph on a fresh node during the first sync', async () => {
    const node = new FakeDkgNetwork().createNode();
    const dir = tmp();
    const store = new DaemonStore(dir);
    stores.push(store);
    // No DKG_CONTEXT_GRAPH_ID: the config default must not become a shared global name.
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      TEAM_SWM_PASSPHRASE: TEST_TEAM_PASSPHRASE,
      DKG_API_URL: node.url,
      DKG_AUTH_TOKEN: node.token,
    });
    const prevEnv = process.env.DKG_CONTEXT_GRAPH_ID;
    delete process.env.DKG_CONTEXT_GRAPH_ID;
    try {
      const bridge = new DkgBridge({ store, config, broadcast: () => {}, fetchFn: node.fetch, nodeHomeDir: null });
      const summary = await bridge.syncNow();
      expect(summary.status.contextGraphReady).toBe(true);
      expect(summary.status.teamRole).toBe('curator');
      expect(summary.status.healthState).toBe('running');
      expect(summary.status.contextGraphId).toMatch(/^dkg-mini-[0-9a-f]{12}$/);
      const create = node.requests.find((r) => r.path === '/api/context-graph/create');
      expect(create?.body).toMatchObject({ accessPolicy: 1, register: false });

      const item = teamItem(store);
      await bridge.publishItem(item);
      expect(store.getItemById(item.id)?.swmSynced).toBe(true);
    } finally {
      if (prevEnv !== undefined) process.env.DKG_CONTEXT_GRAPH_ID = prevEnv;
    }
  });

  it('a joiner waits (degraded, with the reason) until the curator approves, then syncs', async () => {
    const network = new FakeDkgNetwork();
    const curatorNode = network.createNode();
    const joinerNode = network.createNode();
    const curator = setup(curatorNode);
    const joiner = setup(joinerNode, { DKG_CONTEXT_GRAPH_ID: 'joiner-own-graph' });
    await curator.bridge.syncNow();
    const invite = await curator.bridge.createTeamInvite();
    await joiner.bridge.checkStatus();
    await joiner.bridge.joinTeam(invite.inviteCode);
    const waiting = await joiner.bridge.syncNow();
    expect(waiting.status.healthState).toBe('degraded');
    expect(waiting.status.summary).toMatch(/approve/i);

    for (const r of (await curator.bridge.listJoinRequests()) as Array<{ agentAddress: string }>) {
      await curator.bridge.approveJoinRequest(r.agentAddress);
    }
    await new Promise((r) => setTimeout(r, 2_100)); // let the 2 s probe cache expire
    const joined = await joiner.bridge.syncNow();
    expect(joined.status.teamRole).toBe('member');
    expect(joined.status.contextGraphId).toBe(invite.contextGraphId);
    expect(joined.status.healthState).toBe('running');
  });
});

describe('#85 offline queue: dead letters, coalescing, cap, bounded backoff', () => {
  it('dead-letters an entry the node rejects and lets the rest of the queue flow', async () => {
    const node = new FakeDkgNetwork().createNode();
    const { store, bridge } = setup(node);
    await bridge.checkStatus();
    node.faults.down = true;
    const bad = teamItem(store, 'bad one');
    const good1 = teamItem(store, 'good 1');
    const good2 = teamItem(store, 'good 2');
    for (const it of [bad, good1, good2]) await bridge.publishToSwm(it);
    expect(store.countSyncQueue()).toBe(3);

    node.faults.down = false;
    const badRow = store.listSyncQueue().find((q) => q.itemId === bad.id)!;
    const badPacketId = (JSON.parse(badRow.payloadJson) as { packet: { packetId: string } }).packet.packetId;
    node.faults.rejectAssetNames = new RegExp(badPacketId);
    expect(await bridge.flushSyncQueue()).toBe(2);
    expect(store.countSyncQueue()).toBe(0);
    expect(store.countDeadSyncQueue()).toBe(1);
    expect(store.getItemById(good1.id)?.swmSynced).toBe(true);
    expect(store.getItemById(bad.id)?.swmSynced).toBe(false);
    const status = bridge.getCachedStatus();
    expect(status.deadLetterCount).toBe(1);
    expect(status.healthState).toBe('degraded');

    const dead = bridge.listDeadLetters()[0]!;
    node.faults.rejectAssetNames = undefined;
    expect(bridge.retryDeadLetter(dead.id)?.state).toBe('pending');
    expect(await bridge.flushSyncQueue()).toBe(1);
    expect(store.countDeadSyncQueue()).toBe(0);
  });

  it('coalesces repeated edits of one item into a single pending write per operation', async () => {
    const node = new FakeDkgNetwork().createNode();
    const { store, bridge } = setup(node);
    await bridge.checkStatus();
    node.faults.down = true;
    let item = teamItem(store);
    for (let i = 0; i < 5; i += 1) {
      item = store.updateItem(item.id, { body: `edit ${i}` })!;
      await bridge.publishItem(item);
    }
    expect(store.countSyncQueue()).toBe(2); // one wm_publish + one swm_publish
    node.faults.down = false;
    expect(await bridge.flushSyncQueue()).toBe(2);
    const back = await bridge.readWmQuads(item.id);
    expect(back.some((q) => q.object === '"edit 4"')).toBe(true);
  });

  it('caps pending rows and dead-letters the oldest overflow', () => {
    const store = new DaemonStore(tmp());
    stores.push(store);
    for (let i = 0; i < SYNC_QUEUE_MAX_PENDING + 3; i += 1) {
      store.enqueueSync('swm_publish', { kind: 'wm', itemId: `x${i}` }, `x${i}`);
    }
    expect(store.countSyncQueue()).toBe(SYNC_QUEUE_MAX_PENDING);
    expect(store.countDeadSyncQueue()).toBe(3);
    expect(store.listDeadSyncQueue()[0]?.lastError).toMatch(/queue is full/);
  });

  it('backs off node-reported failures with a bounded delay', async () => {
    expect(syncRetryDelayMs(1)).toBe(15_000);
    expect(syncRetryDelayMs(3)).toBe(60_000);
    expect(syncRetryDelayMs(50)).toBe(600_000);

    const node = new FakeDkgNetwork().createNode();
    const { store, bridge } = setup(node);
    await bridge.checkStatus();
    const realFetch = node.fetch;
    const failing = async (input: unknown, init?: RequestInit) =>
      String(input).endsWith('/api/knowledge-assets')
        ? new Response(JSON.stringify({ error: 'Internal error' }), { status: 500 })
        : realFetch(input, init);
    const b2 = new DkgBridge({
      store,
      config: nodeConfig(tmp(), node),
      broadcast: () => {},
      fetchFn: failing,
      nodeHomeDir: null,
    });
    await b2.checkStatus();
    await b2.publishToSwm(teamItem(store));
    expect(await b2.flushSyncQueue()).toBe(0);
    const entry = store.listSyncQueue(10, new Date(Date.now() + 3_600_000).toISOString())[0]!;
    const delay = Date.parse(entry.nextAttemptAt!) - Date.now();
    expect(delay).toBeGreaterThan(10_000);
    expect(delay).toBeLessThanOrEqual(600_000);
    // Not due yet: a flush right now sends nothing.
    expect(store.listSyncQueue(10)).toHaveLength(0);
    expect(bridge).toBeDefined();
  });
});

describe('#92 no duplicate sends and no blocking status', () => {
  it('two concurrent flushes deliver each queued entry once', async () => {
    const node = new FakeDkgNetwork().createNode();
    const slow = async (input: unknown, init?: RequestInit) => {
      await new Promise((r) => setTimeout(r, 30));
      return node.fetch(input, init);
    };
    const dir = tmp();
    const store = new DaemonStore(dir);
    stores.push(store);
    const bridge = new DkgBridge({ store, config: nodeConfig(dir, node), broadcast: () => {}, fetchFn: slow, nodeHomeDir: null });
    await bridge.checkStatus();
    node.faults.down = true;
    for (let i = 0; i < 3; i += 1) await bridge.publishToSwm(teamItem(store, `q${i}`));
    node.faults.down = false;
    const before = creates(node).length;
    const [a, b] = await Promise.all([bridge.flushSyncQueue(), bridge.flushSyncQueue()]);
    expect(a).toBe(3);
    expect(b).toBe(3); // same single-flight run
    expect(creates(node).length - before).toBe(3);
  });

  it('a hung node answers checkStatus within the probe timeout and /api/dkg/status immediately', async () => {
    const node = new FakeDkgNetwork().createNode();
    node.faults.hang = true;
    const dir = tmp();
    const config = { ...nodeConfig(dir, node), host: '127.0.0.1', port: 0 };
    const app = createDaemonApp({ config, dataDir: dir, fetchFn: node.fetch, startSchedulers: false });
    const addr = await app.listen();
    try {
      const t0 = Date.now();
      const status = await app.dkg.checkStatus({ force: true });
      expect(Date.now() - t0).toBeLessThan(4_000);
      expect(status.connected).toBe(false);
      expect(status.lastError).toMatch(/timeout/i);

      const t1 = Date.now();
      const res = await fetch(`http://${addr.host}:${addr.port}/api/dkg/status`, {
        headers: { Authorization: `Bearer ${app.authToken}` },
      });
      expect(res.status).toBe(200);
      expect(Date.now() - t1).toBeLessThan(500);
    } finally {
      await app.close();
    }
  });
});

describe('#86 Running/Degraded/Offline is truthful for DKG', () => {
  it('distinguishes a down node, a wrong service, a rejected token and failing writes', async () => {
    const node = new FakeDkgNetwork().createNode();

    node.faults.down = true;
    const down = setup(node);
    expect((await down.bridge.checkStatus({ force: true })).healthState).toBe('offline');
    node.faults.down = false;

    const dir = tmp();
    const store = new DaemonStore(dir);
    stores.push(store);
    const wrongService = new DkgBridge({
      store,
      config: nodeConfig(dir, node),
      broadcast: () => {},
      fetchFn: async () => new Response('<html>hello</html>', { status: 200 }),
      nodeHomeDir: null,
    });
    const wrong = await wrongService.checkStatus({ force: true });
    expect(wrong.healthState).toBe('offline');
    expect(wrong.lastError).toMatch(/not a DKG node/);

    const badToken = setup(node, { DKG_AUTH_TOKEN: 'wrong-token' });
    const unauthorized = await badToken.bridge.checkStatus({ force: true });
    expect(unauthorized.healthState).toBe('degraded');
    expect(unauthorized.summary).toMatch(/rejected the API token/);

    const writes = setup(node);
    await writes.bridge.syncNow();
    node.faults.rejectAssetNames = /.*/;
    await writes.bridge.publishToSwm(teamItem(writes.store));
    const failing = writes.bridge.getCachedStatus();
    expect(failing.healthState).toBe('degraded');
    expect(failing.lastError).toMatch(/HTTP 400/);
  });

  it('the supervisor reports the bridge state, not just reachability', async () => {
    const node = new FakeDkgNetwork().createNode();
    const { bridge, store } = setup(node);
    await bridge.syncNow();
    node.faults.rejectAssetNames = /.*/;
    await bridge.publishToSwm(teamItem(store));
    const supervisor = new ServiceHealthSupervisor({
      guard: new BlackboxGuard({ enableCli: false }),
      bridge,
      getGuardMode: () => 'strict',
      autoRepairEnabled: false,
    });
    const snapshot = await supervisor.checkAll();
    expect(snapshot.dkg.state).toBe('degraded');
    expect(snapshot.dkg.summary).toMatch(/writes failing/);
  });
});

describe('#87 rediscovery and token binding', () => {
  function homeWith(port: number, token?: string): string {
    const home = tmp('dkg-home-');
    fs.writeFileSync(path.join(home, 'api.port'), String(port));
    if (token) fs.writeFileSync(path.join(home, 'auth.token'), `# comment\n${token}\n`);
    return home;
  }

  it('finds the local node only through its own api.port, uses its own token, and never persists the URL', async () => {
    const network = new FakeDkgNetwork();
    const node = network.createNode({ url: 'http://127.0.0.1:44431' });
    const foreignSeen: string[] = [];
    const routed = async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.port === '44431') return node.fetch(input, init);
      if (url.port === '44449') throw new TypeError('fetch failed'); // configured URL: nothing there
      foreignSeen.push(`${url.port} ${new Headers(init?.headers).get('authorization') ?? 'no-auth'}`);
      return new Response(JSON.stringify({ ok: true, peerId: 'x' }), { status: 200 });
    };
    const dir = tmp();
    const store = new DaemonStore(dir);
    stores.push(store);
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      TEAM_SWM_PASSPHRASE: TEST_TEAM_PASSPHRASE,
      DKG_API_URL: 'http://127.0.0.1:44449',
      DKG_AUTH_TOKEN: 'token-for-44449-only',
      DKG_CONTEXT_GRAPH_ID: 'dkg-mini-test-team',
    });
    const bridge = new DkgBridge({
      store,
      config,
      broadcast: () => {},
      fetchFn: routed,
      nodeHomeDir: homeWith(44431, node.token),
    });
    const report = await bridge.repair();
    expect(report.actions).toContain('rediscovered-local-node-port-44431');
    expect(report.state).toBe('running');
    expect(store.getSetting('dkgApiUrl')).toBeUndefined();
    expect(foreignSeen).toEqual([]); // 8900/9201 are never probed
    // The env token never went to the rediscovered port; the node's own token did.
    const auths = node.requests.map((r) => r.authorization).filter(Boolean);
    expect(auths.every((a) => a === `Bearer ${node.token}`)).toBe(true);
  });

  it('rejects a responder whose identity does not match the pinned node and sends it no token', async () => {
    const network = new FakeDkgNetwork();
    const real = network.createNode({ url: 'http://127.0.0.1:44432' });
    const impostor = network.createNode({ url: 'http://127.0.0.1:44433' });
    let realUp = true;
    const routed = async (input: unknown, init?: RequestInit) => {
      const port = new URL(String(input)).port;
      if (port === '44432') {
        if (!realUp) throw new TypeError('fetch failed');
        return real.fetch(input, init);
      }
      return impostor.fetch(input, init);
    };
    const dir = tmp();
    const store = new DaemonStore(dir);
    stores.push(store);
    const bridge = new DkgBridge({
      store,
      config: nodeConfig(dir, real),
      broadcast: () => {},
      fetchFn: routed,
      nodeHomeDir: homeWith(44433, impostor.token),
    });
    expect((await bridge.checkStatus({ force: true })).peerId).toBe(real.peerId); // pins the real node
    realUp = false;
    const report = await bridge.repair();
    expect(report.actions).toContain('rejected-local-node-port-44433-identity-mismatch');
    expect(report.state).not.toBe('running');
    expect(impostor.requests.every((r) => !r.authorization)).toBe(true);
  });

  it('sends no token to a node URL the token was not configured for', async () => {
    const node = new FakeDkgNetwork().createNode();
    const { store, bridge } = setup(node);
    store.setSetting('dkgApiUrl', 'http://127.0.0.1:44434');
    await bridge.checkStatus({ force: true });
    const last = node.requests.at(-1)!;
    expect(last.authorization).toBeUndefined();
  });

  it('respects an updated dkgApiUrl setting after local port rediscovery', async () => {
    const network = new FakeDkgNetwork();
    const rediscovered = network.createNode({ url: 'http://127.0.0.1:44435' });
    const custom = network.createNode({ url: 'http://127.0.0.1:44436' });
    const routed = async (input: unknown, init?: RequestInit) => {
      const port = new URL(String(input)).port;
      if (port === '44435') return rediscovered.fetch(input, init);
      if (port === '44436') return custom.fetch(input, init);
      throw new TypeError('fetch failed');
    };
    const dir = tmp();
    const store = new DaemonStore(dir);
    stores.push(store);
    const bridge = new DkgBridge({
      store,
      config: loadConfig({
        DKG_MINI_DATA_DIR: dir,
        TEAM_SWM_PASSPHRASE: TEST_TEAM_PASSPHRASE,
        DKG_API_URL: 'http://127.0.0.1:44449',
      }),
      broadcast: () => {},
      fetchFn: routed,
      nodeHomeDir: homeWith(44435, rediscovered.token),
    });
    const rep = await bridge.repair();
    expect(rep.status.url).toBe('http://127.0.0.1:44435');
    store.setSetting('dkgApiUrl', 'http://127.0.0.1:44436');
    const updated = await bridge.checkStatus({ force: true });
    expect(updated.url).toBe('http://127.0.0.1:44436');
  });
});

describe('#88 #100 VM anchoring never invents a UAL', () => {
  it('reports the node refusal and leaves the item unanchored', async () => {
    const node = new FakeDkgNetwork().createNode(); // publisher disabled, as on an unfunded node
    const { store, bridge } = setup(node);
    await bridge.syncNow();
    const item = teamItem(store);
    await expect(bridge.anchorToVm(item.id)).rejects.toThrow(/async_publisher_unavailable/);
    expect(store.getItemById(item.id)?.dkgUal).toBeUndefined();
    expect(store.getItemById(item.id)?.visibility).toBe('team_swm');
    expect(bridge.getVmAnchor(item.id)?.state).toBe('failed');
  });

  it('a failed publisher job never marks the item verifiable', async () => {
    const node = new FakeDkgNetwork().createNode();
    node.faults.publisherEnabled = true;
    const { store, bridge } = setup(node);
    await bridge.syncNow();
    const item = teamItem(store);
    const { anchor } = await bridge.anchorToVm(item.id);
    expect(anchor.state).toBe('pending');
    node.setJobStatus(anchor.jobId!, 'failed');
    await bridge.pollVmAnchors();
    expect(bridge.getVmAnchor(item.id)?.state).toBe('failed');
    expect(store.getItemById(item.id)?.dkgUal).toBeUndefined();
  });

  it('the daemon answers anchor-vm with 502 and no UAL when the node is down', async () => {
    const node = new FakeDkgNetwork().createNode();
    node.faults.down = true;
    const dir = tmp();
    const config = { ...nodeConfig(dir, node), host: '127.0.0.1', port: 0 };
    const app = createDaemonApp({ config, dataDir: dir, fetchFn: node.fetch, startSchedulers: false });
    const addr = await app.listen();
    try {
      const item = app.store.createItem({ mode: 'note', title: 'n', body: 'b', visibility: 'team_swm' });
      const res = await fetch(`http://${addr.host}:${addr.port}/api/items/${item.id}/anchor-vm`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${app.authToken}` },
      });
      expect(res.status).toBe(502);
      const body = (await res.json()) as Record<string, unknown>;
      expect(JSON.stringify(body)).not.toMatch(/did:dkg/);
      expect(app.store.getItemById(item.id)?.dkgUal).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

describe('#93 private items stay local and plaintext never crosses the network', () => {
  it('sends nothing to the node for a private item', async () => {
    const node = new FakeDkgNetwork().createNode();
    const { store, bridge } = setup(node);
    await bridge.checkStatus();
    const before = node.requests.length;
    await bridge.publishItem(store.createItem({ mode: 'note', title: 'diary', body: 'secret', visibility: 'private' }));
    expect(node.requests.length).toBe(before);
    expect(store.countSyncQueue()).toBe(0);
  });

  it('refuses plaintext HTTP to a non-local node without making a request, allows https', async () => {
    expect(isAllowedNodeUrl('http://10.0.0.5:9200').ok).toBe(false);
    expect(isAllowedNodeUrl('http://127.0.0.1:9200').ok).toBe(true);
    expect(isAllowedNodeUrl('http://localhost:9200').ok).toBe(true);
    expect(isAllowedNodeUrl('https://node.example.org').ok).toBe(true);
    const calls: string[] = [];
    const dir = tmp();
    const store = new DaemonStore(dir);
    stores.push(store);
    const config = loadConfig({ DKG_MINI_DATA_DIR: dir, TEAM_SWM_PASSPHRASE: TEST_TEAM_PASSPHRASE, DKG_API_URL: 'http://10.0.0.5:9200' });
    const bridge = new DkgBridge({
      store,
      config,
      broadcast: () => {},
      fetchFn: async (input) => {
        calls.push(String(input));
        return new Response('{}', { status: 200 });
      },
      nodeHomeDir: null,
    });
    const status = await bridge.checkStatus({ force: true });
    expect(calls).toEqual([]);
    expect(status.lastError).toMatch(/plaintext HTTP/);
  });

  it('queues the item id, not its text, and sends no readable WM copy to a remote node', async () => {
    const node = new FakeDkgNetwork().createNode({ url: 'https://node.example.org' });
    const { store, bridge } = setup(node);
    await bridge.checkStatus();
    const item = teamItem(store, 'Payroll TS1', 'numbers TS1BODY');
    await bridge.publishItem(item);
    const wmWrites = creates(node).filter((r) => (r.body as { name: string }).name === `dkg-mini-${item.id}`);
    expect(wmWrites).toHaveLength(0);
    expect(JSON.stringify(node.requests)).not.toMatch(/TS1BODY/);

    const local = new FakeDkgNetwork().createNode();
    const l = setup(local);
    await l.bridge.checkStatus();
    local.faults.down = true;
    const queued = teamItem(l.store, 'Payroll TS2', 'numbers TS2BODY');
    await l.bridge.publishToWm(queued);
    const rows = l.store.listSyncQueue(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payloadJson).not.toMatch(/TS2BODY|Payroll/);
  });
});

describe('#129 deleted items are not sent later', () => {
  it('purges queued writes when an item is deleted or its history cleared', async () => {
    const node = new FakeDkgNetwork().createNode();
    const { store, bridge } = setup(node);
    await bridge.checkStatus();
    node.faults.down = true;
    const note = teamItem(store, 'delete me');
    await bridge.publishItem(note);
    const chat = store.createItem({
      mode: 'message',
      title: 'chat',
      body: 'clear me',
      recipient: { kind: 'team', handle: '@team' },
      visibility: 'team_swm',
    });
    await bridge.publishItem(chat);
    expect(store.countSyncQueue()).toBe(4);
    store.deleteItem(note.id);
    store.clearHistoryForTarget('all');
    expect(store.countSyncQueue()).toBe(0);
    node.faults.down = false;
    const before = creates(node).length;
    await bridge.flushSyncQueue();
    expect(creates(node).length).toBe(before);
  });
});

describe('#131 probes do not pile up', () => {
  it('a burst of status checks against a missing node makes one connection attempt', async () => {
    let attempts = 0;
    const dir = tmp();
    const store = new DaemonStore(dir);
    stores.push(store);
    const bridge = new DkgBridge({
      store,
      config: loadConfig({ DKG_MINI_DATA_DIR: dir, TEAM_SWM_PASSPHRASE: TEST_TEAM_PASSPHRASE }),
      broadcast: () => {},
      fetchFn: async () => {
        attempts += 1;
        throw new TypeError('fetch failed');
      },
      nodeHomeDir: null,
    });
    await Promise.all(Array.from({ length: 10 }, () => bridge.checkStatus()));
    for (let i = 0; i < 10; i += 1) await bridge.checkStatus();
    expect(attempts).toBe(1); // the cached burst made exactly one connection attempt
    await bridge.syncNow();
    // syncNow() forces a live probe past the 2s cache (issue #3), so it adds one more attempt.
    expect(attempts).toBe(2);
  });
});

describe('fake node contract', () => {
  it('rejects the pre-fix request shapes the way the real 10.1.3 node does', async () => {
    const node = new FakeDkgNetwork().createNode();
    const auth = { Authorization: `Bearer ${node.token}`, 'Content-Type': 'application/json' };
    expect((await node.fetch(`${node.url}/api/health`, { headers: auth })).status).toBe(404);
    await node.fetch(`${node.url}/api/context-graph/create`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ id: 'cg', name: 'cg' }),
    });
    const noQuads = await node.fetch(`${node.url}/api/knowledge-assets`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'x', contextGraphId: 'cg', visibility: 'wm', content: { a: 1 } }),
    });
    expect(noQuads.status).toBe(201);
    expect(((await noQuads.json()) as { status: string }).status).toBe('draft-open');
    const oldPoll = await node.fetch(`${node.url}/api/query`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ contextGraphId: 'cg', subGraphs: ['chat'], limit: 50 }),
    });
    expect(oldPoll.status).toBe(400);
    expect(await oldPoll.json()).toEqual({ error: 'Missing "sparql"' });
    const salt = generateSwmSalt();
    const key = deriveTeamKeyScrypt(TEST_TEAM_PASSPHRASE, salt);
    const packet = encryptSwmPacketV2({
      payload: {
        kind: 'item',
        mode: 'note',
        subGraph: 'decisions',
        senderHandle: '@x',
        senderKind: 'human',
        recipientIds: [],
        recipientHandles: [],
        targetActorIds: [],
        isBroadcast: true,
        item: {
          id: 'item_x_1',
          mode: 'note',
          title: 'x',
          body: 'x',
          senderId: 'dkgm_u_0000000000000001',
          senderHandle: '@x',
          senderKind: 'human',
          status: 'active',
          visibility: 'team_swm',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
      key,
      kid: computeKeyId(key),
      kdfSalt: salt.toString('base64url'),
      senderId: 'dkgm_u_0000000000000001',
      senderSigningKey: generateSwmSigningKeypair(),
      seq: 1,
    });
    injectSwmPacket(node, 'cg', packet);
    expect(node.swm.get('cg')).toHaveLength(1);
  });
});
