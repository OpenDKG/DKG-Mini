// SPDX-License-Identifier: GPL-3.0-or-later
import type {
  ActorIdentity,
  AddContactRequest,
  AiAssistRequest,
  AiAssistResponse,
  AuthSessionState,
  BlackboxStatus,
  ChatGroup,
  ClipboardEntry,
  CreateGroupJoinRequest,
  CreateGroupReportRequest,
  CreateGroupRequest,
  CreateItemRequest,
  CreateTeamRequest,
  DaemonWsEvent,
  DkgStatus,
  DkgWikiStatus,
  GroupDiscussRequest,
  GroupHandoffRequest,
  GroupJoinRequest,
  GroupMessage,
  GroupReport,
  GroupReportStatus,
  GuardMode,
  GuardScanResult,
  GuardSource,
  HandoffRun,
  InboxAckRequest,
  OffboardContactRequest,
  OtpRequestResponse,
  ParseIntentRequest,
  ParseIntentResult,
  RegisterAgentRequest,
  ReorderItemsRequest,
  ResolveGroupReportRequest,
  ReviewGroupJoinRequest,
  SandboxPolicy,
  SecurityEvent,
  SendGroupMessageRequest,
  ServicesHealthSnapshot,
  StagedAttachment,
  TeamGroup,
  UpdateContactRequest,
  UpdateGroupMemberRequest,
  UpdateGroupRequest,
  UpdateItemRequest,
  UpdateStatus,
  UpdateTeamRequest,
  WorkspaceItem,
  WorkspaceMode,
} from '@dkg-mini/shared';
import { isTauriRuntime } from './tauri';

const DAEMON_URL_KEY = 'dkg-mini-daemon-url';
const BEARER_TOKEN_KEY = 'dkg-mini-bearer-token';

export type ManagedDkgNodeState =
  | 'not_installed'
  | 'installing'
  | 'starting'
  | 'running'
  | 'stopped'
  | 'error';

export interface ManagedDkgNodeStatus {
  state: ManagedDkgNodeState;
  phase?: string | null;
  percent?: number | null;
  pid?: number | null;
  lastError?: string | null;
  version?: string | null;
  available?: boolean;
  enabled: boolean;
  installed: boolean;
  nodeDir: string;
  nodeHomeDir: string;
  updatedAt: string;
}

export interface DaemonSettings {
  aiProvider?: string;
  opencodeUrl?: string;
  ollamaHost?: string;
  ollamaModel?: string;
  aiProviderApiKey?: string;
  hasAiApiKey?: boolean;
  teamSwmPassphrase?: string;
  hasCustomSwmPassphrase?: boolean;
  dkgApiUrl?: string;
  dkgContextGraphId?: string;
  autoAcceptTrustedHandoffs?: boolean;
  guardMode?: GuardMode;
  [key: string]: unknown;
}

export interface HandoffRunWithLogs {
  run: HandoffRun;
  logs?: Array<{
    id?: number;
    level: 'info' | 'warn' | 'error';
    line: string;
    timestamp: string;
  }>;
}

export interface McpInfoResponse {
  protocolVersions: string[];
  serverInfo: {
    name: string;
    version: string;
  };
  transport?: string;
  httpUrl?: string;
  httpEndpoint?: string;
  stdioCommand: string;
  tools: Array<{ name: string; description: string }>;
  resources: Array<{ uri: string; name: string; description?: string; mimeType: string }>;
}

export interface DetectedHarness {
  id: string;
  name: string;
  detected: boolean;
  running: boolean;
  connected?: boolean;
  canAutoConnect?: boolean;
  tosPolicy?: 'official-mcp-auto' | 'manual-snippet' | 'local-api-only';
  tosNote?: string;
  detectionSource?: string[];
  configPath?: string;
  configPathHint?: string;
  mcpSupported?: boolean;
  supportsHttpMcp?: boolean;
  supportsStdioMcp?: boolean;
  mcpTransport?: 'http' | 'stdio' | 'none';
  mcpSnippet: string;
  notes?: string;
  instructions?: string;
}

export interface DetectedApiKeyProvider {
  id: string;
  name: string;
  envVar?: string;
  envKey?: string;
  configured?: boolean;
  requiresApiKey?: boolean;
  docsUrl?: string;
  setupHint?: string;
}

export interface HarnessesReportResponse {
  checkedAt: string;
  mcpHttpUrl: string;
  mcpStdioCommand: string;
  harnesses: DetectedHarness[];
  apiKeyProviders: DetectedApiKeyProvider[];
}

export type UpdateStatusResponse = UpdateStatus & {
  notes?: string[];
  summary?: string;
  isDismissed?: boolean;
  checking?: boolean;
  enabled?: boolean;
  error?: string;
};

export interface WikiPromoteResponse {
  ok: boolean;
  wikiUrl: string;
  needsToken?: boolean;
  workspaceId?: string;
  projectId?: string;
  node?: Record<string, unknown>;
  error?: string;
}

export interface AuthSessionResult {
  session: AuthSessionState;
  self: ActorIdentity;
  inviteCard?: string;
}

