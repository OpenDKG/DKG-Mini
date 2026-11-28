import type {
  ActorIdentity,
  AddContactRequest,
  AiAssistRequest,
  AiAssistResponse,
  AuthSessionState,
  BlackboxStatus,
  ClipboardEntry,
  CreateItemRequest,
  CreateTeamRequest,
  DaemonWsEvent,
  DkgStatus,
  DkgWikiStatus,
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
  SandboxPolicy,
  SecurityEvent,
  ServicesHealthSnapshot,
  StagedAttachment,
  TeamGroup,
  UpdateContactRequest,
  UpdateItemRequest,
  UpdateStatus,
  UpdateTeamRequest,
  WorkspaceItem,
  WorkspaceMode,
} from '@dkg-mini/shared';
import { isTauriRuntime } from './tauri';

const DAEMON_URL_KEY = 'dkg-mini-daemon-url';
const BEARER_TOKEN_KEY = 'dkg-mini-bearer-token';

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
}

export interface KeyLoginResult extends AuthSessionResult {
  verified: true;
  inviteCard: string;
  publicKey: string;
}

export interface RecoveryPhraseResult {
  actorId: string;
  handle: string;
  publicKey: string;
  recoveryPhrase: string;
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
  if (
    isTauriRuntime() &&
    (window.location.protocol === 'tauri:' || window.location.hostname === 'tauri.localhost')
  ) {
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
  if (trimmedUrl) {
    window.localStorage.setItem(DAEMON_URL_KEY, trimmedUrl);
  } else {
    window.localStorage.removeItem(DAEMON_URL_KEY);
  }

  const trimmedToken = token.trim();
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

function buildUrl(path: string): string {
  const base = getConfiguredDaemonUrl();
  if (!base) return path;
  return `${base}${path}`;
}

export function buildWsUrl(): string {
  const base = getConfiguredDaemonUrl();
  const token = getConfiguredBearerToken();
  const query = token ? `?token=${encodeURIComponent(token)}` : '';

  if (base) {
    const wsBase = base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    return `${wsBase}/ws${query}`;
  }

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws${query}`;
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getConfiguredBearerToken();
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type') && init?.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(buildUrl(path), {
    ...init,
    headers,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message = `HTTP ${res.status}`;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string; code?: string };
      message = parsed.error || parsed.message || message;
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

  saveCapture: (payload: {
    name: string;
    kind: 'screenshot' | 'recording';
    mimeType: string;
    base64Data: string;
    stageToDropShelf?: boolean;
  }) =>
    apiFetch<{
      path: string;
      fileName: string;
      sizeBytes: number;
      attachment?: StagedAttachment;
    }>('/api/tools/save-capture', {
      method: 'POST',
      body: JSON.stringify(payload),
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

  getRecoveryPhrase: () => apiFetch<RecoveryPhraseResult>('/api/auth/key/recovery-phrase'),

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
};

export function connectDaemonWs(
  onEvent: (event: DaemonWsEvent) => void,
  onConnectionChange: (connected: boolean) => void,
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    try {
      ws = new WebSocket(buildWsUrl());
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
    timer = setTimeout(connect, delayMs);
  };

  connect();

  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    ws?.close();
  };
}
