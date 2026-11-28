import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ActorIdentity, DaemonWsEvent } from '@dkg-mini/shared';
import { SwmWirePacketSchema, type SwmWirePacket } from '@dkg-mini/shared/crypto';
import type { FetchLike } from '../../ai/parser.js';
import type { AgentStepInput } from '../../ai/runner.js';
import { loadConfig } from '../../config.js';
import { createDaemonApp, type DaemonApp } from '../../server.js';

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export interface StoredSwmEntry {
  contextGraphId: string;
  packet: SwmWirePacket;
}

export interface MockDkgHub {
  url: string;
  swmPackets: StoredSwmEntry[];
  wmAssets: Array<Record<string, unknown>>;
  vmAnchors: Array<{ assetName: string; ual: string }>;
  close: () => Promise<void>;
}

export type SimMachineName = 'alice' | 'bob' | 'carol' | 'dave' | 'eve';

export interface SimExecutedStep {
  itemId: string;
  taskId: string;
  senderHandle: string;
  targetHandle: string;
  instructions: string;
}

export interface SimTeam {
  id: string;
  handle: string;
  displayName: string;
}

export interface SimMachine {
  /** Stable machine name used to key `cluster.machines`. */
  name: SimMachineName;
  /** Human owner identity living on this machine (e.g. `@alice`). */
  self: ActorIdentity;
  /** Autonomous agent registered on this machine (e.g. `@alice/planner`). */
  agent: ActorIdentity;
  /** Underlying daemon application instance. */
  app: DaemonApp;
  baseUrl: string;
  wsUrl: string;
  token: string;
  ws: WebSocket;
  wsEvents: DaemonWsEvent[];
  /** Deterministic record of every agent execution performed on this machine. */
  executedSteps: SimExecutedStep[];
  /** Isolated temp data dir backing this daemon. */
  tempDir: string;
  /** Whether contacts imported on this machine auto-accept inbound handoffs. */
  autoAcceptImportedHandoffs: boolean;
  /** Invite card URIs exported by this machine (human card + agent card). */
  cardUris: string[];
  /** Number of in-flight DKG HTTP requests initiated by this machine. */
  pendingNetworkRequests: () => number;
}

interface DrainableMachine {
  app: DaemonApp;
  pendingNetworkRequests?: () => number;
}

export type SimMachines = Record<SimMachineName, SimMachine>;