export interface VerifyOtpResult extends AuthSessionResult {
  verified: true;
  isNewAccount?: boolean;
  inviteCard: string;
}

export interface RegisterKeyAccountResult extends AuthSessionResult {
  registered: boolean;
  inviteCard: string;
  recoveryPhrase: string;
  publicKey: string;
  /** #219: 1-based positions the user must re-enter to confirm the backup. */
  backupChallenge?: { indices: number[] };
}

export interface KeyLoginResult extends AuthSessionResult {
  verified: true;
  inviteCard: string;
  publicKey: string;
}

/** #19 / #219: the one-time recovery backup state of the active account (never the phrase). */
export interface RecoveryPhraseStatus {
  actorId: string | null;
  shownOnlyAtCreation: true;
  legacyCopyOnDevice: boolean;
  backupPending: boolean;
  challenge: { indices: number[] } | null;
  message: string;
}

export interface HandleCheckResult {
  valid: boolean;
  available: boolean;
  normalizedHandle: string;
  reason?: string;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function getDefaultDaemonUrl(): string {
  if (typeof window === 'undefined') return 'http://127.0.0.1:43110';
  const saved = window.localStorage.getItem(DAEMON_URL_KEY);
  if (saved !== null) return saved;
  if (isTauriAppOrigin()) {
    return 'http://127.0.0.1:43110';
  }
  return '';
}

export function getConfiguredDaemonUrl(): string {
  if (typeof window === 'undefined') return 'http://127.0.0.1:43110';
  return window.localStorage.getItem(DAEMON_URL_KEY) ?? getDefaultDaemonUrl();
}

export function setConfiguredDaemonConfig(url: string, token: string): void {
  if (typeof window === 'undefined') return;
  const trimmedUrl = url.trim().replace(/\/+$/, '');
  const trimmedToken = token.trim();

  if (isTauriAppOrigin()) {
    shellConnection = null;
  }

  if (isTauriAppOrigin() && !trimmedToken && (!trimmedUrl || isLoopbackDaemonUrl(trimmedUrl))) {
    // Never persist a tokenless loopback URL in the desktop app: the shell owns that connection.
    window.localStorage.removeItem(DAEMON_URL_KEY);
    window.localStorage.removeItem(BEARER_TOKEN_KEY);
    return;
  }

  if (trimmedUrl) {
    window.localStorage.setItem(DAEMON_URL_KEY, trimmedUrl);
  } else {
    window.localStorage.removeItem(DAEMON_URL_KEY);
  }

  if (trimmedToken) {
    window.localStorage.setItem(BEARER_TOKEN_KEY, trimmedToken);
  } else {
    window.localStorage.removeItem(BEARER_TOKEN_KEY);
  }
}

export function getConfiguredBearerToken(): string {
  if (typeof window === 'undefined') return '';
  return window.localStorage.getItem(BEARER_TOKEN_KEY) ?? '';
}

// -----------------------------------------------------------------------------
// Daemon connection and credentials (#6)
//
// * Desktop app (Tauri webview, no custom URL): the shell starts the daemon and hands its URL
//   and per-install token to the webview through the `daemon_connection` command. The token
//   is kept in memory only.
// * Browser dev (`pnpm dev`): relative URLs through the Vite proxy, which adds the token.
// * PWA / remote daemon: the URL and a device token saved in Settings. Entering a pairing code
//   (from `dkg-mini-pair` on the daemon host) in the token field exchanges it for a device
//   token on first use.
// -----------------------------------------------------------------------------

interface DaemonConnection {
  /** Absolute base URL, or '' for same-origin/relative requests. */
  base: string;
  token: string;
}

const PAIRING_CODE_RE = /^[A-HJ-NP-Z2-9]{5}-?[A-HJ-NP-Z2-9]{5}$/i;
let shellConnection: Promise<{ url: string; token: string } | null> | null = null;
let shellConnectionListening = false;
let pairingExchange: Promise<string> | null = null;

function isTauriAppOrigin(): boolean {
  if (!isTauriRuntime()) return false;
  const { protocol, hostname } = window.location;
  if (protocol === 'tauri:' || hostname === 'tauri.localhost') return true;
  // `pnpm dev:tauri` serves the webview from Vite's loopback devUrl (http://localhost:5173).
  return protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1');
}

/**
 * True when `raw` is a plain HTTP URL pointing at this machine (the desktop daemon).
 * HTTPS loopback URLs are treated as remote/custom and left alone.
 */
export function isLoopbackDaemonUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:') return false;
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === '127.0.0.1' ||
      hostname === 'localhost' ||
      hostname === '::1' ||
      hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

/**
 * In the desktop app the shell owns the daemon connection. Use it when no URL is saved, or when
 * the saved URL is the default loopback daemon but no token has been configured yet.
 */
export function shouldUseShellConnection(
  savedUrl: string | null,
  configuredToken: string,
): boolean {
  if (!isTauriAppOrigin()) return false;
  if (savedUrl === null || savedUrl.trim() === '') return true;
  return !configuredToken.trim() && isLoopbackDaemonUrl(savedUrl);
}

function loadShellConnection(): Promise<{ url: string; token: string } | null> {
  if (!shellConnection) {
    shellConnection = (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const c = await invoke<{ url: string; token: string }>('daemon_connection');
        if (c && typeof c.url === 'string' && typeof c.token === 'string') {
          return { url: c.url.replace(/\/+$/, ''), token: c.token };
        }
      } catch {
        // Older shell without the command, or daemon_unavailable: retry on the next call.
      }
      shellConnection = null;
      return null;
    })();
    if (!shellConnectionListening) {
      shellConnectionListening = true;
      void import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen<{ url: string; token: string }>('daemon://connection', (event) => {
            const c = event.payload;
            if (c && typeof c.url === 'string' && typeof c.token === 'string') {
              shellConnection = Promise.resolve({ url: c.url.replace(/\/+$/, ''), token: c.token });
            }
          }),
        )
        .catch(() => {
          shellConnectionListening = false;
        });
    }
  }
  return shellConnection;
}

