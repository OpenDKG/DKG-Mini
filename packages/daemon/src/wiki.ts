// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkspaceItem } from '@dkg-mini/shared';
import type { DaemonStore } from './db.js';
import { isHttpsOrLoopbackUrl } from './access-control.js';
import { LocalSecretVault } from './vault.js';

export const DEFAULT_DKG_WIKI_URL = 'http://127.0.0.1:3929';
export const DKG_WIKI_REPO_URL = 'https://github.com/OpenDKG/DKG-Wiki';

const SETTING_WIKI_URL = 'dkgWikiUrl';
const SETTING_WIKI_TOKEN_ENC = 'dkgWikiTokenEnc';
/** Origin the stored token was saved for; the token is never sent anywhere else (#21). */
const SETTING_WIKI_TOKEN_ORIGIN = 'dkgWikiTokenOrigin';

export interface DkgWikiStatus {
  url: string;
  reachable: boolean;
  repoUrl: string;
  hasToken: boolean;
  lastError?: string;
}

export interface UpdateDkgWikiSettingsInput {
  url?: string;
  token?: string;
  clearToken?: boolean;
}

export interface PromoteItemToWikiOptions {
  workspaceId?: string;
  projectId?: string;
  moduleId?: string | null;
  status?: string;
}

export interface PromoteItemToWikiResult {
  ok: boolean;
  wikiUrl: string;
  needsToken?: boolean;
  workspaceId?: string;
  projectId?: string;
  node?: Record<string, unknown>;
  error?: string;
}

export interface DkgWikiBridgeOptions {
  store: DaemonStore;
  dataDir: string;
  defaultUrl?: string;
  fetchFn?: typeof fetch;
  vault?: LocalSecretVault;
}

/**
 * Thrown by {@link validateWikiHttpUrl} when a user-supplied DKG-Wiki URL is
 * rejected. Carries `status`/`statusCode` = 400 so the HTTP layer can map this
 * to a `400 Bad Request` (rather than a generic `500`) without needing to
 * import the server's `HttpError` into this module (which would create an
 * import cycle: server.ts -> wiki.ts).
 */
export class WikiUrlValidationError extends Error {
  public readonly status: number = 400;
  public readonly statusCode: number = 400;

  constructor(message: string) {
    super(message);
    this.name = 'WikiUrlValidationError';
  }
}

function validateWikiHttpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WikiUrlValidationError(`Invalid DKG-Wiki URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WikiUrlValidationError(`DKG-Wiki URL must use http or https protocol: "${rawUrl}"`);
  }
  if (!isHttpsOrLoopbackUrl(parsed.toString())) {
    throw new WikiUrlValidationError(
      `Invalid DKG-Wiki URL: use https, or http only on this machine: "${rawUrl}"`,
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function isWikiUrlValidationError(err: unknown): err is WikiUrlValidationError {
  return (
    err instanceof WikiUrlValidationError ||
    (err instanceof Error && err.name === 'WikiUrlValidationError')
  );
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function formatItemBodyForWiki(item: WorkspaceItem): string {
  const parts: string[] = [];
  if (item.body.trim()) {
    parts.push(item.body.trim());
  }
  if (item.checklist && item.checklist.length > 0) {
    const checklistLines = item.checklist.map(
      (step) => `- [${step.done ? 'x' : ' '}] ${step.text}`,
    );
    parts.push(checklistLines.join('\n'));
  }
  if (parts.length === 0) {
    return item.title;
  }
  return parts.join('\n\n');
}

function extractFirstId(payload: unknown, listKey: string): string | undefined {
  let candidates: unknown[] = [];
  if (Array.isArray(payload)) {
    candidates = payload;
  } else if (typeof payload === 'object' && payload !== null) {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj[listKey])) {
      candidates = obj[listKey] as unknown[];
    } else if (Array.isArray(obj.items)) {
      candidates = obj.items as unknown[];
    }
  }
  const first = candidates[0];
  if (typeof first === 'object' && first !== null && typeof (first as { id?: unknown }).id === 'string') {
    return (first as { id: string }).id;
  }
  return undefined;
}

export class DkgWikiBridge {
  private readonly store: DaemonStore;
  private readonly defaultUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly vault: LocalSecretVault;

  constructor(options: DkgWikiBridgeOptions) {
    this.store = options.store;
    this.defaultUrl = (options.defaultUrl ?? DEFAULT_DKG_WIKI_URL).replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
    this.vault = options.vault ?? new LocalSecretVault(options.dataDir);
  }

  public getConfiguredUrl(): string {
    return (this.store.getSetting(SETTING_WIKI_URL) ?? this.defaultUrl).replace(/\/+$/, '');
  }

  public hasToken(): boolean {
    return this.resolveToken() !== undefined;
  }

  private resolveToken(): string | undefined {
    const encrypted = this.store.getSetting(SETTING_WIKI_TOKEN_ENC);
    if (!encrypted) return undefined;
    const currentOrigin = originOf(this.getConfiguredUrl());
    const boundOrigin = this.store.getSetting(SETTING_WIKI_TOKEN_ORIGIN);
    if (!boundOrigin) {
      // Token saved by an older build: bind it to the URL it is used with now.
      if (currentOrigin) this.store.setSetting(SETTING_WIKI_TOKEN_ORIGIN, currentOrigin);
    } else if (boundOrigin !== currentOrigin) {
      return undefined;
    }
    try {
      const decrypted = this.vault.decrypt(encrypted).trim();
      return decrypted || undefined;
    } catch {
      return undefined;
    }
  }

  private buildHeaders(includeJson = false): Record<string, string> {
    const headers: Record<string, string> = {};
    if (includeJson) {
      headers['Content-Type'] = 'application/json';
    }
    const token = this.resolveToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  public async getStatus(): Promise<DkgWikiStatus> {
    const url = this.getConfiguredUrl();
    const hasToken = this.hasToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 580);

    try {
      const res = await this.fetchFn(`${url}/healthz`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (res.ok) {
        return {
          url,
          reachable: true,
          repoUrl: DKG_WIKI_REPO_URL,
          hasToken,
        };
      }
      return {
        url,
        reachable: false,
        repoUrl: DKG_WIKI_REPO_URL,
        hasToken,
        lastError: `DKG-Wiki healthz returned HTTP ${res.status}`,
      };
    } catch (err) {
      // #26: the configured URL is user-chosen, so never hand back the network error text
      // (addresses, ports, TLS details) of whatever it points at.
      return {
        url,
        reachable: false,
        repoUrl: DKG_WIKI_REPO_URL,
        hasToken,
        lastError:
          err instanceof Error && err.name === 'AbortError'
            ? 'DKG-Wiki did not answer in time'
            : 'DKG-Wiki is not reachable',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private clearToken(): void {
    this.store.deleteSetting(SETTING_WIKI_TOKEN_ENC);
    this.store.deleteSetting(SETTING_WIKI_TOKEN_ORIGIN);
  }

  public async updateSettings(input: UpdateDkgWikiSettingsInput): Promise<DkgWikiStatus> {
    if (input.url !== undefined) {
      const before = originOf(this.getConfiguredUrl());
      const cleanUrl = validateWikiHttpUrl(input.url);
      this.store.setSetting(SETTING_WIKI_URL, cleanUrl);
      // A token belongs to the server it was issued by. Repointing the URL drops it
      // unless a new token comes with the same request (#21).
      if (originOf(cleanUrl) !== before && input.token === undefined) {
        this.clearToken();
      }
    }

    if (input.clearToken) {
      this.clearToken();
    } else if (input.token !== undefined) {
      const trimmed = input.token.trim();
      if (trimmed) {
        this.store.setSetting(SETTING_WIKI_TOKEN_ENC, this.vault.encrypt(trimmed));
        const origin = originOf(this.getConfiguredUrl());
        if (origin) this.store.setSetting(SETTING_WIKI_TOKEN_ORIGIN, origin);
      } else {
        this.clearToken();
      }
    }

    return this.getStatus();
  }

  public async promoteItemToWiki(
    item: WorkspaceItem,
    opts: PromoteItemToWikiOptions = {},
  ): Promise<PromoteItemToWikiResult> {
    const wikiUrl = this.getConfiguredUrl();
    const status = await this.getStatus();
    if (!status.reachable) {
      return {
        ok: false,
        wikiUrl,
        error: status.lastError
          ? `DKG-Wiki is unreachable at ${wikiUrl}: ${status.lastError}`
          : `DKG-Wiki is unreachable at ${wikiUrl}`,
      };
    }

    try {
      let workspaceId = opts.workspaceId?.trim();
      let projectId = opts.projectId?.trim();

      if (!workspaceId) {
        const wsRes = await this.fetchFn(`${wikiUrl}/api/v1/workspaces`, {
          method: 'GET',
          headers: this.buildHeaders(false),
        });
        if (wsRes.status === 401 || wsRes.status === 403) {
          return {
            ok: false,
            needsToken: true,
            wikiUrl,
            error: 'DKG-Wiki rejected workspace lookup (401/403); configure a Wiki bearer token.',
          };
        }
        if (!wsRes.ok) {
          return {
            ok: false,
            wikiUrl,
            error: `DKG-Wiki workspace discovery failed (${wsRes.status})`,
          };
        }
        const wsPayload = await wsRes.json();
        workspaceId = extractFirstId(wsPayload, 'workspaces');
        if (!workspaceId) {
          return {
            ok: false,
            wikiUrl,
            error: 'No workspace found in DKG-Wiki',
          };
        }
      }

      if (!projectId) {
        const projRes = await this.fetchFn(
          `${wikiUrl}/api/v1/workspaces/${encodeURIComponent(workspaceId)}/projects`,
          {
            method: 'GET',
            headers: this.buildHeaders(false),
          },
        );
        if (projRes.status === 401 || projRes.status === 403) {
          return {
            ok: false,
            needsToken: true,
            wikiUrl,
            error: 'DKG-Wiki rejected project lookup (401/403); configure a Wiki bearer token.',
          };
        }
        if (!projRes.ok) {
          return {
            ok: false,
            wikiUrl,
            error: `DKG-Wiki project discovery failed (${projRes.status})`,
          };
        }
        const projPayload = await projRes.json();
        projectId = extractFirstId(projPayload, 'projects');
        if (!projectId) {
          return {
            ok: false,
            wikiUrl,
            error: `No project found in DKG-Wiki workspace ${workspaceId}`,
          };
        }
      }

      const nodePayload = {
        workspaceId,
        projectId,
        moduleId: opts.moduleId ?? null,
        type: item.mode === 'plan' ? 'task' : 'note',
        key: `dkg-mini/${item.id}`,
        title: item.title,
        body: formatItemBodyForWiki(item),
        status: opts.status ?? 'local_draft',
        meta: {
          sourceType: 'dkg-mini',
          sourceItemId: item.id,
        },
      };

      const createRes = await this.fetchFn(`${wikiUrl}/api/v1/nodes`, {
        method: 'POST',
        headers: this.buildHeaders(true),
        body: JSON.stringify(nodePayload),
      });

      if (createRes.status === 401 || createRes.status === 403) {
        return {
          ok: false,
          needsToken: true,
          wikiUrl,
          error: 'DKG-Wiki rejected node creation (401/403); configure a valid Wiki bearer token.',
        };
      }

      if (!createRes.ok) {
        // #26: status only; the upstream body is never echoed (SSRF read primitive).
        return {
          ok: false,
          wikiUrl,
          error: `DKG-Wiki node creation failed (${createRes.status})`,
        };
      }

      const created = (await createRes.json().catch(() => ({}))) as Record<string, unknown>;
      const node =
        typeof created.node === 'object' && created.node !== null
          ? (created.node as Record<string, unknown>)
          : created;

      return {
        ok: true,
        wikiUrl,
        workspaceId,
        projectId,
        node,
      };
    } catch (err) {
      // e.g. a JSON parse error, whose message quotes the start of the upstream body (#26).
      console.error('[dkg-mini/daemon] DKG-Wiki promote failed:', err);
      return {
        ok: false,
        wikiUrl,
        error: 'DKG-Wiki request failed or returned an unexpected response',
      };
    }
  }
}
