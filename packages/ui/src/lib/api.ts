import type {
  ActorIdentity,
  AddContactRequest,
  AiAssistRequest,
  AiAssistResponse,
  BlackboxStatus,
  ClipboardEntry,
  CreateItemRequest,
  CreateTeamRequest,
  DaemonWsEvent,
  DkgStatus,
  EmailAccountStatus,
  EmailMessage,
  EmailProviderPreset,
  GuardMode,
  GuardScanResult,
  GuardSource,
  HandoffRun,
  InboxAckRequest,
  OffboardContactRequest,
  OAuthCapabilities,
  OAuthEmailProvider,
  OtpRequestResponse,
  ParseIntentRequest,
  ParseIntentResult,
  RegisterAgentRequest,
  ReorderItemsRequest,
  SandboxPolicy,
  SecurityEvent,
  StagedAttachment,
  TeamGroup,
  UpdateContactRequest,
  UpdateItemRequest,
  UpdateTeamRequest,
  WorkspaceItem,
  WorkspaceMode,
} from '@dkg-mini/shared';
import { isTauriRuntime } from './tauri';

const DAEMON_URL_KEY = 'dkg-mini-daemon-url';
const BEARER_TOKEN_KEY = 'dkg-mini-bearer-token';

export interface ConnectMailAccountRequest {
  email: string;
  password: string;
  provider: EmailProviderPreset;
  imapHost?: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
}

export interface SendMailRequest {
  to: string;
  subject: string;
  text: string;
  html?: string;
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
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      message = parsed.error || parsed.message || message;
    } catch {
      if (text) message = text;
    }
    throw new Error(message);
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
    apiFetch<{ item?: WorkspaceItem; ual?: string }>(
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
    desiredHandle: string;
    displayName?: string;
  }) =>
    apiFetch<OtpRequestResponse>('/api/identity/otp/request', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  verifyIdentityOtp: (payload: { challengeId: string; code: string }) =>
    apiFetch<{ verified: boolean; self: ActorIdentity }>('/api/identity/otp/verify', {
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

  getMailOAuthStatus: () =>
    apiFetch<{ providers: OAuthCapabilities }>('/api/mail/oauth/status'),

  startMailOAuth: (payload: {
    provider: OAuthEmailProvider;
    clientId?: string;
    clientSecret?: string;
    openBrowser?: boolean;
  }) =>
    apiFetch<{ state: string; authUrl: string; redirectUri: string; provider: OAuthEmailProvider }>(
      '/api/mail/oauth/start',
      { method: 'POST', body: JSON.stringify(payload) },
    ),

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

  // v0.3 Real Email (IMAP / SMTP)
  getMailAccount: () =>
    apiFetch<{ account?: EmailAccountStatus } & Partial<EmailAccountStatus>>('/api/mail/account').then(
      (r) => (r.account ?? r) as EmailAccountStatus,
    ),

  connectMailAccount: (payload: ConnectMailAccountRequest) =>
    apiFetch<{ account?: EmailAccountStatus } & Partial<EmailAccountStatus>>('/api/mail/account', {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then((r) => (r.account ?? r) as EmailAccountStatus),

  disconnectMailAccount: () =>
    apiFetch<{ disconnected?: boolean; deleted?: boolean }>('/api/mail/account', {
      method: 'DELETE',
    }),

  getMailMessages: (folder?: 'inbox' | 'sent'): Promise<EmailMessage[]> => {
    const suffix = folder ? `?folder=${encodeURIComponent(folder)}` : '';
    return apiFetch<{ messages?: EmailMessage[] } | EmailMessage[]>(
      `/api/mail/messages${suffix}`,
    ).then((r) => (Array.isArray(r) ? r : r.messages ?? []));
  },

  syncMail: (): Promise<{ messages: EmailMessage[]; count?: number }> =>
    apiFetch<{ messages?: EmailMessage[]; count?: number } | EmailMessage[]>('/api/mail/sync', {
      method: 'POST',
    }).then((r) =>
      Array.isArray(r)
        ? { messages: r, count: r.length }
        : { messages: r.messages ?? [], count: r.count },
    ),

  sendMail: (payload: SendMailRequest): Promise<EmailMessage> =>
    apiFetch<{ message?: EmailMessage } & Partial<EmailMessage>>('/api/mail/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then((r) => (r.message ?? r) as EmailMessage),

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