export interface SimCluster {
  hub: MockDkgHub;
  machines: SimMachines;
  allMachines: SimMachine[];
  coreSquad: SimTeam;
  opsSquad: SimTeam;
  /** Drains in-flight DKG publishes before assertions or teardown. */
  settle: () => Promise<void>;
  cleanup: () => Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

export const SIM_SWM_PASSPHRASE = 'sim-5x5-team-swm-passphrase-2026';
export const SIM_CONTEXT_GRAPH_ID = 'ctx-sim-5x5-demo';

interface MachineSpec {
  name: SimMachineName;
  token: string;
  human: { handle: string; displayName: string };
  agent: {
    handle: string;
    displayName: string;
    agentRuntime: string;
    capabilities: string[];
    autoAcceptHandoffs: boolean;
  };
}

const MACHINE_SPECS: ReadonlyArray<MachineSpec> = [
  {
    name: 'alice',
    token: 'sim-5x5-token-alice',
    human: { handle: '@alice', displayName: 'Alice' },
    agent: {
      handle: '@alice/planner',
      displayName: 'Alice Planner Agent',
      agentRuntime: 'opencode',
      capabilities: ['plan', 'review'],
      autoAcceptHandoffs: true,
    },
  },
  {
    name: 'bob',
    token: 'sim-5x5-token-bob',
    human: { handle: '@bob', displayName: 'Bob' },
    agent: {
      handle: '@bob/coder',
      displayName: 'Bob Coder Agent',
      agentRuntime: 'claude-code',
      capabilities: ['code', 'test'],
      autoAcceptHandoffs: true,
    },
  },
  {
    name: 'carol',
    token: 'sim-5x5-token-carol',
    human: { handle: '@carol', displayName: 'Carol' },
    agent: {
      handle: '@carol/reviewer',
      displayName: 'Carol Reviewer Agent',
      agentRuntime: 'antigravity',
      capabilities: ['review'],
      // Carol's machine intentionally keeps a manual approval gate.
      autoAcceptHandoffs: false,
    },
  },
  {
    name: 'dave',
    token: 'sim-5x5-token-dave',
    human: { handle: '@dave', displayName: 'Dave' },
    agent: {
      handle: '@dave/qa',
      displayName: 'Dave QA Agent',
      agentRuntime: 'ollama',
      capabilities: ['test', 'qa'],
      autoAcceptHandoffs: true,
    },
  },
  {
    name: 'eve',
    token: 'sim-5x5-token-eve',
    human: { handle: '@eve', displayName: 'Eve' },
    agent: {
      handle: '@eve/ops',
      displayName: 'Eve Ops Agent',
      agentRuntime: 'custom',
      capabilities: ['ops', 'deploy'],
      autoAcceptHandoffs: true,
    },
  },
];

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                             */
/* -------------------------------------------------------------------------- */

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function waitFor(
  cond: () => Promise<boolean> | boolean,
  timeoutMs = 5000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for condition to become true`);
}

async function drainMachines(
  hub: Pick<MockDkgHub, 'swmPackets'>,
  machines: ReadonlyArray<DrainableMachine>,
  timeoutMs = 2000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastPacketCount = -1;
  let stablePolls = 0;
  while (Date.now() < deadline) {
    const packetCount = hub.swmPackets.length;
    if (packetCount === lastPacketCount) {
      stablePolls += 1;
    } else {
      stablePolls = 0;
      lastPacketCount = packetCount;
    }
    const queuesEmpty = machines.every((machine) => {
      try {
        return machine.app.store.countSyncQueue() === 0;
      } catch {
        return true;
      }
    });
    const networkIdle = machines.every((machine) => {
      try {
        return (machine.pendingNetworkRequests?.() ?? 0) === 0;
      } catch {
        return true;
      }
    });
    if (queuesEmpty && networkIdle && stablePolls >= 2) {
      await new Promise((resolve) => setTimeout(resolve, stepMs));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

export async function settleCluster(
  cluster: Pick<SimCluster, 'hub' | 'machines' | 'allMachines'>,
  timeoutMs = 2000,
  stepMs = 25,
): Promise<void> {
  const machines =
    cluster.allMachines.length > 0 ? cluster.allMachines : Object.values(cluster.machines);
  await drainMachines(cluster.hub, machines, timeoutMs, stepMs);
}

async function readHttpJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

interface RawJsonResult {
  ok: boolean;
  status: number;
  data: unknown;
}

function buildHeaders(machine: SimMachine, init: RequestInit): Headers {
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${machine.token}`);
  return headers;
}

