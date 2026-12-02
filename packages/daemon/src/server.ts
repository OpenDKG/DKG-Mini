// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import {
  AddContactRequestSchema,
  AddGroupMemberRequestSchema,
  AgentHandoffPayloadSchema,
  AgentManifestUpdateSchema,
  AiAssistRequestSchema,
  ContactFriendStatusSchema,
  CreateGroupJoinRequestSchema,
  CreateGroupReportRequestSchema,
  CreateGroupRequestSchema,
  CreateItemRequestSchema,
  CreateTeamRequestSchema,
  GroupDiscussRequestSchema,
  GroupHandoffRequestSchema,
  GroupReportStatusSchema,
  GuardModeSchema,
  GuardSourceSchema,
  HandoffSessionStateSchema,
  InboxAckRequestSchema,
  ItemStatusSchema,
  OffboardContactRequestSchema,
  ParseIntentRequestSchema,
  RegisterAgentRequestSchema,
  ReorderItemsRequestSchema,
  ResolveGroupReportRequestSchema,
  ReviewGroupJoinRequestSchema,
  SendGroupMessageRequestSchema,
  TrustLevelSchema,
  UpdateContactRequestSchema,
  UpdateGroupMemberRequestSchema,
  UpdateGroupRequestSchema,
  UpdateItemRequestSchema,
  UpdateTeamRequestSchema,
  WorkspaceItemSchema,
  WorkspaceModeSchema,
  type CreateItemRequest,
  type DaemonWsEvent,
  type GuardScanResult,
  type GuardSeverity,
  type GuardSource,
  type ManagedDkgNodeStatus,
  type RecipientRef,
  type TrustLevel,
  type WorkspaceItem,
} from '@dkg-mini/shared';
import { z } from 'zod';
import { runAiAssist } from './ai/assist.js';
import { GroupDiscussionOrchestrator } from './ai/group-discussion.js';
import { parseIntent, type FetchLike } from './ai/parser.js';
import { AgentRunner, type AgentStepExecutor } from './ai/runner.js';
import { AUTH_LOGIN_ASSERTION_SETTING, buildSignedInviteCard } from './auth-assertion.js';
import {
  AccessDeniedError,
  OriginPolicy,
  isHttpsOrLoopbackUrl,
  isJsonContentType,
  isLoopbackHostname,
  bindTokenWeakness,
} from './access-control.js';
import { DeviceAuth, PairingError, resolveInstallToken, type AuthPrincipal } from './device-auth.js';
import { isStaticUiPath, resolveUiDir, serveStaticUi } from './static-ui.js';
import {
  DEFAULT_TEAM_SWM_PASSPHRASE,
  EXAMPLE_TEAM_SWM_PASSPHRASE,
  loadConfig,
  type AiProviderKind,
  type DaemonConfig,
} from './config.js';
import { AccountConflictError, DaemonStore } from './db.js';
import { DkgBridge } from './dkg/client.js';
import { DkgNodeSupervisor } from './dkg/node-supervisor.js';
import { HttpDkgTransportAdapter, type IDkgTransportAdapter } from './dkg/transport-adapter.js';
import { SessionHandoffEngine } from './messaging/session-handoff-engine.js';
import { V10MessagingService } from './messaging/v10-messaging-service.js';
import {
  connectHarness,
  detectHarnesses,
  disconnectHarness,
  type HarnessId,
} from './harnesses.js';
import { ServiceHealthSupervisor } from './health-supervisor.js';
import { DkgMiniMcpServer } from './mcp/server.js';
import { LocalSecretVault, vaultKeyHealth } from './vault.js';
import {
  KeyAuthError,
  KeyAuthService,
  KeyLoginSchema,
  KeyRegisterSchema,
} from './key-auth.js';
import {
  OtpError,
  OtpService,
  RequestOtpSchema,
  VerifyOtpSchema,
} from './otp.js';
import {
  StagingValidationError,
  ensureCapturesDir,
  getSandboxPolicy,
  openCapturesFolder,
  removeStagedFileSafely,
  stageUploadedFile,
} from './sandbox.js';
import { CaptureStore, handleCaptureRoute } from './captures.js';
import { ReminderScheduler } from './scheduler.js';
import { SwmAntiSpamGuard } from './security/antispam.js';
import {
  BlackboxGuard,
  maxFindingSeverity,
  sanitizeUntrustedContext,
} from './security/blackbox.js';
import { GroupFloodLimiter, evaluateGroupContentSafety } from './security/group-safety.js';
import { UpdateChecker, type UpdateStatus as CheckerUpdateStatus } from './updater.js';
import { DkgWikiBridge } from './wiki.js';
import { WsHub, type WsHubOptions } from './ws.js';

const UpdateSelfSchema = z.object({
  handle: z.string().min(2).optional(),
  displayName: z.string().min(1).max(64).optional(),
  email: z.string().trim().email().or(z.literal('')).optional(),
  dkgPeerId: z.string().optional(),
  capabilities: z.array(z.string().max(64)).max(32).optional(),
});

const ImportCardSchema = z.object({
  uri: z.string().min(1),
  trustLevel: TrustLevelSchema.exclude(['self']).optional(),
  autoAcceptHandoffs: z.boolean().optional(),
  handle: z.string().min(2).max(64).optional(),
  displayName: z.string().min(1).max(64).optional(),
}); 

const PairingCompleteSchema = z.object({
  code: z.string().trim().min(1).max(32),
  deviceName: z.string().trim().max(64).optional(),
});

/**
 * Service URLs set through the API (#21): https, or http on loopback only. A remote http
 * endpoint can still be configured by the machine owner in .env (DKG_API_URL, OPENCODE_URL,
 * OLLAMA_HOST), which an API caller cannot change.
 */
function serviceUrl(field: string) {
  return z
    .string()
    .url()
    .refine((v) => isHttpsOrLoopbackUrl(v), {
      message: `${field} must use https, or http on this machine (127.0.0.1/localhost/::1)`,
    });
}

/** Minimum accepted by the settings API (#14). The shared crypto layer itself needs >= 8. */
export const MIN_TEAM_PASSPHRASE_LENGTH = 12;
const KNOWN_TEAM_PASSPHRASES = new Set(
  [DEFAULT_TEAM_SWM_PASSPHRASE, EXAMPLE_TEAM_SWM_PASSPHRASE].map((p) => p.toLowerCase()),
);

/** Empty means "reset to the configured default"; anything else must be usable and not a known default. */
export function teamPassphraseProblem(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length < MIN_TEAM_PASSPHRASE_LENGTH) {
    return `Team passphrase must be at least ${MIN_TEAM_PASSPHRASE_LENGTH} characters`;
  }
  if (KNOWN_TEAM_PASSPHRASES.has(trimmed.toLowerCase())) {
    return 'Team passphrase must not be a built-in default or the example value';
  }
  return null;
}

const UpdateSettingsSchema = z.object({
  aiProvider: z
    .enum(['auto', 'opencode', 'openrouter', 'anthropic', 'gemini', 'ollama', 'heuristic'])
    .optional(),
  opencodeUrl: serviceUrl('opencodeUrl').optional(),
  ollamaHost: serviceUrl('ollamaHost').optional(),
  ollamaModel: z.string().min(1).optional(),
  aiProviderApiKey: z.string().max(512).optional(),
  teamSwmPassphrase: z
    .string()
    .max(256)
    .superRefine((value, ctx) => {
      const problem = teamPassphraseProblem(value);
      if (problem) ctx.addIssue({ code: 'custom', message: problem });
    })
    .optional(),
  dkgApiUrl: serviceUrl('dkgApiUrl').optional(),
  dkgContextGraphId: z.string().min(1).optional(),
  autoSyncDkg: z.boolean().optional(),
  guardMode: GuardModeSchema.optional(),
});

const ManualSecurityScanSchema = z.object({
  text: z.string().min(1).max(64_000),
  source: GuardSourceSchema.default('manual_scan'),
  mode: GuardModeSchema.optional(),
  trustLevel: TrustLevelSchema.optional(),
  recordEvent: z.boolean().optional(),
});

const RejectRunSchema = z.object({
  reason: z.string().optional(),
});

const StageUploadSchema = z.object({
  name: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128).default('application/octet-stream'),
  base64Data: z.string().min(1),
  exifStripped: z.boolean().optional(),
});

const PushClipboardSchema = z.object({
  text: z.string(),
  source: z.string().max(120).optional(),
});

const OpenCapturesSchema = z.object({
  open: z.boolean().optional(),
});

const ServicesRepairSchema = z.object({
  target: z.enum(['all', 'blackbox', 'dkg']).optional(),
});

/** #219: optional local tarball + expected checksum for an offline/air-gapped install. */
const DkgNodeInstallRequestSchema = z.object({
  tarballPath: z.string().min(1).optional(),
  expectedSha256: z.string().min(1).optional(),
});

const AddTeamMemberSchema = z.object({
  actorId: z.string().min(1),
});

const RegisterAccountSchema = z.object({
  handle: z.string().trim().min(2).max(64),
  displayName: z.string().trim().min(1).max(64),
  email: z.string().trim().email().or(z.literal('')).optional(),
});

const SwitchAccountSchema = z.object({
  userIdOrHandle: z.string().trim().min(1),
});

const UpdateCheckSchema = z.object({
  force: z.boolean().optional(),
});

const UpdateDismissSchema = z.object({
  version: z.string().trim().min(1).optional(),
});

const UpdateCheckerSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    checkForUpdates: z.boolean().optional(),
  })
  .refine((v) => v.enabled !== undefined || v.checkForUpdates !== undefined, {
    message: 'Either enabled or checkForUpdates boolean is required',
  });

const UpdateWikiSettingsSchema = z.object({
  url: z.string().trim().min(1).optional(),
  token: z.string().optional(),
  clearToken: z.boolean().optional(),
});

const WikiPromoteSchema = z
  .object({
    itemId: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    body: z.string().optional(),
    mode: WorkspaceModeSchema.optional(),
    workspaceId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    moduleId: z.string().nullable().optional(),
    status: z.string().trim().min(1).optional(),
  })
  .refine((v) => Boolean(v.itemId || v.title), {
    message: 'Either itemId or title is required',
  });

export interface CreateDaemonAppOptions {
  config?: DaemonConfig;
  /** WebSocket hub tuning (tests shorten the #130 heartbeat). */
  wsHub?: WsHubOptions;
  dataDir?: string;
  guard?: BlackboxGuard;
  antiSpam?: SwmAntiSpamGuard;
  fetchFn?: FetchLike;
  agentExecutor?: AgentStepExecutor;
  transportAdapter?: IDkgTransportAdapter;
  startSchedulers?: boolean;
  /** Directory of the built UI to serve; defaults to resolveUiDir() (DKG_MINI_UI_DIR or packages/ui/dist). */
  uiDir?: string | null;
}

export interface DaemonApp {
  config: DaemonConfig;
  store: DaemonStore;
  wsHub: WsHub;
  guard: BlackboxGuard;
  antiSpam: SwmAntiSpamGuard;
  dkg: DkgBridge;
  v10Messaging: V10MessagingService;
  sessionHandoff: SessionHandoffEngine;
  managedDkgNode: DkgNodeSupervisor;
  healthSupervisor: ServiceHealthSupervisor;
  runner: AgentRunner;
  scheduler: ReminderScheduler;
  keyAuthService: KeyAuthService;
  otpService: OtpService;
  mcpServer: DkgMiniMcpServer;
  updateChecker: UpdateChecker;
  wikiBridge: DkgWikiBridge;
  /** The per-install bearer token (DEVICE_BEARER_TOKEN or <dataDir>/device-token). */
  authToken: string;
  deviceAuth: DeviceAuth;
  server: http.Server;
  listen: () => Promise<{ host: string; port: number }>;
  close: () => Promise<void>;
}

function readDaemonPackageVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', 'package.json'),
    path.resolve(here, '..', '..', '..', 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  return '0.2.0';
}

function formatUpdateStatusResponse(status: CheckerUpdateStatus) {
  const releaseNotesText =
    status.notes.length > 0 ? status.notes.map((line) => `- ${line}`).join('\n') : undefined;
  return {
    ...status,
    checkForUpdates: status.enabled,
    ...(status.summary ? { summaryText: status.summary } : {}),
    ...(releaseNotesText ? { releaseNotesText } : {}),
    lastCheckSucceeded: !status.error,
  };
}

class HttpError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Handles are identity keys: reject whitespace and symbols that break handles/invites. */
function assertValidHandle(handle: string | undefined, field = 'handle'): void {
  if (handle === undefined) return;
  if (!/^@?[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*$/.test(handle)) {
    throw new HttpError(400, `Invalid ${field}`);
  }
}

/** CORS headers for an Origin that already passed OriginPolicy. Never reflects an unchecked Origin. */
function setCorsHeaders(res: ServerResponse, allowedOrigin: string): void {
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '600');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(json);
}

const RecoveryBackupConfirmSchema = z
  .object({
    words: z.record(z.string().regex(/^\d{1,2}$/), z.string().max(32)).optional(),
    recoveryPhrase: z.string().max(400).optional(),
  })
  .refine((v) => Boolean(v.words) !== Boolean(v.recoveryPhrase), { message: 'Send either words or recoveryPhrase' });

/** Error contract for other lanes: `status` 400-499 or 503 plus a stable string `code`. */
export function isTypedClientError(err: unknown): err is Error & { status: number; code: string } {
  if (!(err instanceof Error)) return false;
  const { status, code } = err as { status?: unknown; code?: unknown };
  return (
    typeof status === 'number' &&
    ((status >= 400 && status < 500) || status === 503) &&
    typeof code === 'string' &&
    /^[A-Z][A-Z0-9_]{2,63}$/.test(code)
  );
}

/** Routes that change where secrets go or how content is guarded: install token only (#6). */
const INSTALL_ONLY_ROUTES: ReadonlyArray<readonly [string, string]> = [
  // The recovery phrase backup (#219) happens in the desktop app only.
  ['POST', '/api/auth/key/legacy-backup/reveal'],
  ['POST', '/api/auth/key/backup/confirm'],
  ['PUT', '/api/settings'],
  ['PATCH', '/api/wiki/settings'],
  ['PATCH', '/api/updates/settings'],
  ['PUT', '/api/handoffs/policy'],
  // #219: installing/starting/stopping/repairing managed services & host OS actions are desktop-only.
  ['POST', '/api/dkg/node/install'],
  ['POST', '/api/dkg/node/start'],
  ['POST', '/api/dkg/node/stop'],
  ['POST', '/api/services/repair'],
  ['POST', '/api/security/blackbox/install'],
  ['DELETE', '/api/security/events'],
  ['POST', '/api/tools/open-captures'],
];

function isInstallOnlyRoute(method: string, pathname: string): boolean {
  return INSTALL_ONLY_ROUTES.some(([m, p]) => m === method && p === pathname);
}

const SMALL_JSON_BODY_BYTES = 64 * 1024;
const MEDIUM_JSON_BODY_BYTES = 256 * 1024;

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
): Promise<unknown> {
  // Only JSON bodies are accepted, so a cross-site "simple" request (text/plain, form
  // encodings) can never be parsed as an API call without a CORS preflight (#4).
  const contentType = req.headers['content-type'];
  if (contentType !== undefined && !isJsonContentType(contentType)) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }

  const chunks: Buffer[] = [];
  let totalSize = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalSize += buf.length;
    if (totalSize > maxBytes) {
      // Drain what the client is still sending; the request-level handler closes the
      // connection so the next keep-alive request cannot receive a reset (#413).
      req.resume();
      throw new HttpError(413, 'Request payload too large');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  if (contentType === undefined) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
}

