// SPDX-License-Identifier: GPL-3.0-or-later
//
// Bridge between DKG Mini and a local OriginTrail DKG V10 node (`@origintrail-official/dkg`
// 10.1.x). Request and response shapes follow the node's own routes:
//   GET  /api/status (public)            node identity (peerId) without credentials
//   GET  /api/info                       authenticated liveness + identity
//   GET  /api/context-graph/exists       team graph presence
//   POST /api/context-graph/create       local (unregistered, free) curated team graph
//   POST /api/context-graph/{id}/sign-join | request-join | approve-join, GET join-requests
//   POST /api/knowledge-assets           create + write + seal (+ `alsoShareSwm`) from `quads`
//   POST /api/knowledge-assets/{n}/wm/discard   reopen a sealed WM mirror before rewriting it
//   GET  /api/knowledge-assets/{n}/wm/quads     read back a WM asset
//   POST /api/query                      SPARQL over `view: "shared-working-memory"`
//   POST /api/knowledge-assets/{n}/vm/publish-async, GET /api/publisher/job
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DkgStatusSchema,
  VmAnchorStateSchema,
  WorkspaceItemSchema,
  type ActorIdentity,
  type DaemonWsEvent,
  type DkgStatus,
  type HandoffRun,
  type ServiceHealthState,
  type VmAnchorState,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import {
  SwmWirePacketSchema,
  decryptSwmPayload,
  encryptSwmPayload,
  type SwmSubGraph,
  type SwmWirePacket,
} from '@dkg-mini/shared/crypto';
import type { FetchLike } from '../ai/parser.js';
import type { DaemonConfig } from '../config.js';
import type { DaemonStore, SyncOpType, SyncQueueEntry } from '../db.js';
import type { SwmAntiSpamGuard } from '../security/antispam.js';
import { BlackboxGuard, maxFindingSeverity } from '../security/blackbox.js';
import { DkgRequestError, asDkgError, classifyHttpFailure, syncRetryDelayMs } from './errors.js';
import {
  SWM_PREDICATES,
  buildSwmPacketQuads,
  buildWorkspaceItemQuads,
  parseRdfLiteral,
  type DkgQuad,
} from './rdf.js';

export { DkgRequestError } from './errors.js';
export * from './rdf.js';

export function mapModeToSubGraph(mode: WorkspaceMode): SwmSubGraph {
  switch (mode) {
    case 'message':
      return 'chat';
    case 'plan':
    case 'handoff':
      return 'tasks';
    case 'note':
    case 'sticky':
    case 'reminder':
      return 'decisions';
  }
}

/** JSON-LD view of an item (kept for API consumers; the node itself receives {@link buildWorkspaceItemQuads}). */
export function buildWorkspaceItemJsonLd(item: WorkspaceItem): Record<string, unknown> {
  const isAction = item.mode === 'plan' || item.mode === 'handoff' || item.mode === 'message';
  return {
    '@context': 'https://schema.org/',
    '@type': isAction ? 'Action' : 'NoteDigitalDocument',
    '@id': `urn:dkg-mini:item:${item.id}`,
    identifier: item.id,
    name: item.title,
    text: item.body,
    dateCreated: item.createdAt,
    dateModified: item.updatedAt,
    ...(item.dueAt ? { scheduledTime: item.dueAt } : {}),
    author: {
      '@type': item.senderKind === 'agent' ? 'SoftwareApplication' : 'Person',
      identifier: item.senderId,
      alternateName: item.senderHandle,
    },
    ...(item.recipient
      ? {
          recipient: {
            '@type': item.recipient.kind === 'agent' ? 'SoftwareApplication' : 'Person',
            identifier: item.recipient.actorId ?? item.recipient.handle,
            alternateName: item.recipient.handle,
          },
        }
      : {}),
    additionalType: `dkg-mini:${item.mode}`,
    actionStatus: item.status,
  };
}

/** The literal default in config.ts; treated as "not configured" so installs get a unique graph. */
const LEGACY_DEFAULT_CONTEXT_GRAPH_ID = 'dkg-mini-team';
const PROBE_TIMEOUT_MS = 2_500;
/** A probe result younger than this is reused by every caller. */
const PROBE_REUSE_MS = 2_000;
/** Minimum spacing between probes while the node is unreachable (#131). */
const OFFLINE_PROBE_SPACING_MS = 10_000;
const WRITE_TIMEOUT_MS = 15_000;
const QUERY_TIMEOUT_MS = 10_000;
const SWM_PAGE_SIZE = 100;
const SWM_MAX_PAGES_PER_POLL = 20;
/** Re-read window behind the cursor, to tolerate sender clock skew and gossip delay. */
const SWM_CURSOR_OVERLAP_MS = 15 * 60_000;
const TEAM_INVITE_PREFIX = 'dkgmini-team:v1:';

export type DkgTeamRole = 'curator' | 'member' | 'pending';

export interface DkgTeamInvite {
  contextGraphId: string;
  curatorPeerId: string;
}

export interface DkgBridgeOptions {
  store: DaemonStore;
  config: DaemonConfig;
  broadcast: (event: DaemonWsEvent) => void;
  guard?: BlackboxGuard;
  antiSpam?: SwmAntiSpamGuard;
  fetchFn?: FetchLike;
  onAutoAcceptHandoff?: (item: WorkspaceItem) => void;
  passphraseResolver?: () => string;
  /**
   * Home directory of the local DKG node (`DKG_HOME`, default `~/.dkg`). Its `api.port` and
   * `auth.token` files are the proof used for zero-setup connection and port rediscovery.
   * `null` disables the lookup.
   */
  nodeHomeDir?: string | null;
}

export interface DkgSyncSummary {
  status: DkgStatus;
  flushed: number;
  pulled: number;
}

interface QueuedWmPayload {
  kind: 'wm';
  itemId: string;
}
interface QueuedSwmPayload {
  kind: 'swm';
  packet: SwmWirePacket;
}
type QueuedPayload = QueuedWmPayload | QueuedSwmPayload;

interface ProbeResult {
  reachable: boolean;
  authorized: boolean;
  isDkgNode: boolean;
  peerId?: string;
  version?: string;
  error?: string;
}

interface LocalNodeHome {
  port?: number;
  token?: string;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function normalizeOrigin(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    const host = isLoopbackHost(u.hostname) ? '127.0.0.1' : u.hostname.toLowerCase();
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return `${u.protocol}//${host}:${port}`;
  } catch {
    return undefined;
  }
}

/** Plaintext HTTP is only allowed to a node on this machine (#93). */
export function isAllowedNodeUrl(raw: string): { ok: boolean; reason?: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: `Invalid DKG node URL: ${raw}` };
  }
  if (u.protocol === 'https:') return { ok: true };
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return { ok: true };
  return {
    ok: false,
    reason: `Refusing to talk to ${u.origin} over plaintext HTTP: a non-local DKG node needs https://`,
  };
}