async function rawJson(
  machine: SimMachine,
  route: string,
  init: RequestInit = {},
): Promise<RawJsonResult> {
  try {
    const res = await fetch(`${machine.baseUrl}${route}`, {
      ...init,
      headers: buildHeaders(machine, init),
    });
    const text = await res.text();
    const trimmed = text.trim();
    let data: unknown;
    if (trimmed) {
      try {
        data = JSON.parse(trimmed) as unknown;
      } catch {
        data = trimmed;
      }
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Fetches a daemon HTTP route as JSON and throws on any non-2xx response.
 * The parsed JSON body is returned directly.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function apiJson<T = any>(
  machine: SimMachine,
  route: string,
  init: RequestInit = {},
): Promise<T> {
  const { ok, status, data } = await rawJson(machine, route, init);
  if (!ok) {
    const body = typeof data === 'string' ? data : JSON.stringify(data);
    const method = (init.method ?? 'GET').toUpperCase();
    throw new Error(
      `HTTP ${status} for ${method} ${route} on machine "${machine.name}": ${body.slice(0, 800)}`,
    );
  }
  return data as T;
}

function findCardUri(value: unknown, depth = 0): string | null {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value === 'string') {
    return value.trim().startsWith('dkgmini://') ? value.trim() : null;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findCardUri(entry, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      const found = findCardUri(entry, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function addCardUri(machine: SimMachine, uri: string | undefined): void {
  if (!uri) return;
  const trimmed = uri.trim();
  if (!trimmed.startsWith('dkgmini://')) return;
  if (!machine.cardUris.includes(trimmed)) machine.cardUris.push(trimmed);
}

const CARD_EXPORT_ROUTES: ReadonlyArray<{ method: 'GET' | 'POST'; route: string }> = [
  { method: 'GET', route: '/api/identity/self' },
  { method: 'GET', route: '/api/identity/card' },
  { method: 'GET', route: '/api/identity/invite-card' },
  { method: 'GET', route: '/api/identity/self/card' },
  { method: 'POST', route: '/api/identity/card' },
  { method: 'POST', route: '/api/identity/export-card' },
  { method: 'GET', route: '/api/identity/export-card' },
  { method: 'GET', route: '/api/contacts/card' },
  { method: 'GET', route: '/api/contacts/self-card' },
  { method: 'POST', route: '/api/contacts/export-card' },
  { method: 'GET', route: '/api/contacts/export-card' },
];

async function exportInviteCard(machine: SimMachine): Promise<string | null> {
  for (const candidate of CARD_EXPORT_ROUTES) {
    const init: RequestInit =
      candidate.method === 'POST' ? { method: 'POST', body: '{}' } : { method: 'GET' };
    const result = await rawJson(machine, candidate.route, init);
    if (!result.ok) continue;
    const uri = findCardUri(result.data);
    if (uri) return uri;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Mock DKG hub                                                                */
/* -------------------------------------------------------------------------- */

export async function startMockDkgHub(): Promise<MockDkgHub> {
  const swmPackets: StoredSwmEntry[] = [];
  const wmAssets: Array<Record<string, unknown>> = [];
  const vmAnchors: Array<{ assetName: string; ual: string }> = [];
  let vmSeq = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, peerId: '12D3KooWSim5x5Hub' }));
      return;
    }

    if (method === 'POST' && url.pathname === '/api/knowledge-assets') {
      const body = await readHttpJson(req);
      const visibility = String(body.visibility ?? '');
      const contextGraphId = String(body.contextGraphId ?? 'default');
      if (visibility === 'swm' && body.content) {
        const packet = SwmWirePacketSchema.parse(body.content);
        swmPackets.push({ contextGraphId, packet });
      } else {
        wmAssets.push(body);
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (method === 'POST' && url.pathname === '/api/query') {
      const body = await readHttpJson(req);
      const contextGraphId = String(body.contextGraphId ?? 'default');
      const results = swmPackets
        .filter((entry) => entry.contextGraphId === contextGraphId)
        .map((entry) => entry.packet);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results }));
      return;
    }

    const vmMatch = url.pathname.match(/^\/api\/knowledge-assets\/([^/]+)\/vm\/publish-async$/);
    if (method === 'POST' && vmMatch && vmMatch[1]) {
      vmSeq += 1;
      const assetName = decodeURIComponent(vmMatch[1]);
      const ual = `did:dkg:otp:20430/0xsim5x5/${vmSeq}`;
      vmAnchors.push({ assetName, ual });
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobId: `job_vm_${vmSeq}`, ual }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unknown hub route: ${method} ${url.pathname}` }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock DKG hub');
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    swmPackets,
    wmAssets,
    vmAnchors,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Machine boot                                                                */
/* -------------------------------------------------------------------------- */

interface MachineShell {
  name: SimMachineName;
  app: DaemonApp;
  baseUrl: string;
  wsUrl: string;
  token: string;
  ws: WebSocket;
  wsEvents: DaemonWsEvent[];
  executedSteps: SimExecutedStep[];
  tempDir: string;
  autoAcceptImportedHandoffs: boolean;
  pendingNetworkRequests: () => number;
}

async function bootMachineShell(spec: MachineSpec, hub: MockDkgHub): Promise<MachineShell> {
  const dataDir = createTempDir(`dkg-mini-sim-${spec.name}-`);
  const executedSteps: SimExecutedStep[] = [];
  const outputLabel = `${spec.name}:${spec.agent.handle}`;

  const config = loadConfig({
    DAEMON_HOST: '127.0.0.1',
    DAEMON_PORT: '0',
    DKG_MINI_DATA_DIR: dataDir,
    DEVICE_BEARER_TOKEN: spec.token,
    DKG_API_URL: hub.url,
    DKG_CONTEXT_GRAPH_ID: SIM_CONTEXT_GRAPH_ID,
    TEAM_SWM_PASSPHRASE: SIM_SWM_PASSPHRASE,
    AI_PROVIDER: 'heuristic',
    GUARD_MODE: 'strict',
  });

  const pendingRequests = new Set<Promise<unknown>>();
  const trackedFetch: FetchLike = async (input, init) => {
    const request = fetch(input, init);
    pendingRequests.add(request);
    try {
      return await request;
    } finally {
      pendingRequests.delete(request);
    }
  };

  const app = createDaemonApp({
    config,
    dataDir,
    startSchedulers: false,
    fetchFn: trackedFetch,
    agentExecutor: async (input: AgentStepInput) => {
      executedSteps.push({
        itemId: input.item.id,
        taskId: input.handoff.taskId,
        senderHandle: input.handoff.sourceHandle,
        targetHandle: input.handoff.targetHandle,
        instructions: input.handoff.instructions,
      });
      return {
        done: true,
        output: `[${outputLabel}] Completed: ${input.item.title}`,
      };
    },
  });

  const addr = await app.listen();
  const baseUrl = `http://${addr.host}:${addr.port}`;
  const ticketRes = await fetch(`${baseUrl}/api/ws/ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${spec.token}` },
  });
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const wsUrl = `ws://${addr.host}:${addr.port}/ws?ticket=${encodeURIComponent(ticket)}`;

  const wsEvents: DaemonWsEvent[] = [];
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', (err) => reject(err), { once: true });
  });
  ws.addEventListener('message', (msg) => {
    try {
      wsEvents.push(JSON.parse(String(msg.data)) as DaemonWsEvent);
    } catch {
      // Ignore non-JSON frames (e.g. keep-alive pings).
    }
  });

  return {
    name: spec.name,
    app,
    baseUrl,
    wsUrl,
    token: spec.token,
    ws,
    wsEvents,
    executedSteps,
    tempDir: dataDir,
    // Carol's machine keeps a genuine manual approval gate.
    autoAcceptImportedHandoffs: spec.name !== 'carol',
    pendingNetworkRequests: () => pendingRequests.size,
  };
}