function extractOutboundTargets(
  recipient?: RecipientRef,
  recipients?: RecipientRef[],
): { targetKeys: string[]; isTeamBroadcast: boolean } {
  const refs = [...(recipient ? [recipient] : []), ...(recipients ?? [])];
  const keys = Array.from(
    new Set(
      refs
        .map((r) => (r.kind === 'team' ? '@team' : r.handle.trim().toLowerCase()))
        .filter(Boolean),
    ),
  );
  const targetKeys = keys.length > 0 ? keys : ['@team'];
  const isTeamBroadcast =
    targetKeys.includes('@team') ||
    refs.some((r) => r.kind === 'team' || r.handle.trim().toLowerCase() === '@team') ||
    targetKeys.length > 1;
  return { targetKeys, isTeamBroadcast };
}

interface TeamLookupShape {
  id?: string;
  actorId?: string;
  name?: string;
  handle?: string;
  slug?: string;
  memberActorIds?: string[];
  members?: Array<{ actorId?: string; handle?: string; displayName?: string; kind?: string } | string>;
}

interface ContactLookupShape {
  actorId?: string;
  handle?: string;
  blocked?: boolean;
  trustLevel?: string;
}

function normalizeLookupKeys(values: Array<string | undefined>): Set<string> {
  const keys = new Set<string>();
  const add = (value: string | undefined): void => {
    if (!value) return;
    const raw = value.trim().toLowerCase();
    if (!raw) return;
    keys.add(raw);
    const withoutAt = raw.replace(/^@+/, '');
    if (withoutAt && withoutAt !== raw) keys.add(withoutAt);
    if (withoutAt.startsWith('team/')) keys.add(withoutAt.slice('team/'.length));
    if (withoutAt.startsWith('group/')) keys.add(withoutAt.slice('group/'.length));
  };
  for (const value of values) add(value);
  return keys;
}

function findTeamForRecipient(
  teams: readonly unknown[],
  recipient: RecipientRef,
): TeamLookupShape | undefined {
  const targetKeys = normalizeLookupKeys([recipient.actorId, recipient.handle]);
  if (targetKeys.size === 0) return undefined;
  const targetActorId = recipient.actorId?.trim().toLowerCase();
  let best: TeamLookupShape | undefined;
  let bestScore = 0;
  for (const candidate of teams) {
    if (!candidate || typeof candidate !== 'object') continue;
    const team = candidate as TeamLookupShape;
    const teamKeys = normalizeLookupKeys([
      team.actorId,
      team.id,
      team.name,
      team.handle,
      team.slug,
    ]);
    let score = 0;
    for (const key of targetKeys) {
      if (!teamKeys.has(key)) continue;
      score = Math.max(score, targetActorId && key === targetActorId ? 3 : 2);
    }
    if (score > bestScore) {
      best = team;
      bestScore = score;
    }
  }
  return best;
}

function teamMemberActorIds(team: TeamLookupShape): string[] {
  const ids = new Set<string>();
  for (const id of team.memberActorIds ?? []) {
    if (typeof id === 'string' && id.trim()) ids.add(id.trim());
  }
  for (const member of team.members ?? []) {
    if (typeof member === 'string') {
      if (member.trim()) ids.add(member.trim());
      continue;
    }
    if (member && typeof member.actorId === 'string' && member.actorId.trim()) {
      ids.add(member.actorId.trim());
    }
  }
  return Array.from(ids);
}