function readLocalNodeHome(dir: string | null | undefined): LocalNodeHome {
  if (!dir) return {};
  const out: LocalNodeHome = {};
  try {
    const port = Number.parseInt(fs.readFileSync(path.join(dir, 'api.port'), 'utf8').trim(), 10);
    if (Number.isInteger(port) && port > 0 && port < 65536) out.port = port;
  } catch {
    // no running node recorded
  }
  try {
    const token = fs
      .readFileSync(path.join(dir, 'auth.token'), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    if (token) out.token = token;
  } catch {
    // auth disabled or file unreadable
  }
  return out;
}

export function encodeTeamInvite(invite: DkgTeamInvite): string {
  const json = JSON.stringify({ cg: invite.contextGraphId, curator: invite.curatorPeerId });
  return `${TEAM_INVITE_PREFIX}${Buffer.from(json, 'utf8').toString('base64url')}`;
}

export function decodeTeamInvite(code: string): DkgTeamInvite {
  const trimmed = code.trim();
  if (!trimmed.startsWith(TEAM_INVITE_PREFIX)) throw new Error('Not a DKG Mini team invite');
  const parsed = JSON.parse(
    Buffer.from(trimmed.slice(TEAM_INVITE_PREFIX.length), 'base64url').toString('utf8'),
  ) as { cg?: unknown; curator?: unknown };
  if (typeof parsed.cg !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(parsed.cg)) {
    throw new Error('Invite has an invalid context graph id');
  }
  if (typeof parsed.curator !== 'string' || !/^12D3KooW[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(parsed.curator)) {
    throw new Error('Invite has an invalid curator peer id');
  }
  return { contextGraphId: parsed.cg, curatorPeerId: parsed.curator };
}

export class DkgBridge {
  private readonly store: DaemonStore;
  private readonly config: DaemonConfig;
  private readonly broadcast: (event: DaemonWsEvent) => void;
  private readonly guard: BlackboxGuard;
  private readonly antiSpam?: SwmAntiSpamGuard;
  private readonly fetchFn: FetchLike;
  private readonly onAutoAcceptHandoff?: (item: WorkspaceItem) => void;
  private readonly passphraseResolver?: () => string;
  private readonly nodeHomeDir: string | null;
  private pollTimer: NodeJS.Timeout | undefined;
  private lastStatus: DkgStatus;
  /** A rediscovered URL lives in memory only and is never written over the user's setting (#87). */
  private discoveredApiUrl: string | undefined;
  /** Base URL for which `discoveredApiUrl` was found; changing `dkgApiUrl` invalidates it. */
  private discoveredForBaseUrl: string | undefined;
  private lastProbe: ProbeResult = { reachable: false, authorized: false, isDkgNode: false };
  private lastProbeAt = 0;
  private lastProbeUrl: string | undefined;
  private contextGraphReadyFor: string | undefined;
  private teamWaitReason: string | undefined;
  private lastWriteError: string | undefined;
  private lastPollError: string | undefined;
  private lastWriteOkAt: string | undefined;
  private lastPollOkAt: string | undefined;
  private statusInFlight: Promise<DkgStatus> | undefined;
  private flushInFlight: Promise<number> | undefined;
  private syncInFlight: Promise<DkgSyncSummary> | undefined;

  constructor(options: DkgBridgeOptions) {
    this.store = options.store;
    this.config = options.config;
    this.broadcast = options.broadcast;
    this.guard = options.guard ?? new BlackboxGuard();
    this.antiSpam = options.antiSpam;
    this.fetchFn = options.fetchFn ?? fetch;
    this.onAutoAcceptHandoff = options.onAutoAcceptHandoff;
    this.passphraseResolver = options.passphraseResolver;
    this.nodeHomeDir =
      options.nodeHomeDir === undefined
        ? process.env.DKG_HOME?.trim() || path.join(os.homedir(), '.dkg')
        : options.nodeHomeDir;
    this.lastStatus = DkgStatusSchema.parse({
      connected: false,
      url: this.getApiUrl(),
      contextGraphId: this.getContextGraphId(),
      queuedSyncCount: this.store.countSyncQueue(),
      deadLetterCount: this.store.countDeadSyncQueue(),
      healthState: 'offline',
      summary: 'DKG node health not checked yet',
      checkedAt: new Date().toISOString(),
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  public startPolling(intervalMs = this.config.dkgPollMs): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.syncNow().catch(() => {});
    }, intervalMs);
    this.pollTimer.unref();
    void this.syncNow().catch(() => {});
  }

  public stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  // ---------------------------------------------------------------------------
  // Status (#86, #92)
  // ---------------------------------------------------------------------------

  /** Last known status; never touches the network. */
  public getCachedStatus(): DkgStatus {
    return this.composeStatus(this.lastStatus.checkedAt);
  }

  /**
   * Probes the node (single-flight, bounded by the probe timeout). Callers within
   * {@link PROBE_REUSE_MS} share the last result, and an unreachable node is probed at most every
   * {@link OFFLINE_PROBE_SPACING_MS}, so the supervisor, the sync timer and the UI never stack
   * connection attempts (#131). `force` bypasses both (manual repair).
   */
  public async checkStatus(options: { force?: boolean } = {}): Promise<DkgStatus> {
    if (this.statusInFlight) return this.statusInFlight;
    const age = Date.now() - this.lastProbeAt;
    const spacing = this.lastProbe.reachable ? PROBE_REUSE_MS : OFFLINE_PROBE_SPACING_MS;
    if (!options.force && this.lastProbeAt > 0 && age < spacing && this.lastProbeUrl === this.getApiUrl()) {
      // Same probe, but write/poll/queue state may have changed since it was taken.
      return this.publishStatus(this.composeStatus(this.lastStatus.checkedAt));
    }
    this.statusInFlight = (async () => {
      try {
        this.lastProbeUrl = this.getApiUrl();
        this.lastProbe = await this.probe(this.lastProbeUrl);
        this.lastProbeAt = Date.now();
        if (this.lastProbe.authorized && this.contextGraphReadyFor !== this.getContextGraphId()) {
          // Reachable node: settle the team graph now so the state says what is actually wrong.
          await this.ensureContextGraph();
        }
        return this.publishStatus(this.composeStatus(new Date().toISOString()));
      } finally {
        this.statusInFlight = undefined;
      }
    })();
    return this.statusInFlight;
  }

  private publishStatus(next: DkgStatus): DkgStatus {
    const prev = this.lastStatus;
    this.lastStatus = next;
    if (
      prev.connected !== next.connected ||
      prev.healthState !== next.healthState ||
      prev.summary !== next.summary ||
      prev.queuedSyncCount !== next.queuedSyncCount ||
      prev.deadLetterCount !== next.deadLetterCount
    ) {
      this.broadcast({ type: 'dkg_status', status: next });
    }
    return next;
  }

  private composeStatus(checkedAt: string): DkgStatus {
    const probe = this.lastProbe;
    const queued = this.store.countSyncQueue();
    const dead = this.store.countDeadSyncQueue();
    const contextGraphId = this.getContextGraphId();
    const cgReady = this.contextGraphReadyFor === contextGraphId;
    const role = this.getTeamRole();
    const connected = probe.reachable && probe.isDkgNode && probe.authorized;

    let healthState: ServiceHealthState;
    let summary: string;
    let lastError: string | undefined;
    if (!probe.reachable || !probe.isDkgNode) {
      healthState = queued > 0 ? 'degraded' : 'offline';
      summary =
        queued > 0
          ? `DKG node unreachable · ${queued} item(s) waiting in the offline queue`
          : 'DKG node unreachable';
      lastError = probe.error ?? 'DKG node unreachable';
    } else if (!probe.authorized) {
      healthState = 'degraded';
      summary = 'DKG node rejected the API token';
      lastError = probe.error;
    } else if (!cgReady) {
      healthState = 'degraded';
      summary = this.teamWaitReason ?? 'Preparing the team context graph on the DKG node';
      lastError = this.teamWaitReason;
    } else if (this.lastWriteError || this.lastPollError) {
      healthState = 'degraded';
      summary = this.lastWriteError
        ? 'DKG node reachable · writes failing'
        : 'DKG node reachable · receiving team items failing';
      lastError = this.lastWriteError ?? this.lastPollError;
    } else if (dead > 0) {
      healthState = 'degraded';
      summary = `DKG node reachable · ${dead} item(s) rejected by the node`;
    } else {
      healthState = 'running';
      summary = queued > 0 ? `DKG node reachable · syncing ${queued} item(s)` : 'DKG node reachable';
    }

    return DkgStatusSchema.parse({
      connected,
      url: this.getApiUrl(),
      ...(probe.peerId ? { peerId: probe.peerId } : {}),
      contextGraphId,
      queuedSyncCount: queued,
      deadLetterCount: dead,
      contextGraphReady: cgReady,
      ...(role ? { teamRole: role } : {}),
      ...(probe.version ? { nodeVersion: probe.version } : {}),
      ...(lastError ? { lastError } : {}),
      ...(this.lastWriteOkAt ? { lastWriteOkAt: this.lastWriteOkAt } : {}),
      ...(this.lastPollOkAt ? { lastPollOkAt: this.lastPollOkAt } : {}),
      healthState,
      summary,
      checkedAt,
    });
  }

  /** One authenticated request; tells unreachable, wrong service, wrong node and bad token apart. */
  private async probe(baseUrl: string): Promise<ProbeResult> {
    const policy = isAllowedNodeUrl(baseUrl);
    if (!policy.ok) {
      return { reachable: false, authorized: false, isDkgNode: false, error: policy.reason };
    }
    let res: Response;
    try {
      res = await this.requestUrl(baseUrl, '/api/info', { method: 'GET' }, PROBE_TIMEOUT_MS);
    } catch (err) {
      return { reachable: false, authorized: false, isDkgNode: false, error: asDkgError(err).message };
    }
    if (res.status === 401 || res.status === 403) {
      // /api/status is public on the node: use it to tell "our node, bad token" from "not a node".
      const pub = await this.publicIdentity(baseUrl);
      return {
        reachable: true,
        authorized: false,
        isDkgNode: Boolean(pub?.peerId),
        ...(pub?.peerId ? { peerId: pub.peerId } : {}),
        error: pub?.peerId
          ? `DKG node at ${baseUrl} rejected the API token (HTTP ${res.status}); set DKG_AUTH_TOKEN or DKG_HOME`
          : `Service at ${baseUrl} is not a DKG node (HTTP ${res.status})`,
      };
    }
    const body = await this.readJson(res);
    const peerId = typeof body?.peerId === 'string' ? body.peerId : undefined;
    if (!res.ok || !peerId) {
      return {
        reachable: true,
        authorized: false,
        isDkgNode: false,
        error: `Service at ${baseUrl} is not a DKG node (GET /api/info answered HTTP ${res.status})`,
      };
    }
    const pinned = this.getPinnedPeerId();
    if (pinned && pinned !== peerId) {
      return {
        reachable: true,
        authorized: false,
        isDkgNode: false,
        peerId,
        error: `DKG node identity changed: expected ${pinned}, got ${peerId}. Change the node URL in settings to switch nodes.`,
      };
    }
    if (!pinned) this.pinPeerId(peerId);
    return {
      reachable: true,
      authorized: true,
      isDkgNode: true,
      peerId,
      ...(typeof body?.version === 'string' ? { version: body.version } : {}),
    };
  }

  private async publicIdentity(baseUrl: string): Promise<{ peerId?: string; version?: string } | undefined> {
    try {
      const res = await this.requestUrl(baseUrl, '/api/status', { method: 'GET' }, PROBE_TIMEOUT_MS, {
        withToken: false,
      });
      if (!res.ok) return undefined;
      const body = (await this.readJson(res)) ?? {};
      return {
        ...(typeof body.peerId === 'string' ? { peerId: body.peerId } : {}),
        ...(typeof body.version === 'string' ? { version: body.version } : {}),
      };
    } catch {
      return undefined;
    }
  }

  // ---------------------------------------------------------------------------
  // Node identity pinning and rediscovery (#87)
  // ---------------------------------------------------------------------------

  /** The URL the user chose (setting) or configured (env); rediscovery never changes it. */
  private getBaseApiUrl(): string {
    const stored = this.store.getSetting('dkgApiUrl')?.trim();
    return (stored || this.config.dkgApiUrl).replace(/\/+$/, '');
  }

  private getApiUrl(): string {
    const base = this.getBaseApiUrl();
    if (this.discoveredApiUrl && this.discoveredForBaseUrl === base) return this.discoveredApiUrl;
    return base;
  }

  private getPinnedPeerId(): string | undefined {
    const raw = this.store.getSetting('dkgNodePin');
    if (!raw) return undefined;
    try {
      const pin = JSON.parse(raw) as { baseUrl?: string; peerId?: string };
      // The pin belongs to the node URL the user chose; choosing another URL starts a new pin.
      return pin.baseUrl === this.getBaseApiUrl() ? pin.peerId : undefined;
    } catch {
      return undefined;
    }
  }

  private pinPeerId(peerId: string): void {
    this.store.setSetting('dkgNodePin', JSON.stringify({ baseUrl: this.getBaseApiUrl(), peerId }));
  }

  /**
   * Looks for the local node through its own home directory (`api.port`). A candidate is accepted
   * only if its public identity matches the pinned peer id (or, before any pin exists, because the
   * node itself wrote that port). Nothing else on the machine is probed and no token is sent before
   * acceptance.
   */
  private async rediscoverLocalNode(actions: string[]): Promise<boolean> {
    let baseUrl: URL;
    try {
      baseUrl = new URL(this.getBaseApiUrl());
    } catch {
      return false;
    }
    if (!isLoopbackHost(baseUrl.hostname)) return false;
    const home = readLocalNodeHome(this.nodeHomeDir);
    if (!home.port) return false;
    const candidate = `http://127.0.0.1:${home.port}`;
    if (normalizeOrigin(candidate) === normalizeOrigin(this.getApiUrl())) return false;
    const identity = await this.publicIdentity(candidate);
    if (!identity?.peerId) return false;
    const pinned = this.getPinnedPeerId();
    if (pinned && pinned !== identity.peerId) {
      actions.push(`rejected-local-node-port-${home.port}-identity-mismatch`);
      return false;
    }
    this.discoveredApiUrl = candidate;
    this.discoveredForBaseUrl = this.getBaseApiUrl();
    actions.push(`rediscovered-local-node-port-${home.port}`);
    return true;
  }

  /** Token only for the origin it belongs to: env token for the configured URL, node-home token for the node's own port. */
  private tokenFor(baseUrl: string): string | undefined {
    const origin = normalizeOrigin(baseUrl);
    if (!origin) return undefined;
    if (this.config.dkgAuthToken && origin === normalizeOrigin(this.config.dkgApiUrl)) {
      return this.config.dkgAuthToken;
    }
    let configuredLoopback = false;
    try {
      configuredLoopback = isLoopbackHost(new URL(this.getBaseApiUrl()).hostname);
    } catch {
      configuredLoopback = false;
    }
    if (configuredLoopback) {
      const home = readLocalNodeHome(this.nodeHomeDir);
      if (home.token && home.port && origin === normalizeOrigin(`http://127.0.0.1:${home.port}`)) {
        return home.token;
      }
    }
    return undefined;
  }

  public async repair(): Promise<{
    repaired: boolean;
    status: DkgStatus;
    state: ServiceHealthState;
    summary: string;
    detail?: string;
    actions: string[];
  }> {
    const actions: string[] = [];
    if (this.discoveredApiUrl) {
      // Prefer the URL the user chose whenever it works again.
      const atBase = await this.probe(this.getBaseApiUrl());
      if (atBase.reachable && atBase.authorized) {
        this.discoveredApiUrl = undefined;
        this.discoveredForBaseUrl = undefined;
        actions.push('back-on-configured-url');
      }
    }
    let status = await this.checkStatus({ force: true });
    if (!status.connected && (await this.rediscoverLocalNode(actions))) {
      status = await this.checkStatus({ force: true });
    }
    if (status.connected) {
      if (await this.ensureContextGraph(actions)) {
        const flushed = await this.flushSyncQueue().catch(() => 0);
        if (flushed > 0) actions.push(`flushed-${flushed}`);
      }
      status = this.publishStatus(this.composeStatus(new Date().toISOString()));
    }
    const state = status.healthState ?? (status.connected ? 'running' : 'offline');
    return {
      repaired: state === 'running',
      status,
      state,
      summary: status.summary ?? (status.connected ? 'DKG node reachable' : 'DKG node unreachable'),
      ...(status.lastError ? { detail: status.lastError } : {}),
      actions,
    };
  }

  // ---------------------------------------------------------------------------
  // Team context graph (#84)
  // ---------------------------------------------------------------------------

  public getContextGraphId(): string {
    const stored = this.store.getSetting('dkgContextGraphId')?.trim();
    if (stored) return stored;
    const configured = this.config.dkgContextGraphId?.trim();
    if (configured && (configured !== LEGACY_DEFAULT_CONTEXT_GRAPH_ID || process.env.DKG_CONTEXT_GRAPH_ID)) {
      return configured;
    }
    // A fresh install gets its own graph id so unrelated teams never share a gossip topic.
    const generated = `dkg-mini-${crypto.randomBytes(6).toString('hex')}`;
    this.store.setSetting('dkgContextGraphId', generated);
    return generated;
  }

  public getTeamRole(): DkgTeamRole | undefined {
    const role = this.store.getSetting('dkgTeamRole');
    return role === 'curator' || role === 'member' || role === 'pending' ? role : undefined;
  }

  /**
   * Makes sure the team context graph exists on the node: a fresh install creates its own local,
   * curated (invite-only) graph; a node that asked to join waits until the curator approves.
   */
  public async ensureContextGraph(actions: string[] = []): Promise<boolean> {
    const cg = this.getContextGraphId();
    if (this.contextGraphReadyFor === cg) return true;
    let exists = false;
    try {
      const res = await this.request(
        `/api/context-graph/exists?id=${encodeURIComponent(cg)}`,
        { method: 'GET' },
        PROBE_TIMEOUT_MS * 2,
      );
      const body = (await this.readJson(res)) ?? {};
      if (!res.ok) throw this.httpError('context graph lookup', res.status, body);
      exists = body.exists === true;
    } catch (err) {
      this.teamWaitReason = `Could not check the team context graph: ${asDkgError(err).message}`;
      return false;
    }

    const role = this.getTeamRole();
    if (exists) {
      if (role === 'pending') {
        this.store.setSetting('dkgTeamRole', 'member');
        actions.push('team-join-approved');
      } else if (!role) {
        this.store.setSetting('dkgTeamRole', 'curator');
      }
      this.contextGraphReadyFor = cg;
      this.teamWaitReason = undefined;
      return true;
    }
    if (role === 'pending' || role === 'member') {
      this.teamWaitReason =
        role === 'pending'
          ? 'Waiting for the team curator to approve this node'
          : `Team context graph ${cg} is missing on this node; ask the curator to re-invite it`;
      return false;
    }

    try {
      const res = await this.request(
        '/api/context-graph/create',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // accessPolicy 1 = curated: only invited peers receive the team's SWM gossip.
          // register:false keeps the graph off chain (free, no wallet funds needed).
          body: JSON.stringify({ id: cg, name: cg, accessPolicy: 1, register: false }),
        },
        WRITE_TIMEOUT_MS,
      );
      const body = (await this.readJson(res)) ?? {};
      if (!res.ok) throw this.httpError('context graph create', res.status, body);
    } catch (err) {
      this.teamWaitReason = `Could not create the team context graph: ${asDkgError(err).message}`;
      return false;
    }
    this.store.setSetting('dkgTeamRole', 'curator');
    this.contextGraphReadyFor = cg;
    this.teamWaitReason = undefined;
    actions.push('created-context-graph');
    return true;
  }

  private async requireContextGraph(): Promise<void> {
    if (this.contextGraphReadyFor === this.getContextGraphId()) return;
    if (!(await this.ensureContextGraph())) {
      // No HTTP status: queued without backoff, flushed as soon as the graph is ready.
      throw new DkgRequestError(this.teamWaitReason ?? 'Team context graph not ready', 'transient');
    }
  }

  /** Invite code for another DKG Mini node; only the curator of the team graph can issue one. */
  public async createTeamInvite(): Promise<{ inviteCode: string; contextGraphId: string; curatorPeerId: string }> {
    const status = await this.checkStatus();
    if (!status.connected || !status.peerId) throw new DkgRequestError('DKG node unreachable', 'transient');
    if (!(await this.ensureContextGraph())) {
      throw new DkgRequestError(this.teamWaitReason ?? 'Team context graph not ready', 'transient');
    }
    if (this.getTeamRole() !== 'curator') {
      throw new DkgRequestError('Only the team curator can create invites', 'permanent', 403);
    }
    const invite = { contextGraphId: this.getContextGraphId(), curatorPeerId: status.peerId };
    return { inviteCode: encodeTeamInvite(invite), ...invite };
  }

  /** Asks the curator's node to admit this node to the team graph (signed by the local node). */
  public async joinTeam(inviteCode: string): Promise<{ contextGraphId: string; status: string }> {
    const invite = decodeTeamInvite(inviteCode);
    const status = await this.checkStatus();
    if (!status.connected) throw new DkgRequestError('DKG node unreachable', 'transient');
    if (status.peerId === invite.curatorPeerId) {
      throw new DkgRequestError('This node is the curator of that team', 'permanent', 400);
    }
    const cgPath = encodeURIComponent(invite.contextGraphId);
    const signRes = await this.request(`/api/context-graph/${cgPath}/sign-join`, { method: 'POST' }, WRITE_TIMEOUT_MS);
    const signed = (await this.readJson(signRes)) ?? {};
    if (!signRes.ok || !signed.delegation) throw this.httpError('sign join request', signRes.status, signed);
    const reqRes = await this.request(
      `/api/context-graph/${cgPath}/request-join`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delegation: signed.delegation, curatorPeerId: invite.curatorPeerId }),
      },
      WRITE_TIMEOUT_MS * 2,
    );
    const requested = (await this.readJson(reqRes)) ?? {};
    if (!reqRes.ok) throw this.httpError('send join request', reqRes.status, requested);
    this.store.setSetting('dkgContextGraphId', invite.contextGraphId);
    this.store.setSetting('dkgTeamRole', 'pending');
    this.store.deleteSetting(this.cursorKey(invite.contextGraphId));
    this.contextGraphReadyFor = undefined;
    this.teamWaitReason = 'Waiting for the team curator to approve this node';
    this.publishStatus(this.composeStatus(new Date().toISOString()));
    return {
      contextGraphId: invite.contextGraphId,
      status: typeof requested.status === 'string' ? requested.status : 'pending',
    };
  }

  public async listJoinRequests(): Promise<unknown[]> {
    const cg = encodeURIComponent(this.getContextGraphId());
    const res = await this.request(`/api/context-graph/${cg}/join-requests`, { method: 'GET' }, WRITE_TIMEOUT_MS);
    const body = (await this.readJson(res)) ?? {};
    if (!res.ok) throw this.httpError('list join requests', res.status, body);
    return Array.isArray(body.requests) ? body.requests : [];
  }

  public async approveJoinRequest(agentAddress: string): Promise<Record<string, unknown>> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(agentAddress)) {
      throw new DkgRequestError('agentAddress must be a 0x-prefixed 20-byte address', 'permanent', 400);
    }
    const cg = encodeURIComponent(this.getContextGraphId());
    const res = await this.request(
      `/api/context-graph/${cg}/approve-join`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentAddress }) },
      WRITE_TIMEOUT_MS,
    );
    const body = (await this.readJson(res)) ?? {};
    if (!res.ok) throw this.httpError('approve join request', res.status, body);
    // The new member's node needs this node's public encryption key before its own shares can be
    // sealed for the team; the node otherwise republishes its profile only about every 20 minutes.
    // Best effort: needs a node-admin token (the node's own auth.token is one).
    try {
      await this.request('/api/agent/publish-profile', { method: 'POST' }, WRITE_TIMEOUT_MS);
    } catch {
      // the member retries its shares from the queue until the profile arrives
    }
    return body;
  }

  // ---------------------------------------------------------------------------
  // Publishing (#80, #93)
  // ---------------------------------------------------------------------------

  public async publishItem(item: WorkspaceItem): Promise<void> {
    // Private items never leave this machine (#93).
    if (item.visibility === 'private') return;
    const settings = this.store.getRuntimeSettings(this.config);
    if (settings.autoSyncDkg && this.isLocalNode()) {
      // The readable Working Memory mirror goes only to a node on this machine.
      await this.publishToWm(item);
    }
    if (item.visibility === 'team_swm' || item.visibility === 'verifiable_vm') {
      await this.publishToSwm(item);
    }
  }

  private isLocalNode(): boolean {
    try {
      return isLoopbackHost(new URL(this.getApiUrl()).hostname);
    } catch {
      return false;
    }
  }

  public wmAssetName(itemId: string): string {
    return `dkg-mini-${itemId}`;
  }

  /** Writes the item's quads to the node's Working Memory; on failure queues the item id (not its text). */
  public async publishToWm(item: WorkspaceItem): Promise<boolean> {
    if (item.visibility === 'private') return false;
    try {
      await this.requireContextGraph();
      await this.sendWm(item);
      this.noteWriteOk();
      return true;
    } catch (err) {
      const e = asDkgError(err);
      this.store.enqueueSync('wm_publish', { kind: 'wm', itemId: item.id } satisfies QueuedWmPayload, item.id);
      this.noteWriteFailure(e);
      return false;
    }
  }

  private async sendWm(item: WorkspaceItem): Promise<void> {
    const name = this.wmAssetName(item.id);
    const quads = buildWorkspaceItemQuads(item);
    const body = JSON.stringify({ name, contextGraphId: this.getContextGraphId(), quads });
    const create = () =>
      this.request(
        '/api/knowledge-assets',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
        WRITE_TIMEOUT_MS,
      );
    let res = await create();
    let parsed = (await this.readJson(res)) ?? {};
    if ((res.status === 400 || res.status === 409) && parsed.code === 'KA_ASSERTION_ALREADY_FINALIZED') {
      // The mirror of an earlier version is sealed: discard that unpublished draft, then rewrite.
      const discard = await this.request(
        `/api/knowledge-assets/${encodeURIComponent(name)}/wm/discard`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contextGraphId: this.getContextGraphId() }),
        },
        WRITE_TIMEOUT_MS,
      );
      const discardBody = (await this.readJson(discard)) ?? {};
      if (!discard.ok) throw this.httpError('WM discard', discard.status, discardBody);
      res = await create();
      parsed = (await this.readJson(res)) ?? {};
    }
    if (!res.ok) throw this.httpError('WM write', res.status, parsed);
    if (typeof parsed.written === 'number' && parsed.written !== quads.length) {
      throw new DkgRequestError(
        `DKG node stored ${parsed.written} of ${quads.length} quads for ${name}`,
        'transient',
        res.status,
      );
    }
  }

  /** Reads a WM asset back from the node (used by tests and diagnostics). */
  public async readWmQuads(itemId: string): Promise<DkgQuad[]> {
    const name = encodeURIComponent(this.wmAssetName(itemId));
    const cg = encodeURIComponent(this.getContextGraphId());
    const res = await this.request(
      `/api/knowledge-assets/${name}/wm/quads?contextGraphId=${cg}`,
      { method: 'GET' },
      QUERY_TIMEOUT_MS,
    );
    const body = (await this.readJson(res)) ?? {};
    if (!res.ok) throw this.httpError('WM read', res.status, body);
    return Array.isArray(body.quads) ? (body.quads as DkgQuad[]) : [];
  }

  private getTeamSwmPassphrase(): string {
    const resolved = this.passphraseResolver?.().trim();
    return resolved || this.config.teamSwmPassphrase;
  }

  public createEncryptedSwmPacket(item: WorkspaceItem): SwmWirePacket {
    const subGraph = mapModeToSubGraph(item.mode);
    const encrypted = encryptSwmPayload(JSON.stringify(item), this.getTeamSwmPassphrase());
    const self = this.store.getSelfIdentity();
    const isLocalOrigin = this.store.isSelfOrOwnedActor(item.senderId);
    const packetSender = isLocalOrigin
      ? { senderId: item.senderId, senderHandle: item.senderHandle, senderKind: item.senderKind }
      : { senderId: self.actorId, senderHandle: self.handle, senderKind: self.kind };
    const allRecipients = [
      ...(item.recipient ? [item.recipient] : []),
      ...(item.recipients ?? []),
    ];
    const primaryRecipient = allRecipients[0];
    const recipientIdSet = new Set<string>();
    const recipientHandlesByKey = new Map<string, string>();
    for (const recipient of allRecipients) {
      if (recipient.actorId) {
        recipientIdSet.add(recipient.actorId);
      }
      if (recipient.handle) {
        const handleKey = recipient.handle.toLowerCase();
        if (!recipientHandlesByKey.has(handleKey)) {
          recipientHandlesByKey.set(handleKey, recipient.handle);
        }
      }
    }
    const recipientIds = Array.from(recipientIdSet);
    const recipientHandles = Array.from(recipientHandlesByKey.values());

    return SwmWirePacketSchema.parse({
      packetId: `swm_${item.id}_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
      mode: item.mode,
      subGraph,
      ...packetSender,
      recipientId: primaryRecipient?.actorId,
      recipientHandle: primaryRecipient?.handle,
      recipientKind: primaryRecipient?.kind,
      ...(recipientIds.length > 0 ? { recipientIds } : {}),
      ...(recipientHandles.length > 0 ? { recipientHandles } : {}),
      timestamp: item.updatedAt,
      encrypted,
    });
  }

  public async publishToSwm(item: WorkspaceItem): Promise<boolean> {
    const packet = this.createEncryptedSwmPacket(item);
    return this.sendOrQueueSwm('swm_publish', packet, item.id);
  }

  public async publishHandoffStatusToSwm(run: HandoffRun, item: WorkspaceItem): Promise<boolean> {
    if (item.visibility === 'private') return false;
    const candidate = this.store.findActorByHandleOrId(run.targetActorId ?? run.targetHandle);
    const localExecutor =
      candidate && candidate.trustLevel === 'self' ? candidate : this.store.getSelfIdentity();

    const statusItem: WorkspaceItem = {
      ...item,
      senderId: localExecutor.actorId,
      senderHandle: localExecutor.handle,
      senderKind: localExecutor.kind,
      recipient: {
        kind: item.senderKind,
        actorId: item.senderId,
        handle: item.senderHandle,
      },
      status:
        run.status === 'completed'
          ? 'done'
          : run.status === 'failed' || run.status === 'circuit_broken' || run.status === 'rejected'
            ? 'failed'
            : run.status === 'running'
              ? 'running'
              : 'accepted',
      updatedAt: run.updatedAt,
    };
    const packet = this.createEncryptedSwmPacket(statusItem);
    return this.sendOrQueueSwm('swm_status', packet, item.id);
  }

  private async sendOrQueueSwm(op: SyncOpType, packet: SwmWirePacket, itemId: string): Promise<boolean> {
    // Our own packets come back from the SWM view; never import them.
    this.store.markSeenSwmPacket(packet.packetId);
    try {
      await this.requireContextGraph();
      await this.sendSwm(packet, 0);
      if (op === 'swm_publish') this.store.setItemSwmSynced(itemId, true);
      this.noteWriteOk();
      return true;
    } catch (err) {
      const e = asDkgError(err);
      if (op === 'swm_publish') this.store.setItemSwmSynced(itemId, false);
      // Coalesced per item: a newer state replaces an older one still waiting (#85).
      this.store.enqueueSync(op, { kind: 'swm', packet } satisfies QueuedSwmPayload, itemId);
      this.noteWriteFailure(e);
      return false;
    }
  }

  /**
   * Writes one SWM packet as a sealed knowledge asset and shares it. Each attempt uses a fresh
   * asset name: a seal without share cannot be resealed, and receivers dedupe by packet id.
   */
  private async sendSwm(packet: SwmWirePacket, attempt: number): Promise<void> {
    const assetName = attempt > 0 ? `dkgmini-${packet.packetId}-r${attempt}` : `dkgmini-${packet.packetId}`;
    const envelope = Buffer.from(JSON.stringify(packet), 'utf8').toString('base64url');
    const res = await this.request(
      '/api/knowledge-assets',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: assetName,
          contextGraphId: this.getContextGraphId(),
          quads: buildSwmPacketQuads({
            assetName,
            packetId: packet.packetId,
            envelope,
            sentAt: new Date().toISOString(),
          }),
          alsoShareSwm: true,
        }),
      },
      WRITE_TIMEOUT_MS,
    );
    const body = (await this.readJson(res)) ?? {};
    if (!res.ok) throw this.httpError('SWM share', res.status, body);
    if (body.swmShared !== true) {
      throw new DkgRequestError(
        `DKG node sealed ${assetName} but did not share it to SWM (status ${String(body.status ?? 'unknown')})`,
        'transient',
        res.status,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Offline queue (#85, #92)
  // ---------------------------------------------------------------------------

  /** Sends due queue entries in order. Single-flight: concurrent callers share one run. */
  public async flushSyncQueue(): Promise<number> {
    if (this.flushInFlight) return this.flushInFlight;
    this.flushInFlight = this.flushSyncQueueOnce().finally(() => {
      this.flushInFlight = undefined;
    });
    return this.flushInFlight;
  }

  private async flushSyncQueueOnce(): Promise<number> {
    const entries = this.store.listSyncQueue(50);
    let flushed = 0;
    for (const entry of entries) {
      const payload = this.parseQueuedPayload(entry);
      if (!payload) {
        this.store.deadLetterSyncQueueEntry(entry.id, 'Unreadable queue entry');
        continue;
      }
      try {
        if (payload.kind === 'wm') {
          const item = this.store.getItemById(payload.itemId);
          if (!item || item.visibility === 'private') {
            this.store.deleteSyncQueueEntry(entry.id);
            continue;
          }
          await this.sendWm(item);
        } else {
          if (entry.itemId && !this.store.getItemById(entry.itemId)) {
            this.store.deleteSyncQueueEntry(entry.id); // item deleted meanwhile (#129)
            continue;
          }
          await this.sendSwm(payload.packet, entry.attempts + 1);
        }
        this.store.deleteSyncQueueEntry(entry.id);
        if (entry.opType === 'swm_publish' && entry.itemId) {
          this.store.setItemSwmSynced(entry.itemId, true);
        }
        this.noteWriteOk();
        flushed += 1;
      } catch (err) {
        const e = asDkgError(err);
        this.noteWriteFailure(e);
        if (e.kind === 'permanent' || e.kind === 'refused') {
          // The node rejected this entry; park it and let the rest of the queue move (#85).
          this.store.deadLetterSyncQueueEntry(entry.id, e.message);
          continue;
        }
        // Backoff only for failures the node itself reported; an unreachable node is retried as
        // soon as the probe sees it again (the sync loop does not flush while it is offline).
        const next =
          e.status === undefined
            ? undefined
            : new Date(Date.now() + syncRetryDelayMs(entry.attempts + 1)).toISOString();
        this.store.markSyncQueueAttempt(entry.id, e.message, next);
        if (e.kind === 'context_graph') this.contextGraphReadyFor = undefined;
        // Node down, token rejected or graph missing: stop and retry the queue later.
        if (e.status === undefined || e.kind !== 'transient') break;
      }
    }
    if (entries.length > 0) {
      this.publishStatus(this.composeStatus(new Date().toISOString()));
    }
    return flushed;
  }

  private parseQueuedPayload(entry: SyncQueueEntry): QueuedPayload | undefined {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(entry.payloadJson) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    if (raw.kind === 'wm' && typeof raw.itemId === 'string') return { kind: 'wm', itemId: raw.itemId };
    if (raw.kind === 'swm') {
      const packet = SwmWirePacketSchema.safeParse(raw.packet);
      return packet.success ? { kind: 'swm', packet: packet.data } : undefined;
    }
    // Rows written by earlier versions: `{ name, contextGraphId, visibility, content }`.
    if (entry.opType === 'wm_publish' && entry.itemId) return { kind: 'wm', itemId: entry.itemId };
    const legacyPacket = SwmWirePacketSchema.safeParse(raw.content);
    return legacyPacket.success ? { kind: 'swm', packet: legacyPacket.data } : undefined;
  }

  public listDeadLetters(): SyncQueueEntry[] {
    return this.store.listDeadSyncQueue();
  }

  public retryDeadLetter(id: string): SyncQueueEntry | undefined {
    const entry = this.store.retrySyncQueueEntry(id);
    this.publishStatus(this.composeStatus(new Date().toISOString()));
    return entry;
  }

  public discardDeadLetter(id: string): boolean {
    const entry = this.store.getSyncQueueEntry(id);
    if (!entry || entry.state !== 'dead') return false;
    const ok = this.store.deleteSyncQueueEntry(id);
    this.publishStatus(this.composeStatus(new Date().toISOString()));
    return ok;
  }

  private noteWriteOk(): void {
    this.lastWriteError = undefined;
    this.lastWriteOkAt = new Date().toISOString();
  }

  private noteWriteFailure(e: DkgRequestError): void {
    // An unreachable node is reported by the probe; record node-side failures only.
    if (e.status !== undefined || e.kind === 'refused') this.lastWriteError = e.message;
    this.publishStatus(this.composeStatus(this.lastStatus.checkedAt));
  }

  // ---------------------------------------------------------------------------
  // Receiving (#81)
  // ---------------------------------------------------------------------------

  private cursorKey(cg: string): string {
    return `dkgSwmCursor:${cg}`;
  }

  /** Pulls SWM packets newer than the cursor (minus an overlap window), paging through the backlog. */
  public async pollSwm(): Promise<number> {
    const cg = this.getContextGraphId();
    const cursor = this.store.getSetting(this.cursorKey(cg));
    const since = cursor
      ? new Date(Math.max(0, Date.parse(cursor) - SWM_CURSOR_OVERLAP_MS)).toISOString()
      : '';
    let imported = 0;
    let maxTs = cursor ?? '';
    try {
      for (let page = 0; page < SWM_MAX_PAGES_PER_POLL; page += 1) {
        const rows = await this.querySwmPage(cg, since, page * SWM_PAGE_SIZE);
        for (const row of rows) {
          if (row.sentAt > maxTs) maxTs = row.sentAt;
          const packet = this.decodeEnvelope(row.envelope);
          if (!packet) continue;
          if (this.importPacket(packet)) imported += 1;
        }
        if (rows.length < SWM_PAGE_SIZE) break;
      }
    } catch (err) {
      const e = asDkgError(err);
      if (e.kind === 'context_graph') this.contextGraphReadyFor = undefined;
      this.lastPollError = e.message;
      throw e;
    }
    if (maxTs) this.store.setSetting(this.cursorKey(cg), maxTs);
    this.lastPollError = undefined;
    this.lastPollOkAt = new Date().toISOString();
    return imported;
  }

  private async querySwmPage(
    cg: string,
    since: string,
    offset: number,
  ): Promise<Array<{ envelope: string; sentAt: string }>> {
    const safeSince = since.replace(/[^0-9TZ:.-]/g, '');
    const sparql =
      `SELECT ?s ?env ?ts WHERE { ?s <${SWM_PREDICATES.envelope}> ?env . ?s <${SWM_PREDICATES.sentAt}> ?ts . ` +
      `FILTER(STR(?ts) >= "${safeSince}") } ORDER BY ?ts ?s LIMIT ${SWM_PAGE_SIZE} OFFSET ${offset}`;
    const res = await this.request(
      '/api/query',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contextGraphId: cg, view: 'shared-working-memory', sparql }),
      },
      QUERY_TIMEOUT_MS,
    );
    const body = (await this.readJson(res)) ?? {};
    if (!res.ok) throw this.httpError('SWM query', res.status, body);
    const result = body.result as { bindings?: Array<Record<string, unknown>> } | undefined;
    const bindings = Array.isArray(result?.bindings) ? result.bindings : [];
    const rows: Array<{ envelope: string; sentAt: string }> = [];
    for (const b of bindings) {
      const env = typeof b.env === 'string' ? parseRdfLiteral(b.env) : undefined;
      const ts = typeof b.ts === 'string' ? parseRdfLiteral(b.ts) : undefined;
      if (env && ts) rows.push({ envelope: env, sentAt: ts });
    }
    return rows;
  }

  private decodeEnvelope(envelope: string): SwmWirePacket | undefined {
    try {
      const json = Buffer.from(envelope, 'base64url').toString('utf8');
      const parsed = SwmWirePacketSchema.safeParse(JSON.parse(json));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  /** Applies one inbound packet; returns true when an item was created or updated. */
  private importPacket(packet: SwmWirePacket): boolean {
    if (this.store.hasSeenSwmPacket(packet.packetId)) return false;

    // Ignore packets originating from our own local actors
    if (this.store.isSelfOrOwnedActor(packet.senderId)) {
      this.store.markSeenSwmPacket(packet.packetId);
      return false;
    }

    const packetSenderActor =
      this.store.findActorByHandleOrId(packet.senderId) ??
      this.store.findActorByHandleOrId(packet.senderHandle);
    if (packetSenderActor?.blocked) {
      this.store.markSeenSwmPacket(packet.packetId);
      return false;
    }

    if (!this.isAddressedToLocalWorkspace(packet)) {
      return false;
    }

    let decryptedItem: WorkspaceItem;
    try {
      const jsonStr = decryptSwmPayload(packet.encrypted, this.getTeamSwmPassphrase());
      decryptedItem = WorkspaceItemSchema.parse(JSON.parse(jsonStr));
    } catch {
      // Cannot decrypt (wrong team passphrase or malformed); skip without crashing loop
      return false;
    }

    const isNewInboundItem = !this.store.getItemById(decryptedItem.id);
    if (isNewInboundItem && this.antiSpam) {
      const inboundCheck = this.antiSpam.checkInbound({
        senderId: packet.senderId || decryptedItem.senderId,
        mode: decryptedItem.mode,
        title: decryptedItem.title,
        body: decryptedItem.body,
      });
      if (!inboundCheck.allowed) {
        this.store.markSeenSwmPacket(packet.packetId);
        const event = this.store.appendSecurityEvent({
          source: 'swm_inbound',
          sourceId: decryptedItem.id,
          actorHandle: decryptedItem.senderHandle || packet.senderHandle,
          action: 'block',
          severity: 'medium',
          riskScore: 65,
          summary: inboundCheck.reason ?? 'Anti-spam: inbound SWM packet blocked',
          findings: [],
          engineUsed: 'local',
        });
        this.broadcast({ type: 'security_event', event });
        return false;
      }
    }

    const persisted = this.store.upsertExternalItem({
      ...decryptedItem,
      swmSynced: true,
    });
    this.store.markSeenSwmPacket(packet.packetId);

    const senderActor =
      this.store.findActorByHandleOrId(persisted.item.senderId) ??
      this.store.findActorByHandleOrId(persisted.item.senderHandle);
    const inboundText = [
      persisted.item.title,
      persisted.item.body,
      persisted.item.handoff?.instructions,
      ...(persisted.item.handoff?.contextNotes ?? []),
      ...(persisted.item.attachments ?? []).map((a) => a.extractedText ?? ''),
    ]
      .filter((s): s is string => Boolean(s && s.trim()))
      .join('\n');

    const guardMode = this.store.getRuntimeSettings(this.config).guardMode;
    const scan = this.guard.scanSync({
      text: inboundText,
      source: 'swm_inbound',
      mode: guardMode,
      trustLevel: senderActor?.trustLevel ?? 'external',
    });

    if (scan.findings.length > 0) {
      const event = this.store.appendSecurityEvent({
        source: 'swm_inbound',
        sourceId: persisted.item.id,
        actorHandle: persisted.item.senderHandle,
        action: scan.action,
        severity: maxFindingSeverity(scan.findings),
        riskScore: scan.riskScore,
        summary: scan.findings.map((f) => f.message).slice(0, 3).join('; '),
        findings: scan.findings,
        engineUsed: scan.engineUsed,
      });
      this.broadcast({ type: 'security_event', event });
    }

    this.broadcast({
      type: persisted.created ? 'item_created' : 'item_updated',
      item: persisted.item,
    });

    const recipientHandle =
      packet.recipientHandle ??
      persisted.item.recipient?.handle ??
      this.store.getSelfIdentity().handle;
    this.broadcast({
      type: 'inbox_delivery',
      recipientHandle,
      item: persisted.item,
    });

    if (
      persisted.created &&
      (persisted.item.mode === 'message' || persisted.item.mode === 'handoff')
    ) {
      this.broadcast({
        type: 'peek_notification',
        id: `peek_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        mode: persisted.item.mode,
        title: persisted.item.title,
        body:
          persisted.item.body ||
          `Incoming ${persisted.item.mode} from ${persisted.item.senderHandle}`,
        itemId: persisted.item.id,
        actionLabel: persisted.item.mode === 'handoff' ? 'Inspect' : 'Open',
        timestamp: new Date().toISOString(),
      });
    }

    const guardBlockedAutoAccept = scan.action === 'block' || scan.action === 'quarantine';
    if (persisted.created && persisted.item.mode === 'handoff' && !guardBlockedAutoAccept) {
      this.maybeAutoAcceptHandoff(persisted.item);
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Verifiable Memory (#88)
  // ---------------------------------------------------------------------------

  private readAnchors(): Record<string, VmAnchorState> {
    const raw = this.store.getSetting('dkgVmAnchors');
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const out: Record<string, VmAnchorState> = {};
      for (const [k, v] of Object.entries(parsed)) {
        const ok = VmAnchorStateSchema.safeParse(v);
        if (ok.success) out[k] = ok.data;
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeAnchor(anchor: VmAnchorState): VmAnchorState {
    const all = this.readAnchors();
    all[anchor.itemId] = anchor;
    this.store.setSetting('dkgVmAnchors', JSON.stringify(all));
    return anchor;
  }

  public getVmAnchor(itemId: string): VmAnchorState | undefined {
    return this.readAnchors()[itemId];
  }

  /**
   * Requests an on-chain anchor. The item is only marked `verifiable_vm` with a UAL once the
   * node's publisher job reaches `finalized` (see {@link pollVmAnchors}). VM content is public.
   */
  public async anchorToVm(itemId: string): Promise<{ item: WorkspaceItem; anchor: VmAnchorState }> {
    const item = this.store.getItemById(itemId);
    if (!item) {
      throw new Error(`Item ${itemId} not found`);
    }
    const status = await this.checkStatus();
    if (!status.connected) throw new DkgRequestError(status.lastError ?? 'DKG node unreachable', 'transient');
    if (!(await this.ensureContextGraph())) {
      throw new DkgRequestError(this.teamWaitReason ?? 'Team context graph not ready', 'transient');
    }
    const now = new Date().toISOString();
    const rev = crypto.createHash('sha256').update(item.updatedAt).digest('hex').slice(0, 10);
    const name = `dkg-mini-vm-${item.id}-${rev}`;
    const cg = this.getContextGraphId();
    const create = await this.request(
      '/api/knowledge-assets',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, contextGraphId: cg, quads: buildWorkspaceItemQuads(item), alsoShareSwm: true }),
      },
      WRITE_TIMEOUT_MS,
    );
    const created = (await this.readJson(create)) ?? {};
    const alreadySealed = create.status === 400 && created.code === 'KA_ASSERTION_ALREADY_FINALIZED';
    if (!create.ok && !alreadySealed) {
      const e = this.httpError('VM anchor (seal and share)', create.status, created);
      this.writeAnchor({ itemId, state: 'failed', error: e.message, requestedAt: now, updatedAt: now });
      throw e;
    }
    const res = await this.request(
      `/api/knowledge-assets/${encodeURIComponent(name)}/vm/publish-async`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contextGraphId: cg }) },
      WRITE_TIMEOUT_MS,
    );
    const data = (await this.readJson(res)) ?? {};
    if (!res.ok || typeof data.jobId !== 'string') {
      const e = this.httpError('VM anchor', res.status, data);
      this.writeAnchor({ itemId, state: 'failed', error: e.message, requestedAt: now, updatedAt: now });
      throw e;
    }
    const anchor = this.writeAnchor({
      itemId,
      state: 'pending',
      jobId: data.jobId,
      ...(typeof data.kaUal === 'string' ? { kaUal: data.kaUal } : {}),
      requestedAt: now,
      updatedAt: now,
    });
    return { item, anchor };
  }

  /** Follows pending anchor jobs; marks the item verifiable only on `finalized`. */
  public async pollVmAnchors(): Promise<number> {
    let changed = 0;
    for (const anchor of Object.values(this.readAnchors())) {
      if (anchor.state !== 'pending' || !anchor.jobId) continue;
      let res: Response;
      try {
        res = await this.request(
          `/api/publisher/job?id=${encodeURIComponent(anchor.jobId)}`,
          { method: 'GET' },
          QUERY_TIMEOUT_MS,
        );
      } catch {
        return changed; // node down: keep pending
      }
      const body = (await this.readJson(res)) ?? {};
      const now = new Date().toISOString();
      if (res.status === 404) {
        this.writeAnchor({ ...anchor, state: 'failed', error: 'Publisher job not found on the node', updatedAt: now });
        changed += 1;
        continue;
      }
      if (!res.ok) continue;
      const job = (body.job ?? body) as Record<string, unknown>;
      const jobStatus = typeof job.status === 'string' ? job.status : undefined;
      if (jobStatus === 'finalized') {
        const ual = anchor.kaUal ?? (typeof job.kaUal === 'string' ? job.kaUal : undefined);
        if (!ual) continue;
        this.writeAnchor({ ...anchor, state: 'confirmed', kaUal: ual, updatedAt: now });
        const updated = this.store.setItemDkgUal(anchor.itemId, ual, 'verifiable_vm');
        if (updated) {
          this.broadcast({ type: 'item_updated', item: updated });
          this.broadcast({ type: 'bot_mood', mood: 'happy', reason: `Anchored ${ual}` });
        }
        changed += 1;
      } else if (jobStatus === 'failed') {
        const failure = job.failure as { message?: unknown } | undefined;
        this.writeAnchor({
          ...anchor,
          state: 'failed',
          error: typeof failure?.message === 'string' ? failure.message : 'On-chain anchor failed',
          updatedAt: now,
        });
        changed += 1;
      }
    }
    return changed;
  }

  // ---------------------------------------------------------------------------
  // Sync loop
  // ---------------------------------------------------------------------------

  public async syncNow(): Promise<DkgSyncSummary> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = this.syncOnce().finally(() => {
      this.syncInFlight = undefined;
    });
    return this.syncInFlight;
  }

  private async syncOnce(): Promise<DkgSyncSummary> {
    const statusBefore = await this.checkStatus();
    if (!statusBefore.connected) {
      return { status: statusBefore, flushed: 0, pulled: 0 };
    }
    if (!(await this.ensureContextGraph())) {
      return { status: this.publishStatus(this.composeStatus(new Date().toISOString())), flushed: 0, pulled: 0 };
    }

    const flushed = await this.flushSyncQueue();
    let pulled = 0;
    try {
      pulled = await this.pollSwm();
    } catch {
      // recorded in lastPollError and reported through the status
    }
    await this.pollVmAnchors().catch(() => 0);

    const status = this.publishStatus(this.composeStatus(new Date().toISOString()));
    return { status, flushed, pulled };
  }

  // ---------------------------------------------------------------------------
  // Addressing & auto-accept (unchanged in this PR; see #83)
  // ---------------------------------------------------------------------------

  private isAddressedToLocalWorkspace(packet: SwmWirePacket): boolean {
    if (!packet.recipientKind || packet.recipientKind === 'team') {
      return true;
    }
    if (packet.recipientHandle?.toLowerCase() === '@team') {
      return true;
    }
    if (packet.recipientHandles?.some((h) => h.toLowerCase() === '@team')) {
      return true;
    }

    // Updates to an existing shared item in our local DB (e.g. teammate ticking a Plan step) always sync back.
    const itemIdMatch = packet.packetId.match(/^swm_(.+)_[a-f0-9]{8}$/);
    if (itemIdMatch && this.store.getItemById(itemIdMatch[1])) {
      return true;
    }

    const self = this.store.getSelfIdentity();
    const localAgents = this.store.listLocalAgents();
    const localIds = new Set([self.actorId, ...localAgents.map((a) => a.actorId)]);
    const localHandles = new Set(
      [self.handle, ...localAgents.map((a) => a.handle)].map((h) => h.toLowerCase()),
    );

    if (packet.recipientId && localIds.has(packet.recipientId)) return true;
    if (packet.recipientHandle && localHandles.has(packet.recipientHandle.toLowerCase())) {
      return true;
    }
    if (packet.recipientIds?.some((id) => localIds.has(id))) return true;
    if (packet.recipientHandles?.some((h) => localHandles.has(h.toLowerCase()))) return true;
    return false;
  }

  private maybeAutoAcceptHandoff(item: WorkspaceItem): void {
    if (!this.onAutoAcceptHandoff) return;

    const senderActor =
      this.store.findActorByHandleOrId(item.senderId) ??
      this.store.findActorByHandleOrId(item.senderHandle);
    const trustedSender = Boolean(
      senderActor && senderActor.trustLevel === 'trusted' && senderActor.autoAcceptHandoffs,
    );

    const localAgents = this.store.listLocalAgents();
    if (localAgents.length === 0) return;

    const matchesAgent = (
      agent: ActorIdentity,
      actorId?: string,
      handle?: string,
    ): boolean => {
      if (actorId && agent.actorId === actorId) return true;
      if (handle && agent.handle.toLowerCase() === handle.toLowerCase()) return true;
      return false;
    };

    const allRecipients = [
      ...(item.recipient ? [item.recipient] : []),
      ...(item.recipients ?? []),
    ];
    const matchedActorIds = new Set<string>();
    const addMatch = (agent: ActorIdentity): void => {
      matchedActorIds.add(agent.actorId);
    };

    const handoffTargetActorId = item.handoff?.targetActorId;
    const handoffTargetHandle = item.handoff?.targetHandle;
    if (handoffTargetActorId || handoffTargetHandle) {
      const targetMatch = localAgents.find((agent) =>
        matchesAgent(agent, handoffTargetActorId, handoffTargetHandle),
      );
      if (targetMatch) {
        addMatch(targetMatch);
      }
    }

    if (matchedActorIds.size === 0) {
      const agentRecipients = allRecipients.filter((recipient) => recipient.kind === 'agent');
      for (const agent of localAgents) {
        if (
          agentRecipients.some((recipient) =>
            matchesAgent(agent, recipient.actorId, recipient.handle),
          )
        ) {
          addMatch(agent);
        }
      }
    }

    if (matchedActorIds.size === 0) {
      const isTeamBroadcast =
        item.recipient?.kind === 'team' ||
        item.recipient?.handle?.toLowerCase() === '@team' ||
        (item.recipients ?? []).some(
          (recipient) =>
            recipient.kind === 'team' || recipient.handle?.toLowerCase() === '@team',
        );

      if (isTeamBroadcast) {
        const autoAcceptingAgents = localAgents.filter(
          (agent) => agent.autoAcceptHandoffs === true,
        );
        if (autoAcceptingAgents.length > 0) {
          for (const agent of autoAcceptingAgents) {
            addMatch(agent);
          }
        } else if (trustedSender) {
          addMatch(localAgents[0]);
        }
      }
    }

    const matchedAgents = localAgents.filter((agent) => matchedActorIds.has(agent.actorId));
    for (const matchedAgent of matchedAgents) {
      if (!trustedSender && !matchedAgent.autoAcceptHandoffs) continue;

      let itemForAgent = item;
      if (item.handoff) {
        const targetIdMatches = item.handoff.targetActorId === matchedAgent.actorId;
        const targetHandleMatches =
          item.handoff.targetHandle.toLowerCase() === matchedAgent.handle.toLowerCase();
        if (!targetIdMatches || !targetHandleMatches) {
          itemForAgent = {
            ...item,
            handoff: {
              ...item.handoff,
              targetActorId: matchedAgent.actorId,
              targetHandle: matchedAgent.handle,
            },
          };
        }
      }

      this.onAutoAcceptHandoff(itemForAgent);
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------

  private async readJson(res: Response): Promise<Record<string, unknown> | undefined> {
    try {
      const parsed = (await res.json()) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  }

  private httpError(what: string, status: number, body: Record<string, unknown>): DkgRequestError {
    const code = typeof body.code === 'string' ? body.code : undefined;
    const detail = typeof body.error === 'string' ? body.error : '';
    return new DkgRequestError(
      `DKG ${what} failed (HTTP ${status}${code ? ` ${code}` : ''})${detail ? `: ${detail.slice(0, 300)}` : ''}`,
      classifyHttpFailure(status, body),
      status,
      code,
    );
  }

  private async request(routePath: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    return this.requestUrl(this.getApiUrl(), routePath, init, timeoutMs);
  }

  private async requestUrl(
    baseUrl: string,
    routePath: string,
    init: RequestInit,
    timeoutMs: number,
    options: { withToken?: boolean } = {},
  ): Promise<Response> {
    const policy = isAllowedNodeUrl(baseUrl);
    if (!policy.ok) throw new DkgRequestError(policy.reason!, 'refused');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = new Headers(init.headers);
      const token = options.withToken === false ? undefined : this.tokenFor(baseUrl);
      if (token) headers.set('Authorization', `Bearer ${token}`);
      return await this.fetchFn(`${baseUrl.replace(/\/+$/, '')}${routePath}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
