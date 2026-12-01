// SPDX-License-Identifier: GPL-3.0-or-later
import type { DaemonStore } from './db.js';

export const DEFAULT_GITHUB_RELEASE_ENDPOINT =
  'https://api.github.com/repos/OpenDKG/DKG-Sidekick/releases/latest';
export const ALLOWED_RELEASE_URL_PREFIX = 'https://github.com/OpenDKG/DKG-Sidekick/';
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;

const SETTING_ENABLED = 'updateCheckEnabled';
const SETTING_DISMISSED_VERSION = 'updateDismissedVersion';
const SETTING_LAST_CHECKED_AT = 'updateLastCheckedAt';
const SETTING_ETAG = 'updateReleaseEtag';
const SETTING_LATEST_VERSION = 'updateLatestVersion';
const SETTING_RELEASE_URL = 'updateReleaseUrl';
const SETTING_SUMMARY = 'updateReleaseSummary';
const SETTING_NOTES_JSON = 'updateReleaseNotesJson';
const SETTING_PUBLISHED_AT = 'updateReleasePublishedAt';

export interface ParsedStableVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

export interface UpdateStatus {
  currentVersion: string;
  enabled: boolean;
  updateAvailable: boolean;
  latestVersion?: string;
  releaseUrl?: string;
  summary?: string;
  notes: string[];
  publishedAt?: string;
  dismissedVersion?: string;
  isDismissed: boolean;
  lastCheckedAt?: string;
  checking: boolean;
  error?: string;
}

export interface UpdateCheckerOptions {
  store: DaemonStore;
  currentVersion: string;
  endpoint?: string;
  fetchFn?: typeof fetch;
  cooldownMs?: number;
}

interface GitHubReleasePayload {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  draft?: unknown;
  prerelease?: unknown;
}

/**
 * Parses a stable semantic version (`MAJOR.MINOR.PATCH` with optional leading `v`).
 * Rejects prereleases (`-alpha`, `-beta`, `-rc`, etc.).
 */
export function tryParseStableVersion(raw: string): ParsedStableVersion | null {
  const trimmed = (raw ?? '').trim().replace(/^v/i, '');
  if (!trimmed) return null;
  // Strip optional build metadata (+...) while rejecting any prerelease (-...) tag.
  const withoutBuild = trimmed.split('+')[0] ?? '';
  if (withoutBuild.includes('-')) return null;

  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(withoutBuild);
  if (!match) return null;

  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  return {
    major,
    minor,
    patch,
    raw: `${major}.${minor}.${patch}`,
  };
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const parsedCandidate = tryParseStableVersion(candidate);
  const parsedCurrent = tryParseStableVersion(current);
  if (!parsedCandidate || !parsedCurrent) return false;

  if (parsedCandidate.major !== parsedCurrent.major) {
    return parsedCandidate.major > parsedCurrent.major;
  }
  if (parsedCandidate.minor !== parsedCurrent.minor) {
    return parsedCandidate.minor > parsedCurrent.minor;
  }
  return parsedCandidate.patch > parsedCurrent.patch;
}

function stripMarkdownInline(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\((?:[^)]*)\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/^#{1,6}\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isIgnoredReleaseSectionHeading(line: string): boolean {
  const clean = stripMarkdownInline(line).toLowerCase();
  return (
    clean === 'downloads' ||
    clean === 'download' ||
    clean === 'assets' ||
    clean === 'checksums' ||
    clean === 'sha256' ||
    clean === 'full changelog'
  );
}

export function formatReleaseNotes(body: string, maxBullets = 5): string[] {
  if (!body || !body.trim()) return [];

  const lines = body.split(/\r?\n/);
  const bullets: string[] = [];
  let inCodeBlock = false;
  let inIgnoredSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock || !trimmed) continue;

    if (/^#{1,6}\s+/.test(trimmed)) {
      inIgnoredSection = isIgnoredReleaseSectionHeading(trimmed);
      continue;
    }
    if (inIgnoredSection) continue;

    if (/^(?:---|\*\*\*|___)$/.test(trimmed)) continue;
    if (/^\*\*full changelog\*\*/i.test(trimmed)) continue;

    const withoutBullet = trimmed.replace(/^(?:[-*+]\s+|\d+\.\s+)/, '');
    const cleaned = stripMarkdownInline(withoutBullet);
    if (!cleaned) continue;
    if (/^[0-9a-f]{32,64}\s+/i.test(cleaned)) continue;
    if (/^https?:\/\/\S+$/i.test(cleaned)) continue;

    bullets.push(cleaned);
    if (bullets.length >= maxBullets) break;
  }

  return bullets;
}