/* -------------------------------------------------------------------------- */
/* Team creation                                                               */
/* -------------------------------------------------------------------------- */

interface TeamMemberRef {
  actorId: string;
  handle: string;
  displayName: string;
  kind: 'human' | 'agent';
}

function toMemberRef(machine: SimMachine): TeamMemberRef[] {
  return [
    {
      actorId: machine.self.actorId,
      handle: machine.self.handle,
      displayName: machine.self.displayName,
      kind: 'human',
    },
    {
      actorId: machine.agent.actorId,
      handle: machine.agent.handle,
      displayName: machine.agent.displayName,
      kind: 'agent',
    },
  ];
}

function parseTeam(data: unknown, fallback: SimTeam): SimTeam {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    const candidateRaw = (record.team ?? record.contact ?? record.group ?? record) as unknown;
    if (candidateRaw && typeof candidateRaw === 'object') {
      const candidate = candidateRaw as Record<string, unknown>;
      const handle = typeof candidate.handle === 'string' ? candidate.handle : fallback.handle;
      const displayName =
        typeof candidate.displayName === 'string' ? candidate.displayName : fallback.displayName;
      const id =
        typeof candidate.id === 'string'
          ? candidate.id
          : typeof candidate.actorId === 'string'
            ? candidate.actorId
            : handle;
      return { id, handle, displayName };
    }
  }
  return fallback;
}

export interface TeamDefinition {
  handle: string;
  displayName: string;
  members: SimMachine[];
  /**
   * Stable team id as created on the owner machine. When provided, it is sent
   * along with the create request (best effort) so the mirrored team keeps the
   * same identity on every machine it is replicated to.
   */
  id?: string;
}