function isBlockedContactTarget(
  contacts: readonly ContactLookupShape[],
  target: RecipientRef,
): boolean {
  const targetHandle = target.handle.trim().toLowerCase();
  const targetActorId = target.actorId?.trim().toLowerCase();
  const matches = contacts.filter(
    (contact) =>
      (targetActorId !== undefined &&
        contact.actorId?.trim().toLowerCase() === targetActorId) ||
      (targetHandle !== '' && contact.handle?.trim().toLowerCase() === targetHandle),
  );
  if (matches.some((contact) => Boolean(contact.blocked) || contact.trustLevel === 'blocked')) return true;

  const handlesToCheck = new Set<string>();
  if (targetHandle) handlesToCheck.add(targetHandle);
  for (const contact of matches) {
    const handle = contact.handle?.trim().toLowerCase();
    if (handle) handlesToCheck.add(handle);
  }
  for (const handle of handlesToCheck) {
    const ownerName = handle.match(/^@?([^/]+)\//)?.[1];
    if (!ownerName) continue;
    const ownerHandles = new Set([`@${ownerName}`, ownerName]);
    if (
      contacts.some(
        (contact) =>
          (Boolean(contact.blocked) || contact.trustLevel === 'blocked') &&
          contact.handle !== undefined &&
          ownerHandles.has(contact.handle.trim().toLowerCase()),
      )
    ) {
      return true;
    }
  }
  return false;
}

export function createDaemonApp(options: CreateDaemonAppOptions = {}): DaemonApp {
  const config = options.config ?? loadConfig();
  const dataDir = options.dataDir ?? config.dataDir;
  const store = new DaemonStore(dataDir);
  const wsHub = new WsHub(options.wsHub);
  const broadcast = (event: DaemonWsEvent) => wsHub.broadcast(event);
  const guard = options.guard ?? new BlackboxGuard({ dataDir });
  const antiSpam = options.antiSpam ?? new SwmAntiSpamGuard();
  const startedAtMs = Date.now();

  const recordSecurityEvent = (
    source: GuardSource,
    scan: GuardScanResult,
    details?: { sourceId?: string; actorHandle?: string },
  ) => {
    if (scan.findings.length === 0) return undefined;
    const event = store.appendSecurityEvent({
      source,
      sourceId: details?.sourceId,
      actorHandle: details?.actorHandle,
      action: scan.action,
      severity: maxFindingSeverity(scan.findings),
      riskScore: scan.riskScore,
      summary: scan.findings.map((f) => f.message).slice(0, 3).join('; '),
      findings: scan.findings,
      engineUsed: scan.engineUsed,
    });
    broadcast({ type: 'security_event', event });
    return event;
  };

  /**
   * Record a security event for a blocked group action. Policy-rule blocks (regex based) come
   * back from evaluateGroupContentSafety without a guard scan, so synthesize a minimal scan so
   * the block still lands in the security_events log.
   */
  const recordGroupSafetyBlock = (
    source: GuardSource,
    safety: {
      reason: string;
      severity: string;
      category: string;
      scan?: GuardScanResult;
    },
    actorHandle?: string,
  ): void => {
    if (safety.scan) {
      recordSecurityEvent(source, safety.scan, actorHandle ? { actorHandle } : undefined);
      return;
    }
    const synthetic: GuardScanResult = {
      safe: false,
      action: 'block',
      riskScore: safety.severity === 'critical' ? 100 : safety.severity === 'high' ? 80 : 60,
      mode: store.getRuntimeSettings(config).guardMode,
      engineUsed: 'local_heuristic',
      findings: [
        {
          ruleId: `group_policy:${safety.category}`,
          category: 'dangerous_command',
          severity: (safety.severity as GuardSeverity) ?? 'high',
          message: safety.reason,
          engine: 'local_heuristic',
        },
      ],
      checkedAt: new Date().toISOString(),
    };
    recordSecurityEvent(source, synthetic, actorHandle ? { actorHandle } : undefined);
  };

  const secretVault = new LocalSecretVault(dataDir);

  const resolveAiApiKey = (): string => {
    const encrypted = store.getSetting('aiProviderApiKeyEnc');
    if (encrypted) {
      try {
        return secretVault.decrypt(encrypted);
      } catch {
        // Fallback to config if encrypted setting cannot be decrypted
      }
    }
    return config.aiProviderApiKey;
  };

  const resolveTeamSwmPassphrase = (): string => {
    const encrypted = store.getSetting('teamSwmPassphraseEnc');
    if (encrypted) {
      try {
        const decrypted = secretVault.decrypt(encrypted).trim();
        if (decrypted) return decrypted;
      } catch {
        // Fallback to config if encrypted setting cannot be decrypted
      }
    }
    return config.teamSwmPassphrase;
  };

  let runnerRef: AgentRunner;

  /**
   * Publishing to the DKG runs after the HTTP response. A failure there (unreachable node,
   * bad stored passphrase, ...) must be logged, never left as an unhandled rejection that
   * takes the whole daemon down (#14).
   */
  const publishInBackground = (item: WorkspaceItem): void => {
    dkg.publishItem(item).catch((err: unknown) => {
      console.error(
        `[dkg-mini/daemon] background publish of item ${item.id} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  };

  const dkg = new DkgBridge({
    store,
    config,
    broadcast,
    guard,
    antiSpam,
    fetchFn: options.fetchFn,
    passphraseResolver: () => resolveTeamSwmPassphrase(),
    onAutoAcceptHandoff: (item) => {
      runnerRef.startRun(item, { bypassApproval: false });
    },
  });

  /** #219: DKG node API URL, from settings when set, else the bridge's configured endpoint. */
  const resolveManagedNodeApiUrl = (): string | undefined => {
    const settings = store.getRuntimeSettings(config) as unknown as { dkgApiUrl?: unknown };
    if (typeof settings.dkgApiUrl === 'string' && settings.dkgApiUrl.trim()) {
      return settings.dkgApiUrl.trim();
    }
    const cached = dkg.getCachedStatus().url;
    return typeof cached === 'string' && cached.trim() ? cached.trim() : undefined;
  };

  // #219: post-install bootstrapper. Constructing it is side-effect free: nothing is spawned
  // and no network call is made until the owner enabled and installed the node.
  let healthSupervisor!: ServiceHealthSupervisor;
  const managedDkgNode = new DkgNodeSupervisor({
    dataDir,
    store,
    resolveConfiguredApiUrl: resolveManagedNodeApiUrl,
    checkExternalNode: async () => {
      const status = await dkg.checkStatus({ force: true });
      return status.connected
        ? { available: true, url: status.url, version: status.nodeVersion }
        : { available: false };
    },
    onReady: () => {
      void dkg
        .checkStatus({ force: true })
        .then(() => healthSupervisor.checkAll())
        .catch(() => {});
    },
  });

  healthSupervisor = new ServiceHealthSupervisor({
    guard,
    bridge: dkg,
    getGuardMode: () => store.getRuntimeSettings(config).guardMode,
    // #219: restart the managed node (when enabled + installed, or force-enabled on manual repair) before re-probing DKG.
    onRepairManagedNode: async (opts) =>
      Boolean(await managedDkgNode.repair({ forceEnable: Boolean(opts?.manual) })),
    onHealthChanged: (snapshot) => {
      broadcast({
        type: 'services_health',
        health: snapshot,
        timestamp: new Date().toISOString(),
      });
      broadcast({ type: 'dkg_status', status: dkg.getCachedStatus() });
    },
  });

  runnerRef = new AgentRunner({
    store,
    config,
    broadcast,
    guard,
    apiKeyResolver: () => resolveAiApiKey(),
    executor: options.agentExecutor,
    fetchFn: options.fetchFn,
    onRunStatusChange: async (run, item) => {
      await dkg.publishHandoffStatusToSwm(run, item);
    },
  });

  const groupDiscussion = new GroupDiscussionOrchestrator({
    store,
    config,
    guard,
    broadcast,
    resolveAiApiKey,
    fetchFn: options.fetchFn,
  });
  const groupFloodLimiter = new GroupFloodLimiter();

  const transportAdapter = options.transportAdapter ?? new HttpDkgTransportAdapter(dkg);
  const v10Messaging = new V10MessagingService({
    store,
    adapter: transportAdapter,
    broadcast,
  });
  const sessionHandoff = new SessionHandoffEngine({
    store,
    adapter: transportAdapter,
    messaging: v10Messaging,
    broadcast,
  });
  v10Messaging.setSessionHandoffHandler((envelope) =>
    sessionHandoff.handleIncomingEnvelope(envelope),
  );

  const captures = new CaptureStore(() => ensureCapturesDir(dataDir));

  const scheduler = new ReminderScheduler({
    store,
    broadcast,
    intervalMs: config.reminderPollMs,
  });

  const resolveLoopbackBaseUrl = (req: IncomingMessage): string => {
    const host = req.headers.host;
    if (typeof host === 'string' && /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i.test(host)) {
      return `http://${host}`;
    }
    return `http://${config.host}:${config.port}`;
  };

  const getPublicSettings = () => {
    const base = store.getRuntimeSettings(config);
    const storedEncryptedKey = store.getSetting('aiProviderApiKeyEnc');
    return {
      ...base,
      hasAiApiKey: Boolean(storedEncryptedKey || config.aiProviderApiKey),
      hasCustomSwmPassphrase: Boolean(store.getSetting('teamSwmPassphraseEnc')),
    };
  };

  const keyAuthService = new KeyAuthService({
    store,
    vault: secretVault,
    authServiceUrl: config.authServiceUrl,
    fetchFn: options.fetchFn as typeof fetch | undefined,
    broadcast,
  });

  const otpService = new OtpService({
    store,
    authServiceUrl: config.authServiceUrl,
    fetchFn: options.fetchFn as typeof fetch | undefined,
    broadcast,
  });

  const daemonVersion = readDaemonPackageVersion();

  const wikiBridge = new DkgWikiBridge({
    store,
    dataDir,
    fetchFn: options.fetchFn as typeof fetch | undefined,
  });

  const mcpServer = new DkgMiniMcpServer({
    store,
    config,
    guard,
    antiSpam,
    wikiBridge,
    broadcast,
    onItemCreated: async (item) => {
      try {
        await dkg.publishItem(item);
      } catch (err) {
        console.error(
          `[dkg-mini/daemon] publish of MCP item ${item.id} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    },
    onHandoffCreated: (item) => runnerRef.startRun(item, { bypassApproval: false }),
    onInboxAck: (item, ack) => dkg.publishInboxAckToSwm(item, ack),
  });

  const updateChecker = new UpdateChecker({
    store,
    currentVersion: daemonVersion,
    fetchFn: options.fetchFn as typeof fetch | undefined,
  });

  // #6: a token is always required. With no DEVICE_BEARER_TOKEN a per-install secret is
  // created in the data dir on first start and handed to the app's own clients.
  const installToken = resolveInstallToken(dataDir, config.deviceBearerToken);
  const deviceAuth = new DeviceAuth({ store, installToken });
  const uiDir = options.uiDir === undefined ? resolveUiDir() : options.uiDir;
  /** Origins of this daemon itself (the served UI), known once listen() has a port. */
  const selfOrigins: string[] = [];

  const originPolicy = new OriginPolicy({
    boundHost: config.host,
    allowedHosts: config.allowedHosts ?? [],
    allowedOrigins: config.allowedOrigins ?? [],
    extraHosts: () => deviceAuth.pairedHosts(),
    extraOrigins: () => [...selfOrigins, ...deviceAuth.pairedOrigins()],
  });

  /** Host (anti DNS rebinding) and Origin (anti drive-by) checks shared by HTTP and WebSocket. */
  const checkRequestContext = (req: IncomingMessage): string | null => {
    originPolicy.assertHost(req);
    return originPolicy.assertBrowserContext(req);
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('Vary', 'Origin');
    const method = (req.method ?? 'GET').toUpperCase();
    // Parse with a fixed base: the Host header is checked, never trusted for anything else.
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    // The built UI is public static content (no secrets), served before the Host check so a
    // phone reaching the daemon through a tunnel can load it and then pair (#6).
    if (uiDir && (method === 'GET' || method === 'HEAD') && isStaticUiPath(pathname)) {
      if (serveStaticUi(uiDir, pathname, req, res)) return;
    }

    // Pairing completion is the one API call allowed from a not-yet-trusted Host/Origin: it is
    // how a PWA on a tunnel hostname becomes trusted. It is guarded by a single-use, five-minute
    // code that only the owner can create, burned after five wrong guesses.
    const isPairingComplete = pathname === '/api/pairing/complete';

    let corsOrigin: string | null = null;
    try {
      if (isPairingComplete) {
        corsOrigin = typeof req.headers.origin === 'string' && req.headers.origin !== 'null'
          ? req.headers.origin
          : null;
      } else {
        corsOrigin = checkRequestContext(req);
      }
    } catch (err) {
      if (err instanceof AccessDeniedError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return;
      }
      throw err;
    }
    if (corsOrigin) setCorsHeaders(res, corsOrigin);

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    try {
      const principal: AuthPrincipal | null = deviceAuth.authenticateRequest(req);

      if (method === 'GET' && pathname === '/api/health') {
        if (!principal) {
          // Unauthenticated probe: liveness only, no version/host/port (#6).
          sendJson(res, 200, { ok: true, service: '@dkg-mini/daemon', authRequired: true });
          return;
        }
        const dkgStatus = dkg.getCachedStatus();
        sendJson(res, 200, {
          ok: true,
          service: '@dkg-mini/daemon',
          version: daemonVersion,
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
          dkgConnected: dkgStatus.connected,
          authRequired: true,
          principal: principal.kind,
          host: config.host,
          port: config.port,
          vaultKey: vaultKeyHealth(secretVault.status),
        });
        return;
      }

      if (method === 'POST' && isPairingComplete) {
        const input = PairingCompleteSchema.parse(await readJsonBody(req, 4096));
        // Guesses from a context that fails the normal Host/Origin checks (any web page, an
        // untrusted tunnel host) are limited per source and cannot burn the owner's code.
        let trusted = true;
        try {
          checkRequestContext(req);
        } catch {
          trusted = false;
        }
        const result = deviceAuth.completePairing({
          code: input.code,
          deviceName: input.deviceName,
          origin: corsOrigin ?? undefined,
          hostHeader: req.headers.host,
          trusted,
          sourceKey: `${corsOrigin ?? 'no-origin'}|${req.headers.host ?? ''}`,
        });
        sendJson(res, 201, result);
        return;
      }

      if (!principal) {
        sendJson(res, 401, { error: 'Unauthorized: missing or invalid bearer token' });
        return;
      }

      if (method === 'POST' && pathname === '/api/ws/ticket') {
        sendJson(res, 201, deviceAuth.issueWsTicket(principal));
        return;
      }

      // -----------------------------------------------------------------------
      // Device pairing management (install token only)
      // -----------------------------------------------------------------------
      if (pathname === '/api/pairing/start' || pathname.startsWith('/api/pairing/devices')) {
        if (principal.kind !== 'install') {
          sendJson(res, 403, { error: 'Only the desktop app can manage paired devices' });
          return;
        }
        if (method === 'POST' && pathname === '/api/pairing/start') {
          sendJson(res, 201, deviceAuth.startPairing());
          return;
        }
        if (method === 'DELETE' && pathname === '/api/pairing/start') {
          deviceAuth.cancelPairing();
          sendJson(res, 200, { cancelled: true });
          return;
        }
        if (method === 'GET' && pathname === '/api/pairing/devices') {
          sendJson(res, 200, { devices: deviceAuth.listDevices() });
          return;
        }
        const deviceMatch = pathname.match(/^\/api\/pairing\/devices\/([^/]+)$/);
        if (method === 'DELETE' && deviceMatch) {
          const id = decodeURIComponent(deviceMatch[1]!);
          if (!deviceAuth.revokeDevice(id)) throw new HttpError(404, `Device ${id} not found`);
          wsHub.closeTagged(`device:${id}`);
          sendJson(res, 200, { revoked: true, id });
          return;
        }
      }

      // -----------------------------------------------------------------------
      // Security-relevant settings: the desktop app (install token) only. A paired device (a
      // phone) must not repoint the DKG node, wiki, AI provider or OpenCode/Ollama URLs (where
      // stored tokens are sent), change the team passphrase, the guard, sync or update checks.
      // -----------------------------------------------------------------------
      if (principal.kind !== 'install' && isInstallOnlyRoute(method, pathname)) {
        sendJson(res, 403, {
          error: 'Only the desktop app on this computer can change this setting',
          code: 'INSTALL_TOKEN_REQUIRED',
        });
        return;
      }

      // -----------------------------------------------------------------------
      // MCP Server & AI Coding Harness Discovery
      // -----------------------------------------------------------------------
      if (method === 'POST' && pathname === '/mcp') {
        const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
        const reply = await mcpServer.handleJsonRpcRequest(rawBody);
        if (reply === null) {
          res.statusCode = 204;
          res.end();
          return;
        }
        sendJson(res, 200, reply);
        return;
      }

      if (method === 'GET' && pathname === '/api/mcp/info') {
        sendJson(res, 200, mcpServer.getInfo(resolveLoopbackBaseUrl(req)));
        return;
      }

      if (method === 'GET' && pathname === '/api/harnesses') {
        const report = await detectHarnesses({
          baseUrl: resolveLoopbackBaseUrl(req),
          fetchFn: options.fetchFn as typeof fetch | undefined,
          // Paired devices never see the install token.
          ...(principal.kind === 'install' ? { bearerToken: installToken } : {}),
        });
        sendJson(res, 200, report);
        return;
      }

      const harnessConnectMatch = /^\/api\/harnesses\/([a-z0-9-]+)\/(connect|disconnect)$/.exec(
        pathname,
      );
      if (method === 'POST' && harnessConnectMatch) {
        if (principal.kind !== 'install') {
          sendJson(res, 403, { error: 'Only the desktop app owner can modify local harness configs.' });
          return;
        }
        const harnessId = harnessConnectMatch[1] as HarnessId;
        const action = harnessConnectMatch[2];
        const detectOpts = {
          baseUrl: resolveLoopbackBaseUrl(req),
          fetchFn: options.fetchFn as typeof fetch | undefined,
          bearerToken: installToken,
        };
        try {
          const result =
            action === 'connect'
              ? await connectHarness(harnessId, detectOpts)
              : await disconnectHarness(harnessId, detectOpts);
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // -----------------------------------------------------------------------
      // Auth Session, Persistent Accounts & Email OTP Login
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/auth/session') {
        sendJson(res, 200, store.getSessionState());
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/register') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = RegisterAccountSchema.parse(rawBody);
        const session = store.registerUserAccount({
          handle: input.handle,
          displayName: input.displayName,
          ...(input.email ? { email: input.email } : {}),
        });
        const self = store.getSelfIdentity();
        broadcast({ type: 'identity_updated', self });
        broadcast({
          type: 'auth_session_changed',
          authenticated: session.authenticated,
          ...(session.activeUser
            ? { userId: session.activeUser.userId, handle: session.activeUser.handle }
            : {}),
        });
        sendJson(res, 201, {
          session,
          self,
          inviteCard: buildSignedInviteCard(store, self),
        });
        return;
      }

      if (
        method === 'POST' &&
        (pathname === '/api/auth/otp/request' ||
          pathname === '/api/auth/login/request-otp' ||
          pathname === '/api/identity/otp/request')
      ) {
        const rawBody = await readJsonBody(req);
        const bodyObj =
          rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
            ? (rawBody as Record<string, unknown>)
            : {};
        const normalizedBody =
          bodyObj.desiredHandle === undefined && bodyObj.preferredHandle !== undefined
            ? { ...bodyObj, desiredHandle: bodyObj.preferredHandle }
            : rawBody;
        const input = RequestOtpSchema.parse(normalizedBody);
        const result = await otpService.requestOtp(input);
        sendJson(res, 200, result);
        return;
      }

      if (
        method === 'POST' &&
        (pathname === '/api/auth/otp/verify' ||
          pathname === '/api/auth/login/verify-otp' ||
          pathname === '/api/identity/otp/verify')
      ) {
        const rawBody = await readJsonBody(req);
        const bodyObj =
          rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
            ? (rawBody as Record<string, unknown>)
            : {};
        const normalizedBody =
          bodyObj.desiredHandle === undefined && bodyObj.preferredHandle !== undefined
            ? { ...bodyObj, desiredHandle: bodyObj.preferredHandle }
            : rawBody;
        const input = VerifyOtpSchema.parse(normalizedBody);
        const result = await otpService.verifyOtp(input);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/check-handle') {
        const result = await otpService.checkHandle(url.searchParams.get('handle') ?? '');
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/key/register') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = KeyRegisterSchema.parse(rawBody);
        const result = await keyAuthService.registerAccount(input);
        sendJson(res, result.registered ? 201 : 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/key/login') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = KeyLoginSchema.parse(rawBody);
        const result = await keyAuthService.loginWithRecoveryPhrase(input);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/key/recovery-phrase') {
        // #19: one read of this route used to be a permanent account takeover.
        const status = keyAuthService.recoveryPhraseStatus();
        sendJson(res, 410, {
          error: status.message,
          code: 'RECOVERY_PHRASE_NOT_SHOWN',
          legacyCopyOnDevice: status.legacyCopyOnDevice,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/key/recovery-status') {
        sendJson(res, 200, keyAuthService.recoveryPhraseStatus());
        return;
      }

      // #219 scrub migration: the one read of a phrase an older build stored, for its backup.
      if (method === 'POST' && pathname === '/api/auth/key/legacy-backup/reveal') {
        sendJson(res, 200, keyAuthService.revealLegacyPhraseForBackup());
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/key/backup/confirm') {
        const input = RecoveryBackupConfirmSchema.parse(await readJsonBody(req, 8192));
        sendJson(res, 200, keyAuthService.confirmRecoveryBackup(input));
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/switch') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = SwitchAccountSchema.parse(rawBody);
        const session = store.switchUserAccount(input.userIdOrHandle);
        const self = store.getSelfIdentity();
        broadcast({ type: 'identity_updated', self });
        broadcast({
          type: 'auth_session_changed',
          authenticated: session.authenticated,
          ...(session.activeUser
            ? { userId: session.activeUser.userId, handle: session.activeUser.handle }
            : {}),
        });
        sendJson(res, 200, {
          session,
          self,
          inviteCard: buildSignedInviteCard(store, self),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const session = store.logoutSession();
        store.setSetting(AUTH_LOGIN_ASSERTION_SETTING, '');
        broadcast({
          type: 'auth_session_changed',
          authenticated: false,
        });
        sendJson(res, 200, { session });
        return;
      }

      // -----------------------------------------------------------------------
      // Items CRUD & VM Anchoring
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/items') {
        const modeRaw = url.searchParams.get('mode');
        const statusRaw = url.searchParams.get('status');
        const q = url.searchParams.get('q') ?? undefined;
        const limitRaw = url.searchParams.get('limit');
        const mode = modeRaw ? WorkspaceModeSchema.parse(modeRaw) : undefined;
        const status = statusRaw ? ItemStatusSchema.parse(statusRaw) : undefined;
        let limit: number | undefined;
        if (limitRaw !== null && limitRaw !== '') {
          if (!/^\d+$/.test(limitRaw)) throw new HttpError(400, 'Invalid limit parameter');
          const parsedLimit = Number(limitRaw);
          if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
            throw new HttpError(400, 'Invalid limit parameter');
          }
          limit = parsedLimit;
        }
        const items = store.listItems({ mode, status, q, limit });
        sendJson(res, 200, { items });
        return;
      }

      if (method === 'POST' && pathname === '/api/items') {
        const rawBody = await readJsonBody(req);
        const input = CreateItemRequestSchema.parse(rawBody);
        let senderOverride:
          | { actorId: string; handle: string; kind: 'human' | 'agent' }
          | undefined;
        if (
          input.mode === 'handoff' &&
          (input.handoff?.sourceActorId || input.handoff?.sourceHandle)
        ) {
          const candidate = store.findActorByHandleOrId(
            input.handoff.sourceActorId ?? input.handoff.sourceHandle!,
          );
          if (
            candidate &&
            candidate.trustLevel === 'self' &&
            (candidate.kind === 'human' || candidate.kind === 'agent')
          ) {
            senderOverride = {
              actorId: candidate.actorId,
              handle: candidate.handle,
              kind: candidate.kind,
            };
          }
        }
        if (input.mode === 'handoff') {
          const settings = store.getRuntimeSettings(config);
          const handoffText = [
            input.title,
            input.body,
            input.handoff?.instructions,
            ...(input.handoff?.contextNotes ?? []),
            ...(input.attachments ?? []).map((a) => a.extractedText ?? ''),
          ]
            .filter((s): s is string => Boolean(s && s.trim()))
            .join('\n');
          const scan = await guard.scan({
            text: handoffText,
            source: 'handoff_input',
            mode: settings.guardMode,
            trustLevel: 'self',
          });
          if (scan.findings.length > 0) {
            recordSecurityEvent('handoff_input', scan, {
              actorHandle: senderOverride?.handle ?? store.getSelfIdentity().handle,
            });
          }
          if (scan.action === 'block') {
            const summary = scan.findings.map((f) => f.message).slice(0, 2).join('; ');
            sendJson(res, 403, {
              error: `Blackbox Guard blocked handoff: ${summary}`,
              scan,
            });
            return;
          }
        }
        const normalizedInput: CreateItemRequest =
          !input.recipient && input.recipients && input.recipients.length > 0
            ? { ...input, recipient: input.recipients[0] }
            : input;

        // #104: a named team recipient is delivered to its members even when the receiver
        // has not registered the team locally. Keep the team ref as the primary recipient.
        let itemInput = normalizedInput;
        if (
          normalizedInput.recipient?.kind === 'team' &&
          normalizedInput.recipient.handle.trim().toLowerCase() !== '@team'
        ) {
          const team = findTeamForRecipient(store.listTeams(), normalizedInput.recipient);
          if (team) {
            const existingRecipients = normalizedInput.recipients ?? [];
            const knownActorIds = new Set<string>();
            const knownHandles = new Set<string>();
            const rememberRecipient = (ref: RecipientRef): void => {
              const actorId = ref.actorId?.trim().toLowerCase();
              const handle = ref.handle.trim().toLowerCase();
              if (actorId) knownActorIds.add(actorId);
              if (handle) knownHandles.add(handle);
            };
            rememberRecipient(normalizedInput.recipient);
            for (const ref of existingRecipients) rememberRecipient(ref);

            const memberRefs: RecipientRef[] = [];
            for (const memberActorId of teamMemberActorIds(team)) {
              const actor = store.findActorByHandleOrId(memberActorId);
              const memberRef: RecipientRef = {
                kind: actor?.kind === 'agent' ? 'agent' : 'human',
                actorId: actor?.actorId ?? memberActorId,
                handle: actor?.handle ?? memberActorId,
                ...(actor?.displayName ? { displayName: actor.displayName } : {}),
              };
              const memberActorIdKey = memberRef.actorId?.trim().toLowerCase();
              const memberHandleKey = memberRef.handle.trim().toLowerCase();
              if (
                (memberActorIdKey && knownActorIds.has(memberActorIdKey)) ||
                (memberHandleKey && knownHandles.has(memberHandleKey))
              ) {
                continue;
              }
              if (memberActorIdKey) knownActorIds.add(memberActorIdKey);
              if (memberHandleKey) knownHandles.add(memberHandleKey);
              memberRefs.push(memberRef);
            }

            if (memberRefs.length > 0) {
              itemInput = {
                ...normalizedInput,
                recipients: [...existingRecipients, ...memberRefs],
              };
            }
          }
        }

        if (itemInput.visibility !== 'private') {
          const contacts = store.listContacts();
          const explicitTargets = [
            ...(itemInput.recipient ? [itemInput.recipient] : []),
            ...(itemInput.recipients ?? []),
          ];
          if (explicitTargets.some((target) => isBlockedContactTarget(contacts, target))) {
            throw new HttpError(403, 'Cannot send to a blocked contact');
          }

          const { targetKeys, isTeamBroadcast } = extractOutboundTargets(
            itemInput.recipient,
            itemInput.recipients,
          );
          const check = antiSpam.checkOutbound({
            mode: itemInput.mode,
            title: itemInput.title,
            body: itemInput.body,
            targetKeys,
            isTeamBroadcast,
          });
          if (!check.allowed) {
            sendJson(res, 429, {
              error: check.reason,
              retryAfterSec: check.retryAfterSec,
              code: check.code,
            });
            return;
          }
        }
        const item = store.createItem(itemInput, senderOverride);
        broadcast({ type: 'item_created', item });
        const allTargets = [
          ...(item.recipient ? [item.recipient] : []),
          ...(item.recipients ?? []),
        ];
        const seenHandles = new Set<string>();
        for (const target of allTargets) {
          const handleKey = target.handle.toLowerCase();
          if (seenHandles.has(handleKey)) continue;
          seenHandles.add(handleKey);
          broadcast({ type: 'inbox_delivery', recipientHandle: target.handle, item });
        }
        if (allTargets.length > 0 && (item.mode === 'message' || item.mode === 'handoff')) {
          broadcast({
            type: 'peek_notification',
            id: `peek_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
            mode: item.mode,
            title: item.title,
            body: item.body || `${item.mode} for ${allTargets.map((t) => t.handle).join(', ')}`,
            itemId: item.id,
            actionLabel: item.mode === 'handoff' ? 'Run' : 'Open',
            timestamp: new Date().toISOString(),
          });
        }
        publishInBackground(item);
        sendJson(res, 201, { item });
        return;
      }

      if (method === 'POST' && pathname === '/api/items/reorder') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = ReorderItemsRequestSchema.parse(rawBody);
        const items = store.reorderItems(input.mode, input.orderedIds);
        sendJson(res, 200, { items });
        return;
      }

      const itemMatch = pathname.match(/^\/api\/items\/([^/]+)$/);
      if (itemMatch) {
        const id = decodeURIComponent(itemMatch[1]);
        if (method === 'PATCH') {
          const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
          const patch = UpdateItemRequestSchema.parse(rawBody);
          const existing = store.getItemById(id);
          if (!existing) throw new HttpError(404, `Item ${id} not found`);
          const isShareOrRetarget =
            patch.recipient !== undefined ||
            patch.recipients !== undefined ||
            (patch.visibility !== undefined && patch.visibility !== 'private');
          if (isShareOrRetarget) {
            const patchedRecipient =
              patch.recipient !== undefined ? patch.recipient : existing.recipient;
            const patchedRecipients =
              patch.recipients !== undefined ? patch.recipients : existing.recipients;
            const { targetKeys, isTeamBroadcast } = extractOutboundTargets(
              patchedRecipient,
              patchedRecipients,
            );
            const check = antiSpam.checkOutbound({
              mode: existing.mode,
              title: patch.title ?? existing.title,
              body: patch.body ?? existing.body,
              targetKeys,
              isTeamBroadcast,
            });
            if (!check.allowed) {
              sendJson(res, 429, {
                error: check.reason,
                retryAfterSec: check.retryAfterSec,
                code: check.code,
              });
              return;
            }
          }
          const item = store.updateItem(id, patch);
          if (!item) throw new HttpError(404, `Item ${id} not found`);
          broadcast({ type: 'item_updated', item });
          if (item.visibility !== 'private') {
            publishInBackground(item);
          }
          sendJson(res, 200, { item });
          return;
        }
        if (method === 'DELETE') {
          const deleted = store.deleteItem(id);
          if (!deleted) throw new HttpError(404, `Item ${id} not found`);
          broadcast({ type: 'item_deleted', itemId: id });
          sendJson(res, 200, { deleted: true, id });
          return;
        }
      }

      const anchorMatch = pathname.match(/^\/api\/items\/([^/]+)\/anchor-vm$/);
      if (method === 'POST' && anchorMatch) {
        const id = decodeURIComponent(anchorMatch[1]);
        const existing = store.getItemById(id);
        if (!existing) throw new HttpError(404, `Item ${id} not found`);
        try {
          // 202: the anchor is a pending on-chain job; the item becomes `verifiable_vm` only
          // when the node's publisher job is finalized (#88).
          const result = await dkg.anchorToVm(id);
          sendJson(res, 202, result);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          throw new HttpError(502, message);
        }
        return;
      }
      if (method === 'GET' && anchorMatch) {
        const id = decodeURIComponent(anchorMatch[1]);
        if (!store.getItemById(id)) throw new HttpError(404, `Item ${id} not found`);
        sendJson(res, 200, { anchor: dkg.getVmAnchor(id) ?? null });
        return;
      }

      // -----------------------------------------------------------------------
      // AI Intent Parser
      // -----------------------------------------------------------------------
      if (method === 'POST' && pathname === '/api/parse') {
        const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
        const parseReq = ParseIntentRequestSchema.parse(rawBody);
        broadcast({ type: 'bot_mood', mood: 'thinking', reason: 'Parsing workspace intent' });

        const settings = store.getRuntimeSettings(config);
        const parsed = await parseIntent(parseReq, {
          config: { ...config, aiProviderApiKey: resolveAiApiKey() },
          aiProviderOverride: settings.aiProvider as AiProviderKind,
          opencodeUrlOverride: settings.opencodeUrl,
          ollamaHostOverride: settings.ollamaHost,
          ollamaModelOverride: settings.ollamaModel,
          fetchFn: options.fetchFn,
        });

        if (!parseReq.autoSave) {
          broadcast({ type: 'bot_mood', mood: 'idle' });
          sendJson(res, 200, { parsed });
          return;
        }

        let recipient: RecipientRef | undefined = parseReq.recipient;
        if (!recipient && parsed.recipientHandle) {
          const matchedActor = store.findActorByHandleOrId(parsed.recipientHandle);
          recipient = {
            kind:
              parsed.recipientKind ??
              matchedActor?.kind ??
              (parsed.recipientHandle.toLowerCase() === '@team' ? 'team' : 'human'),
            actorId: matchedActor?.actorId,
            handle: matchedActor?.handle ?? parsed.recipientHandle,
            displayName: matchedActor?.displayName,
          };
        }

        const self = store.getSelfIdentity();
        const effectiveRecipients =
          parseReq.recipients && parseReq.recipients.length > 0
            ? parseReq.recipients
            : recipient
              ? [recipient]
              : undefined;
        const primaryRecipient = recipient ?? effectiveRecipients?.[0];
        const createPayload: CreateItemRequest = {
          mode: parsed.mode,
          title: parsed.title,
          body: parsed.body,
          dueAt: parsed.dueAt,
          recipient: primaryRecipient,
          recipients: effectiveRecipients,
          targetAgent: parsed.targetAgent,
          checklist: parsed.checklist,
          sticky:
            parsed.mode === 'sticky'
              ? { color: parsed.stickyColor ?? 'sun', pinned: false }
              : undefined,
          handoff:
            parsed.mode === 'handoff'
              ? AgentHandoffPayloadSchema.parse({
                  taskId: `task_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
                  sourceActorId: self.actorId,
                  sourceHandle: self.handle,
                  targetActorId: primaryRecipient?.actorId,
                  targetHandle:
                    primaryRecipient?.handle ?? `${self.handle}/${parsed.targetAgent ?? 'opencode'}`,
                  targetAgentRuntime: parsed.targetAgent ?? 'opencode',
                  instructions: parsed.handoffInstructions ?? parsed.body,
                  contextNotes: [],
                  maxSteps: 15,
                  stepTimeoutMs: 60_000,
                  requireApproval: true,
                })
              : undefined,
          visibility: parseReq.visibility,
        };

        if (parseReq.visibility !== 'private') {
          broadcast({ type: 'bot_mood', mood: 'sending', reason: 'Syncing via DKG SWM' });
        }

        const item = store.createItem(createPayload);
        broadcast({ type: 'item_created', item });
        const allTargets = [
          ...(item.recipient ? [item.recipient] : []),
          ...(item.recipients ?? []),
        ];
        const seenHandles = new Set<string>();
        for (const target of allTargets) {
          const handleKey = target.handle.toLowerCase();
          if (seenHandles.has(handleKey)) continue;
          seenHandles.add(handleKey);
          broadcast({ type: 'inbox_delivery', recipientHandle: target.handle, item });
        }
        if (allTargets.length > 0 && (item.mode === 'message' || item.mode === 'handoff')) {
          broadcast({
            type: 'peek_notification',
            id: `peek_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
            mode: item.mode,
            title: item.title,
            body: item.body || `${item.mode} for ${allTargets.map((t) => t.handle).join(', ')}`,
            itemId: item.id,
            actionLabel: item.mode === 'handoff' ? 'Run' : 'Open',
            timestamp: new Date().toISOString(),
          });
        }
        publishInBackground(item);
        broadcast({ type: 'bot_mood', mood: 'happy', reason: `Saved ${item.mode}` });

        sendJson(res, 200, { parsed, item });
        return;
      }

      // -----------------------------------------------------------------------
      // AI Writing & Structuring Assist
      // -----------------------------------------------------------------------
      if (method === 'POST' && pathname === '/api/ai/assist') {
        const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
        const assistReq = AiAssistRequestSchema.parse(rawBody);
        broadcast({ type: 'bot_mood', mood: 'thinking', reason: 'Generating AI assist draft' });
        try {
          const settings = store.getRuntimeSettings(config);
          let effectiveReq = assistReq;
          let guardWarning: string | undefined;

          if (assistReq.context?.trim()) {
            const contextSource: GuardSource =
              assistReq.mode === 'message' ? 'email_inbound' : 'ai_assist';
            const contextTrust: TrustLevel =
              assistReq.mode === 'message' ? 'external' : 'known';
            const scan = await guard.scan({
              text: assistReq.context,
              source: contextSource,
              mode: settings.guardMode,
              trustLevel: contextTrust,
            });
            if (scan.findings.length > 0) {
              recordSecurityEvent(contextSource, scan, {
                actorHandle: store.getSelfIdentity().handle,
              });
              guardWarning = `Blackbox Guard (${scan.action}): ${scan.findings
                .map((f) => f.message)
                .slice(0, 2)
                .join('; ')}`;
            }
            effectiveReq = {
              ...assistReq,
              context: sanitizeUntrustedContext(assistReq.context, scan),
            };
          }

          const rawResult = await runAiAssist(effectiveReq, {
            config,
            aiProviderOverride: settings.aiProvider as AiProviderKind,
            opencodeUrlOverride: settings.opencodeUrl,
            ollamaHostOverride: settings.ollamaHost,
            ollamaModelOverride: settings.ollamaModel,
            apiKeyOverride: resolveAiApiKey(),
            fetchFn: options.fetchFn,
          });
          const result = guardWarning ? { ...rawResult, guardWarning } : rawResult;
          broadcast({ type: 'bot_mood', mood: 'happy', reason: `AI ${assistReq.action} ready` });
          sendJson(res, 200, { result });
          return;
        } catch (err) {
          broadcast({ type: 'bot_mood', mood: 'error', reason: 'AI assist failed' });
          throw err;
        }
      }

      // -----------------------------------------------------------------------
      // Identity & Local Agents
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/identity/self') {
        const self = store.getSelfIdentity();
        const agents = store.listLocalAgents();
        sendJson(res, 200, {
          self,
          agents,
          inviteCard: buildSignedInviteCard(store, self),
        });
        return;
      }

      if (method === 'PUT' && pathname === '/api/identity/self') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = UpdateSelfSchema.parse(rawBody);
        assertValidHandle(input.handle);
        const self = store.updateSelfIdentity(input);
        const agents = store.listLocalAgents();
        broadcast({ type: 'identity_updated', self });
        sendJson(res, 200, {
          self,
          agents,
          inviteCard: buildSignedInviteCard(store, self),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/identity/agents') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = RegisterAgentRequestSchema.parse(rawBody);
        assertValidHandle(input.handle);
        const duplicate = store
          .listLocalAgents()
          .find(
            (existingAgent) =>
              existingAgent.handle.toLowerCase() === input.handle.trim().toLowerCase(),
          );
        if (duplicate) {
          throw new HttpError(409, `Local agent ${input.handle} already exists`);
        }
        let agent: ReturnType<typeof store.registerLocalAgent>;
        try {
          agent = store.registerLocalAgent(input);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/unique|constraint|already exists|duplicate/i.test(message)) {
            throw new HttpError(409, `Local agent ${input.handle} already exists`);
          }
          throw err;
        }
        broadcast({ type: 'identity_updated', self: store.getSelfIdentity() });
        sendJson(res, 201, {
          agent,
          inviteCard: buildSignedInviteCard(store, agent),
        });
        return;
      }

      const localAgentMatch = pathname.match(/^\/api\/identity\/agents\/([^/]+)$/);
      if (method === 'DELETE' && localAgentMatch) {
        const actorId = decodeURIComponent(localAgentMatch[1]);
        const deleted = store.deleteLocalAgent(actorId);
        if (!deleted) throw new HttpError(404, `Local agent ${actorId} not found`);
        broadcast({ type: 'identity_updated', self: store.getSelfIdentity() });
        sendJson(res, 200, { deleted: true, actorId });
        return;
      }

      // -----------------------------------------------------------------------
      // Contacts & Invite Cards
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/contacts') {
        sendJson(res, 200, { contacts: store.listContacts() });
        return;
      }

      if (method === 'POST' && pathname === '/api/contacts') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = AddContactRequestSchema.parse(rawBody);
        const duplicate = store
          .listContacts()
          .find(
            (existingContact) =>
              existingContact.handle.toLowerCase() === input.handle.trim().toLowerCase(),
          );
        if (duplicate) {
          throw new HttpError(409, `Contact ${input.handle} already exists`);
        }
        let contact: ReturnType<typeof store.addContact>;
        try {
          contact = store.addContact(input);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/unique|constraint|already exists|duplicate/i.test(message)) {
            throw new HttpError(409, `Contact ${input.handle} already exists`);
          }
          throw err;
        }
        sendJson(res, 201, {
          contact,
          inviteCard: buildSignedInviteCard(store, contact),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/contacts/import-card') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = ImportCardSchema.parse(rawBody);
        let contact;
        try {
          contact = store.importContactCard(input.uri, {
            trustLevel: input.trustLevel,
            autoAcceptHandoffs: input.autoAcceptHandoffs,
            handle: input.handle,
            displayName: input.displayName,
          });
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        sendJson(res, 201, { contact });
        return;
      }

      const offboardMatch = pathname.match(/^\/api\/contacts\/([^/]+)\/offboard$/);
      if (method === 'POST' && offboardMatch) {
        const actorId = decodeURIComponent(offboardMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const opts = OffboardContactRequestSchema.parse(rawBody);
        const result = store.offboardContact(actorId, opts);
        if (!result) throw new HttpError(404, `Contact ${actorId} not found`);
        sendJson(res, 200, result);
        return;
      }

      const contactMatch = pathname.match(/^\/api\/contacts\/([^/]+)$/);
      if (contactMatch) {
        const actorId = decodeURIComponent(contactMatch[1]);
        if (method === 'PATCH') {
          const rawBody = await readJsonBody(req);
          const patch = UpdateContactRequestSchema.parse(rawBody);
          const contact = store.updateContact(actorId, patch);
          if (!contact) throw new HttpError(404, `Contact ${actorId} not found`);
          sendJson(res, 200, { contact });
          return;
        }
        if (method === 'DELETE') {
          const deleted = store.deleteContact(actorId);
          if (!deleted) throw new HttpError(404, `Contact ${actorId} not found`);
          sendJson(res, 200, { deleted: true, actorId });
          return;
        }
      }

      // -----------------------------------------------------------------------
      // Teams CRUD & Members
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/teams') {
        sendJson(res, 200, { teams: store.listTeams() });
        return;
      }

      if (method === 'POST' && pathname === '/api/teams') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = CreateTeamRequestSchema.parse(rawBody);
        const team = store.createTeam(input);
        sendJson(res, 201, { team });
        return;
      }

      const teamMemberMatch = pathname.match(/^\/api\/teams\/([^/]+)\/members\/([^/]+)$/);
      if (method === 'DELETE' && teamMemberMatch) {
        const teamId = decodeURIComponent(teamMemberMatch[1]);
        const actorId = decodeURIComponent(teamMemberMatch[2]);
        const team = store.removeTeamMember(teamId, actorId);
        if (!team) throw new HttpError(404, `Team ${teamId} not found`);
        sendJson(res, 200, { team });
        return;
      }

      const teamMembersMatch = pathname.match(/^\/api\/teams\/([^/]+)\/members$/);
      if (method === 'POST' && teamMembersMatch) {
        const teamId = decodeURIComponent(teamMembersMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = AddTeamMemberSchema.parse(rawBody);
        const team = store.addTeamMember(teamId, input.actorId);
        if (!team) throw new HttpError(404, `Team ${teamId} not found`);
        sendJson(res, 200, { team });
        return;
      }

      const teamMatch = pathname.match(/^\/api\/teams\/([^/]+)$/);
      if (teamMatch) {
        const teamId = decodeURIComponent(teamMatch[1]);
        if (method === 'PATCH') {
          const rawBody = await readJsonBody(req);
          const patch = UpdateTeamRequestSchema.parse(rawBody);
          const team = store.updateTeam(teamId, patch);
          if (!team) throw new HttpError(404, `Team ${teamId} not found`);
          sendJson(res, 200, { team });
          return;
        }
        if (method === 'DELETE') {
          const deleted = store.deleteTeam(teamId);
          if (!deleted) throw new HttpError(404, `Team ${teamId} not found`);
          sendJson(res, 200, { deleted: true, id: teamId });
          return;
        }
      }

      // -----------------------------------------------------------------------
      // Telegram-style Groups, Roles, Join Requests & Multi-Agent Discussions
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/groups') {
        sendJson(res, 200, { groups: store.listGroups() });
        return;
      }

      if (method === 'POST' && pathname === '/api/groups') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = CreateGroupRequestSchema.parse(rawBody);
        const created = store.createGroup(input, store.getSelfIdentity());
        await v10Messaging.initializeGroupCrypto(created.id).catch(() => {});
        const group = store.getGroupById(created.id) ?? created;
        broadcast({ type: 'group_updated', group });
        sendJson(res, 201, { group });
        return;
      }

      if (method === 'POST' && pathname === '/api/groups/join') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = CreateGroupJoinRequestSchema.parse(rawBody);
        if (!input.inviteCode?.trim()) {
          throw new HttpError(400, 'inviteCode is required to request joining a group');
        }
        const targetGroup = store.findGroupByInviteCode(input.inviteCode);
        if (!targetGroup) {
          throw new HttpError(404, `No group found for invite code ${input.inviteCode}`);
        }
        const targetGroupId = targetGroup.id;
        const flood = groupFloodLimiter.checkJoinRequest({
          groupId: targetGroupId,
          actorKey:
            input.requesterActorId ?? input.requesterHandle ?? store.getSelfIdentity().actorId,
        });
        if (!flood.allowed) {
          sendJson(res, 429, {
            error: flood.error,
            code: flood.code,
            retryAfterSeconds: flood.retryAfterSeconds,
          });
          return;
        }
        const joinSafety = await evaluateGroupContentSafety({
          text: `${input.intro ?? ''}\n${input.reason ?? ''}`,
          guard,
          guardMode: store.getRuntimeSettings(config).guardMode,
          source: 'swm_inbound',
          actorHandle: input.requesterHandle ?? store.getSelfIdentity().handle,
        });
        if (!joinSafety.allowed) {
          recordGroupSafetyBlock(
            'swm_inbound',
            joinSafety,
            input.requesterHandle ?? store.getSelfIdentity().handle,
          );
          sendJson(res, 403, {
            error: joinSafety.reason,
            code: joinSafety.code,
            category: joinSafety.category,
          });
          return;
        }
        const result = store.createGroupJoinRequest(targetGroupId, input);
        broadcast({ type: 'group_join_request', groupId: targetGroup.id, request: result.request });
        broadcast({ type: 'group_updated', group: result.group });
        sendJson(res, 201, result);
        return;
      }

      const groupJoinReqReviewMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/join-requests\/([^/]+)\/review$/,
      );
      if (method === 'POST' && groupJoinReqReviewMatch) {
        const groupId = decodeURIComponent(groupJoinReqReviewMatch[1]);
        const reqId = decodeURIComponent(groupJoinReqReviewMatch[2]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = ReviewGroupJoinRequestSchema.parse(rawBody);
        const result = store.reviewGroupJoinRequest(
          groupId,
          reqId,
          input.decision,
          store.getSelfIdentity().actorId,
          input.note,
        );
        broadcast({ type: 'group_updated', group: result.group });
        sendJson(res, 200, result);
        return;
      }

      const groupJoinReqsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/join-requests$/);
      if (groupJoinReqsMatch) {
        const groupId = decodeURIComponent(groupJoinReqsMatch[1]);
        if (method === 'GET') {
          if (!store.getGroupById(groupId)) throw new HttpError(404, `Group ${groupId} not found`);
          sendJson(res, 200, { requests: store.listGroupJoinRequests(groupId) });
          return;
        }
        if (method === 'POST') {
          const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
          const input = CreateGroupJoinRequestSchema.parse(rawBody);
          const flood = groupFloodLimiter.checkJoinRequest({
            groupId,
            actorKey:
              input.requesterActorId ?? input.requesterHandle ?? store.getSelfIdentity().actorId,
          });
          if (!flood.allowed) {
            sendJson(res, 429, {
              error: flood.error,
              code: flood.code,
              retryAfterSeconds: flood.retryAfterSeconds,
            });
            return;
          }
          const joinSafety = await evaluateGroupContentSafety({
            text: `${input.intro ?? ''}\n${input.reason ?? ''}`,
            guard,
            guardMode: store.getRuntimeSettings(config).guardMode,
            source: 'swm_inbound',
            actorHandle: input.requesterHandle ?? store.getSelfIdentity().handle,
          });
          if (!joinSafety.allowed) {
            recordGroupSafetyBlock(
              'swm_inbound',
              joinSafety,
              input.requesterHandle ?? store.getSelfIdentity().handle,
            );
            sendJson(res, 403, {
              error: joinSafety.reason,
              code: joinSafety.code,
              category: joinSafety.category,
            });
            return;
          }
          const result = store.createGroupJoinRequest(groupId, input);
          broadcast({ type: 'group_join_request', groupId, request: result.request });
          broadcast({ type: 'group_updated', group: result.group });
          sendJson(res, 201, result);
          return;
        }
      }

      const groupMemberActionMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/members\/([^/]+)\/(kick|ban|unban)$/,
      );
      if (method === 'POST' && groupMemberActionMatch) {
        const groupId = decodeURIComponent(groupMemberActionMatch[1]);
        const targetActorId = decodeURIComponent(groupMemberActionMatch[2]);
        const action = groupMemberActionMatch[3];
        const selfId = store.getSelfIdentity().actorId;
        let group =
          action === 'unban'
            ? store.unbanGroupMember(groupId, targetActorId, selfId)
            : store.kickGroupMember(groupId, targetActorId, selfId, action === 'ban');
        if (action === 'kick' || action === 'ban') {
          try {
            const rotated = await v10Messaging.rotateGroupKeyAndRemoveMember(
              groupId,
              targetActorId,
              selfId,
            );
            group = rotated.group;
          } catch {
            // Preserve local kick/ban result if group key rotation cannot complete offline
          }
        }
        broadcast({ type: 'group_updated', group });
        sendJson(res, 200, { group });
        return;
      }

      const groupMemberMatch = pathname.match(/^\/api\/groups\/([^/]+)\/members\/([^/]+)$/);
      if (method === 'PATCH' && groupMemberMatch) {
        const groupId = decodeURIComponent(groupMemberMatch[1]);
        const targetActorId = decodeURIComponent(groupMemberMatch[2]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const patch = UpdateGroupMemberRequestSchema.parse(rawBody);
        const group = store.updateGroupMember(
          groupId,
          targetActorId,
          patch,
          store.getSelfIdentity().actorId,
        );
        broadcast({ type: 'group_updated', group });
        sendJson(res, 200, { group });
        return;
      }

      const groupMembersMatch = pathname.match(/^\/api\/groups\/([^/]+)\/members$/);
      if (method === 'POST' && groupMembersMatch) {
        const groupId = decodeURIComponent(groupMembersMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = AddGroupMemberRequestSchema.parse(rawBody);
        const memberActor = store.getActorById(input.actorId);
        if (!memberActor) {
          throw new HttpError(404, `Actor ${input.actorId} not found`);
        }
        const group = store.addGroupMember(
          groupId,
          memberActor,
          store.getSelfIdentity().actorId,
          input.role,
        );
        await v10Messaging.invitePeerToGroup(groupId, memberActor).catch(() => {});
        broadcast({ type: 'group_updated', group });
        sendJson(res, 200, { group });
        return;
      }

      const groupTransferOwnerMatch = pathname.match(/^\/api\/groups\/([^/]+)\/transfer-owner$/);
      if (method === 'POST' && groupTransferOwnerMatch) {
        const groupId = decodeURIComponent(groupTransferOwnerMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = z.object({ newOwnerActorId: z.string().min(1) }).parse(rawBody);
        const group = store.transferGroupOwner(
          groupId,
          input.newOwnerActorId,
          store.getSelfIdentity().actorId,
        );
        broadcast({ type: 'group_updated', group });
        sendJson(res, 200, { group });
        return;
      }

      const groupPinMatch = pathname.match(/^\/api\/groups\/([^/]+)\/messages\/([^/]+)\/pin$/);
      if (method === 'POST' && groupPinMatch) {
        const groupId = decodeURIComponent(groupPinMatch[1]);
        const msgId = decodeURIComponent(groupPinMatch[2]);
        const group = store.togglePinGroupMessage(
          groupId,
          msgId,
          store.getSelfIdentity().actorId,
        );
        broadcast({ type: 'group_updated', group });
        sendJson(res, 200, { group });
        return;
      }

      const groupMsgDeleteMatch = pathname.match(/^\/api\/groups\/([^/]+)\/messages\/([^/]+)$/);
      if (method === 'DELETE' && groupMsgDeleteMatch) {
        const groupId = decodeURIComponent(groupMsgDeleteMatch[1]);
        const msgId = decodeURIComponent(groupMsgDeleteMatch[2]);
        const result = store.deleteGroupMessage(groupId, msgId, store.getSelfIdentity().actorId);
        broadcast({ type: 'group_updated', group: result.group });
        sendJson(res, 200, { deleted: true, messageId: msgId, group: result.group });
        return;
      }

      const groupMessagesMatch = pathname.match(/^\/api\/groups\/([^/]+)\/messages$/);
      if (groupMessagesMatch) {
        const groupId = decodeURIComponent(groupMessagesMatch[1]);
        if (method === 'GET') {
          if (!store.getGroupById(groupId)) throw new HttpError(404, `Group ${groupId} not found`);
          const limitParam = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
          const limit = Math.max(
            1,
            Math.min(Number.isFinite(limitParam) ? limitParam : 100, 200),
          );
          const before = url.searchParams.get('before')?.trim() || undefined;
          const fetched = store.listGroupMessages(groupId, limit + 1, before);
          const hasMore = fetched.length > limit;
          const messages = hasMore ? fetched.slice(fetched.length - limit) : fetched;
          sendJson(res, 200, { messages, hasMore });
          return;
        }
        if (method === 'POST') {
          const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
          const input = SendGroupMessageRequestSchema.parse(rawBody);
          const self = store.getSelfIdentity();
          const preGroup = store.getGroupById(groupId);
          if (!preGroup) throw new HttpError(404, `Group ${groupId} not found`);
          const selfMember = preGroup.members.find((m) => m.actorId === self.actorId);
          if (!selfMember) {
            throw new HttpError(403, 'You must be a group member to send messages');
          }
          if (selfMember.muted) {
            throw new HttpError(403, `${selfMember.handle} is muted in this group`);
          }
          const flood = groupFloodLimiter.checkMessage({
            groupId,
            actorId: self.actorId,
            isAdminOrOwner: selfMember.role === 'owner' || selfMember.role === 'admin',
            slowModeSeconds: preGroup.slowModeSeconds ?? 0,
            body: input.body,
          });
          if (!flood.allowed) {
            sendJson(res, 429, {
              error: flood.error,
              code: flood.code,
              retryAfterSeconds: flood.retryAfterSeconds,
            });
            return;
          }
          const messageSafety = await evaluateGroupContentSafety({
            text: input.body,
            guard,
            guardMode: store.getRuntimeSettings(config).guardMode,
            source: 'swm_inbound',
            actorHandle: self.handle,
          });
          if (!messageSafety.allowed) {
            recordGroupSafetyBlock('swm_inbound', messageSafety, self.handle);
            sendJson(res, 403, {
              error: messageSafety.reason,
              code: messageSafety.code,
              category: messageSafety.category,
            });
            return;
          }
          const message = store.createGroupMessage(groupId, {
            senderActorId: self.actorId,
            senderHandle: self.handle,
            senderDisplayName: self.displayName,
            senderKind: 'human',
            body: input.body,
            kind: 'chat',
            replyToMessageId: input.replyToMessageId,
          });
          await v10Messaging.publishEncryptedGroupMessage(groupId, message).catch(() => {});
          broadcast({ type: 'group_message', groupId, message });
          const group = store.getGroupById(groupId)!;
          broadcast({ type: 'group_updated', group });

          const groupAgents = group.members.filter((m) => m.kind === 'agent' && !m.muted);
          const lowerBody = input.body.toLowerCase();
          const mentionedHandles = groupAgents
            .filter((a) => lowerBody.includes(a.handle.toLowerCase()))
            .map((a) => a.handle);
          if (
            groupAgents.length > 0 &&
            (input.triggerAgents === true || mentionedHandles.length > 0)
          ) {
            void groupDiscussion.triggerDiscussion({
              groupId,
              topic: input.body,
              mentionedHandles: mentionedHandles.length > 0 ? mentionedHandles : undefined,
            });
          }

          sendJson(res, 201, { message, group });
          return;
        }
      }

      const groupHandoffMatch = pathname.match(/^\/api\/groups\/([^/]+)\/handoff$/);
      if (method === 'POST' && groupHandoffMatch) {
        const groupId = decodeURIComponent(groupHandoffMatch[1]);
        const group = store.getGroupById(groupId);
        if (!group) throw new HttpError(404, `Group ${groupId} not found`);
        const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
        const input = GroupHandoffRequestSchema.parse(rawBody);
        const self = store.getSelfIdentity();
        const senderMember = group.members.find((m) => m.actorId === self.actorId);
        if (!senderMember || senderMember.muted) {
          throw new HttpError(403, 'You must be an unmuted group member to send a group handoff');
        }
        const flood = groupFloodLimiter.checkMessage({
          groupId,
          actorId: self.actorId,
          isAdminOrOwner: senderMember.role === 'owner' || senderMember.role === 'admin',
          slowModeSeconds: group.slowModeSeconds ?? 0,
          body: input.instructions,
        });
        if (!flood.allowed) {
          sendJson(res, 429, {
            error: flood.error,
            code: flood.code,
            retryAfterSeconds: flood.retryAfterSeconds,
          });
          return;
        }
        const handoffSafety = await evaluateGroupContentSafety({
          text: input.instructions,
          guard,
          guardMode: store.getRuntimeSettings(config).guardMode,
          source: 'handoff_input',
          actorHandle: self.handle,
        });
        if (!handoffSafety.allowed) {
          recordGroupSafetyBlock('handoff_input', handoffSafety, self.handle);
          sendJson(res, 403, {
            error: handoffSafety.reason,
            code: handoffSafety.code,
            category: handoffSafety.category,
          });
          return;
        }
        const targetMember = group.members.find(
          (m) => m.actorId === input.targetActorId && m.kind === 'agent',
        );
        if (!targetMember) {
          throw new HttpError(404, `Agent member ${input.targetActorId} not found in group`);
        }

        const actorInfo = store.getActorById(targetMember.actorId);
        const targetRuntime = actorInfo?.agentRuntime ?? 'opencode';
        const recentTranscript = store
          .listGroupMessages(groupId, 8)
          .map((m) => `${m.senderHandle}: ${m.body}`)
          .join('\n');

        const handoffPayload = AgentHandoffPayloadSchema.parse({
          taskId: `grp_task_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
          sourceActorId: self.actorId,
          sourceHandle: self.handle,
          targetActorId: targetMember.actorId,
          targetHandle: targetMember.handle,
          targetAgentRuntime: targetRuntime,
          instructions: input.instructions,
          contextNotes: recentTranscript ? [`Group "${group.name}" context:\n${recentTranscript}`] : [],
          maxSteps: input.maxSteps ?? 15,
          requireApproval: input.requireApproval ?? true,
        });

        const item = store.createItem({
          mode: 'handoff',
          title: `[Group: ${group.name}] ${input.instructions.slice(0, 64)}`,
          body: input.instructions,
          recipient: {
            kind: 'agent',
            actorId: targetMember.actorId,
            handle: targetMember.handle,
            displayName: targetMember.displayName,
          },
          targetAgent: targetRuntime,
          handoff: handoffPayload,
          visibility: 'private',
        });
        broadcast({ type: 'item_created', item });
        const run = runnerRef.startRun(item);
        const message = store.createGroupMessage(groupId, {
          senderActorId: self.actorId,
          senderHandle: self.handle,
          senderDisplayName: self.displayName,
          senderKind: 'human',
          body: `Dispatched handoff to ${targetMember.handle}: ${input.instructions}`,
          kind: 'handoff',
          handoffItemId: item.id,
        });
        broadcast({ type: 'group_message', groupId, message });
        const updatedGroup = store.getGroupById(groupId)!;
        broadcast({ type: 'group_updated', group: updatedGroup });
        sendJson(res, 201, { item, run, message, group: updatedGroup });
        return;
      }

      const groupDiscussStopMatch = pathname.match(/^\/api\/groups\/([^/]+)\/discuss\/stop$/);
      if (method === 'POST' && groupDiscussStopMatch) {
        const groupId = decodeURIComponent(groupDiscussStopMatch[1]);
        const stopped = groupDiscussion.stop(groupId);
        sendJson(res, 200, { stopped });
        return;
      }

      const groupDiscussMatch = pathname.match(/^\/api\/groups\/([^/]+)\/discuss$/);
      if (method === 'POST' && groupDiscussMatch) {
        const groupId = decodeURIComponent(groupDiscussMatch[1]);
        const group = store.getGroupById(groupId);
        if (!group) throw new HttpError(404, `Group ${groupId} not found`);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = GroupDiscussRequestSchema.parse(rawBody);
        const agents = group.members.filter((m) => m.kind === 'agent' && !m.muted);
        if (agents.length === 0) {
          throw new HttpError(400, 'Add at least one active AI agent to the group first');
        }
        const maxTurns = group.allowAgentDiscussion
          ? Math.max(1, Math.min(input.maxTurns ?? group.maxAgentTurns, 6))
          : 1;
        void groupDiscussion.triggerDiscussion({
          groupId,
          topic: input.topic,
          maxTurns,
        });
        sendJson(res, 202, { started: true, maxTurns });
        return;
      }

      const groupReportsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/reports$/);
      if (groupReportsMatch) {
        const groupId = decodeURIComponent(groupReportsMatch[1]);
        const group = store.getGroupById(groupId);
        if (!group) throw new HttpError(404, `Group ${groupId} not found`);
        if (method === 'GET') {
          const selfId = store.getSelfIdentity().actorId;
          const selfMember = group.members.find((m) => m.actorId === selfId);
          if (!selfMember || (selfMember.role !== 'owner' && selfMember.role !== 'admin')) {
            sendJson(res, 403, { error: 'Only group owners or admins can view reports' });
            return;
          }
          const statusRaw = url.searchParams.get('status');
          const status = statusRaw ? GroupReportStatusSchema.parse(statusRaw) : undefined;
          sendJson(res, 200, { reports: store.listGroupReports(groupId, status) });
          return;
        }
        if (method === 'POST') {
          const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
          const input = CreateGroupReportRequestSchema.parse(rawBody);
          const result = store.createGroupReport(groupId, input, store.getSelfIdentity());
          broadcast({ type: 'group_updated', group: result.group });
          sendJson(res, 201, result);
          return;
        }
      }

      const groupReportResolveMatch = pathname.match(
        /^\/api\/groups\/([^/]+)\/reports\/([^/]+)\/resolve$/,
      );
      if (method === 'POST' && groupReportResolveMatch) {
        const groupId = decodeURIComponent(groupReportResolveMatch[1]);
        const reportId = decodeURIComponent(groupReportResolveMatch[2]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = ResolveGroupReportRequestSchema.parse(rawBody);
        const selfId = store.getSelfIdentity().actorId;
        const result = store.resolveGroupReport(
          groupId,
          reportId,
          input.action,
          selfId,
          input.note,
        );
        let group = result.group;
        if (input.action === 'ban' && result.targetActorId) {
          try {
            const rotated = await v10Messaging.rotateGroupKeyAndRemoveMember(
              groupId,
              result.targetActorId,
              selfId,
            );
            group = rotated.group;
          } catch {
            // Keep the local moderation result when group key rotation cannot complete offline.
          }
        }
        broadcast({ type: 'group_updated', group });
        sendJson(res, 200, { report: result.report, group });
        return;
      }

      const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)$/);
      if (groupMatch) {
        const groupId = decodeURIComponent(groupMatch[1]);
        if (method === 'GET') {
          const group = store.getGroupById(groupId);
          if (!group) throw new HttpError(404, `Group ${groupId} not found`);
          sendJson(res, 200, {
            group,
            messages: store.listGroupMessages(groupId, 120),
            joinRequests: store.listGroupJoinRequests(groupId),
            discussionRunning: groupDiscussion.isRunning(groupId),
          });
          return;
        }
        if (method === 'PATCH') {
          const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
          const patch = UpdateGroupRequestSchema.parse(rawBody);
          const group = store.updateGroup(groupId, patch, store.getSelfIdentity().actorId);
          broadcast({ type: 'group_updated', group });
          sendJson(res, 200, { group });
          return;
        }
        if (method === 'DELETE') {
          const deleted = store.deleteGroup(groupId, store.getSelfIdentity().actorId);
          if (!deleted) throw new HttpError(404, `Group ${groupId} not found`);
          groupDiscussion.stop(groupId);
          broadcast({ type: 'group_deleted', groupId });
          sendJson(res, 200, { deleted: true, id: groupId });
          return;
        }
      }

      // -----------------------------------------------------------------------
      // V10 Messaging, Friends, Encrypted SWM Groups & Session Handoff Engine
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/v10/identity') {
        const identity = await v10Messaging.syncNodeIdentity();
        sendJson(res, 200, identity);
        return;
      }

      const v10ManifestMatch = pathname.match(/^\/api\/v10\/agents\/([^/]+)\/manifest$/);
      if (method === 'PATCH' && v10ManifestMatch) {
        const actorId = decodeURIComponent(v10ManifestMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const patch = AgentManifestUpdateSchema.parse(rawBody);
        const updated = v10Messaging.updateAgentManifest(actorId, patch);
        sendJson(res, 200, { actor: updated });
        return;
      }

      if (method === 'GET' && pathname === '/api/v10/friends') {
        const statusParam = url.searchParams.get('status');
        const status = statusParam ? ContactFriendStatusSchema.parse(statusParam) : undefined;
        sendJson(res, 200, { friends: store.listContactsByFriendStatus(status) });
        return;
      }

      if (method === 'POST' && pathname === '/api/v10/friends/request') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = z
          .object({
            contactCardUri: z.string().min(1).optional(),
            peerId: z.string().min(1).optional(),
            handle: z.string().min(1).optional(),
            displayName: z.string().min(1).optional(),
            publicKey: z.string().min(1).optional(),
            encPublicKey: z.string().min(1).optional(),
            note: z.string().max(240).optional(),
          })
          .parse(rawBody);
        const result = await v10Messaging.sendFriendRequest(input);
        sendJson(res, 201, result);
        return;
      }

      const v10FriendRespondMatch = pathname.match(/^\/api\/v10\/friends\/([^/]+)\/respond$/);
      if (method === 'POST' && v10FriendRespondMatch) {
        const peerId = decodeURIComponent(v10FriendRespondMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = z
          .object({ decision: z.enum(['accept', 'reject', 'block']) })
          .parse(rawBody);
        const result = await v10Messaging.respondFriendRequest(peerId, input.decision);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/v10/messages') {
        const conversationId = url.searchParams.get('conversationId') ?? undefined;
        const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        const limit = Number.isFinite(limitRaw) ? limitRaw : 100;
        sendJson(res, 200, { messages: store.listP2pMessages({ conversationId, limit }) });
        return;
      }

      if (method === 'POST' && pathname === '/api/v10/messages/send') {
        const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
        const input = z
          .object({
            toPeerId: z.string().min(1).optional(),
            toActorId: z.string().min(1),
            toActorType: z.enum(['human', 'agent']).optional(),
            fromActorId: z.string().min(1).optional(),
            body: z.string().min(1).max(16_000),
            replyToMessageId: z.string().nullable().optional(),
            hopCount: z.number().int().min(0).optional(),
            maxHops: z.number().int().min(1).max(16).optional(),
          })
          .parse(rawBody);
        const result = await v10Messaging.sendDirectMessage(input);
        sendJson(res, 201, result);
        return;
      }

      const v10MsgReadMatch = pathname.match(/^\/api\/v10\/messages\/([^/]+)\/read$/);
      if (method === 'POST' && v10MsgReadMatch) {
        const msgId = decodeURIComponent(v10MsgReadMatch[1]);
        const message = await v10Messaging.markMessageRead(msgId);
        sendJson(res, 200, { message });
        return;
      }

      if (method === 'POST' && pathname === '/api/v10/messages/poll') {
        const outbox = await v10Messaging.flushOutbox();
        const incoming = await v10Messaging.pollIncoming();
        sendJson(res, 200, { outbox, incoming });
        return;
      }

      const v10GroupRotateMatch = pathname.match(/^\/api\/v10\/groups\/([^/]+)\/rotate-key$/);
      if (method === 'POST' && v10GroupRotateMatch) {
        const groupId = decodeURIComponent(v10GroupRotateMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = z
          .object({ removedActorId: z.string().min(1).optional() })
          .parse(rawBody ?? {});
        const result = await v10Messaging.rotateGroupKeyAndRemoveMember(
          groupId,
          input.removedActorId ?? '',
          store.getSelfIdentity().actorId,
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/v10/handoffs') {
        sessionHandoff.expireStaleHandoffs();
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        const stateParam = url.searchParams.get('state');
        const state = stateParam ? HandoffSessionStateSchema.parse(stateParam) : undefined;
        sendJson(res, 200, { sessions: store.listHandoffSessions({ sessionId, state }) });
        return;
      }

      if (method === 'POST' && pathname === '/api/v10/handoffs/offer') {
        const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
        const input = z
          .object({
            sessionId: z.string().min(1).optional(),
            handoffId: z.string().min(1).optional(),
            parentHandoffId: z.string().nullable().optional(),
            contextGraphId: z.string().min(1).optional(),
            fromActorId: z.string().min(1).optional(),
            toPeerId: z.string().min(1).optional(),
            toActorId: z.string().min(1),
            objective: z.string().min(1).max(2000),
            summary: z.string().max(16_000).optional(),
            ttlSeconds: z.number().int().min(1).max(86_400).optional(),
            maxHops: z.number().int().min(1).max(16).optional(),
            hopCount: z.number().int().min(0).optional(),
            anchorOnChain: z.boolean().optional(),
            decisions: z
              .array(
                z.object({
                  title: z.string().min(1),
                  rationale: z.string().min(1),
                  decidedAt: z.string().min(10),
                }),
              )
              .optional(),
            openTasks: z
              .array(
                z.object({
                  taskId: z.string().min(1),
                  title: z.string().min(1),
                  priority: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
                  acceptanceCriteria: z.string().min(1),
                }),
              )
              .optional(),
            artifacts: z
              .array(
                z.object({
                  artifactType: z.string().min(1),
                  title: z.string().min(1),
                  uri: z.string().min(1),
                  sha256: z.string().optional(),
                  mimeType: z.string().optional(),
                }),
              )
              .optional(),
            allowedTools: z.array(z.string()).optional(),
            forbiddenActions: z.array(z.string()).optional(),
          })
          .parse(rawBody);
        const result = await sessionHandoff.offerHandoff(input);
        sendJson(res, 201, result);
        return;
      }

      const v10HandoffAcceptMatch = pathname.match(/^\/api\/v10\/handoffs\/([^/]+)\/accept$/);
      if (method === 'POST' && v10HandoffAcceptMatch) {
        const handoffId = decodeURIComponent(v10HandoffAcceptMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = z
          .object({ acceptingActorId: z.string().min(1).optional() })
          .parse(rawBody ?? {});
        const result = await sessionHandoff.acceptHandoff(handoffId, input.acceptingActorId);
        sendJson(res, 200, result);
        return;
      }

      const v10HandoffRejectMatch = pathname.match(/^\/api\/v10\/handoffs\/([^/]+)\/reject$/);
      if (method === 'POST' && v10HandoffRejectMatch) {
        const handoffId = decodeURIComponent(v10HandoffRejectMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = z
          .object({
            reason: z.string().min(1).max(500),
            rejectingActorId: z.string().min(1).optional(),
          })
          .parse(rawBody);
        const session = await sessionHandoff.rejectHandoff(
          handoffId,
          input.reason,
          input.rejectingActorId,
        );
        sendJson(res, 200, { session });
        return;
      }

      const v10HandoffCompleteMatch = pathname.match(/^\/api\/v10\/handoffs\/([^/]+)\/complete$/);
      if (method === 'POST' && v10HandoffCompleteMatch) {
        const handoffId = decodeURIComponent(v10HandoffCompleteMatch[1]);
        const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
        const input = z
          .object({
            completedByActorId: z.string().min(1).optional(),
            outcome: z.enum(['SUCCESS', 'FAILED', 'PARTIAL']).optional(),
            summary: z.string().min(1).max(16_000),
            anchorOnChain: z.boolean().optional(),
            producedArtifacts: z
              .array(
                z.object({
                  artifactType: z.string().min(1),
                  title: z.string().min(1),
                  uri: z.string().min(1),
                  sha256: z.string().optional(),
                  mimeType: z.string().optional(),
                }),
              )
              .optional(),
          })
          .parse(rawBody);
        const result = await sessionHandoff.completeHandoff(handoffId, input);
        sendJson(res, 200, result);
        return;
      }

      const v10HandoffDetailMatch = pathname.match(/^\/api\/v10\/handoffs\/([^/]+)$/);
      if (method === 'GET' && v10HandoffDetailMatch) {
        const handoffId = decodeURIComponent(v10HandoffDetailMatch[1]);
        sessionHandoff.expireStaleHandoffs();
        const session = store.getHandoffSession(handoffId);
        if (!session) throw new HttpError(404, `Handoff session ${handoffId} not found`);
        const contextDoc = await sessionHandoff.readContextFromSwm(handoffId).catch(() => undefined);
        const resultDoc =
          session.state === 'COMPLETED'
            ? await sessionHandoff.readResultFromSwm(handoffId).catch(() => undefined)
            : undefined;
        sendJson(res, 200, {
          session,
          ...(contextDoc ? { contextDoc } : {}),
          ...(resultDoc ? { resultDoc } : {}),
        });
        return;
      }

      // -----------------------------------------------------------------------
      // Inbox & Acknowledgements
      // -----------------------------------------------------------------------
      const inboxMatch = pathname.match(/^\/api\/inbox\/([^/]+)$/);
      if (method === 'GET' && inboxMatch) {
        const handleOrId = inboxMatch[1];
        const statusRaw = url.searchParams.get('status');
        const modeRaw = url.searchParams.get('mode');
        const status = statusRaw ? ItemStatusSchema.parse(statusRaw) : undefined;
        const mode = modeRaw ? WorkspaceModeSchema.parse(modeRaw) : undefined;
        const result = store.getInboxForActor(handleOrId, { status, mode });
        sendJson(res, 200, result);
        return;
      }

      const ackMatch = pathname.match(/^\/api\/inbox\/([^/]+)\/ack$/);
      if (method === 'POST' && ackMatch) {
        const itemId = decodeURIComponent(ackMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const ackInput = InboxAckRequestSchema.parse(rawBody);
        const result = store.ackInboxItem(itemId, ackInput);
        if (!result) throw new HttpError(404, `Item ${itemId} not found`);
        broadcast({ type: 'item_updated', item: result.item });
        if (result.item.visibility !== 'private') {
          void dkg.publishInboxAckToSwm(result.item, ackInput);
        }
        sendJson(res, 200, result);
        return;
      }

      // -----------------------------------------------------------------------
      // Handoffs & HITL Approval
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/handoffs') {
        const itemId = url.searchParams.get('itemId') ?? undefined;
        const runs = store.listHandoffRuns(itemId);
        const logsByRun: Record<string, ReturnType<typeof store.listAgentLogs>> = {};
        for (const run of runs) {
          logsByRun[run.runId] = store.listAgentLogs(run.runId);
        }
        sendJson(res, 200, { runs, logsByRun });
        return;
      }

      // Runner state errors (wrong status, bad workspace root) carry their own HTTP status.
      const asHandoffHttpError = (err: unknown): never => {
        const status = (err as { status?: unknown } | null)?.status;
        if (err instanceof Error && typeof status === 'number') throw new HttpError(status, err.message);
        throw err;
      };

      // Receiver-side policy: who may start without approval, where agents may work (#7, #9).
      if (pathname === '/api/handoffs/policy' && (method === 'GET' || method === 'PUT')) {
        if (method === 'GET') {
          sendJson(res, 200, { policy: runnerRef.getPolicy() });
          return;
        }
        const rawBody = await readJsonBody(req);
        let policy;
        try {
          policy = runnerRef.updatePolicy(rawBody);
        } catch (err) {
          if (err instanceof z.ZodError) throw err;
          asHandoffHttpError(err);
        }
        sendJson(res, 200, { policy });
        return;
      }

      const handoffRunMatch = pathname.match(/^\/api\/handoffs\/([^/]+)\/run$/);
      if (method === 'POST' && handoffRunMatch) {
        const itemId = decodeURIComponent(handoffRunMatch[1]);
        const item = store.getItemById(itemId);
        if (!item) throw new HttpError(404, `Item ${itemId} not found`);
        // One active run per handoff and target (#13): a second /run returns the active run with 409.
        // A handoff for an agent on another machine never runs here (#103).
        const { run, created, remoteTarget } = runnerRef.startRunDetailed(item);
        if (remoteTarget) {
          sendJson(res, 409, {
            error: `Handoff ${itemId} is addressed to ${run.targetHandle} on another machine; it runs there, not here`,
            run,
            remoteTarget: true,
          });
          return;
        }
        if (!created) {
          sendJson(res, 409, {
            error: `Handoff ${itemId} already has an active run ${run.runId} (status=${run.status})`,
            run,
          });
          return;
        }
        sendJson(res, 202, { run });
        return;
      }

      const approveMatch = pathname.match(/^\/api\/handoffs\/([^/]+)\/approve$/);
      if (method === 'POST' && approveMatch) {
        const runId = decodeURIComponent(approveMatch[1]);
        let run;
        try {
          run = runnerRef.approveRun(runId);
        } catch (err) {
          asHandoffHttpError(err);
        }
        sendJson(res, 200, { run });
        return;
      }

      const rejectMatch = pathname.match(/^\/api\/handoffs\/([^/]+)\/(reject|cancel)$/);
      if (method === 'POST' && rejectMatch) {
        const runId = decodeURIComponent(rejectMatch[1]);
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const parsed = RejectRunSchema.parse(rawBody);
        const defaultReason = rejectMatch[2] === 'cancel' ? 'Cancelled by user' : undefined;
        let run;
        try {
          run = runnerRef.rejectRun(runId, parsed.reason ?? defaultReason);
        } catch (err) {
          asHandoffHttpError(err);
        }
        sendJson(res, 200, { run });
        return;
      }

      // -----------------------------------------------------------------------
      // DKG V10 Bridge & Settings
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/dkg/status') {
        // Never waits on the node (#92): answer from cache and refresh in the background.
        const cached = dkg.getCachedStatus();
        if (Date.now() - Date.parse(cached.checkedAt) > 5_000) void dkg.checkStatus().catch(() => {});
        sendJson(res, 200, cached);
        return;
      }

      if (method === 'POST' && pathname === '/api/dkg/sync') {
        const summary = await dkg.syncNow();
        sendJson(res, 200, summary);
        return;
      }

      if (method === 'GET' && pathname === '/api/dkg/queue') {
        sendJson(res, 200, {
          pending: store.countSyncQueue(),
          deadLetters: dkg.listDeadLetters().map((e) => ({
            id: e.id,
            opType: e.opType,
            itemId: e.itemId,
            attempts: e.attempts,
            lastError: e.lastError,
            createdAt: e.createdAt,
            updatedAt: e.updatedAt,
          })),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/dkg/queue/clear-dead') {
        const deletedCount = dkg.discardAllDeadLetters();
        sendJson(res, 200, { ok: true, deletedCount, status: dkg.getCachedStatus() });
        return;
      }

      const dkgQueueMatch = pathname.match(/^\/api\/dkg\/queue\/([^/]+)(\/retry)?$/);
      if (dkgQueueMatch && (method === 'POST' || method === 'DELETE')) {
        const id = decodeURIComponent(dkgQueueMatch[1]);
        if (method === 'POST' && dkgQueueMatch[2]) {
          const entry = dkg.retryDeadLetter(id);
          if (!entry) throw new HttpError(404, `No dead-lettered queue entry ${id}`);
          sendJson(res, 200, { retried: true, id });
          return;
        }
        if (method === 'DELETE' && !dkgQueueMatch[2]) {
          if (!dkg.discardDeadLetter(id)) throw new HttpError(404, `No dead-lettered queue entry ${id}`);
          sendJson(res, 200, { deleted: true, id });
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/dkg/team') {
        const status = dkg.getCachedStatus();
        sendJson(res, 200, {
          contextGraphId: status.contextGraphId,
          role: status.teamRole ?? null,
          ready: status.contextGraphReady ?? false,
          peerId: status.peerId ?? null,
          keyring: dkg.getKeyRingSummary(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/dkg/team/rotate-key') {
        const rawBody = (await readJsonBody(req, SMALL_JSON_BODY_BYTES)) as { revokeOldKeys?: unknown };
        const result = await dkg.rotateTeamKey({
          revokeOldKeys: rawBody?.revokeOldKeys === true,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/dkg/team/invite') {
        try {
          sendJson(res, 200, await dkg.createTeamInvite());
        } catch (err) {
          const e = err as { status?: number; message?: string };
          throw new HttpError(e.status === 403 ? 403 : 409, e.message ?? 'Could not create invite');
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/dkg/team/join') {
        const rawBody = (await readJsonBody(req, SMALL_JSON_BODY_BYTES)) as { inviteCode?: unknown };
        if (typeof rawBody.inviteCode !== 'string' || !rawBody.inviteCode.trim()) {
          throw new HttpError(400, 'inviteCode is required');
        }
        try {
          sendJson(res, 202, await dkg.joinTeam(rawBody.inviteCode));
        } catch (err) {
          throw new HttpError(409, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/dkg/team/requests') {
        try {
          sendJson(res, 200, { requests: await dkg.listJoinRequests() });
        } catch (err) {
          throw new HttpError(502, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/dkg/team/approve') {
        const rawBody = (await readJsonBody(req, SMALL_JSON_BODY_BYTES)) as { agentAddress?: unknown };
        if (typeof rawBody.agentAddress !== 'string') throw new HttpError(400, 'agentAddress is required');
        try {
          sendJson(res, 200, await dkg.approveJoinRequest(rawBody.agentAddress));
        } catch (err) {
          const e = err as { status?: number; message?: string };
          throw new HttpError(e.status === 400 ? 400 : 502, e.message ?? 'Approve failed');
        }
        return;
      }

      // -----------------------------------------------------------------------
      // #219 Managed DKG V10 node: on-demand install / start / stop + status
      // -----------------------------------------------------------------------
      /** The status is the body itself; it is also exposed under `status` for envelope clients. */
      const nodeStatusBody = (status: ManagedDkgNodeStatus) => ({ ...status, status });

      if (method === 'GET' && pathname === '/api/dkg/node/status') {
        sendJson(res, 200, nodeStatusBody(managedDkgNode.getStatus()));
        return;
      }

      if (method === 'POST' && pathname === '/api/dkg/node/install') {
        const input = DkgNodeInstallRequestSchema.parse(await readJsonBody(req, 8192));
        const installOpts: { tarballPath?: string; expectedSha256?: string } = {};
        if (input.tarballPath) installOpts.tarballPath = input.tarballPath;
        if (input.expectedSha256) installOpts.expectedSha256 = input.expectedSha256;
        try {
          await managedDkgNode.installAndStart(installOpts);
          const status = managedDkgNode.getStatus();
          // 202: a long install/start may still be in progress; the client polls /status.
          sendJson(
            res,
            status.state === 'error' ? 502 : status.state === 'running' ? 200 : 202,
            nodeStatusBody(status),
          );
        } catch (err) {
          // A checksum mismatch or failed install fails closed: never report success.
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 502, { error: message, ...nodeStatusBody(managedDkgNode.getStatus()) });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/dkg/node/start') {
        try {
          const startPromise = managedDkgNode.start();
          startPromise.catch(() => {});
          await Promise.race([
            startPromise,
            new Promise<void>((resolve) => setTimeout(resolve, 1500)),
          ]);
          const status = managedDkgNode.getStatus();
          sendJson(
            res,
            status.state === 'error' ? 502 : status.state === 'running' ? 200 : 202,
            nodeStatusBody(status),
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 502, { error: message, ...nodeStatusBody(managedDkgNode.getStatus()) });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/dkg/node/stop') {
        try {
          await managedDkgNode.stop();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 502, { error: message, ...nodeStatusBody(managedDkgNode.getStatus()) });
          return;
        }
        sendJson(res, 200, nodeStatusBody(managedDkgNode.getStatus()));
        return;
      }

      if (method === 'GET' && pathname === '/api/services/health') {
        sendJson(res, 200, { ok: true, health: healthSupervisor.getSnapshot() });
        return;
      }

      if (method === 'POST' && pathname === '/api/services/repair') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = ServicesRepairSchema.parse(rawBody);
        const target = input.target ?? 'all';
        await healthSupervisor.repair(target, { manual: true });
        sendJson(res, 200, {
          ok: true,
          target,
          health: healthSupervisor.getSnapshot(),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, { settings: getPublicSettings() });
        return;
      }

      if (method === 'PUT' && pathname === '/api/settings') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const { aiProviderApiKey, teamSwmPassphrase, ...patch } = UpdateSettingsSchema.parse(rawBody);
        if (aiProviderApiKey !== undefined) {
          const trimmed = aiProviderApiKey.trim();
          if (trimmed.length > 0) {
            store.setSetting('aiProviderApiKeyEnc', secretVault.encrypt(trimmed));
          } else {
            store.deleteSetting('aiProviderApiKeyEnc');
          }
        }
        if (teamSwmPassphrase !== undefined) {
          const trimmed = teamSwmPassphrase.trim();
          if (trimmed.length > 0) {
            store.setSetting('teamSwmPassphraseEnc', secretVault.encrypt(trimmed));
          } else {
            store.deleteSetting('teamSwmPassphraseEnc');
          }
        }
        store.updateRuntimeSettings(patch, config);
        if (patch.dkgApiUrl !== undefined) {
          dkg.resetNodeBinding();
        }
        sendJson(res, 200, { settings: getPublicSettings() });
        return;
      }

      // -----------------------------------------------------------------------
      // v0.2 Staging, Clipboard Ring, Selective History Clear, Sandbox & Tools
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/staging') {
        sendJson(res, 200, { attachments: store.listStagedAttachments() });
        return;
      }

      if (method === 'POST' && pathname === '/api/staging/upload') {
        const rawBody = await readJsonBody(req, 36 * 1024 * 1024);
        const input = StageUploadSchema.parse(rawBody);
        const staged = stageUploadedFile(dataDir, input);

        if (staged.extractedText) {
          const settings = store.getRuntimeSettings(config);
          const scan = await guard.scan({
            text: staged.extractedText,
            source: 'dropshelf_file',
            mode: settings.guardMode,
            trustLevel: 'external',
          });
          if (scan.findings.length > 0) {
            recordSecurityEvent('dropshelf_file', scan, {
              sourceId: staged.sha256,
              actorHandle: staged.name,
            });
          }
          if (scan.action === 'block') {
            if (store.countStagedBySha256(staged.sha256) === 0) {
              removeStagedFileSafely(dataDir, staged.storagePath);
            }
            const summary = scan.findings.map((f) => f.message).slice(0, 2).join('; ');
            sendJson(res, 403, {
              error: `Blackbox Guard blocked staged file '${staged.name}': ${summary}`,
              scan,
            });
            return;
          }
        }

        const attachment = store.addStagedAttachment(staged);
        broadcast({ type: 'staging_updated', attachments: store.listStagedAttachments() });
        sendJson(res, 201, { attachment });
        return;
      }

      const stagingMatch = pathname.match(/^\/api\/staging\/([^/]+)$/);
      if (method === 'DELETE' && stagingMatch) {
        const id = decodeURIComponent(stagingMatch[1]);
        const record = store.getStagedAttachmentRecord(id);
        if (!record) throw new HttpError(404, `Staged attachment ${id} not found`);
        store.deleteStagedAttachment(id);
        if (store.countStagedBySha256(record.attachment.sha256) === 0) {
          removeStagedFileSafely(dataDir, record.storagePath);
        }
        broadcast({ type: 'staging_updated', attachments: store.listStagedAttachments() });
        sendJson(res, 200, { deleted: true, id });
        return;
      }

      if (method === 'GET' && pathname === '/api/clipboard/history') {
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 20;
        sendJson(res, 200, {
          entries: store.listClipboardHistory(Number.isFinite(limit) ? limit : 20),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/clipboard/history') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = PushClipboardSchema.parse(rawBody);
        const result = store.pushClipboardEntry(input);
        if (result.skipped) {
          sendJson(res, 200, { skipped: true });
          return;
        }
        if (result.entry && !result.duplicate) {
          broadcast({ type: 'clipboard_updated', entry: result.entry });
        }
        sendJson(res, result.duplicate ? 200 : 201, {
          skipped: false,
          duplicate: Boolean(result.duplicate),
          entry: result.entry,
        });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/clipboard/history') {
        const deletedCount = store.clearClipboardHistory();
        sendJson(res, 200, { cleared: true, deletedCount });
        return;
      }

      const historyMatch = pathname.match(/^\/api\/history\/([^/]+)$/);
      if (method === 'DELETE' && historyMatch) {
        const target = decodeURIComponent(historyMatch[1]);
        const { deletedCount } = store.clearHistoryForTarget(target);
        broadcast({ type: 'history_cleared', target, deletedCount });
        sendJson(res, 200, { target, deletedCount });
        return;
      }

      if (method === 'GET' && pathname === '/api/sandbox/policy') {
        sendJson(res, 200, getSandboxPolicy(dataDir));
        return;
      }

      if (method === 'POST' && pathname === '/api/tools/open-captures') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = OpenCapturesSchema.parse(rawBody);
        const result = await openCapturesFolder(dataDir, { open: input.open });
        sendJson(res, 200, result);
        return;
      }

      // Captures (#57/#25): streamed uploads, chunked recordings, native registration.
      if (
        await handleCaptureRoute({
          req,
          res,
          method,
          pathname,
          url,
          captures,
          sendJson,
          stageByReference: (ref) => {
            const attachment = store.addStagedAttachment({ ...ref, exifStripped: false });
            broadcast({ type: 'staging_updated', attachments: store.listStagedAttachments() });
            return attachment;
          },
        })
      ) {
        return;
      }

      // -----------------------------------------------------------------------
      // v0.5 Blackbox Security Guard
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/security/status') {
        const settings = store.getRuntimeSettings(config);
        const mode = settings.guardMode;
        // Probe the live Umanitek runtime so the initial status reflects the installed
        // version, ruleset and health instead of a stale cached snapshot.
        await guard.checkHealthAsync(mode);
        const stats = store.getSecurityEventStats();
        sendJson(
          res,
          200,
          guard.getStatusSnapshot({
            mode,
            stats,
          }),
        );
        return;
      }

      if (method === 'GET' && pathname === '/api/security/events') {
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
        const events = store.listSecurityEvents(Number.isFinite(limit) ? limit : 50);
        sendJson(res, 200, { events });
        return;
      }

      if (method === 'POST' && pathname === '/api/security/scan') {
        const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
        const input = ManualSecurityScanSchema.parse(rawBody);
        const settings = store.getRuntimeSettings(config);
        const scan = await guard.scan({
          text: input.text,
          source: input.source,
          mode: input.mode ?? settings.guardMode,
          trustLevel: input.trustLevel,
        });
        if (scan.findings.length > 0 && input.recordEvent !== false) {
          recordSecurityEvent(input.source, scan, {
            actorHandle: store.getSelfIdentity().handle,
          });
        }
        sendJson(res, 200, {
          scan,
          sanitizedText: sanitizeUntrustedContext(input.text, scan),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/security/blackbox/install') {
        const settings = store.getRuntimeSettings(config);
        const mode = settings.guardMode;
        const result = await guard.installRuntime();
        await healthSupervisor.repair('blackbox');
        sendJson(res, result.ok ? 200 : 502, {
          ok: result.ok,
          status: guard.getStatusSnapshot({
            mode,
            stats: store.getSecurityEventStats(),
          }),
          health: healthSupervisor.getSnapshot(),
          ...(result.error ? { error: result.error } : {}),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/security/blackbox/sync') {
        const settings = store.getRuntimeSettings(config);
        const mode = settings.guardMode;
        const dkgSettings = settings as unknown as {
          dkgApiUrl?: string;
        };
        const dkgUrl = dkgSettings.dkgApiUrl?.trim() || resolveManagedNodeApiUrl();
        const dkgToken =
          (dkgUrl ? dkg.getNodeAuthForUrl(dkgUrl) : undefined) ??
          (config as unknown as { dkgAuthToken?: string }).dkgAuthToken;
        const result = await guard.syncRuleset({
          ...(dkgUrl ? { dkgUrl } : {}),
          ...(dkgToken ? { dkgToken } : {}),
        });
        sendJson(res, result.ok ? 200 : 502, {
          ok: result.ok,
          synced: result.synced,
          rulesetCount: result.rulesetCount,
          rulesetSyncedAt: result.rulesetSyncedAt,
          status: guard.getStatusSnapshot({
            mode,
            stats: store.getSecurityEventStats(),
          }),
          ...(result.error ? { error: result.error } : {}),
        });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/security/events') {
        const deletedCount = store.clearSecurityEvents();
        sendJson(res, 200, { cleared: true, deletedCount });
        return;
      }

      // -----------------------------------------------------------------------
      // v1.0 Axiom-style GitHub Release Updater
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/updates/status') {
        sendJson(res, 200, formatUpdateStatusResponse(updateChecker.getStatus()));
        return;
      }

      if (method === 'POST' && pathname === '/api/updates/check') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = UpdateCheckSchema.parse(rawBody);
        const status = await updateChecker.checkForUpdates(input.force ?? true);
        sendJson(res, 200, formatUpdateStatusResponse(status));
        return;
      }

      if (method === 'POST' && pathname === '/api/updates/dismiss') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = UpdateDismissSchema.parse(rawBody);
        const targetVersion = input.version ?? updateChecker.getStatus().latestVersion;
        if (!targetVersion) {
          throw new HttpError(400, 'Missing version to dismiss');
        }
        const status = updateChecker.dismissVersion(targetVersion);
        sendJson(res, 200, formatUpdateStatusResponse(status));
        return;
      }

      if (method === 'PATCH' && pathname === '/api/updates/settings') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = UpdateCheckerSettingsSchema.parse(rawBody);
        const enabled = input.enabled ?? input.checkForUpdates!;
        const status = updateChecker.setEnabled(enabled);
        sendJson(res, 200, formatUpdateStatusResponse(status));
        return;
      }

      // -----------------------------------------------------------------------
      // v1.0 DKG-Wiki Advanced Mode Bridge
      // -----------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/wiki/status') {
        const status = await wikiBridge.getStatus();
        sendJson(res, 200, status);
        return;
      }

      if (method === 'PATCH' && pathname === '/api/wiki/settings') {
        const rawBody = await readJsonBody(req, SMALL_JSON_BODY_BYTES);
        const input = UpdateWikiSettingsSchema.parse(rawBody);
        let status: Awaited<ReturnType<DkgWikiBridge['updateSettings']>>;
        try {
          status = await wikiBridge.updateSettings(input);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          const message = err instanceof Error ? err.message : String(err);
          if (/DKG-Wiki URL|must use http or https/i.test(message)) {
            throw new HttpError(400, message);
          }
          throw err;
        }
        sendJson(res, 200, status);
        return;
      }

      if (method === 'POST' && pathname === '/api/wiki/promote') {
        const rawBody = await readJsonBody(req, MEDIUM_JSON_BODY_BYTES);
        const input = WikiPromoteSchema.parse(rawBody);
        let item: WorkspaceItem;
        if (input.itemId) {
          const existing = store.getItemById(input.itemId);
          if (!existing) throw new HttpError(404, `Item ${input.itemId} not found`);
          item = existing;
        } else {
          const now = new Date().toISOString();
          const self = store.getSelfIdentity();
          item = WorkspaceItemSchema.parse({
            id: `wiki_adhoc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
            mode: input.mode ?? 'note',
            title: input.title!,
            body: input.body ?? '',
            status: 'active',
            senderId: self.actorId,
            senderHandle: self.handle,
            senderKind: self.kind,
            visibility: 'private',
            createdAt: now,
            updatedAt: now,
          });
        }
        const result = await wikiBridge.promoteItemToWiki(item, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          moduleId: input.moduleId,
          status: input.status,
        });
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof KeyAuthError) {
        sendJson(res, err.status, {
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
        });
        return;
      }
      if (err instanceof OtpError) {
        sendJson(res, err.status, {
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
        });
        return;
      }
      if (err instanceof HttpError) {
        if (err.status === 413) {
          // A keep-alive client may still be sending chunks after the size check rejects
          // the body. Drain them and close the connection instead of resetting its next
          // request on the same socket (#413).
          req.resume();
          res.setHeader('Connection', 'close');
        }
        sendJson(res, err.status, { error: err.message });
        return;
      }
      if (err instanceof Error && err.name === 'GroupError') {
        const e = err as Error & { status: number; code: string };
        sendJson(res, e.status, { error: e.message, code: e.code });
        return;
      }
      if (err instanceof AccountConflictError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return;
      }
      if (err instanceof PairingError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return;
      }
      if (err instanceof StagingValidationError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      if (err instanceof URIError) {
        sendJson(res, 400, { error: 'Malformed URL encoding' });
        return;
      }
      if (err instanceof z.ZodError) {
        sendJson(res, 400, { error: 'Validation error', issues: err.issues });
        return;
      }
      // Typed errors from other modules (for example "no AI provider configured" from
      // ai/assist.ts): an Error with a numeric `status` (4xx or 503) and a string `code` is
      // answered with that status and code, never as a generic 500.
      if (isTypedClientError(err)) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status =
        message.includes('not found') ? 404 : message.includes('Invalid') ? 400 : 500;
      if (status !== 500) {
        sendJson(res, status, { error: message });
        return;
      }
      // #26: unexpected errors can carry file paths, SQL or upstream URLs. Log them here and
      // give the caller only an id to quote.
      const errorId = crypto.randomUUID().slice(0, 8);
      console.error(`[dkg-mini/daemon] ${method} ${pathname} failed [${errorId}]:`, err);
      sendJson(res, 500, { error: 'Internal server error', errorId });
    }
  });

  server.on('upgrade', (req, socket) => {
    // Same Host/Origin policy as HTTP: browsers let any page open a WebSocket to
    // 127.0.0.1, so the Origin check is the only thing that stops cross-site hijacking (#5).
    try {
      checkRequestContext(req);
    } catch (err) {
      const status = err instanceof AccessDeniedError ? err.status : 400;
      socket.write(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Bad Request'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    // Non-browser clients send Authorization; browsers, which cannot set headers on a
    // WebSocket, use a one-time ticket from POST /api/ws/ticket. A long-lived token is never
    // accepted in the URL, where proxies, tunnels and browser history would keep it (#24).
    const wsPrincipal =
      deviceAuth.authenticateRequest(req) ?? deviceAuth.redeemWsTicket(url.searchParams.get('ticket'));
    if (!wsPrincipal) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wsHub.handleUpgrade(
      req,
      socket,
      wsPrincipal.kind === 'device' ? `device:${wsPrincipal.deviceId}` : 'install',
    );
  });

  const listen = async (): Promise<{ host: string; port: number }> => {
    // #6: never expose the API beyond loopback with only the auto-generated install token.
    // Binding elsewhere is an explicit operator decision and needs an explicit token.
    const bindHost = config.host.replace(/^\[|\]$/g, '');
    if (!isLoopbackHostname(bindHost)) {
      const weakness = bindTokenWeakness(config.deviceBearerToken);
      if (weakness) {
        throw new Error(
          `Refusing to listen on non-loopback DAEMON_HOST=${config.host} without an explicit ` +
            `DEVICE_BEARER_TOKEN with ${weakness} (for example \`openssl rand -base64 32\`). ` +
            'Keep DAEMON_HOST=127.0.0.1 and use Tailscale Serve or a tunnel, or set a strong DEVICE_BEARER_TOKEN.',
        );
      }
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    if (options.startSchedulers !== false) {
      scheduler.start();
      dkg.startPolling();
      dkg.checkStatus().catch((err: unknown) => {
        console.error(`[dkg-mini/daemon] initial DKG status check failed: ${String(err)}`);
      });
      // #219: boots the node only when the owner enabled it AND it is installed, unless
      // the desktop sidecar explicitly requests automatic first-run bootstrap via env.
      const autoBootstrapUnset =
        process.env.DKG_MINI_AUTO_BOOTSTRAP_DKG === '1' &&
        store.getSetting('managedDkgNodeEnabled') == null;
      const bootstrapPromise = autoBootstrapUnset
        ? managedDkgNode.installAndStart()
        : managedDkgNode.autoStartIfEnabled();
      void bootstrapPromise.catch((err: unknown) => {
        console.error(
          `[dkg-mini/daemon] managed DKG node auto-start failed: ${String(err)}`,
        );
      });
      healthSupervisor.start();
    }

    const addr = server.address();
    const actual =
      addr && typeof addr === 'object'
        ? { host: addr.address, port: addr.port }
        : { host: config.host, port: config.port };
    selfOrigins.splice(
      0,
      selfOrigins.length,
      `http://127.0.0.1:${actual.port}`,
      `http://localhost:${actual.port}`,
      `http://[::1]:${actual.port}`,
    );
    return actual;
  };

  const close = async (): Promise<void> => {
    scheduler.stop();
    groupDiscussion.stopAll();
    healthSupervisor.stop();
    dkg.stopPolling();
    // #219: stop a supervised node process on shutdown without clearing the enabled setting.
    try {
      await managedDkgNode.close();
    } catch (err) {
      console.error(`[dkg-mini/daemon] managed DKG node shutdown failed: ${String(err)}`);
    }
    wsHub.closeAll();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
    // Stop the persistent Umanitek Blackbox shim worker (if one was started) so the
    // daemon never leaves an orphan Python child behind.
    try {
      const maybeDispose = (guard as { dispose?: () => void | Promise<void> }).dispose;
      if (typeof maybeDispose === 'function') {
        await maybeDispose.call(guard);
      }
    } catch (err) {
      console.error(`[dkg-mini/daemon] blackbox guard shutdown failed: ${String(err)}`);
    }
    store.close();
  };

  return {
    config,
    store,
    wsHub,
    guard,
    antiSpam,
    dkg,
    v10Messaging,
    sessionHandoff,
    managedDkgNode,
    healthSupervisor,
    runner: runnerRef,
    scheduler,
    keyAuthService,
    otpService,
    mcpServer,
    updateChecker,
    wikiBridge,
    authToken: installToken,
    deviceAuth,
    server,
    listen,
    close,
  };
}
