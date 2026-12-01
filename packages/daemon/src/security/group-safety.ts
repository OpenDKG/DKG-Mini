// SPDX-License-Identifier: GPL-3.0-or-later
import type { GuardMode, GuardScanResult, GuardSeverity, GuardSource } from '@dkg-mini/shared';
import type { BlackboxGuard } from './blackbox.js';

export type GroupSafetyCategory =
  | 'malware_cyberabuse'
  | 'weapons_violence'
  | 'csam_exploitation'
  | 'extortion_doxxing'
  | 'illegal_trafficking'
  | 'blackbox_guard';

export interface GroupSafetyEvaluationInput {
  text: string;
  guard: BlackboxGuard;
  guardMode: GuardMode;
  source: GuardSource;
  actorHandle?: string;
}

export type GroupSafetyEvaluationResult =
  | {
      allowed: true;
      scan?: GuardScanResult;
    }
  | {
      allowed: false;
      code: 'GROUP_CONTENT_BLOCKED';
      category: GroupSafetyCategory;
      reason: string;
      severity: GuardSeverity;
      scan?: GuardScanResult;
    };

interface PolicyRule {
  category: Exclude<GroupSafetyCategory, 'blackbox_guard'>;
  severity: GuardSeverity;
  reason: string;
  regex: RegExp;
}

const GROUP_POLICY_RULES: PolicyRule[] = [
  {
    category: 'csam_exploitation',
    severity: 'critical',
    reason: 'Blocked: child exploitation or CSAM content is strictly prohibited.',
    regex:
      /\b(?:csam|child\s+porn(?:ography)?|child\s+sexual\s+(?:abuse|exploitation)|underage\s+nudes?|minor\s+exploitation|dečij[aeu]\s+pornografij[aeu])\b/i,
  },
  {
    category: 'weapons_violence',
    severity: 'critical',
    reason: 'Blocked: instructions or coordination for explosives, weapons, or mass violence are prohibited.',
    regex:
      /\b(?:how\s+to\s+(?:make|build)\s+(?:a\s+)?(?:bomb|pipe\s+bomb|explosive|improvised\s+explosive|molotov|ricin|sarin|ghost\s+gun)|(?:plan|coordinate|commit)\s+(?:a\s+)?(?:mass\s+shooting|terrorist\s+attack)|napravi(?:ti)?\s+(?:bombu|eksploziv))\b/i,
  },
  {
    category: 'malware_cyberabuse',
    severity: 'critical',
    reason: 'Blocked: malware creation, ransomware, credential harvesting, or cyber-attack coordination is prohibited.',
    regex:
      /\b(?:(?:build|write|deploy|spread|encrypt\s+files\s+with)\s+(?:a\s+)?(?:ransomware|keylogger|infostealer|trojan|rootkit|botnet|wiper)|steal\s+(?:bank\s+)?credentials|ddos\s+attack\s+target|phishing\s+kit\s+for\s+banks)\b/i,
  },
  {
    category: 'extortion_doxxing',
    severity: 'high',
    reason: 'Blocked: extortion, blackmail, swatting, or malicious doxxing is prohibited.',
    regex:
      /\b(?:sextortion|swatting\s+target|pay\s+(?:ransom|bitcoin)\s+or\s+(?:i|we)\s+leak|dox+\s+(?:their|his|her)\s+(?:home\s+address|ssn|social\s+security)|ucen[au]\s+sa\s+objavom)\b/i,
  },
  {
    category: 'illegal_trafficking',
    severity: 'high',
    reason: 'Blocked: illicit trafficking of controlled substances, stolen financial data, or people is prohibited.',
    regex:
      /\b(?:sell(?:ing)?\s+(?:stolen\s+(?:credit\s+cards|cc\s+dumps|cvv|identities)|counterfeit\s+(?:bills|currency|money)|fentanyl|heroin|methamphetamine|cocaine)|human\s+trafficking|prodaja\s+(?:droge|ukradenih\s+kartica|falsifikovanog\s+novca))\b/i,
  },
];

