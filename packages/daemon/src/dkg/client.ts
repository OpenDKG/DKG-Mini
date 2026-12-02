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
  type ActorIdentity,
  type DaemonWsEvent,
  type DkgStatus,
  type HandoffRun,
  type ItemStatus,
  type ServiceHealthState,
  type VmAnchorState,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import {
  SwmPlaintextPayloadV2Schema,
  SwmWirePacketV2Schema,
  computeKeyId,
  decryptSwmPacketV2,
  deriveTeamKeyScrypt,
  encryptSwmPacketV2,
  generateSwmKeyMaterial,
  generateSwmSalt,
  isDefaultTeamPassphrase,
  passphraseFingerprint,
  sealTeamKeyForPeer,
  unsealTeamKeyFromPeer,
  verifySwmPacketV2Signature,
  type SwmKeyGrant,
  type SwmKeyRing,
  type SwmKeyRingEntry,
  type SwmPlaintextPayloadV2,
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

function isWmLifecycleLocked(status: number, body: Record<string, unknown>): boolean {
  return (
    (status === 400 || status === 409) &&
    (body.code === 'KA_ASSERTION_ALREADY_FINALIZED' || body.code === 'KA_WM_LIFECYCLE_REQUIRED')
  );
}

export function mapModeToSubGraph(mode: WorkspaceMode): SwmSubGraph {
  switch (mode) {
    case 'message':
    case 'group':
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
const TEAM_INVITE_PREFIX_V2 = 'dkgmini-team:v2:';
const SWM_FUTURE_SKEW_MS = 15 * 60_000;
const SWM_KEYRING_SETTING = 'dkgSwmKeyRingEnc';

export type DkgTeamRole = 'curator' | 'member' | 'pending';

export interface DkgTeamInvite {
  contextGraphId: string;
  curatorPeerId: string;
  kid?: string;
  keyB64?: string;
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
  /** Override candidate shared ecosystem DKG home directories (primarily for tests). */
  sharedNodeHomes?: readonly string[];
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
  asyncPublisherAvailable?: boolean;
  asyncPublisherReason?: string;
  operationalWalletAddress?: string;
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

/** Known shared OpenDKG / Axiom / Hermes local DKG node homes on this host. */
export function resolveSharedEcosystemNodeHomes(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homeDir, 'AppData', 'Local');
    return [
      path.join(localAppData, 'Axiom', 'modules', 'dkg-home'),
      path.join(localAppData, 'Axiom', 'modules', 'blackbox', 'agent-blackbox', '.dkg'),
      path.join(localAppData, 'Axiom', 'modules', 'dkg'),
      path.join(localAppData, 'hermes', 'blackbox', 'dkg'),
    ];
  }
  if (platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support');
    const localShare = path.join(homeDir, '.local', 'share');
    return [
      path.join(appSupport, 'Axiom', 'modules', 'dkg-home'),
      path.join(appSupport, 'Axiom', 'modules', 'blackbox', 'agent-blackbox', '.dkg'),
      path.join(appSupport, 'Axiom', 'modules', 'dkg'),
      path.join(localShare, 'Axiom', 'modules', 'dkg-home'),
      path.join(localShare, 'hermes', 'blackbox', 'dkg'),
      path.join(homeDir, '.hermes', 'blackbox', 'dkg'),
    ];
  }
  const xdgData = env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share');
  return [
    path.join(xdgData, 'Axiom', 'modules', 'dkg-home'),
    path.join(xdgData, 'Axiom', 'modules', 'blackbox', 'agent-blackbox', '.dkg'),
    path.join(xdgData, 'Axiom', 'modules', 'dkg'),
    path.join(xdgData, 'hermes', 'blackbox', 'dkg'),
    path.join(homeDir, '.hermes', 'blackbox', 'dkg'),
  ];
}

function readLocalNodeHome(dir: string | null | undefined): LocalNodeHome {
  if (!dir) return {};
  const out: LocalNodeHome = {};
  try {
    const port = Number.parseInt(fs.readFileSync(path.join(dir, 'api.port'), 'utf8').trim(), 10);
    if (Number.isInteger(port) && port > 0 && port < 65536) out.port = port;
  } catch {
    // no running node recorded; fall back to config.json apiPort if present
  }
  if (out.port === undefined) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as {
        apiPort?: unknown;
      };
      if (typeof cfg.apiPort === 'number' && Number.isInteger(cfg.apiPort) && cfg.apiPort > 0 && cfg.apiPort < 65536) {
        out.port = cfg.apiPort;
      }
    } catch {
      // no config.json recorded
    }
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
  const json = JSON.stringify({
    v: 2,
    cg: invite.contextGraphId,
    curator: invite.curatorPeerId,
    ...(invite.kid && invite.keyB64 ? { kid: invite.kid, key: invite.keyB64 } : {}),
  });
  return `${TEAM_INVITE_PREFIX_V2}${Buffer.from(json, 'utf8').toString('base64url')}`;
}

export function decodeTeamInvite(code: string): DkgTeamInvite {
  const trimmed = code.trim();
  if (trimmed.startsWith('dkgmini-team:v1:')) {
    throw new Error('Legacy v1 team invite has no team key; ask the team curator for a new v2 invite');
  }
  if (!trimmed.startsWith(TEAM_INVITE_PREFIX_V2)) throw new Error('Not a DKG Mini team invite');
  const parsed = JSON.parse(
    Buffer.from(trimmed.slice(TEAM_INVITE_PREFIX_V2.length), 'base64url').toString('utf8'),
  ) as { v?: unknown; cg?: unknown; curator?: unknown; kid?: unknown; key?: unknown };
  if (parsed.v !== 2) throw new Error('Unsupported team invite version');
  if (typeof parsed.cg !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(parsed.cg)) {
    throw new Error('Invite has an invalid context graph id');
  }
  if (typeof parsed.curator !== 'string' || !/^12D3KooW[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(parsed.curator)) {
    throw new Error('Invite has an invalid curator peer id');
  }
  const kid = typeof parsed.kid === 'string' && parsed.kid.length >= 8 ? parsed.kid : undefined;
  const keyB64 = typeof parsed.key === 'string' && parsed.key.length >= 32 ? parsed.key : undefined;
  return { contextGraphId: parsed.cg, curatorPeerId: parsed.curator, kid, keyB64 };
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
  private readonly explicitNodeHomeDir: string | null | undefined;
  private readonly sharedNodeHomes: readonly string[];
  private pollTimer: NodeJS.Timeout | undefined;
  private lastStatus: DkgStatus;
  /** A rediscovered URL lives in memory only and is never written over the user's setting (#87). */
  private discoveredApiUrl: string | undefined;
  /** Base URL for which `discoveredApiUrl` was found; changing `dkgApiUrl` invalidates it. */
  private discoveredForBaseUrl: string | undefined;
  private readonly verifiedHomeTokensByOrigin = new Map<string, string>();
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
  private ensureCgInFlight: { cg: string; promise: Promise<boolean> } | undefined;
  private flushInFlight: Promise<number> | undefined;
  private readonly inFlightQueueIds = new Set<string>();
  private syncInFlight: Promise<DkgSyncSummary> | undefined;
  private readonly undecryptablePacketIds = new Set<string>();
  private lastDecryptError: string | undefined;
  /** True when importPacket deferred a packet because of the inbound rate limit (#89). */
  private lastImportDeferredByRateLimit = false;
  private readonly rateLimitNotifiedPacketIds = new Set<string>();
  private rejectedLegacyCount = 0;
  private readonly scryptCache = new Map<string, Buffer>();

  constructor(options: DkgBridgeOptions) {
    this.store = options.store;
    this.config = options.config;
    this.broadcast = options.broadcast;
    this.guard = options.guard ?? new BlackboxGuard();
    this.antiSpam = options.antiSpam;
    this.fetchFn = options.fetchFn ?? fetch;
    this.onAutoAcceptHandoff = options.onAutoAcceptHandoff;
    this.passphraseResolver = options.passphraseResolver;
    this.explicitNodeHomeDir = options.nodeHomeDir;
    this.sharedNodeHomes = options.sharedNodeHomes ?? resolveSharedEcosystemNodeHomes();
    this.store.discardUnreadableLegacyDeadLetters();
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
    } else if (this.undecryptablePacketIds.size > 0) {
      healthState = 'degraded';
      const undecryptable = this.undecryptablePacketIds.size;
      const decryptSummary =
        this.lastDecryptError ??
        `Cannot decrypt ${undecryptable} team packet(s): check the team key or passphrase`;
      summary =
        dead > 0
          ? `${decryptSummary} · ${undecryptable} undecryptable team packet(s) · ${dead} item(s) rejected by the node`
          : decryptSummary;
      lastError = this.lastDecryptError;
    } else if (dead > 0) {
      healthState = 'degraded';
      summary = `DKG node reachable · ${dead} item(s) rejected by the node`;
    } else {
      healthState = 'running';
      summary = queued > 0 ? `DKG node reachable · syncing ${queued} item(s)` : 'DKG node reachable';
    }

    const activeFingerprint = this.peekKeyFingerprint();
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
      ...(activeFingerprint ? { swmKeyFingerprint: activeFingerprint } : {}),
      ...(this.undecryptablePacketIds.size > 0
        ? { undecryptableCount: this.undecryptablePacketIds.size }
        : {}),
      ...(this.rejectedLegacyCount > 0 ? { rejectedLegacyCount: this.rejectedLegacyCount } : {}),
      ...(typeof probe.asyncPublisherAvailable === 'boolean'
        ? { asyncPublisherAvailable: probe.asyncPublisherAvailable }
        : {}),
      ...(probe.asyncPublisherReason ? { asyncPublisherReason: probe.asyncPublisherReason } : {}),
      ...(probe.operationalWalletAddress
        ? { operationalWalletAddress: probe.operationalWalletAddress }
        : {}),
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
    const initialToken = this.tokenFor(baseUrl);
    let res: Response;
    try {
      res = await this.requestUrl(baseUrl, '/api/info', { method: 'GET' }, PROBE_TIMEOUT_MS, {
        overrideToken: initialToken,
      });
    } catch (err) {
      return { reachable: false, authorized: false, isDkgNode: false, error: asDkgError(err).message };
    }
    if (res.status === 401 || res.status === 403) {
      // /api/status is public on the node: use it to tell "our node, bad token" from "not a node".
      const pub = await this.publicIdentity(baseUrl);
      const pinned = this.getPinnedPeerId();
      if (pub?.peerId && pinned && pinned !== pub.peerId) {
        return {
          reachable: true,
          authorized: false,
          isDkgNode: false,
          peerId: pub.peerId,
          error: `DKG node identity changed: expected ${pinned}, got ${pub.peerId}. Change the node URL in settings to switch nodes.`,
        };
      }
      const origin = normalizeOrigin(baseUrl);
      if (pub?.peerId && origin) {
        this.verifiedHomeTokensByOrigin.delete(origin);
        for (const candidateToken of this.candidateTokensFor(baseUrl)) {
          if (candidateToken === initialToken) continue;
          try {
            const retry = await this.requestUrl(baseUrl, '/api/info', { method: 'GET' }, PROBE_TIMEOUT_MS, {
              overrideToken: candidateToken,
            });
            if (!retry.ok) continue;
            const retryBody = await this.readJson(retry);
            const peerId = typeof retryBody?.peerId === 'string' ? retryBody.peerId : undefined;
            if (!peerId) continue;
            if (pinned && pinned !== peerId) {
              return {
                reachable: true,
                authorized: false,
                isDkgNode: false,
                peerId,
                error: `DKG node identity changed: expected ${pinned}, got ${peerId}. Change the node URL in settings to switch nodes.`,
              };
            }
            this.verifiedHomeTokensByOrigin.set(origin, candidateToken);
            if (!pinned) this.pinPeerId(peerId);
            return {
              reachable: true,
              authorized: true,
              isDkgNode: true,
              peerId,
              ...(typeof retryBody?.version === 'string' ? { version: retryBody.version } : {}),
              ...(typeof pub?.asyncPublisherAvailable === 'boolean'
                ? { asyncPublisherAvailable: pub.asyncPublisherAvailable }
                : {}),
              ...(pub?.asyncPublisherReason ? { asyncPublisherReason: pub.asyncPublisherReason } : {}),
              ...(pub?.operationalWalletAddress
                ? { operationalWalletAddress: pub.operationalWalletAddress }
                : {}),
            };
          } catch {
            break;
          }
        }
      }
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
    const infoPublisher = this.extractPublisherStatus(body);
    const statusPublisher =
      typeof infoPublisher.asyncPublisherAvailable === 'boolean'
        ? infoPublisher
        : await this.publicIdentity(baseUrl);
    return {
      reachable: true,
      authorized: true,
      isDkgNode: true,
      peerId,
      ...(typeof body?.version === 'string' ? { version: body.version } : {}),
      ...(typeof statusPublisher?.asyncPublisherAvailable === 'boolean'
        ? { asyncPublisherAvailable: statusPublisher.asyncPublisherAvailable }
        : {}),
      ...(statusPublisher?.asyncPublisherReason
        ? { asyncPublisherReason: statusPublisher.asyncPublisherReason }
        : {}),
      ...(statusPublisher?.operationalWalletAddress
        ? { operationalWalletAddress: statusPublisher.operationalWalletAddress }
        : {}),
    };
  }

  private extractPublisherStatus(body: Record<string, unknown> | undefined): {
    asyncPublisherAvailable?: boolean;
    asyncPublisherReason?: string;
    operationalWalletAddress?: string;
  } {
    if (!body || typeof body !== 'object') return {};
    const asyncPub =
      body.asyncPublisher && typeof body.asyncPublisher === 'object'
        ? (body.asyncPublisher as Record<string, unknown>)
        : undefined;
    const wallet =
      body.wallet && typeof body.wallet === 'object'
        ? (body.wallet as Record<string, unknown>)
        : undefined;
    const rawAddr =
      (typeof body.operationalWalletAddress === 'string' && body.operationalWalletAddress) ||
      (typeof body.operationalWallet === 'string' && body.operationalWallet) ||
      (typeof wallet?.operational === 'string' && wallet.operational) ||
      (typeof wallet?.address === 'string' && wallet.address) ||
      undefined;
    return {
      ...(typeof asyncPub?.available === 'boolean'
        ? { asyncPublisherAvailable: asyncPub.available }
        : {}),
      ...(typeof asyncPub?.reason === 'string' && asyncPub.reason.trim()
        ? { asyncPublisherReason: asyncPub.reason.trim() }
        : {}),
      ...(rawAddr && rawAddr.trim() ? { operationalWalletAddress: rawAddr.trim() } : {}),
    };
  }

  private async publicIdentity(baseUrl: string): Promise<
    | {
        peerId?: string;
        version?: string;
        asyncPublisherAvailable?: boolean;
        asyncPublisherReason?: string;
        operationalWalletAddress?: string;
      }
    | undefined
  > {
    try {
      const res = await this.requestUrl(baseUrl, '/api/status', { method: 'GET' }, PROBE_TIMEOUT_MS, {
        withToken: false,
      });
      if (!res.ok) return undefined;
      const body = (await this.readJson(res)) ?? {};
      return {
        ...(typeof body.peerId === 'string' ? { peerId: body.peerId } : {}),
        ...(typeof body.version === 'string' ? { version: body.version } : {}),
        ...this.extractPublisherStatus(body),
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

  /** Clears cached node identity pin, discovered local URL, and verified home tokens (e.g. when changing dkgApiUrl). */
  public resetNodeBinding(): void {
    this.store.deleteSetting('dkgNodePin');
    this.verifiedHomeTokensByOrigin.clear();
    this.discoveredApiUrl = undefined;
    this.discoveredForBaseUrl = undefined;
  }

  /**
   * Resolves the local node home at call time so the managed `dkg-node-home` created after
   * startup is discovered without a restart.
   */
  private resolveCandidateNodeHomes(): string[] {
    if (this.explicitNodeHomeDir !== undefined) {
      return this.explicitNodeHomeDir ? [this.explicitNodeHomeDir] : [];
    }
    const candidates: string[] = [];
    const seen = new Set<string>();
    const add = (dir: string | undefined) => {
      const trimmed = dir?.trim();
      if (!trimmed) return;
      const key = path.resolve(trimmed);
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push(trimmed);
    };

    const managedNodeHome = path.join(this.config.dataDir, 'dkg-node-home');
    const managedActive =
      this.store.getSetting('managedDkgNodeEnabled') === 'true' ||
      fs.existsSync(path.join(managedNodeHome, 'api.port')) ||
      fs.existsSync(path.join(managedNodeHome, 'auth.token'));
    if (managedActive) {
      add(managedNodeHome);
    }
    add(process.env.DKG_HOME);
    add(path.join(os.homedir(), '.dkg'));
    for (const sharedHome of this.sharedNodeHomes) {
      add(sharedHome);
    }
    add(managedNodeHome);
    return candidates;
  }

  private resolveNodeHomeDir(): string | null {
    return this.resolveCandidateNodeHomes()[0] ?? null;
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
    let home: LocalNodeHome = {};
    for (const dir of this.resolveCandidateNodeHomes()) {
      const candidateHome = readLocalNodeHome(dir);
      if (candidateHome.port) {
        home = candidateHome;
        break;
      }
    }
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

  private candidateTokensFor(baseUrl: string): string[] {
    const origin = normalizeOrigin(baseUrl);
    if (!origin) return [];
    if (this.config.dkgAuthToken && origin === normalizeOrigin(this.config.dkgApiUrl)) {
      return [];
    }
    let configuredLoopback = false;
    let targetLoopback = false;
    try {
      configuredLoopback = isLoopbackHost(new URL(this.getBaseApiUrl()).hostname);
      targetLoopback = isLoopbackHost(new URL(baseUrl).hostname);
    } catch {
      return [];
    }
    if (!configuredLoopback || !targetLoopback) return [];
    const tokens: string[] = [];
    const seen = new Set<string>();
    for (const dir of this.resolveCandidateNodeHomes()) {
      const home = readLocalNodeHome(dir);
      if (home.token && home.port && origin === normalizeOrigin(`http://127.0.0.1:${home.port}`)) {
        if (!seen.has(home.token)) {
          seen.add(home.token);
          tokens.push(home.token);
        }
      }
    }
    return tokens;
  }

  /** Token only for the origin it belongs to: env token for the configured URL, verified or node-home token for the node's own port. */
  private tokenFor(baseUrl: string): string | undefined {
    const origin = normalizeOrigin(baseUrl);
    if (!origin) return undefined;
    if (this.config.dkgAuthToken && origin === normalizeOrigin(this.config.dkgApiUrl)) {
      return this.config.dkgAuthToken;
    }
    const verified = this.verifiedHomeTokensByOrigin.get(origin);
    if (verified) return verified;
    return this.candidateTokensFor(baseUrl)[0];
  }

  public getNodeAuthForUrl(baseUrl: string): string | undefined {
    return this.tokenFor(baseUrl);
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
    const purgedLegacy = this.store.discardUnreadableLegacyDeadLetters();
    if (purgedLegacy > 0) actions.push(`purged-${purgedLegacy}-legacy-dead-letters`);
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
    if (this.ensureCgInFlight?.cg === cg) {
      return this.ensureCgInFlight.promise;
    }
    const promise = this.ensureContextGraphOnce(cg, actions).finally(() => {
      if (this.ensureCgInFlight?.promise === promise) {
        this.ensureCgInFlight = undefined;
      }
    });
    this.ensureCgInFlight = { cg, promise };
    return promise;
  }

  private async ensureContextGraphOnce(cg: string, actions: string[]): Promise<boolean> {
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
      if (!res.ok && res.status !== 409) throw this.httpError('context graph create', res.status, body);
      if (res.ok) actions.push('created-context-graph');
    } catch (err) {
      this.teamWaitReason = `Could not create the team context graph: ${asDkgError(err).message}`;
      return false;
    }
    this.store.setSetting('dkgTeamRole', 'curator');
    this.contextGraphReadyFor = cg;
    this.teamWaitReason = undefined;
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
  public async createTeamInvite(): Promise<{
    inviteCode: string;
    contextGraphId: string;
    curatorPeerId: string;
    kid: string;
  }> {
    const status = await this.checkStatus();
    if (!status.connected || !status.peerId) throw new DkgRequestError('DKG node unreachable', 'transient');
    if (!(await this.ensureContextGraph())) {
      throw new DkgRequestError(this.teamWaitReason ?? 'Team context graph not ready', 'transient');
    }
    if (this.getTeamRole() !== 'curator') {
      throw new DkgRequestError('Only the team curator can create invites', 'permanent', 403);
    }
    const active = this.getActiveSendKey();
    const invite: DkgTeamInvite = {
      contextGraphId: this.getContextGraphId(),
      curatorPeerId: status.peerId,
      kid: active.kid,
      keyB64: active.key.toString('base64url'),
    };
    return {
      inviteCode: encodeTeamInvite(invite),
      contextGraphId: invite.contextGraphId,
      curatorPeerId: invite.curatorPeerId,
      kid: active.kid,
    };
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
    if (invite.kid && invite.keyB64) {
      this.importTeamKeyFromInvite(invite.kid, invite.keyB64);
    }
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
    const tasks: Array<Promise<boolean>> = [];
    if (settings.autoSyncDkg && this.isLocalNode()) {
      // The readable Working Memory mirror goes only to a node on this machine.
      tasks.push(this.publishToWm(item));
    }
    if (item.visibility === 'team_swm' || item.visibility === 'verifiable_vm') {
      tasks.push(this.publishToSwm(item));
    }
    await Promise.all(tasks);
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

  /** Writes the item's quads to the node's Working Memory; persists queue entry before send (WAL). */
  public async publishToWm(item: WorkspaceItem): Promise<boolean> {
    if (item.visibility === 'private') return false;
    const queued = this.store.enqueueSync('wm_publish', { kind: 'wm', itemId: item.id } satisfies QueuedWmPayload, item.id);
    this.inFlightQueueIds.add(queued.id);
    try {
      await this.requireContextGraph();
      await this.sendWm(item);
      if (this.store.getSyncQueueEntry(queued.id)?.updatedAt === queued.updatedAt) {
        this.store.deleteSyncQueueEntry(queued.id);
      }
      this.noteWriteOk();
      return true;
    } catch (err) {
      const e = asDkgError(err);
      this.noteWriteFailure(e);
      return false;
    } finally {
      this.inFlightQueueIds.delete(queued.id);
    }
  }

  private async sendWm(item: WorkspaceItem): Promise<void> {
    const name = this.wmAssetName(item.id);
    const quads = buildWorkspaceItemQuads(item);
    const cg = this.getContextGraphId();
    const body = JSON.stringify({ name, contextGraphId: cg, quads });
    const create = () =>
      this.request(
        '/api/knowledge-assets',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
        WRITE_TIMEOUT_MS,
      );
    let res = await create();
    let parsed = (await this.readJson(res)) ?? {};
    if (isWmLifecycleLocked(res.status, parsed)) {
      // The mirror of an earlier version is sealed/promoted: discard draft or pull from SWM/VM to reopen.
      let reopened = false;
      const discard = await this.request(
        `/api/knowledge-assets/${encodeURIComponent(name)}/wm/discard`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contextGraphId: cg }),
        },
        WRITE_TIMEOUT_MS,
      );
      const discardBody = (await this.readJson(discard)) ?? {};
      if (discard.ok) {
        reopened = true;
      } else if (discard.status === 400 || discard.status === 404 || discard.status === 409) {
        for (const layer of ['shared-working-memory', 'verifiable-memory'] as const) {
          const pull = await this.request(
            `/api/knowledge-assets/${encodeURIComponent(name)}/wm/pull-from`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contextGraphId: cg, layer }),
            },
            WRITE_TIMEOUT_MS,
          );
          if (pull.ok) {
            reopened = true;
            break;
          }
          if (pull.status !== 400 && pull.status !== 404 && pull.status !== 409) {
            break;
          }
        }
      }
      if (!reopened) throw this.httpError('WM discard', discard.status, discardBody);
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

  // ---------------------------------------------------------------------------
  // SWM Key Ring, Per-Team KDF & Key Rotation (#3, #16, #18)
  // ---------------------------------------------------------------------------

  private resolveConfiguredPassphrase(): string | undefined {
    const resolved = this.passphraseResolver?.().trim();
    const candidate = resolved || this.config.teamSwmPassphrase.trim();
    if (!candidate || candidate.length < 8 || isDefaultTeamPassphrase(candidate)) {
      return undefined;
    }
    return candidate;
  }

  private readKeyRing(): SwmKeyRing | undefined {
    const raw = this.store.getEncryptedSetting(SWM_KEYRING_SETTING);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as SwmKeyRing;
      if (parsed && typeof parsed.activeKid === 'string' && Array.isArray(parsed.keys)) {
        return parsed;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private writeKeyRing(ring: SwmKeyRing): void {
    this.store.setEncryptedSetting(SWM_KEYRING_SETTING, JSON.stringify(ring));
  }

  private peekKeyFingerprint(): string | undefined {
    const ring = this.readKeyRing();
    return ring?.activeKid;
  }

  private importTeamKeyFromInvite(kid: string, keyB64: string): void {
    const keyBytes = Buffer.from(keyB64, 'base64url');
    if (keyBytes.length !== 32 || computeKeyId(keyBytes) !== kid) {
      throw new Error('Team invite carries an invalid key or mismatched kid');
    }
    const ring = this.readKeyRing() ?? { activeKid: kid, keys: [] };
    const existing = ring.keys.find((k) => k.kid === kid);
    if (existing) {
      existing.revoked = false;
    } else {
      ring.keys.push({
        kid,
        keyB64,
        source: 'invite',
        createdAt: new Date().toISOString(),
      });
    }
    ring.activeKid = kid;
    this.writeKeyRing(ring);
  }

  /**
   * Returns the active 256-bit SWM key for outbound encryption.
   * - If an explicit non-default team passphrase is set, derives a key with scrypt + a per-team
   *   random salt (rotating whenever the passphrase changes).
   * - On zero-setup start (#3), generates a cryptographically random 256-bit key once and
   *   stores it encrypted in SQLite; never falls back to a public constant.
   */
  public getActiveSendKey(): { kid: string; key: Buffer; kdfSalt?: string } {
    const ring = this.readKeyRing() ?? { activeKid: '', keys: [] };
    const passphrase = this.resolveConfiguredPassphrase();
    if (passphrase) {
      const digest = passphraseFingerprint(passphrase);
      const activeEntry = ring.keys.find((k) => k.kid === ring.activeKid && !k.revoked);
      // Respect an explicit rotated/invited random key unless the user set a custom passphrase
      // newer than the random key (or no key exists yet for this passphrase).
      if (activeEntry && activeEntry.source === 'scrypt' && activeEntry.passphraseDigest === digest) {
        return {
          kid: activeEntry.kid,
          key: Buffer.from(activeEntry.keyB64, 'base64url'),
          kdfSalt: activeEntry.kdfSaltB64,
        };
      }
      const existingForPass = ring.keys.find(
        (k) => k.source === 'scrypt' && k.passphraseDigest === digest && !k.revoked,
      );
      if (existingForPass && !(activeEntry && activeEntry.source === 'rotated' && activeEntry.createdAt > existingForPass.createdAt)) {
        ring.activeKid = existingForPass.kid;
        this.writeKeyRing(ring);
        return {
          kid: existingForPass.kid,
          key: Buffer.from(existingForPass.keyB64, 'base64url'),
          kdfSalt: existingForPass.kdfSaltB64,
        };
      }
      if (!activeEntry || activeEntry.source !== 'rotated') {
        const salt = generateSwmSalt();
        const saltB64 = salt.toString('base64url');
        const key = deriveTeamKeyScrypt(passphrase, salt);
        const kid = computeKeyId(key);
        ring.keys.push({
          kid,
          keyB64: key.toString('base64url'),
          source: 'scrypt',
          kdfSaltB64: saltB64,
          passphraseDigest: digest,
          createdAt: new Date().toISOString(),
        });
        ring.activeKid = kid;
        this.writeKeyRing(ring);
        return { kid, key, kdfSalt: saltB64 };
      }
    }

    const active = ring.keys.find((k) => k.kid === ring.activeKid && !k.revoked);
    if (active) {
      return {
        kid: active.kid,
        key: Buffer.from(active.keyB64, 'base64url'),
        ...(active.kdfSaltB64 ? { kdfSalt: active.kdfSaltB64 } : {}),
      };
    }

    const generated = generateSwmKeyMaterial();
    ring.keys.push({
      kid: generated.kid,
      keyB64: generated.keyB64,
      source: 'random',
      createdAt: new Date().toISOString(),
    });
    ring.activeKid = generated.kid;
    this.writeKeyRing(ring);
    return { kid: generated.kid, key: generated.key };
  }

  private resolveDecryptKey(kid: string, kdfSaltB64?: string): Buffer | undefined {
    const passphrase = this.resolveConfiguredPassphrase();
    const activePassDigest = passphrase ? passphraseFingerprint(passphrase) : undefined;
    const ring = this.readKeyRing();
    const existing = ring?.keys.find(
      (k) =>
        k.kid === kid &&
        !k.revoked &&
        (k.source !== 'scrypt' || !activePassDigest || !k.passphraseDigest || k.passphraseDigest === activePassDigest),
    );
    if (existing) {
      return Buffer.from(existing.keyB64, 'base64url');
    }
    if (!passphrase || !kdfSaltB64) return undefined;

    const digest = passphraseFingerprint(passphrase);
    const cacheKey = `${digest}:${kdfSaltB64}`;
    let derived = this.scryptCache.get(cacheKey);
    if (!derived) {
      let saltBytes: Buffer;
      try {
        saltBytes = Buffer.from(kdfSaltB64, 'base64url');
      } catch {
        return undefined;
      }
      if (saltBytes.length < 16) return undefined;
      derived = deriveTeamKeyScrypt(passphrase, saltBytes);
      if (this.scryptCache.size >= 32) {
        const oldest = this.scryptCache.keys().next().value;
        if (oldest) this.scryptCache.delete(oldest);
      }
      this.scryptCache.set(cacheKey, derived);
    }
    if (computeKeyId(derived) !== kid) return undefined;

    const nextRing = ring ?? { activeKid: kid, keys: [] };
    nextRing.keys.push({
      kid,
      keyB64: derived.toString('base64url'),
      source: 'scrypt',
      kdfSaltB64,
      passphraseDigest: digest,
      createdAt: new Date().toISOString(),
    });
    if (!nextRing.activeKid) nextRing.activeKid = kid;
    this.writeKeyRing(nextRing);
    return derived;
  }

  public getKeyRingSummary(): {
    activeKid: string;
    keys: Array<{ kid: string; source: SwmKeyRingEntry['source']; createdAt: string; revoked: boolean }>;
  } {
    const active = this.getActiveSendKey();
    const ring = this.readKeyRing()!;
    return {
      activeKid: active.kid,
      keys: ring.keys.map((k) => ({
        kid: k.kid,
        source: k.source,
        createdAt: k.createdAt,
        revoked: Boolean(k.revoked),
      })),
    };
  }

  /**
   * Rotates the team SWM encryption key to a fresh random 256-bit key (#18) and distributes
   * X25519-sealed key grants over SWM to all non-blocked contacts with `swmEncPublicKey`.
   * Offboarded or removed members are excluded and cannot decrypt future packets.
   */
  public async rotateTeamKey(options: { revokeOldKeys?: boolean } = {}): Promise<{
    kid: string;
    sealedForActorIds: string[];
    sentPacket: boolean;
  }> {
    const prev = this.getActiveSendKey();
    const next = generateSwmKeyMaterial();
    const ring = this.readKeyRing() ?? { activeKid: prev.kid, keys: [] };
    if (options.revokeOldKeys) {
      for (const entry of ring.keys) entry.revoked = true;
    }
    ring.keys.push({
      kid: next.kid,
      keyB64: next.keyB64,
      source: 'rotated',
      createdAt: new Date().toISOString(),
    });
    ring.activeKid = next.kid;
    this.writeKeyRing(ring);

    const eligibleContacts = this.store
      .listContacts()
      .filter((c) => !c.blocked && Boolean(c.swmEncPublicKey));
    const grants: SwmKeyGrant[] = eligibleContacts.map((contact) =>
      sealTeamKeyForPeer({
        recipientActorId: contact.actorId,
        recipientEncPublicKeyB64: contact.swmEncPublicKey!,
        kid: next.kid,
        teamKey: next.key,
      }),
    );

    let sentPacket = false;
    if (grants.length > 0) {
      const self = this.store.getSelfIdentity();
      const signingKey = this.store.getActorSwmSigningKey(self.actorId);
      const seq = this.store.nextSwmSenderSeq(self.actorId);
      const packet = encryptSwmPacketV2({
        payload: {
          kind: 'key_rotation',
          senderHandle: self.handle,
          grants,
        },
        key: prev.key,
        kid: prev.kid,
        kdfSalt: prev.kdfSalt,
        senderId: self.actorId,
        senderSigningKey: signingKey,
        seq,
      });
      this.store.markSeenSwmPacket(packet.packetId);
      try {
        await this.requireContextGraph();
        await this.sendSwm(packet, 0);
        sentPacket = true;
      } catch {
        // Offline or mock without node: queue so remaining peers still receive the grant once online.
        this.store.enqueueSync('swm_publish', { kind: 'swm', packet } satisfies QueuedSwmPayload);
      }
    }

    this.publishStatus(this.composeStatus(new Date().toISOString()));
    return {
      kid: next.kid,
      sealedForActorIds: eligibleContacts.map((c) => c.actorId),
      sentPacket,
    };
  }

  public createEncryptedSwmPacket(item: WorkspaceItem): SwmWirePacket {
    const subGraph = mapModeToSubGraph(item.mode);
    const { kid, key, kdfSalt } = this.getActiveSendKey();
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
    const targetActorIdSet = new Set<string>();
    const recipientHandlesByKey = new Map<string, string>();
    let isBroadcast = allRecipients.length === 0;

    for (const recipient of allRecipients) {
      if (recipient.kind === 'team') {
        if (!recipient.actorId && recipient.handle.toLowerCase() === '@team') {
          isBroadcast = true;
        } else {
          // Named teams expand at send time to their current member list (#104).
          const team =
            this.store.findTeamByIdOrHandle(recipient.actorId ?? recipient.handle) ??
            (recipient.actorId && recipient.handle
              ? this.store.findTeamByIdOrHandle(recipient.handle)
              : undefined);
          if (team) {
            for (const memberId of team.memberActorIds) {
              targetActorIdSet.add(memberId);
            }
          }
        }
      } else {
        const resolvedId =
          recipient.actorId ?? this.store.findActorByHandleOrId(recipient.handle)?.actorId;
        if (recipient.actorId) recipientIdSet.add(recipient.actorId);
        if (resolvedId) targetActorIdSet.add(resolvedId);
      }

      if (recipient.handle) {
        const handleKey = recipient.handle.toLowerCase();
        if (!recipientHandlesByKey.has(handleKey)) {
          recipientHandlesByKey.set(handleKey, recipient.handle);
        }
      }
    }

    const recipientIds = Array.from(recipientIdSet);
    const targetActorIds = Array.from(targetActorIdSet);
    const recipientHandles = Array.from(recipientHandlesByKey.values());
    const signingKey = this.store.getActorSwmSigningKey(packetSender.senderId);
    const seq = this.store.nextSwmSenderSeq(packetSender.senderId);

    const payload: SwmPlaintextPayloadV2 = {
      kind: 'item',
      mode: item.mode,
      subGraph,
      senderHandle: packetSender.senderHandle,
      senderKind: packetSender.senderKind,
      recipientId: primaryRecipient?.actorId,
      recipientHandle: primaryRecipient?.handle,
      recipientKind: primaryRecipient?.kind,
      ...(recipientIds.length > 0 ? { recipientIds } : {}),
      ...(recipientHandles.length > 0 ? { recipientHandles } : {}),
      ...(targetActorIds.length > 0 ? { targetActorIds } : {}),
      isBroadcast,
      item,
    };

    return encryptSwmPacketV2({
      payload,
      key,
      kid,
      kdfSalt,
      senderId: packetSender.senderId,
      senderSigningKey: signingKey,
      seq,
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

    const baseMs = Date.parse(item.updatedAt);
    const runMs = Date.parse(run.updatedAt);
    const nextUpdatedAt =
      Number.isFinite(baseMs) && (!Number.isFinite(runMs) || runMs <= baseMs)
        ? new Date(baseMs + 1).toISOString()
        : run.updatedAt;

    // #106: preserve the sender's handoff metadata and carry the recipient's run result /
    // reject reason back inside the swm_status handoff payload. HandoffRun uses `lastError`
    // for both execution failures and the reject reason.
    const runError = run.lastError;
    const handoffWithRun = item.handoff
      ? {
          ...item.handoff,
          ...(run.output && run.output.trim() ? { lastRunOutput: run.output } : {}),
          ...(runError && runError.trim() ? { lastRunError: runError } : {}),
        }
      : item.handoff;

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
      ...(handoffWithRun ? { handoff: handoffWithRun } : {}),
      updatedAt: nextUpdatedAt,
    };
    const packet = this.createEncryptedSwmPacket(statusItem);
    return this.sendOrQueueSwm('swm_status', packet, item.id);
  }

  public async publishInboxAckToSwm(
    item: WorkspaceItem,
    ack: { actorId: string; status: ItemStatus; message?: string; output?: string },
  ): Promise<boolean> {
    if (item.visibility === 'private') return false;
    const actor = this.store.getActorById(ack.actorId) ?? this.store.getSelfIdentity();
    const handoffWithRun = item.handoff
      ? {
          ...item.handoff,
          ...(ack.output && ack.output.trim() ? { lastRunOutput: ack.output } : {}),
        }
      : item.handoff;

    const statusItem: WorkspaceItem = {
      ...item,
      senderId: actor.actorId,
      senderHandle: actor.handle,
      senderKind: actor.kind,
      recipient: {
        kind: item.senderKind,
        actorId: item.senderId,
        handle: item.senderHandle,
      },
      status: ack.status,
      ...(handoffWithRun ? { handoff: handoffWithRun } : {}),
      updatedAt: item.updatedAt,
    };
    const packet = this.createEncryptedSwmPacket(statusItem);
    return this.sendOrQueueSwm('swm_status', packet, item.id);
  }

  private async sendOrQueueSwm(op: SyncOpType, packet: SwmWirePacket, itemId: string): Promise<boolean> {
    // Our own packets come back from the SWM view; never import them.
    this.store.markSeenSwmPacket(packet.packetId);
    // Persist the queued write before sending (WAL) so crashes mid-flight never lose it; coalesced per item (#85).
    const queued = this.store.enqueueSync(op, { kind: 'swm', packet } satisfies QueuedSwmPayload, itemId);
    this.inFlightQueueIds.add(queued.id);
    try {
      await this.requireContextGraph();
      await this.sendSwm(packet, 0);
      if (this.store.getSyncQueueEntry(queued.id)?.updatedAt === queued.updatedAt) {
        this.store.deleteSyncQueueEntry(queued.id);
      }
      if (op === 'swm_publish') this.store.setItemSwmSynced(itemId, true);
      this.noteWriteOk();
      return true;
    } catch (err) {
      const e = asDkgError(err);
      if (op === 'swm_publish') this.store.setItemSwmSynced(itemId, false);
      this.noteWriteFailure(e);
      return false;
    } finally {
      this.inFlightQueueIds.delete(queued.id);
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
      if (this.inFlightQueueIds.has(entry.id)) continue;
      const payload = this.parseQueuedPayload(entry);
      if (!payload) {
        if (this.isLegacyPreV2SwmPayload(entry)) {
          this.store.deleteSyncQueueEntry(entry.id);
        } else {
          this.store.deadLetterSyncQueueEntry(entry.id, 'Unreadable queue entry');
        }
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
      const packet = SwmWirePacketV2Schema.safeParse(raw.packet);
      return packet.success ? { kind: 'swm', packet: packet.data } : undefined;
    }
    // Rows written by earlier versions: `{ name, contextGraphId, visibility, content }`.
    if (entry.opType === 'wm_publish' && entry.itemId) return { kind: 'wm', itemId: entry.itemId };
    return undefined;
  }

  private isLegacyPreV2SwmPayload(entry: SyncQueueEntry): boolean {
    if (entry.opType !== 'swm_publish' && entry.opType !== 'swm_status') return false;
    try {
      const raw = JSON.parse(entry.payloadJson) as Record<string, unknown>;
      if (!raw || typeof raw !== 'object') return false;
      if (raw.kind === 'wm' || raw.kind === 'swm') return false;
      const content = raw.content as Record<string, unknown> | undefined;
      const encrypted = content?.encrypted as Record<string, unknown> | undefined;
      return (
        raw.visibility === 'swm' ||
        encrypted?.v === 1 ||
        (Boolean(content) && typeof raw.name === 'string')
      );
    } catch {
      return false;
    }
  }

  public discardAllDeadLetters(): number {
    const deleted = this.store.discardAllDeadSyncQueue();
    if (deleted > 0) {
      this.publishStatus(this.composeStatus(new Date().toISOString()));
    }
    return deleted;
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
    let earliestDeferredAt: string | undefined;
    try {
      for (let page = 0; page < SWM_MAX_PAGES_PER_POLL; page += 1) {
        const rows = await this.querySwmPage(cg, since, page * SWM_PAGE_SIZE);
        for (const row of rows) {
          let deferredThisRow = false;
          const decoded = this.decodeEnvelope(row.envelope);
          if (decoded.kind === 'legacy_v1') {
            this.handleLegacyV1Rejection(decoded.packetId);
          } else if (decoded.kind === 'v2') {
            this.lastImportDeferredByRateLimit = false;
            if (await this.importPacket(decoded.packet)) imported += 1;
            deferredThisRow = this.lastImportDeferredByRateLimit;
          }
          if (deferredThisRow) {
            // Leave the cursor before a packet the inbound rate limiter deferred; the next poll
            // after the window must fetch and deliver it (#89).
            if (!earliestDeferredAt || row.sentAt < earliestDeferredAt) {
              earliestDeferredAt = row.sentAt;
            }
          } else if (!earliestDeferredAt && row.sentAt > maxTs) {
            maxTs = row.sentAt;
          }
        }
        if (rows.length < SWM_PAGE_SIZE) break;
      }
    } catch (err) {
      const e = asDkgError(err);
      if (e.kind === 'context_graph') this.contextGraphReadyFor = undefined;
      this.lastPollError = e.message;
      throw e;
    }
    if (earliestDeferredAt) {
      const deferredMs = Date.parse(earliestDeferredAt);
      if (Number.isFinite(deferredMs)) {
        const beforeDeferred = new Date(Math.max(0, deferredMs - 1)).toISOString();
        if (!maxTs || beforeDeferred < maxTs) maxTs = beforeDeferred;
      }
    }
    if (maxTs) this.store.setSetting(this.cursorKey(cg), maxTs);
    this.lastPollError = undefined;
    this.lastPollOkAt = new Date().toISOString();
    this.publishStatus(this.composeStatus(this.lastPollOkAt));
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

  private decodeEnvelope(
    envelope: string,
  ): { kind: 'v2'; packet: SwmWirePacket } | { kind: 'legacy_v1'; packetId?: string } | { kind: 'invalid' } {
    try {
      const json = Buffer.from(envelope, 'base64url').toString('utf8');
      const raw = JSON.parse(json) as Record<string, unknown>;
      if (raw && typeof raw === 'object' && raw.v !== 2) {
        // Explicit fail-closed rejection for legacy v1 or unversioned envelopes.
        const encrypted = raw.encrypted as Record<string, unknown> | undefined;
        if (encrypted?.v === 1 || typeof raw.packetId === 'string') {
          return {
            kind: 'legacy_v1',
            packetId: typeof raw.packetId === 'string' ? raw.packetId : undefined,
          };
        }
        return { kind: 'invalid' };
      }
      const parsed = SwmWirePacketV2Schema.safeParse(raw);
      return parsed.success ? { kind: 'v2', packet: parsed.data } : { kind: 'invalid' };
    } catch {
      return { kind: 'invalid' };
    }
  }

  private handleLegacyV1Rejection(packetId?: string): void {
    const key = packetId || `legacy_${Date.now()}`;
    if (packetId && this.store.hasSeenSwmPacket(packetId)) return;
    if (packetId) this.store.markSeenSwmPacket(packetId);
    this.rejectedLegacyCount += 1;
    this.emitSecurityBlock(
      key,
      'legacy-v1',
      'Rejected legacy v1 SWM packet (unauthenticated format is no longer accepted)',
    );
  }

  private emitSecurityBlock(sourceId: string, actorHandle: string, summary: string): void {
    const event = this.store.appendSecurityEvent({
      source: 'swm_inbound',
      sourceId,
      actorHandle,
      action: 'block',
      severity: 'high',
      riskScore: 85,
      summary,
      findings: [],
      engineUsed: 'local',
    });
    this.broadcast({ type: 'security_event', event });
  }

  /** Applies one authenticated v2 inbound packet; returns true when an item was created or updated. */
  private async importPacket(packet: SwmWirePacket): Promise<boolean> {
    this.lastImportDeferredByRateLimit = false;
    if (this.store.hasSeenSwmPacket(packet.packetId)) return false;

    // 1. Verify Ed25519 signature over canonical header + ciphertext BEFORE any KDF/decrypt (#17).
    if (!verifySwmPacketV2Signature(packet)) {
      this.store.markSeenSwmPacket(packet.packetId);
      this.emitSecurityBlock(packet.packetId, packet.senderId, 'Rejected SWM packet with invalid Ed25519 signature');
      return false;
    }

    // 2. Authenticate sender key against local actors / pinned peer keys (#83).
    if (this.store.isSelfOrOwnedActor(packet.senderId)) {
      const selfActor = this.store.getActorById(packet.senderId);
      if (selfActor?.swmPublicKey && selfActor.swmPublicKey !== packet.senderPublicKey) {
        this.emitSecurityBlock(packet.packetId, selfActor.handle, 'Blocked spoofed SWM packet claiming local actor identity');
      }
      this.store.markSeenSwmPacket(packet.packetId);
      return false;
    }

    const existingActor = this.store.getActorById(packet.senderId);
    if (existingActor) {
      // `trustLevel` is typed as a literal union that does not model the runtime-only 'blocked'
      // marker (blocked contacts are stored via the `blocked` boolean), so widen before comparing.
      const senderTrust = (existingActor.trustLevel as string | undefined) ?? '';
      if (existingActor.blocked || senderTrust === 'blocked') {
        this.store.markSeenSwmPacket(packet.packetId);
        return false;
      }
      if (!existingActor.swmPublicKey) {
        this.store.markSeenSwmPacket(packet.packetId);
        this.emitSecurityBlock(
          packet.packetId,
          existingActor.handle,
          `Rejected SWM packet for ${existingActor.handle}: contact has no pinned SWM public key`,
        );
        return false;
      }
      if (existingActor.swmPublicKey !== packet.senderPublicKey) {
        this.store.markSeenSwmPacket(packet.packetId);
        this.emitSecurityBlock(
          packet.packetId,
          existingActor.handle,
          `Rejected SWM packet for ${existingActor.handle}: sender public key mismatch`,
        );
        return false;
      }
    } else {
      const pinnedKey = this.store.getSwmPeerKey(packet.senderId);
      if (pinnedKey && pinnedKey !== packet.senderPublicKey) {
        this.store.markSeenSwmPacket(packet.packetId);
        this.emitSecurityBlock(
          packet.packetId,
          packet.senderId,
          `Rejected SWM packet for ${packet.senderId}: sender public key changed without re-invite`,
        );
        return false;
      }
    }

    // 3. Timestamp future skew & sliding replay window (#17).
    const packetTsMs = Date.parse(packet.timestamp);
    if (!Number.isFinite(packetTsMs) || packetTsMs > Date.now() + SWM_FUTURE_SKEW_MS) {
      this.store.markSeenSwmPacket(packet.packetId);
      this.emitSecurityBlock(
        packet.packetId,
        existingActor?.handle ?? packet.senderId,
        'Rejected SWM packet with invalid or far-future timestamp',
      );
      return false;
    }
    if (!this.store.checkSwmReplay(packet.senderPublicKey, packet.seq, packet.nonce)) {
      this.store.markSeenSwmPacket(packet.packetId);
      this.emitSecurityBlock(
        packet.packetId,
        existingActor?.handle ?? packet.senderId,
        `Rejected replayed SWM packet (seq ${packet.seq})`,
      );
      return false;
    }

    // 4. Resolve team key from keyring / per-team scrypt and verify GCM tag + AAD (#16, #18, #112).
    const key = this.resolveDecryptKey(packet.kid, packet.kdfSalt);
    let payload: SwmPlaintextPayloadV2;
    if (!key) {
      this.noteUndecryptablePacket(packet, existingActor?.handle);
      return false;
    }
    try {
      payload = decryptSwmPacketV2(packet, key);
    } catch {
      this.noteUndecryptablePacket(packet, existingActor?.handle);
      return false;
    }

    if (this.undecryptablePacketIds.delete(packet.packetId) && this.undecryptablePacketIds.size === 0) {
      this.lastDecryptError = undefined;
    }

    // A blocked human owner also blocks every agent handle under that owner (#110).
    const blockedOwner = this.findBlockedHumanOwner(payload.senderHandle);
    if (blockedOwner) {
      this.store.markSeenSwmPacket(packet.packetId);
      this.emitSecurityBlock(
        packet.packetId,
        payload.senderHandle,
        `Rejected SWM packet: sender's owner ${blockedOwner.handle} is blocked`,
      );
      return false;
    }

    // Check handle consistency / anti-impersonation against local contacts before TOFU pinning.
    if (existingActor && payload.senderHandle.toLowerCase() !== existingActor.handle.toLowerCase()) {
      this.store.markSeenSwmPacket(packet.packetId);
      this.emitSecurityBlock(
        packet.packetId,
        existingActor.handle,
        `Rejected SWM packet: handle ${payload.senderHandle} does not match pinned contact ${existingActor.handle}`,
      );
      return false;
    }
    if (!existingActor) {
      const handleOwner = this.store.findActorByHandleOrId(payload.senderHandle);
      // Zero-setup installs share factory-default `@owner` / `@owner/opencode` before renaming;
      // block handle impersonation against any added contact or customized local handle (#83).
      const isFactoryDefaultSelf =
        handleOwner?.trustLevel === 'self' &&
        (handleOwner.handle.toLowerCase() === '@owner' ||
          handleOwner.handle.toLowerCase() === '@owner/opencode');
      if (handleOwner && handleOwner.actorId !== packet.senderId && !isFactoryDefaultSelf) {
        this.store.markSeenSwmPacket(packet.packetId);
        this.emitSecurityBlock(
          packet.packetId,
          payload.senderHandle,
          `Rejected SWM packet: unverified sender ${packet.senderId} claimed existing handle ${payload.senderHandle}`,
        );
        return false;
      }
      this.store.pinSwmPeerKey(packet.senderId, packet.senderPublicKey);
    }

    // 5. Handle key rotation control packets (#18).
    if (payload.kind === 'key_rotation') {
      this.store.recordSwmReplay(packet.senderPublicKey, packet.seq, packet.nonce);
      this.store.markSeenSwmPacket(packet.packetId);
      this.applyInboundKeyRotation(payload.grants);
      return false;
    }

    // 6. Enforce addressing on decrypted routing metadata (#104).
    const existingItem = this.store.getItemById(payload.item.id);
    if (!existingItem && this.store.isItemDeleted(payload.item.id)) {
      this.store.recordSwmReplay(packet.senderPublicKey, packet.seq, packet.nonce);
      this.store.markSeenSwmPacket(packet.packetId);
      return false;
    }
    if (!this.isAddressedToLocalWorkspaceV2(payload, existingItem, packet.senderId)) {
      this.store.recordSwmReplay(packet.senderPublicKey, packet.seq, packet.nonce);
      this.store.markSeenSwmPacket(packet.packetId);
      return false;
    }

    // 7. Receiver-side authorization of every imported field (#83).
    const decryptedItem = payload.item;
    let upsertRole: 'author' | 'recipient' = 'author';
    if (!existingItem) {
      if (
        decryptedItem.senderId !== packet.senderId ||
        decryptedItem.senderHandle.toLowerCase() !== payload.senderHandle.toLowerCase() ||
        decryptedItem.senderKind !== payload.senderKind
      ) {
        this.store.markSeenSwmPacket(packet.packetId);
        this.emitSecurityBlock(
          packet.packetId,
          payload.senderHandle,
          'Rejected SWM item with forged sender fields inside encrypted payload',
        );
        return false;
      }
      if (
        decryptedItem.mode === 'handoff' &&
        decryptedItem.handoff &&
        decryptedItem.handoff.sourceActorId !== packet.senderId
      ) {
        this.store.markSeenSwmPacket(packet.packetId);
        this.emitSecurityBlock(
          packet.packetId,
          payload.senderHandle,
          'Rejected SWM handoff with forged handoff.sourceActorId',
        );
        return false;
      }
    } else {
      const existingMs = Date.parse(existingItem.updatedAt);
      const incomingMs = Date.parse(decryptedItem.updatedAt);
      if (!Number.isFinite(incomingMs) || (Number.isFinite(existingMs) && incomingMs <= existingMs)) {
        this.store.markSeenSwmPacket(packet.packetId);
        this.emitSecurityBlock(
          packet.packetId,
          payload.senderHandle,
          `Rejected stale/replayed update for item ${existingItem.id}`,
        );
        return false;
      }
      if (packet.senderId === existingItem.senderId) {
        if (decryptedItem.senderId !== existingItem.senderId) {
          this.store.markSeenSwmPacket(packet.packetId);
          this.emitSecurityBlock(packet.packetId, payload.senderHandle, 'Rejected item author rewrite');
          return false;
        }
        upsertRole = 'author';
      } else if (this.isActorAddressedToItem(existingItem, packet.senderId, payload.senderHandle)) {
        upsertRole = 'recipient';
      } else {
        this.store.markSeenSwmPacket(packet.packetId);
        this.emitSecurityBlock(
          packet.packetId,
          payload.senderHandle,
          `Rejected unauthorized overwrite of item ${existingItem.id} by ${payload.senderHandle}`,
        );
        return false;
      }
    }

    const isNewInboundItem = !existingItem;
    if (isNewInboundItem && this.antiSpam) {
      const inboundCheck = this.antiSpam.checkInbound({
        senderId: packet.senderId,
        mode: decryptedItem.mode,
        title: decryptedItem.title,
        body: decryptedItem.body,
      });
      if (!inboundCheck.allowed) {
        if (inboundCheck.code === 'ANTISPAM_INBOUND_LIMIT') {
          if (!this.rateLimitNotifiedPacketIds.has(packet.packetId)) {
            this.rateLimitNotifiedPacketIds.add(packet.packetId);
            const event = this.store.appendSecurityEvent({
              source: 'swm_inbound',
              sourceId: decryptedItem.id,
              actorHandle: payload.senderHandle,
              action: 'block',
              severity: 'medium',
              riskScore: 65,
              summary: inboundCheck.reason ?? 'Anti-spam: inbound SWM packet blocked',
              findings: [],
              engineUsed: 'local',
            });
            this.broadcast({ type: 'security_event', event });
          }
          // Rate-limit deferral, not a permanent drop: leave the packet unseen and unrecorded so
          // the next poll after the window can deliver it (#89).
          this.lastImportDeferredByRateLimit = true;
          return false;
        }
        const event = this.store.appendSecurityEvent({
          source: 'swm_inbound',
          sourceId: decryptedItem.id,
          actorHandle: payload.senderHandle,
          action: 'block',
          severity: 'medium',
          riskScore: 65,
          summary: inboundCheck.reason ?? 'Anti-spam: inbound SWM packet blocked',
          findings: [],
          engineUsed: 'local',
        });
        this.broadcast({ type: 'security_event', event });
        this.store.recordSwmReplay(packet.senderPublicKey, packet.seq, packet.nonce);
        this.store.markSeenSwmPacket(packet.packetId);
        return false;
      }
    }

    const persisted = this.store.upsertExternalItem(
      { ...decryptedItem, swmSynced: true },
      { role: upsertRole },
    );
    if (persisted.rejected) {
      this.store.markSeenSwmPacket(packet.packetId);
      return false;
    }
    this.store.recordSwmReplay(packet.senderPublicKey, packet.seq, packet.nonce);
    this.store.markSeenSwmPacket(packet.packetId);
    this.rateLimitNotifiedPacketIds.delete(packet.packetId);

    const trustLevel = existingActor?.trustLevel ?? 'external';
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
    const scan = await this.guard.scan({
      text: inboundText,
      source: 'swm_inbound',
      mode: guardMode,
      trustLevel,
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
      payload.recipientHandle ??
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
      this.maybeAutoAcceptHandoff(persisted.item, existingActor);
    }
    return true;
  }

  /** Returns the local human contact that owns `@owner/agent`, when that owner is blocked (#110). */
  private findBlockedHumanOwner(senderHandle: string): ActorIdentity | undefined {
    const trimmed = senderHandle.trim();
    if (!trimmed.startsWith('@')) return undefined;
    const slash = trimmed.indexOf('/');
    if (slash <= 1 || slash === trimmed.length - 1) return undefined;
    const ownerHandle = trimmed.slice(0, slash);
    const agentPart = trimmed.slice(slash + 1);
    if (ownerHandle.includes('/') || agentPart.includes('/')) return undefined;
    const owner = this.store.findActorByHandleOrId(ownerHandle);
    if (!owner) return undefined;
    // See importPacket: 'blocked' is a runtime marker backed by the `blocked` boolean.
    const ownerTrust = (owner.trustLevel as string | undefined) ?? '';
    return owner.blocked || ownerTrust === 'blocked' ? owner : undefined;
  }

  private noteUndecryptablePacket(packet: SwmWirePacket, actorHandle?: string): void {
    const firstSeen = !this.undecryptablePacketIds.has(packet.packetId);
    this.undecryptablePacketIds.add(packet.packetId);
    const who = actorHandle ?? packet.senderId;
    this.lastDecryptError = `Cannot decrypt team messages from ${who} (key ${packet.kid}): check the team key or passphrase`;
    if (firstSeen) {
      const event = this.store.appendSecurityEvent({
        source: 'swm_inbound',
        sourceId: packet.packetId,
        actorHandle: who,
        action: 'flag',
        severity: 'medium',
        riskScore: 40,
        summary: this.lastDecryptError,
        findings: [],
        engineUsed: 'local',
      });
      this.broadcast({ type: 'security_event', event });
    }
  }

  private applyInboundKeyRotation(grants: SwmKeyGrant[]): void {
    const localIds = [
      this.store.getSelfIdentity().actorId,
      ...this.store.listLocalAgents().map((a) => a.actorId),
    ];
    for (const actorId of localIds) {
      const grant = grants.find((g) => g.recipientActorId === actorId);
      if (!grant) continue;
      const priv = this.store.getActorSwmEncryptionPrivateKey(actorId);
      if (!priv) continue;
      try {
        const newKey = unsealTeamKeyFromPeer(grant, priv);
        if (computeKeyId(newKey) !== grant.kid) continue;
        const ring = this.readKeyRing() ?? { activeKid: grant.kid, keys: [] };
        if (!ring.keys.some((k) => k.kid === grant.kid)) {
          ring.keys.push({
            kid: grant.kid,
            keyB64: newKey.toString('base64url'),
            source: 'rotated',
            createdAt: new Date().toISOString(),
          });
        }
        ring.activeKid = grant.kid;
        this.writeKeyRing(ring);
        return;
      } catch {
        // Ignore unseal failures for grants we cannot open.
      }
    }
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
    const alreadySealed = isWmLifecycleLocked(create.status, created);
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
    const statusBefore = await this.checkStatus({ force: true });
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
  // Addressing & auto-accept (#83, #104)
  // ---------------------------------------------------------------------------

  private isActorAddressedToItem(item: WorkspaceItem, actorId: string, handle: string): boolean {
    const lowerHandle = handle.toLowerCase();
    const refs = [...(item.recipient ? [item.recipient] : []), ...(item.recipients ?? [])];
    for (const ref of refs) {
      if (ref.actorId && ref.actorId === actorId) return true;
      if (!ref.actorId && ref.handle.toLowerCase() === lowerHandle) return true;
    }
    if (item.handoff?.targetActorId) {
      if (item.handoff.targetActorId === actorId) return true;
    } else if (item.handoff?.targetHandle.toLowerCase() === lowerHandle) {
      return true;
    }
    return false;
  }

  private isAddressedToLocalWorkspaceV2(
    payload: Extract<SwmPlaintextPayloadV2, { kind: 'item' }>,
    existingItem?: WorkspaceItem,
    senderId?: string,
  ): boolean {
    if (existingItem) {
      // An inbound status/ack from a sibling recipient must address THIS workspace; otherwise
      // Dave's reply to Bob could overwrite Bob's own copy on every peer that stored the item (#107).
      if (senderId && senderId !== existingItem.senderId && !this.store.isSelfOrOwnedActor(existingItem.senderId)) {
        const addressesLocal =
          (payload.recipientId ? this.store.isSelfOrOwnedActor(payload.recipientId) : false) ||
          (payload.recipientHandle
            ? this.store.isSelfOrOwnedActor(payload.recipientHandle)
            : false);
        if (!addressesLocal) return false;
      }
      return true;
    }
    if (payload.isBroadcast) return true;

    const self = this.store.getSelfIdentity();
    const localAgents = this.store.listLocalAgents();
    const localIds = new Set([self.actorId, ...localAgents.map((a) => a.actorId)]);
    const localHandles = new Set(
      [self.handle, ...localAgents.map((a) => a.handle)].map((h) => h.toLowerCase()),
    );

    if (payload.targetActorIds && payload.targetActorIds.length > 0) {
      return payload.targetActorIds.some((id) => localIds.has(id));
    }
    if (payload.recipientKind === 'team') {
      // Only literal `@team` broadcasts reach everyone; named teams require `targetActorIds` (#104).
      return (
        payload.recipientHandle?.toLowerCase() === '@team' ||
        Boolean(payload.recipientHandles?.some((h) => h.toLowerCase() === '@team'))
      );
    }
    if (payload.recipientId && localIds.has(payload.recipientId)) return true;
    if (payload.recipientHandle && localHandles.has(payload.recipientHandle.toLowerCase())) {
      return true;
    }
    if (payload.recipientIds?.some((id) => localIds.has(id))) return true;
    if (payload.recipientHandles?.some((h) => localHandles.has(h.toLowerCase()))) return true;
    return false;
  }

  private maybeAutoAcceptHandoff(item: WorkspaceItem, verifiedSender?: ActorIdentity): void {
    if (!this.onAutoAcceptHandoff) return;

    // Auto-accept requires a pinned, non-blocked, trusted contact with explicit opt-in (#83).
    const trustedSender = Boolean(
      verifiedSender &&
        verifiedSender.swmPublicKey &&
        !verifiedSender.blocked &&
        verifiedSender.trustLevel === 'trusted' &&
        verifiedSender.autoAcceptHandoffs,
    );
    if (!trustedSender) return;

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
        } else {
          addMatch(localAgents[0]);
        }
      }
    }

    const matchedAgents = localAgents.filter((agent) => matchedActorIds.has(agent.actorId));
    for (const matchedAgent of matchedAgents) {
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

  /** Proxies authenticated HTTP requests to the resolved local/configured DKG V10 node. */
  public async callNodeApi(
    routePath: string,
    init: RequestInit = {},
    timeoutMs = 10_000,
  ): Promise<Response> {
    return this.requestUrl(this.getApiUrl(), routePath, init, timeoutMs);
  }

  private async request(routePath: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    return this.requestUrl(this.getApiUrl(), routePath, init, timeoutMs);
  }

  private async requestUrl(
    baseUrl: string,
    routePath: string,
    init: RequestInit,
    timeoutMs: number,
    options: { withToken?: boolean; overrideToken?: string } = {},
  ): Promise<Response> {
    const policy = isAllowedNodeUrl(baseUrl);
    if (!policy.ok) throw new DkgRequestError(policy.reason!, 'refused');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = new Headers(init.headers);
      const token =
        options.withToken === false
          ? undefined
          : options.overrideToken !== undefined
            ? options.overrideToken
            : this.tokenFor(baseUrl);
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