function deviceName(): string {
  if (typeof navigator === 'undefined') return 'Browser';
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS/i.test(ua)
          ? 'macOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'Browser';
  return `PWA on ${os}`;
}

/** Exchange a pairing code saved in Settings for a device token, once. */
async function exchangePairingCode(base: string, code: string): Promise<string> {
  if (!pairingExchange) {
    pairingExchange = (async () => {
      try {
        const res = await fetch(`${base}/api/pairing/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, deviceName: deviceName() }),
        });
        if (!res.ok) {
          throw new ApiError(res.status, 'Pairing code is invalid or expired', 'PAIRING_CODE_INVALID');
        }
        const body = (await res.json()) as { token: string };
        window.localStorage.setItem(BEARER_TOKEN_KEY, body.token);
        return body.token;
      } finally {
        pairingExchange = null;
      }
    })();
  }
  return pairingExchange;
}

async function resolveDaemonConnection(): Promise<DaemonConnection> {
  if (typeof window === 'undefined') return { base: 'http://127.0.0.1:43110', token: '' };
  const saved = window.localStorage.getItem(DAEMON_URL_KEY);
  const configuredToken = getConfiguredBearerToken();
  if (shouldUseShellConnection(saved, configuredToken)) {
    const c = await loadShellConnection();
    if (c && saved !== null) {
      // Self-heal a stale URL left by an older build: the shell owns the connection now.
      window.localStorage.removeItem(DAEMON_URL_KEY);
    }
    return c ? { base: c.url, token: c.token } : { base: 'http://127.0.0.1:43110', token: '' };
  }
  const base = saved ?? getDefaultDaemonUrl();
  let token = configuredToken;
  if (token && PAIRING_CODE_RE.test(token)) {
    token = await exchangePairingCode(base, token);
  }
  return { base, token };
}

async function buildUrl(path: string): Promise<{ url: string; token: string }> {
  const c = await resolveDaemonConnection();
  return { url: c.base ? `${c.base}${path}` : path, token: c.token };
}

export async function buildWsUrl(): Promise<string> {
  const c = await resolveDaemonConnection();
  // A one-time, 30-second ticket instead of the long-lived token in the URL (#24).
  const { ticket } = await apiFetch<{ ticket: string }>('/api/ws/ticket', { method: 'POST', body: '{}' });
  const query = `?ticket=${encodeURIComponent(ticket)}`;

  if (c.base) {
    const wsBase = c.base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    return `${wsBase}/ws${query}`;
  }

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws${query}`;
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const doFetch = async (): Promise<Response> => {
    const { url, token } = await buildUrl(path);
    const headers = new Headers(init?.headers);
    if (!headers.has('Content-Type') && init?.body) {
      headers.set('Content-Type', 'application/json');
    }
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    return fetch(url, { ...init, headers });
  };

  let res = await doFetch();

  if (
    typeof window !== 'undefined' &&
    res.status === 401 &&
    shouldUseShellConnection(
      window.localStorage.getItem(DAEMON_URL_KEY),
      getConfiguredBearerToken(),
    )
  ) {
    // The shell may have restarted the daemon with a fresh token; re-ask and retry once.
    shellConnection = null;
    res = await doFetch();
  }

  if (res.status === 401 && isTauriAppOrigin()) {
    // The shell may have restarted the daemon on another port; ask again next time.
    shellConnection = null;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message = `HTTP ${res.status}`;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(text) as {
        error?: string;
        message?: string;
        code?: string;
        issues?: Array<{ message?: string }>;
      };
      message = parsed.error || parsed.message || message;
      // Validation errors: show the first concrete reason (e.g. passphrase too short, #14).
      const firstIssue = parsed.issues?.find((i) => typeof i?.message === 'string')?.message;
      if (firstIssue) message = `${message}: ${firstIssue}`;
      code = parsed.code;
    } catch {
      if (text) message = text;
    }
    throw new ApiError(res.status, message, code);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

export const daemonApi = {
  getHealth: () => apiFetch<{ ok: boolean; version?: string; uptimeMs?: number }>('/api/health'),

  getItems: (params?: { mode?: WorkspaceMode; q?: string }) => {
    const qs = new URLSearchParams();
    if (params?.mode) qs.set('mode', params.mode);
    if (params?.q) qs.set('q', params.q);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ items: WorkspaceItem[] }>(`/api/items${suffix}`).then((r) =>
      Array.isArray(r) ? (r as unknown as WorkspaceItem[]) : r.items ?? [],
    );
  },

  createItem: (payload: CreateItemRequest) =>
    apiFetch<{ item: WorkspaceItem } | WorkspaceItem>('/api/items', {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then((r) => ('item' in r ? r.item : r)),

  updateItem: (id: string, payload: UpdateItemRequest) =>
    apiFetch<{ item: WorkspaceItem } | WorkspaceItem>(`/api/items/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }).then((r) => ('item' in r ? r.item : r)),

  deleteItem: (id: string) =>
    apiFetch<{ deleted?: boolean }>(`/api/items/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  anchorItemVm: (id: string) =>
    apiFetch<{ item?: WorkspaceItem; anchor?: { state: 'pending' | 'confirmed' | 'failed'; jobId?: string; kaUal?: string; error?: string } }>(
      `/api/items/${encodeURIComponent(id)}/anchor-vm`,
      { method: 'POST' },
    ),

  parseIntent: (payload: ParseIntentRequest) =>
    apiFetch<{ parsed: ParseIntentResult; item?: WorkspaceItem }>('/api/parse', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  aiAssist: (payload: AiAssistRequest): Promise<AiAssistResponse> =>
    apiFetch<{ result: AiAssistResponse } | AiAssistResponse>('/api/ai/assist', {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then((r) => ('result' in r ? r.result : r)),

  getSelfIdentity: () =>
    apiFetch<{ self: ActorIdentity; agents?: ActorIdentity[] }>('/api/identity/self'),

  updateSelfIdentity: (payload: {
    handle: string;
    displayName: string;
    email?: string;
    dkgPeerId?: string;
  }) =>
    apiFetch<{ self: ActorIdentity }>('/api/identity/self', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  requestIdentityOtp: (payload: {
    email: string;
    desiredHandle?: string;
    displayName?: string;
  }) =>
    apiFetch<OtpRequestResponse>('/api/auth/otp/request', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  verifyIdentityOtp: (payload: {
    challengeId: string;
    email?: string;
    code: string;
    desiredHandle?: string;
    displayName?: string;
  }) =>
    apiFetch<VerifyOtpResult>('/api/auth/otp/verify', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  registerAgent: (payload: RegisterAgentRequest) =>
    apiFetch<{ agent: ActorIdentity }>('/api/identity/agents', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteAgent: (actorId: string) =>
    apiFetch<void>(`/api/identity/agents/${encodeURIComponent(actorId)}`, {
      method: 'DELETE',
    }),

  getContacts: () =>
    apiFetch<{ contacts: ActorIdentity[] }>('/api/contacts').then((r) =>
      Array.isArray(r) ? (r as unknown as ActorIdentity[]) : r.contacts ?? [],
    ),

  addContact: (payload: AddContactRequest) =>
    apiFetch<{ contact: ActorIdentity }>('/api/contacts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  importInviteCard: (uri: string, trustLevel: 'trusted' | 'known' | 'external' = 'known') =>
    apiFetch<{ contact: ActorIdentity }>('/api/contacts/import-card', {
      method: 'POST',
      body: JSON.stringify({ uri, trustLevel }),
    }),

  importContactCard: (
    uri: string,
    options: {
      trustLevel?: 'trusted' | 'known' | 'external';
      autoAcceptHandoffs?: boolean;
      handle?: string;
      displayName?: string;
    } = {},
  ) =>
    apiFetch<{ contact: ActorIdentity }>('/api/contacts/import-card', {
      method: 'POST',
      body: JSON.stringify({
        uri,
        trustLevel: options.trustLevel ?? 'known',
        ...(options.autoAcceptHandoffs !== undefined
          ? { autoAcceptHandoffs: options.autoAcceptHandoffs }
          : {}),
        ...(options.handle ? { handle: options.handle } : {}),
        ...(options.displayName ? { displayName: options.displayName } : {}),
      }),
    }),

  deleteContact: (actorId: string) =>
    apiFetch<void>(`/api/contacts/${encodeURIComponent(actorId)}`, {
      method: 'DELETE',
    }),

  updateContact: (actorId: string, payload: UpdateContactRequest) =>
    apiFetch<{ contact: ActorIdentity }>(`/api/contacts/${encodeURIComponent(actorId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  offboardContact: (actorId: string, payload: OffboardContactRequest = { block: true }) =>
    apiFetch<{
      actorId: string;
      removedFromTeams: string[];
      blocked: boolean;
      deleted: boolean;
    }>(`/api/contacts/${encodeURIComponent(actorId)}/offboard`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getTeams: () =>
    apiFetch<{ teams: TeamGroup[] }>('/api/teams').then((r) => r.teams ?? []),

  createTeam: (payload: CreateTeamRequest) =>
    apiFetch<{ team: TeamGroup }>('/api/teams', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateTeam: (teamId: string, payload: UpdateTeamRequest) =>
    apiFetch<{ team: TeamGroup }>(`/api/teams/${encodeURIComponent(teamId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  addTeamMember: (teamId: string, actorId: string) =>
    apiFetch<{ team: TeamGroup }>(`/api/teams/${encodeURIComponent(teamId)}/members`, {
      method: 'POST',
      body: JSON.stringify({ actorId }),
    }),

  removeTeamMember: (teamId: string, actorId: string) =>
    apiFetch<{ team: TeamGroup }>(
      `/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(actorId)}`,
      {
        method: 'DELETE',
      },
    ),

  deleteTeam: (teamId: string) =>
    apiFetch<{ deleted?: boolean; id?: string }>(`/api/teams/${encodeURIComponent(teamId)}`, {
      method: 'DELETE',
    }),

  reorderItems: (mode: WorkspaceMode, orderedIds: string[]) => {
    const payload: ReorderItemsRequest = { mode, orderedIds };
    return apiFetch<{ items: WorkspaceItem[] }>('/api/items/reorder', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getInbox: (handleOrId: string, params?: { status?: string; mode?: WorkspaceMode }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.mode) qs.set('mode', params.mode);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ items: WorkspaceItem[] }>(
      `/api/inbox/${encodeURIComponent(handleOrId)}${suffix}`,
    ).then((r) => (Array.isArray(r) ? (r as unknown as WorkspaceItem[]) : r.items ?? []));
  },

  ackInboxItem: (itemId: string, payload: InboxAckRequest) =>
    apiFetch<{ item?: WorkspaceItem }>(
      `/api/inbox/${encodeURIComponent(itemId)}/ack`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  getHandoffs: () =>
    apiFetch<{
      runs: HandoffRun[];
      logsByRun?: Record<
        string,
        Array<{
          runId?: string;
          itemId?: string;
          level: 'info' | 'warn' | 'error';
          line: string;
          timestamp: string;
        }>
      >;
    }>('/api/handoffs').then((r) => ({
      runs: r.runs ?? [],
      logsByRun: r.logsByRun ?? {},
    })),

  runHandoff: (itemId: string) =>
    apiFetch<{ run: HandoffRun }>(`/api/handoffs/${encodeURIComponent(itemId)}/run`, {
      method: 'POST',
    }),

  approveHandoff: (runId: string) =>
    apiFetch<{ run: HandoffRun }>(`/api/handoffs/${encodeURIComponent(runId)}/approve`, {
      method: 'POST',
    }),

  rejectHandoff: (runId: string) =>
    apiFetch<{ run: HandoffRun }>(`/api/handoffs/${encodeURIComponent(runId)}/reject`, {
      method: 'POST',
    }),

  getDkgStatus: () => apiFetch<DkgStatus>('/api/dkg/status'),

  syncDkg: () => apiFetch<{ synced?: number; status?: DkgStatus }>('/api/dkg/sync', { method: 'POST' }),

  clearDkgDeadLetters: () =>
    apiFetch<{ ok: boolean; deletedCount: number; status: DkgStatus }>('/api/dkg/queue/clear-dead', {
      method: 'POST',
      body: '{}',
    }),

  getManagedDkgNodeStatus: () =>
    apiFetch<ManagedDkgNodeStatus>('/api/dkg/node/status'),

  installManagedDkgNode: () =>
    apiFetch<ManagedDkgNodeStatus>('/api/dkg/node/install', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  startManagedDkgNode: () =>
    apiFetch<ManagedDkgNodeStatus>('/api/dkg/node/start', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  stopManagedDkgNode: () =>
    apiFetch<ManagedDkgNodeStatus>('/api/dkg/node/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getSettings: (): Promise<DaemonSettings> =>
    apiFetch<{ settings?: DaemonSettings } & DaemonSettings>('/api/settings').then(
      (r) => r.settings ?? r,
    ),

  updateSettings: (settings: DaemonSettings): Promise<DaemonSettings> =>
    apiFetch<{ settings?: DaemonSettings } & DaemonSettings>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }).then((r) => r.settings ?? r),

  // v0.2 Staging, Clipboard, History, Sandbox Policy & Captures
  getStaging: (): Promise<StagedAttachment[]> =>
    apiFetch<{ attachments: StagedAttachment[] } | StagedAttachment[]>('/api/staging').then((r) =>
      Array.isArray(r) ? r : r.attachments ?? [],
    ),

  uploadStaging: (payload: {
    name: string;
    mimeType: string;
    base64Data: string;
    exifStripped?: boolean;
  }): Promise<StagedAttachment> =>
    apiFetch<{ attachment: StagedAttachment } | StagedAttachment>('/api/staging/upload', {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then((r) => ('attachment' in r ? r.attachment : r)),

  deleteStaging: (id: string) =>
    apiFetch<{ deleted?: boolean }>(`/api/staging/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  getClipboardHistory: (): Promise<ClipboardEntry[]> =>
    apiFetch<{ entries: ClipboardEntry[] } | ClipboardEntry[]>('/api/clipboard/history').then((r) =>
      Array.isArray(r) ? r : r.entries ?? [],
    ),

  pushClipboardHistory: (payload: { text: string; source?: string }) =>
    apiFetch<{ skipped?: boolean; entry?: ClipboardEntry }>('/api/clipboard/history', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  clearClipboardHistory: () =>
    apiFetch<{ cleared?: boolean }>('/api/clipboard/history', {
      method: 'DELETE',
    }),

  clearHistory: (target: string) =>
    apiFetch<{ target?: string; deletedCount: number }>(
      `/api/history/${encodeURIComponent(target)}`,
      { method: 'DELETE' },
    ),

  getSandboxPolicy: () => apiFetch<SandboxPolicy>('/api/sandbox/policy'),

  openCaptures: (open = true) =>
    apiFetch<{ path: string; opened: boolean }>('/api/tools/open-captures', {
      method: 'POST',
      body: JSON.stringify({ open }),
    }),

  // v0.5 Umanitek Blackbox Guard
  getSecurityStatus: (): Promise<BlackboxStatus> =>
    apiFetch<{ status: BlackboxStatus } | BlackboxStatus>('/api/security/status').then((r) =>
      'status' in r ? r.status : r,
    ),

  getSecurityEvents: (limit = 30): Promise<SecurityEvent[]> =>
    apiFetch<{ events: SecurityEvent[] } | SecurityEvent[]>(
      `/api/security/events?limit=${encodeURIComponent(String(limit))}`,
    ).then((r) => (Array.isArray(r) ? r : r.events ?? [])),

  scanWithBlackbox: (payload: {
    text: string;
    source?: GuardSource;
    trustLevel?: string;
  }): Promise<GuardScanResult> =>
    apiFetch<{ scan: GuardScanResult } | { result: GuardScanResult } | GuardScanResult>(
      '/api/security/scan',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ).then((r) => ('scan' in r ? r.scan : 'result' in r ? r.result : r)),

  clearSecurityEvents: () =>
    apiFetch<{ cleared?: boolean; deletedCount?: number }>('/api/security/events', {
      method: 'DELETE',
    }),

  // v1.2 Seamless Blackbox & DKG Auto-Repair Supervisor
  getServicesHealth: (): Promise<ServicesHealthSnapshot> =>
    apiFetch<{ ok: boolean; health: ServicesHealthSnapshot }>(
      '/api/services/health',
    ).then((r) => r.health),

  repairServices: (
    target: 'all' | 'blackbox' | 'dkg' = 'all',
  ): Promise<{ ok: boolean; target: string; health: ServicesHealthSnapshot }> =>
    apiFetch<{ ok: boolean; target: string; health: ServicesHealthSnapshot }>(
      '/api/services/repair',
      {
        method: 'POST',
        body: JSON.stringify({ target }),
      },
    ),

  // v1.0 MCP, AI Harnesses, Persistent Auth Sessions, Updates & DKG-Wiki Bridge
  getMcpInfo: () => apiFetch<McpInfoResponse>('/api/mcp/info'),

  getHarnesses: () => apiFetch<HarnessesReportResponse>('/api/harnesses'),

  connectHarness: (id: string) =>
    apiFetch<{ ok: boolean; harnessId: string; connected: boolean; configPath: string; message: string }>(
      `/api/harnesses/${encodeURIComponent(id)}/connect`,
      { method: 'POST', body: '{}' },
    ),

  disconnectHarness: (id: string) =>
    apiFetch<{ ok: boolean; harnessId: string; connected: boolean; configPath: string; message: string }>(
      `/api/harnesses/${encodeURIComponent(id)}/disconnect`,
      { method: 'POST', body: '{}' },
    ),

  getAuthSession: () => apiFetch<AuthSessionState>('/api/auth/session'),

  checkHandleAvailability: (handle: string) =>
    apiFetch<HandleCheckResult>(
      `/api/auth/check-handle?handle=${encodeURIComponent(handle)}`,
    ),

  registerAccount: (payload: { handle: string; displayName: string; email?: string }) =>
    apiFetch<AuthSessionResult>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  registerKeyAccount: (payload: { handle: string; displayName?: string; email?: string }) =>
    apiFetch<RegisterKeyAccountResult>('/api/auth/key/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  loginWithRecoveryPhrase: (payload: { recoveryPhrase: string }) =>
    apiFetch<KeyLoginResult>('/api/auth/key/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getRecoveryStatus: () => apiFetch<RecoveryPhraseStatus>('/api/auth/key/recovery-status'),

  /** Scrub migration (#219), desktop app only: read an older build's stored phrase once to back it up. */
  revealLegacyRecoveryPhrase: () =>
    apiFetch<{ actorId: string; recoveryPhrase: string; challenge: { indices: number[] } }>(
      '/api/auth/key/legacy-backup/reveal',
      { method: 'POST', body: '{}' },
    ),

  /** Confirm the backup with the challenge words or the full phrase; erases a legacy stored copy. */
  confirmRecoveryBackup: (payload: { words: Record<string, string> } | { recoveryPhrase: string }) =>
    apiFetch<{ confirmed: true; legacyCopyErased: boolean }>('/api/auth/key/backup/confirm', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Device pairing (#6). start/list/revoke need the desktop app's install token.
  startDevicePairing: () =>
    apiFetch<{ code: string; expiresAt: string }>('/api/pairing/start', { method: 'POST', body: '{}' }),
  cancelDevicePairing: () => apiFetch<{ cancelled: boolean }>('/api/pairing/start', { method: 'DELETE' }),
  listPairedDevices: () =>
    apiFetch<{
      devices: Array<{ id: string; name: string; origin: string | null; host: string | null; createdAt: string }>;
    }>('/api/pairing/devices').then((r) => r.devices),
  revokePairedDevice: (id: string) =>
    apiFetch<{ revoked: boolean; id: string }>(`/api/pairing/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  requestAuthOtp: (payload: {
    email: string;
    desiredHandle?: string;
    displayName?: string;
  }) =>
    apiFetch<OtpRequestResponse>('/api/auth/otp/request', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  verifyAuthOtp: (payload: {
    challengeId: string;
    email?: string;
    code: string;
    desiredHandle?: string;
    displayName?: string;
  }) =>
    apiFetch<VerifyOtpResult>('/api/auth/otp/verify', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  requestLoginOtp: (payload: {
    email: string;
    preferredHandle?: string;
    desiredHandle?: string;
    displayName?: string;
  }) => {
    const desiredHandle = payload.desiredHandle ?? payload.preferredHandle;
    return apiFetch<OtpRequestResponse>('/api/auth/otp/request', {
      method: 'POST',
      body: JSON.stringify({
        email: payload.email,
        ...(desiredHandle ? { desiredHandle } : {}),
        ...(payload.displayName ? { displayName: payload.displayName } : {}),
      }),
    });
  },

  verifyLoginOtp: (payload: {
    challengeId?: string;
    email?: string;
    code: string;
    preferredHandle?: string;
    desiredHandle?: string;
    displayName?: string;
  }) => {
    const desiredHandle = payload.desiredHandle ?? payload.preferredHandle;
    return apiFetch<VerifyOtpResult>('/api/auth/otp/verify', {
      method: 'POST',
      body: JSON.stringify({
        challengeId: payload.challengeId ?? '',
        ...(payload.email ? { email: payload.email } : {}),
        code: payload.code,
        ...(desiredHandle ? { desiredHandle } : {}),
        ...(payload.displayName ? { displayName: payload.displayName } : {}),
      }),
    });
  },

  switchUserAccount: (userIdOrHandle: string) =>
    apiFetch<AuthSessionResult>('/api/auth/switch', {
      method: 'POST',
      body: JSON.stringify({ userIdOrHandle }),
    }),

  logoutAccount: () =>
    apiFetch<{ session: AuthSessionState }>('/api/auth/logout', {
      method: 'POST',
    }),

  getUpdateStatus: () => apiFetch<UpdateStatusResponse>('/api/updates/status'),

  checkForUpdates: (force = true) =>
    apiFetch<UpdateStatusResponse>('/api/updates/check', {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),

  dismissUpdateVersion: (version: string) =>
    apiFetch<UpdateStatusResponse>('/api/updates/dismiss', {
      method: 'POST',
      body: JSON.stringify({ version }),
    }),

  setUpdateCheckEnabled: (enabled: boolean) =>
    apiFetch<UpdateStatusResponse>('/api/updates/settings', {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),

  getWikiStatus: () => apiFetch<DkgWikiStatus>('/api/wiki/status'),

  updateWikiSettings: (payload: { url?: string; token?: string; clearToken?: boolean }) =>
    apiFetch<DkgWikiStatus>('/api/wiki/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  promoteToWiki: (payload: {
    itemId?: string;
    title?: string;
    body?: string;
    mode?: WorkspaceMode;
    workspaceId?: string;
    projectId?: string;
    moduleId?: string | null;
    status?: string;
  }) =>
    apiFetch<WikiPromoteResponse>('/api/wiki/promote', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getGroups: () =>
    apiFetch<{ groups: ChatGroup[] }>('/api/groups').then((r) => r.groups),

  createGroup: (payload: CreateGroupRequest) =>
    apiFetch<{ group: ChatGroup }>('/api/groups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getGroup: (groupId: string) =>
    apiFetch<{
      group: ChatGroup;
      messages: GroupMessage[];
      joinRequests: GroupJoinRequest[];
      discussionRunning: boolean;
    }>(`/api/groups/${encodeURIComponent(groupId)}`),

  getGroupMessages: (groupId: string, opts?: { limit?: number; before?: string }) => {
    const params = new URLSearchParams();
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.before) params.set('before', opts.before);
    const qs = params.toString();
    return apiFetch<{ messages: GroupMessage[]; hasMore?: boolean }>(
      `/api/groups/${encodeURIComponent(groupId)}/messages${qs ? `?${qs}` : ''}`,
    );
  },

  updateGroup: (groupId: string, payload: UpdateGroupRequest) =>
    apiFetch<{ group: ChatGroup }>(`/api/groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteGroup: (groupId: string) =>
    apiFetch<{ deleted: boolean; id: string }>(`/api/groups/${encodeURIComponent(groupId)}`, {
      method: 'DELETE',
    }),

  addGroupMember: (
    groupId: string,
    payload: { actorId: string; role?: 'admin' | 'member' | 'agent' },
  ) =>
    apiFetch<{ group: ChatGroup }>(`/api/groups/${encodeURIComponent(groupId)}/members`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateGroupMember: (
    groupId: string,
    actorId: string,
    payload: UpdateGroupMemberRequest,
  ) =>
    apiFetch<{ group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(actorId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),

  kickGroupMember: (groupId: string, actorId: string) =>
    apiFetch<{ group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(actorId)}/kick`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    ),

  banGroupMember: (groupId: string, actorId: string) =>
    apiFetch<{ group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(actorId)}/ban`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    ),

  unbanGroupMember: (groupId: string, actorId: string) =>
    apiFetch<{ group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(actorId)}/unban`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    ),

  transferGroupOwner: (groupId: string, newOwnerActorId: string) =>
    apiFetch<{ group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/transfer-owner`,
      {
        method: 'POST',
        body: JSON.stringify({ newOwnerActorId }),
      },
    ),

  joinGroupByCode: (payload: CreateGroupJoinRequest) =>
    apiFetch<{ request: GroupJoinRequest; group: ChatGroup }>('/api/groups/join', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  submitGroupJoinRequest: (groupId: string, payload: CreateGroupJoinRequest) =>
    apiFetch<{ request: GroupJoinRequest; group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/join-requests`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  reviewGroupJoinRequest: (
    groupId: string,
    requestId: string,
    payload: ReviewGroupJoinRequest,
  ) =>
    apiFetch<{ request: GroupJoinRequest; group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/join-requests/${encodeURIComponent(requestId)}/review`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  sendGroupMessage: (groupId: string, payload: SendGroupMessageRequest) =>
    apiFetch<{ message: GroupMessage; group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  togglePinGroupMessage: (groupId: string, messageId: string) =>
    apiFetch<{ group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(messageId)}/pin`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    ),

  deleteGroupMessage: (groupId: string, messageId: string) =>
    apiFetch<{ deleted: boolean; messageId: string; group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'DELETE',
      },
    ),

  getGroupReports: (groupId: string, status?: GroupReportStatus) =>
    apiFetch<{ reports: GroupReport[] }>(
      `/api/groups/${encodeURIComponent(groupId)}/reports${status ? `?status=${encodeURIComponent(status)}` : ''}`,
    ),

  reportGroupMessage: (groupId: string, payload: CreateGroupReportRequest) =>
    apiFetch<{ report: GroupReport; group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/reports`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  resolveGroupReport: (
    groupId: string,
    reportId: string,
    payload: ResolveGroupReportRequest,
  ) =>
    apiFetch<{ report: GroupReport; group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/reports/${encodeURIComponent(reportId)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  dispatchGroupHandoff: (groupId: string, payload: GroupHandoffRequest) =>
    apiFetch<{ item: WorkspaceItem; run: HandoffRun; message: GroupMessage; group: ChatGroup }>(
      `/api/groups/${encodeURIComponent(groupId)}/handoff`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  startGroupDiscussion: (groupId: string, payload: GroupDiscussRequest = {}) =>
    apiFetch<{ started: boolean; maxTurns: number }>(
      `/api/groups/${encodeURIComponent(groupId)}/discuss`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  stopGroupDiscussion: (groupId: string) =>
    apiFetch<{ stopped: boolean }>(`/api/groups/${encodeURIComponent(groupId)}/discuss/stop`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
};

export async function installBlackboxRuntime(): Promise<{
  ok: boolean;
  status?: BlackboxStatus;
  health?: ServicesHealthSnapshot;
  error?: string;
}> {
  return apiFetch<{
    ok: boolean;
    status?: BlackboxStatus;
    health?: ServicesHealthSnapshot;
    error?: string;
  }>('/api/security/blackbox/install', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function syncBlackboxRuleset(): Promise<{
  ok: boolean;
  synced?: boolean;
  rulesetCount?: number;
  rulesetSyncedAt?: string;
  error?: string;
}> {
  return apiFetch<{
    ok: boolean;
    synced?: boolean;
    rulesetCount?: number;
    rulesetSyncedAt?: string;
    error?: string;
  }>('/api/security/blackbox/sync', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function connectDaemonWs(
  onEvent: (event: DaemonWsEvent) => void,
  onConnectionChange: (connected: boolean) => void,
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = async () => {
    if (closed) return;
    try {
      const wsUrl = await buildWsUrl();
      if (closed) return;
      ws = new WebSocket(wsUrl);
    } catch {
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      attempt = 0;
      onConnectionChange(true);
    };

    ws.onmessage = (msg) => {
      try {
        const parsed = JSON.parse(String(msg.data)) as DaemonWsEvent;
        if (parsed && typeof parsed === 'object' && 'type' in parsed) {
          onEvent(parsed);
        }
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onclose = () => {
      onConnectionChange(false);
      scheduleReconnect();
    };

    ws.onerror = () => {
      ws?.close();
    };
  };

  const scheduleReconnect = () => {
    if (closed) return;
    attempt += 1;
    const delayMs = Math.min(12000, 1000 * Math.pow(1.6, Math.min(attempt, 5)));
    timer = setTimeout(() => void connect(), delayMs);
  };

  void connect();

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    ws?.close();
  };
}