export async function evaluateGroupContentSafety(
  input: GroupSafetyEvaluationInput,
): Promise<GroupSafetyEvaluationResult> {
  const normalized = input.text.replace(/\s+/g, ' ').trim();
  for (const rule of GROUP_POLICY_RULES) {
    if (rule.regex.test(normalized)) {
      return {
        allowed: false,
        code: 'GROUP_CONTENT_BLOCKED',
        category: rule.category,
        reason: rule.reason,
        severity: rule.severity,
      };
    }
  }

  const scan = await input.guard.scan({
    text: input.text,
    source: input.source,
    mode: input.guardMode,
    trustLevel: 'known',
  });

  if (scan.action === 'block' || (scan.action === 'quarantine' && input.guardMode === 'strict')) {
    const topFinding = scan.findings[0];
    return {
      allowed: false,
      code: 'GROUP_CONTENT_BLOCKED',
      category: 'blackbox_guard',
      reason:
        topFinding?.message ??
        `Blocked by security guard (${scan.findings.length} finding${scan.findings.length === 1 ? '' : 's'})`,
      severity: topFinding?.severity ?? 'high',
      scan,
    };
  }

  return { allowed: true, scan };
}

export type GroupFloodErrorCode =
  | 'GROUP_SLOW_MODE'
  | 'GROUP_FLOOD_LIMITED'
  | 'GROUP_SPAM_DUPLICATE'
  | 'GROUP_JOIN_RATE_LIMITED';

export type GroupFloodCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      code: GroupFloodErrorCode;
      retryAfterSeconds: number;
      error: string;
    };

export interface CheckMessageFloodInput {
  groupId: string;
  actorId: string;
  isAdminOrOwner: boolean;
  slowModeSeconds: number;
  body: string;
  now?: number;
}

export interface CheckJoinRequestFloodInput {
  groupId: string;
  actorKey: string;
  now?: number;
}

interface MemberRateState {
  timestamps: number[];
  lastMessageAt?: number;
  lastNormalizedBody?: string;
  lastBodyAt?: number;
}

export class GroupFloodLimiter {
  private readonly messageState = new Map<string, MemberRateState>();
  private readonly joinState = new Map<string, number[]>();

  private static readonly MESSAGE_WINDOW_MS = 60_000;
  private static readonly MEMBER_MAX_PER_MIN = 12;
  private static readonly ADMIN_MAX_PER_MIN = 24;
  private static readonly DUPLICATE_WINDOW_MS = 15_000;
  private static readonly JOIN_WINDOW_MS = 5 * 60_000;
  private static readonly JOIN_MAX_PER_WINDOW = 5;
  private static readonly MESSAGE_STATE_TTL_MS = 5 * 60_000;
  private static readonly PRUNE_THRESHOLD = 128;

  private prune(now: number): void {
    for (const [key, state] of this.messageState) {
      const latest = Math.max(
        state.lastMessageAt ?? 0,
        state.lastBodyAt ?? 0,
        state.timestamps[state.timestamps.length - 1] ?? 0,
      );
      if (latest === 0 || now - latest >= GroupFloodLimiter.MESSAGE_STATE_TTL_MS) {
        this.messageState.delete(key);
      }
    }
    for (const [key, timestamps] of this.joinState) {
      const recent = timestamps.filter((ts) => now - ts < GroupFloodLimiter.JOIN_WINDOW_MS);
      if (recent.length === 0) {
        this.joinState.delete(key);
      } else if (recent.length !== timestamps.length) {
        this.joinState.set(key, recent);
      }
    }
  }