export function summarizeReleaseBody(body: string, maxLength = 180): string {
  const bullets = formatReleaseNotes(body, 3);
  const joined = (bullets.length > 0 ? bullets.join(' • ') : stripMarkdownInline(body)).trim();
  if (!joined) return '';
  if (joined.length <= maxLength) return joined;
  return `${joined.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function sanitizeReleaseUrl(rawUrl: unknown): string {
  if (typeof rawUrl === 'string' && rawUrl.startsWith(ALLOWED_RELEASE_URL_PREFIX)) {
    return rawUrl;
  }
  return `${ALLOWED_RELEASE_URL_PREFIX}releases`;
}

export class UpdateChecker {
  private readonly store: DaemonStore;
  private readonly currentVersion: string;
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly cooldownMs: number;
  private checking = false;
  private lastError?: string;

  constructor(options: UpdateCheckerOptions) {
    this.store = options.store;
    this.currentVersion = options.currentVersion;
    this.endpoint = options.endpoint ?? DEFAULT_GITHUB_RELEASE_ENDPOINT;
    this.fetchFn = options.fetchFn ?? fetch;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  }

  public isEnabled(): boolean {
    const raw = this.store.getSetting(SETTING_ENABLED);
    return raw === undefined ? true : raw !== 'false';
  }

  public setEnabled(enabled: boolean): UpdateStatus {
    this.store.setSetting(SETTING_ENABLED, enabled ? 'true' : 'false');
    return this.getStatus();
  }

  public dismissVersion(version: string): UpdateStatus {
    const parsed = tryParseStableVersion(version);
    const normalized = parsed ? parsed.raw : version.trim().replace(/^v/i, '');
    if (normalized) {
      this.store.setSetting(SETTING_DISMISSED_VERSION, normalized);
    }
    return this.getStatus();
  }

  public getStatus(): UpdateStatus {
    const enabled = this.isEnabled();
    const latestVersion = this.store.getSetting(SETTING_LATEST_VERSION);
    const releaseUrl = this.store.getSetting(SETTING_RELEASE_URL);
    const summary = this.store.getSetting(SETTING_SUMMARY);
    const publishedAt = this.store.getSetting(SETTING_PUBLISHED_AT);
    const dismissedVersion = this.store.getSetting(SETTING_DISMISSED_VERSION);
    const lastCheckedAt = this.store.getSetting(SETTING_LAST_CHECKED_AT);

    let notes: string[] = [];
    const notesJson = this.store.getSetting(SETTING_NOTES_JSON);
    if (notesJson) {
      try {
        const parsed = JSON.parse(notesJson);
        if (Array.isArray(parsed)) {
          notes = parsed.filter((n): n is string => typeof n === 'string');
        }
      } catch {
        notes = [];
      }
    }

    const updateAvailable = Boolean(
      latestVersion && isNewerVersion(latestVersion, this.currentVersion),
    );
    const isDismissed = Boolean(
      latestVersion && dismissedVersion && dismissedVersion === latestVersion,
    );

    return {
      currentVersion: this.currentVersion,
      enabled,
      updateAvailable,
      ...(latestVersion ? { latestVersion } : {}),
      ...(releaseUrl ? { releaseUrl } : {}),
      ...(summary ? { summary } : {}),
      notes,
      ...(publishedAt ? { publishedAt } : {}),
      ...(dismissedVersion ? { dismissedVersion } : {}),
      isDismissed,
      ...(lastCheckedAt ? { lastCheckedAt } : {}),
      checking: this.checking,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  public async checkForUpdates(force = false): Promise<UpdateStatus> {
    if (!this.isEnabled() && !force) {
      return this.getStatus();
    }

    const lastCheckedIso = this.store.getSetting(SETTING_LAST_CHECKED_AT);
    if (!force && lastCheckedIso) {
      const lastMs = Date.parse(lastCheckedIso);
      if (Number.isFinite(lastMs) && Date.now() - lastMs < this.cooldownMs) {
        return this.getStatus();
      }
    }

    this.checking = true;
    this.lastError = undefined;

    try {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': `DKG-Mini/${this.currentVersion}`,
      };
      const etag = this.store.getSetting(SETTING_ETAG);
      if (etag) {
        headers['If-None-Match'] = etag;
      }

      const response = await this.fetchFn(this.endpoint, {
        method: 'GET',
        headers,
      });

      const checkedAt = new Date().toISOString();

      if (response.status === 304) {
        this.store.setSetting(SETTING_LAST_CHECKED_AT, checkedAt);
        return this.getStatus();
      }

      if (!response.ok) {
        this.lastError = `GitHub release check failed (${response.status})`;
        return this.getStatus();
      }

      const nextEtag = response.headers.get('etag');
      if (nextEtag) {
        this.store.setSetting(SETTING_ETAG, nextEtag);
      }
      this.store.setSetting(SETTING_LAST_CHECKED_AT, checkedAt);

      const payload = (await response.json()) as GitHubReleasePayload;
      if (payload.draft === true || payload.prerelease === true) {
        return this.getStatus();
      }

      const rawTag = typeof payload.tag_name === 'string' ? payload.tag_name : '';
      const parsedVersion = tryParseStableVersion(rawTag);
      if (!parsedVersion) {
        return this.getStatus();
      }

      const body = typeof payload.body === 'string' ? payload.body : '';
      const summary = summarizeReleaseBody(body, 180);
      const notes = formatReleaseNotes(body, 5);
      const releaseUrl = sanitizeReleaseUrl(payload.html_url);
      const publishedAt =
        typeof payload.published_at === 'string' ? payload.published_at : undefined;

      this.store.setSetting(SETTING_LATEST_VERSION, parsedVersion.raw);
      this.store.setSetting(SETTING_RELEASE_URL, releaseUrl);
      this.store.setSetting(SETTING_SUMMARY, summary);
      this.store.setSetting(SETTING_NOTES_JSON, JSON.stringify(notes));
      if (publishedAt) {
        this.store.setSetting(SETTING_PUBLISHED_AT, publishedAt);
      }

      return this.getStatus();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return this.getStatus();
    } finally {
      this.checking = false;
    }
  }
}