async function createTeam(machine: SimMachine, input: TeamDefinition): Promise<SimTeam> {
  const fallback: SimTeam = {
    id: input.id ?? input.handle,
    handle: input.handle,
    displayName: input.displayName,
  };

  const members = input.members.flatMap((member) => toMemberRef(member));
  const body = JSON.stringify({
    ...(input.id ? { id: input.id, actorId: input.id } : {}),
    handle: input.handle,
    displayName: input.displayName,
    name: input.displayName,
    members,
    memberActorIds: members.map((member) => member.actorId),
    memberHandles: members.map((member) => member.handle),
  });

  const routes: ReadonlyArray<string> = [
    '/api/teams',
    '/api/contacts/teams',
    '/api/contact-teams',
    '/api/groups',
  ];

  for (const route of routes) {
    const result = await rawJson(machine, route, { method: 'POST', body });
    if (result.ok) {
      const team = parseTeam(result.data, fallback);
      if (team.id) return team;
    }
  }

  // Fall back to looking the team up in case creation happened through another route.
  for (const route of ['/api/teams', '/api/contacts/teams'] as const) {
    const result = await rawJson(machine, route, { method: 'GET' });
    if (!result.ok) continue;
    const found = findTeamInListing(result.data, input.handle);
    if (found) return found;
  }

  return fallback;
}

function findTeamInListing(data: unknown, handle: string): SimTeam | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const list = (record.teams ?? record.items ?? record.contacts ?? record.results) as unknown;
  if (!Array.isArray(list)) return null;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as Record<string, unknown>;
    if (candidate.handle !== handle) continue;
    const id =
      typeof candidate.id === 'string'
        ? candidate.id
        : typeof candidate.actorId === 'string'
          ? candidate.actorId
          : handle;
    const displayName =
      typeof candidate.displayName === 'string' ? candidate.displayName : handle;
    return { id, handle, displayName };
  }
  return null;
}

/**
 * Creates a named team on an arbitrary machine.
 *
 * Exposed so individual simulation scenarios can materialise an ad-hoc team on
 * any daemon when the inbox team-expansion needs the team record to exist
 * locally (e.g. cross-machine `kind: 'team'` delivery).
 */
export async function createTeamOn(
  machine: SimMachine,
  input: TeamDefinition,
): Promise<SimTeam> {
  return createTeam(machine, input);
}

/**
 * Replicates an already-created team onto the machines of its members so each
 * member daemon can resolve `kind: 'team'` inbox expansion locally.
 *
 * The owner machine is normally excluded by the caller because it already holds
 * the canonical copy. Failures on a target machine degrade to the same
 * handle-derived fallback used by `createTeam` and never throw.
 */
export async function mirrorTeamTo(
  team: SimTeam,
  input: Omit<TeamDefinition, 'id'>,
  targets: ReadonlyArray<SimMachine>,
): Promise<SimTeam[]> {
  const mirrored: SimTeam[] = [];
  for (const target of targets) {
    mirrored.push(await createTeam(target, { ...input, id: team.id }));
  }
  return mirrored;
}

/* -------------------------------------------------------------------------- */
/* Cluster bootstrap                                                           */
/* -------------------------------------------------------------------------- */