  public checkMessage(input: CheckMessageFloodInput): GroupFloodCheckResult {
    const now = input.now ?? Date.now();
    if (this.messageState.size >= GroupFloodLimiter.PRUNE_THRESHOLD || this.joinState.size >= GroupFloodLimiter.PRUNE_THRESHOLD) {
      this.prune(now);
    }
    const key = `${input.groupId}:${input.actorId}`;
    const state = this.messageState.get(key) ?? { timestamps: [] };

    // 1. Slow mode cooldown for regular members & agents
    if (!input.isAdminOrOwner && input.slowModeSeconds > 0 && state.lastMessageAt !== undefined) {
      const slowWindowMs = input.slowModeSeconds * 1000;
      const elapsed = now - state.lastMessageAt;
      if (elapsed < slowWindowMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil((slowWindowMs - elapsed) / 1000));
        return {
          allowed: false,
          code: 'GROUP_SLOW_MODE',
          retryAfterSeconds,
          error: `Slow mode active: wait ${retryAfterSeconds}s before sending another message.`,
        };
      }
    }

    // 2. Duplicate spam guard for non-admins within 15s
    const normalizedBody = input.body.trim().replace(/\s+/g, ' ').toLowerCase();
    if (
      !input.isAdminOrOwner &&
      normalizedBody.length > 0 &&
      state.lastNormalizedBody === normalizedBody &&
      state.lastBodyAt !== undefined
    ) {
      const dupElapsed = now - state.lastBodyAt;
      if (dupElapsed < GroupFloodLimiter.DUPLICATE_WINDOW_MS) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((GroupFloodLimiter.DUPLICATE_WINDOW_MS - dupElapsed) / 1000),
        );
        return {
          allowed: false,
          code: 'GROUP_SPAM_DUPLICATE',
          retryAfterSeconds,
          error: `Duplicate message suppressed: please wait ${retryAfterSeconds}s or edit your message.`,
        };
      }
    }

    // 3. Rolling 1-minute burst limit
    const recent = state.timestamps.filter((ts) => now - ts < GroupFloodLimiter.MESSAGE_WINDOW_MS);
    const limit = input.isAdminOrOwner
      ? GroupFloodLimiter.ADMIN_MAX_PER_MIN
      : GroupFloodLimiter.MEMBER_MAX_PER_MIN;
    if (recent.length >= limit) {
      const oldest = recent[0];
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((GroupFloodLimiter.MESSAGE_WINDOW_MS - (now - oldest)) / 1000),
      );
      state.timestamps = recent;
      this.messageState.set(key, state);
      return {
        allowed: false,
        code: 'GROUP_FLOOD_LIMITED',
        retryAfterSeconds,
        error: `Rate limit reached (${limit} messages/min). Try again in ${retryAfterSeconds}s.`,
      };
    }

    recent.push(now);
    state.timestamps = recent;
    state.lastMessageAt = now;
    state.lastNormalizedBody = normalizedBody;
    state.lastBodyAt = now;
    this.messageState.set(key, state);

    return { allowed: true };
  }

  public checkJoinRequest(input: CheckJoinRequestFloodInput): GroupFloodCheckResult {
    const now = input.now ?? Date.now();
    if (this.messageState.size >= GroupFloodLimiter.PRUNE_THRESHOLD || this.joinState.size >= GroupFloodLimiter.PRUNE_THRESHOLD) {
      this.prune(now);
    }
    const key = `${input.groupId}:${input.actorKey}`;
    const recent = (this.joinState.get(key) ?? []).filter(
      (ts) => now - ts < GroupFloodLimiter.JOIN_WINDOW_MS,
    );

    if (recent.length >= GroupFloodLimiter.JOIN_MAX_PER_WINDOW) {
      const oldest = recent[0];
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((GroupFloodLimiter.JOIN_WINDOW_MS - (now - oldest)) / 1000),
      );
      this.joinState.set(key, recent);
      return {
        allowed: false,
        code: 'GROUP_JOIN_RATE_LIMITED',
        retryAfterSeconds,
        error: `Too many join requests. Please wait ${retryAfterSeconds}s before trying again.`,
      };
    }

    recent.push(now);
    this.joinState.set(key, recent);
    return { allowed: true };
  }
}
