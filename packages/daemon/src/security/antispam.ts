// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import type { WorkspaceMode } from '@dkg-mini/shared';

export type AntiSpamErrorCode =
  | 'ANTISPAM_DUPLICATE'
  | 'ANTISPAM_TEAM_LIMIT'
  | 'ANTISPAM_TARGET_LIMIT'
  // Flood / rate-window rejection. Callers (e.g. dkg/client.ts pollSwm) should
  // DEFER: do NOT markSeenSwmPacket/recordSwmReplay and do NOT advance the cursor
  // past the packet, so it is re-fetched and delivered once the window expires.
  | 'ANTISPAM_INBOUND_LIMIT'
  // Duplicate-cooldown rejection. Callers should DROP: the same content from the
  // same sender was already delivered within the cooldown, so mark seen/advance.
  | 'ANTISPAM_INBOUND_DUPLICATE';

export interface AntiSpamCheckResult {
  allowed: boolean;
  code?: AntiSpamErrorCode;
  retryAfterSec?: number;
  reason?: string;
}

export interface SwmAntiSpamGuardOptions {
  teamBroadcastMaxPerWindow?: number;
  directMaxPerWindow?: number;
  outboundWindowMs?: number;
  duplicateCooldownMs?: number;
  inboundMaxPerWindow?: number;
  inboundWindowMs?: number;
  inboundDuplicateCooldownMs?: number;
}

export interface OutboundAntiSpamInput {
  mode: WorkspaceMode;
  title: string;
  body: string;
  targetKeys: string[];
  isTeamBroadcast: boolean;
  nowMs?: number;
}

export interface InboundAntiSpamInput {
  senderId: string;
  mode: WorkspaceMode;
  title: string;
  body: string;
  nowMs?: number;
}

const TEAM_BROADCAST_BUCKET = '@team_broadcast';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function pruneWindow(timestamps: number[], cutoffMs: number): number[] {
  let firstValidIdx = 0;
  while (firstValidIdx < timestamps.length && timestamps[firstValidIdx]! <= cutoffMs) {
    firstValidIdx += 1;
  }
  return firstValidIdx === 0 ? timestamps : timestamps.slice(firstValidIdx);
}