export async function bootSimCluster(): Promise<SimCluster> {
  const hub = await startMockDkgHub();

  const shells: MachineShell[] = [];
  const machines = {} as SimMachines;
  let allMachines: SimMachine[] = [];
  let cleanedUp = false;

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;

    try {
      await drainMachines(hub, shells, 2000);
    } catch {
      // bounded settle; proceed with teardown even if drain fails
    }

    for (const shell of shells) {
      try {
        if (
          shell.ws.readyState === WebSocket.OPEN ||
          shell.ws.readyState === WebSocket.CONNECTING
        ) {
          shell.ws.close();
        }
      } catch {
        // ignore socket close failures
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const shell of shells) {
      try {
        await shell.app.close();
      } catch {
        // ignore daemon close failures
      }
    }
    try {
      await hub.close();
    } catch {
      // ignore hub close failures
    }
    for (const shell of shells) {
      try {
        fs.rmSync(shell.tempDir, { recursive: true, force: true });
      } catch {
        // ignore temp dir removal failures
      }
    }
  };

  const settle = async (): Promise<void> => {
    await settleCluster({ hub, machines, allMachines });
  };

  try {
    // 1. Boot all five isolated machines against the single shared hub.
    for (const spec of MACHINE_SPECS) {
      const shell = await bootMachineShell(spec, hub);
      shells.push(shell);
    }

    // 2. Configure human owners + register each machine's autonomous agent.
    for (const spec of MACHINE_SPECS) {
      const shell = shells.find((entry) => entry.name === spec.name);
      if (!shell) throw new Error(`Missing booted machine for ${spec.name}`);

      const base = {
        name: shell.name,
        app: shell.app,
        baseUrl: shell.baseUrl,
        wsUrl: shell.wsUrl,
        token: shell.token,
        ws: shell.ws,
        wsEvents: shell.wsEvents,
        executedSteps: shell.executedSteps,
        tempDir: shell.tempDir,
        autoAcceptImportedHandoffs: shell.autoAcceptImportedHandoffs,
        cardUris: [],
        pendingNetworkRequests: shell.pendingNetworkRequests,
        self: { actorId: '', handle: spec.human.handle, displayName: spec.human.displayName, kind: 'human' } as ActorIdentity,
        agent: { actorId: '', handle: spec.agent.handle, displayName: spec.agent.displayName, kind: 'agent' } as ActorIdentity,
      } satisfies SimMachine;

      machines[spec.name] = base;
    }

    allMachines = MACHINE_SPECS.map((spec) => machines[spec.name]);

    for (const spec of MACHINE_SPECS) {
      const machine = machines[spec.name];

      const selfRes = await apiJson<{ self: ActorIdentity; inviteCard?: string }>(
        machine,
        '/api/identity/self',
        {
          method: 'PUT',
          body: JSON.stringify({ handle: spec.human.handle, displayName: spec.human.displayName }),
        },
      );
      machine.self = selfRes.self;
      addCardUri(machine, selfRes.inviteCard);

      const agentRes = await apiJson<{ agent: ActorIdentity; inviteCard?: string }>(
        machine,
        '/api/identity/agents',
        {
          method: 'POST',
          body: JSON.stringify({
            handle: spec.agent.handle,
            displayName: spec.agent.displayName,
            agentRuntime: spec.agent.agentRuntime,
            capabilities: spec.agent.capabilities,
            autoAcceptHandoffs: spec.agent.autoAcceptHandoffs,
          }),
        },
      );
      machine.agent = agentRes.agent;

      addCardUri(machine, agentRes.inviteCard);
    }

    // 3. Export each machine's human invite card (best effort across daemon variants).
    for (const machine of allMachines) {
      const humanCard = await exportInviteCard(machine);
      addCardUri(machine, humanCard ?? undefined);
    }

    // 4. Cross-import invite cards on every machine (Carol keeps the manual gate).
    for (const target of allMachines) {
      for (const source of allMachines) {
        if (source.name === target.name) continue;
        for (const uri of source.cardUris) {
          await rawJson(target, '/api/contacts/import-card', {
            method: 'POST',
            body: JSON.stringify({
              uri,
              trustLevel: 'trusted',
              autoAcceptHandoffs: target.autoAcceptImportedHandoffs,
            }),
          });
        }
      }
    }

    // 5. Create named teams on their owning machines.
    const coreSquadMembers = [machines.alice, machines.bob, machines.carol];
    const coreSquad = await createTeam(machines.alice, {
      handle: '@core-squad',
      displayName: 'Core Squad',
      members: coreSquadMembers,
    });

    const opsSquadMembers = [machines.dave, machines.eve];
    const opsSquad = await createTeam(machines.dave, {
      handle: '@ops-squad',
      displayName: 'Ops Squad',
      members: opsSquadMembers,
    });

    // 6. Mirror the named teams onto the machines of their members so that a
    //    `kind: 'team'` item (e.g. Core Squad -> Bob) expands into the correct
    //    member inbox on the receiving daemon, not just on the owner machine.
    await mirrorTeamTo(
      coreSquad,
      { handle: '@core-squad', displayName: 'Core Squad', members: coreSquadMembers },
      [machines.bob, machines.carol],
    );
    await mirrorTeamTo(
      opsSquad,
      { handle: '@ops-squad', displayName: 'Ops Squad', members: opsSquadMembers },
      [machines.eve],
    );

    return {
      hub,
      machines,
      allMachines,
      coreSquad,
      opsSquad,
      settle,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