function computeRetryAfterSec(remainingMs: number): number {
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

/**
 * Sliding-window and duplicate-cooldown rate limiter for outbound SWM shares
 * and inbound SWM packet ingestion.
 */
export class SwmAntiSpamGuard {
  private readonly teamBroadcastMaxPerWindow: number;
  private readonly directMaxPerWindow: number;
  private readonly outboundWindowMs: number;
  private readonly duplicateCooldownMs: number;
  private readonly inboundMaxPerWindow: number;
  private readonly inboundWindowMs: number;
  private readonly inboundDuplicateCooldownMs: number;

  private readonly outboundWindows = new Map<string, number[]>();
  private readonly outboundContentHashes = new Map<string, number>();
  private readonly inboundWindows = new Map<string, number[]>();
  private readonly inboundContentHashes = new Map<string, number>();

  constructor(options: SwmAntiSpamGuardOptions = {}) {
    this.teamBroadcastMaxPerWindow = options.teamBroadcastMaxPerWindow ?? 3;
    this.directMaxPerWindow = options.directMaxPerWindow ?? 6;
    this.outboundWindowMs = options.outboundWindowMs ?? 60_000;
    this.duplicateCooldownMs = options.duplicateCooldownMs ?? 30_000;
    this.inboundMaxPerWindow = options.inboundMaxPerWindow ?? 10;
    this.inboundWindowMs = options.inboundWindowMs ?? 60_000;
    this.inboundDuplicateCooldownMs = options.inboundDuplicateCooldownMs ?? 60_000;
  }

  public checkOutbound(input: OutboundAntiSpamInput): AntiSpamCheckResult {
    const now = input.nowMs ?? Date.now();
    this.pruneExpiredHashes(this.outboundContentHashes, now - this.duplicateCooldownMs);

    const normalizedTargets = [...input.targetKeys].sort();
    const contentHash = sha256Hex(
      `${input.mode}|${input.title.trim().toLowerCase()}|${input.body.trim().toLowerCase()}|${normalizedTargets.join(',')}`,
    );

    const lastSentAt = this.outboundContentHashes.get(contentHash);
    if (lastSentAt !== undefined && now - lastSentAt < this.duplicateCooldownMs) {
      const retryAfterSec = computeRetryAfterSec(this.duplicateCooldownMs - (now - lastSentAt));
      return {
        allowed: false,
        code: 'ANTISPAM_DUPLICATE',
        retryAfterSec,
        reason: `Anti-spam: duplicate send blocked; wait ${retryAfterSec}s before sending the same item again.`,
      };
    }

    const windowCutoff = now - this.outboundWindowMs;

    if (input.isTeamBroadcast) {
      const active = this.getActiveWindow(this.outboundWindows, TEAM_BROADCAST_BUCKET, windowCutoff);
      if (active.length >= this.teamBroadcastMaxPerWindow) {
        const oldest = active[0]!;
        const retryAfterSec = computeRetryAfterSec(this.outboundWindowMs - (now - oldest));
        return {
          allowed: false,
          code: 'ANTISPAM_TEAM_LIMIT',
          retryAfterSec,
          reason: `Anti-spam: team broadcast limit reached (${this.teamBroadcastMaxPerWindow}/min); wait ${retryAfterSec}s.`,
        };
      }
    }

    const uniqueTargets = Array.from(new Set(normalizedTargets.filter(Boolean)));
    for (const targetKey of uniqueTargets) {
      const active = this.getActiveWindow(this.outboundWindows, targetKey, windowCutoff);
      if (active.length >= this.directMaxPerWindow) {
        const oldest = active[0]!;
        const retryAfterSec = computeRetryAfterSec(this.outboundWindowMs - (now - oldest));
        return {
          allowed: false,
          code: 'ANTISPAM_TARGET_LIMIT',
          retryAfterSec,
          reason: `Anti-spam: too many sends to this recipient; wait ${retryAfterSec}s.`,
        };
      }
    }

    if (input.isTeamBroadcast) {
      this.recordWindowEvent(this.outboundWindows, TEAM_BROADCAST_BUCKET, now, windowCutoff);
    }
    for (const targetKey of uniqueTargets) {
      this.recordWindowEvent(this.outboundWindows, targetKey, now, windowCutoff);
    }
    this.outboundContentHashes.set(contentHash, now);

    return { allowed: true };
  }

  public checkInbound(input: InboundAntiSpamInput): AntiSpamCheckResult {
    const now = input.nowMs ?? Date.now();
    this.pruneExpiredHashes(this.inboundContentHashes, now - this.inboundDuplicateCooldownMs);

    const senderKey = input.senderId.trim().toLowerCase() || 'unknown_sender';
    const contentHash = sha256Hex(
      `${senderKey}|${input.mode}|${input.title.trim().toLowerCase()}|${input.body.trim().toLowerCase()}`,
    );

    const lastSeenAt = this.inboundContentHashes.get(contentHash);
    if (lastSeenAt !== undefined && now - lastSeenAt < this.inboundDuplicateCooldownMs) {
      const retryAfterSec = computeRetryAfterSec(
        this.inboundDuplicateCooldownMs - (now - lastSeenAt),
      );
      return {
        allowed: false,
        code: 'ANTISPAM_INBOUND_DUPLICATE',
        retryAfterSec,
        reason: `Anti-spam: duplicate inbound SWM packet from ${input.senderId} dropped; wait ${retryAfterSec}s.`,
      };
    }

    const windowCutoff = now - this.inboundWindowMs;
    const active = this.getActiveWindow(this.inboundWindows, senderKey, windowCutoff);
    if (active.length >= this.inboundMaxPerWindow) {
      const oldest = active[0]!;
      const retryAfterSec = computeRetryAfterSec(this.inboundWindowMs - (now - oldest));
      return {
        allowed: false,
        code: 'ANTISPAM_INBOUND_LIMIT',
        retryAfterSec,
        reason: `Anti-spam: inbound SWM flood from ${input.senderId} (${this.inboundMaxPerWindow}/min) blocked; wait ${retryAfterSec}s.`,
      };
    }

    this.recordWindowEvent(this.inboundWindows, senderKey, now, windowCutoff);
    this.inboundContentHashes.set(contentHash, now);

    return { allowed: true };
  }

  private getActiveWindow(
    store: Map<string, number[]>,
    key: string,
    cutoffMs: number,
  ): number[] {
    const existing = store.get(key);
    if (!existing || existing.length === 0) return [];
    const pruned = pruneWindow(existing, cutoffMs);
    if (pruned.length === 0) {
      store.delete(key);
    } else if (pruned.length !== existing.length) {
      store.set(key, pruned);
    }
    return pruned;
  }

  private recordWindowEvent(
    store: Map<string, number[]>,
    key: string,
    nowMs: number,
    cutoffMs: number,
  ): void {
    const active = this.getActiveWindow(store, key, cutoffMs);
    active.push(nowMs);
    store.set(key, active);
  }

  private pruneExpiredHashes(hashes: Map<string, number>, cutoffMs: number): void {
    for (const [hash, ts] of hashes.entries()) {
      if (ts <= cutoffMs) {
        hashes.delete(hash);
      }
    }
  }
}
