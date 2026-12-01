// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ActorIdentitySchema,
  AddContactRequestSchema,
  AgentHandoffPayloadSchema,
  AuthSessionStateSchema,
  ChatGroupSchema,
  ChecklistStepSchema,
  ClipboardEntrySchema,
  CreateGroupJoinRequestSchema,
  CreateGroupRequestSchema,
  CreateGroupReportRequestSchema,
  CreateItemRequestSchema,
  CreateTeamRequestSchema,
  GroupJoinRequestSchema,
  GroupMemberSchema,
  GroupMessageSchema,
  GroupReportReasonSchema,
  GroupReportSchema,
  GroupReportStatusSchema,
  GroupRoleSchema,
  GuardFindingSchema,
  GuardModeSchema,
  HandoffPendingApprovalSchema,
  HandoffPolicySchema,
  HandoffRunSchema,
  InboxAckRequestSchema,
  OffboardContactRequestSchema,
  RecipientRefSchema,
  RegisterAgentRequestSchema,
  RegisteredUserAccountSchema,
  ReorderItemsRequestSchema,
  SecurityEventSchema,
  StagedAttachmentSchema,
  StickyMetaSchema,
  TeamGroupSchema,
  UpdateContactRequestSchema,
  UpdateGroupMemberRequestSchema,
  UpdateGroupRequestSchema,
  UpdateItemRequestSchema,
  UpdateTeamRequestSchema,
  WorkspaceItemSchema,
  decodeInviteCard,
  INVITE_CARD_PREFIX,
  parseRawDkgActorId,
  generateActorId,
  isSensitiveClipboardText,
  normalizeHandle,
  validateHandle,
  type ActorIdentity,
  type ActorKind,
  type AddContactRequest,
  type AgentHandoffPayload,
  type AuthSessionState,
  type ChatGroup,
  type ChecklistStep,
  type ClipboardEntry,
  type CreateGroupJoinRequest,
  type CreateGroupRequest,
  type CreateGroupReportRequest,
  type CreateItemRequest,
  type CreateTeamRequest,
  type GroupJoinRequest,
  type GroupJoinRequestStatus,
  type GroupMember,
  type GroupMessage,
  type GroupMessageKind,
  type GroupReport,
  type GroupReportStatus,
  type GroupRole,
  type GuardFinding,
  type GuardMode,
  type GuardSeverity,
  type GuardSource,
  type GuardVerdictAction,
  type HandoffEndReason,
  type HandoffPendingApproval,
  type HandoffPolicy,
  type HandoffRun,
  type HandoffRunStatus,
  type InboxAckRequest,
  type ItemStatus,
  type OffboardContactRequest,
  type RecipientRef,
  type RegisterAgentRequest,
  type RegisteredUserAccount,
  type SecurityEvent,
  type StagedAttachment,
  type StickyMeta,
  type TeamGroup,
  type TrustLevel,
  type UpdateContactRequest,
  type UpdateGroupMemberRequest,
  type UpdateGroupRequest,
  type UpdateItemRequest,
  type UpdateTeamRequest,
  type Visibility,
  type WorkspaceItem,
  type WorkspaceMode,
  ACTIVE_HANDOFF_RUN_STATUSES,
  AgentAllowedSendersSchema,
  AgentManifestUpdateSchema,
  ContactFriendStatusSchema,
  HandoffSessionSchema,
  HandoffSessionStateSchema,
  P2pMessageStatusSchema,
  type AgentAllowedSenders,
  type AgentManifestUpdate,
  type ContactFriendStatus,
  type HandoffSession,
  type HandoffSessionState,
  type P2pMessageStatus,
  normalizeDueAt,
} from '@dkg-mini/shared';
import {
  generateSwmEncryptionKeypair,
  generateSwmSigningKeypair,
  verifyInviteCardSignature,
  type SwmEncryptionKeypair,
  type SwmKeypair,
  type SwmSigningKeypair,
} from '@dkg-mini/shared/crypto';
import { verifyInviteCardAssertionIfPinned } from './auth-assertion.js';
import type { DaemonConfig } from './config.js';
import { LocalSecretVault } from './vault.js';

/** Stored reminder times are canonical UTC. Unreadable values are not scheduled (stored as null). */
function storedDueAt(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  return normalizeDueAt(value) ?? undefined;
}

export const RECOVERY_BACKUP_PENDING_PREFIX = 'recovery_backup_pending:';
const RECOVERY_CLEANUP_PREFIX = 'recovery_sqlite_cleanup_pending:';

const ACTIVE_RUN_STATUS_SQL = ACTIVE_HANDOFF_RUN_STATUSES.map((s) => `'${s}'`).join(', ');
/** The target a run belongs to: its actor id, else its lower-cased handle. */
const RUN_TARGET_KEY_SQL = `COALESCE(target_actor_id, lower(target_handle))`;

/** Optional run-result fields a recipient reports back (#106); also added to the handoff schema. */
type HandoffRunResultFields = { lastRunOutput?: string; lastRunError?: string };

/** Thrown when a handoff already has a run that is not finished (#13). */
export class ActiveHandoffRunError extends Error {
  public readonly status = 409;
  public readonly activeRun: HandoffRun;

  constructor(activeRun: HandoffRun) {
    super(`Handoff ${activeRun.itemId} already has an active run ${activeRun.runId} (status=${activeRun.status})`);
    this.name = 'ActiveHandoffRunError';
    this.activeRun = activeRun;
  }
}

/** Run fields the runner needs internally but never sends to clients. */
export interface HandoffRunInternals {
  pausedStep?: number;
  executorSessionId?: string;
}

export type AccountConflictCode = 'HANDLE_TAKEN' | 'EMAIL_TAKEN';

export class AccountConflictError extends Error {
  public readonly status = 409;
  public readonly code: AccountConflictCode;

  constructor(code: AccountConflictCode, message: string) {
    super(message);
    this.name = 'AccountConflictError';
    this.code = code;
  }
}

export interface AgentLogEntry {
  id: number;
  runId: string;
  itemId: string;
  level: 'info' | 'warn' | 'error';
  line: string;
  timestamp: string;
}

export interface InboxAckRecord {
  id: string;
  itemId: string;
  actorId: string;
  status: 'accepted' | 'running' | 'done' | 'failed';
  message?: string;
  output?: string;
  createdAt: string;
}

export type SyncOpType = 'wm_publish' | 'swm_publish' | 'swm_status';

/** `pending` entries are retried; `dead` entries were rejected by the node and wait for the user. */
export type SyncQueueState = 'pending' | 'dead';

export interface SyncQueueEntry {
  id: string;
  opType: SyncOpType;
  itemId?: string;
  payloadJson: string;
  attempts: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  state: SyncQueueState;
  seq: number;
  nextAttemptAt?: string;
  dedupeKey?: string;
}

/** Upper bound for pending offline-queue rows; the oldest are dead-lettered beyond it. */
export const SYNC_QUEUE_MAX_PENDING = 2000;

export interface RuntimeSettings {
  aiProvider: string;
  opencodeUrl: string;
  ollamaHost: string;
  ollamaModel: string;
  dkgApiUrl: string;
  dkgContextGraphId: string;
  autoSyncDkg: boolean;
  guardMode: GuardMode;
  hasAiApiKey: boolean;
  hasTeamSwmPassphrase: boolean;
}

export interface ListItemsFilter {
  mode?: WorkspaceMode;
  status?: ItemStatus;
  q?: string;
  limit?: number;
}

export interface InboxFilter {
  status?: ItemStatus;
  mode?: WorkspaceMode;
}

interface RawRow {
  [key: string]: unknown;
}

function mapSyncQueueRow(row: RawRow): SyncQueueEntry {
  return {
    id: String(row.id),
    opType: String(row.op_type) as SyncOpType,
    itemId: typeof row.item_id === 'string' ? row.item_id : undefined,
    payloadJson: String(row.payload_json),
    attempts: Number(row.attempts ?? 0),
    lastError: typeof row.last_error === 'string' ? row.last_error : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    state: row.state === 'dead' ? 'dead' : 'pending',
    seq: Number(row.seq ?? 0),
    nextAttemptAt: typeof row.next_attempt_at === 'string' ? row.next_attempt_at : undefined,
    dedupeKey: typeof row.dedupe_key === 'string' ? row.dedupe_key : undefined,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  return JSON.parse(raw) as T;
}

function mapRowToItem(row: RawRow): WorkspaceItem {
  return WorkspaceItemSchema.parse({
    id: String(row.id),
    mode: String(row.mode),
    title: String(row.title),
    body: String(row.body ?? ''),
    dueAt: typeof row.due_at === 'string' && row.due_at ? row.due_at : undefined,
    senderId: String(row.sender_id),
    senderHandle: String(row.sender_handle),
    senderKind: String(row.sender_kind),
    recipient: parseJson<RecipientRef>(row.recipient_json),
    recipients: parseJson<RecipientRef[]>(row.recipients_json),
    targetAgent:
      typeof row.target_agent === 'string' && row.target_agent ? row.target_agent : undefined,
    checklist: parseJson<ChecklistStep[]>(row.checklist_json),
    sticky: parseJson<StickyMeta>(row.sticky_json),
    handoff: parseJson<AgentHandoffPayload>(row.handoff_json),
    attachments: parseJson<StagedAttachment[]>(row.attachments_json),
    status: String(row.status),
    visibility: String(row.visibility),
    dkgUal: typeof row.dkg_ual === 'string' && row.dkg_ual ? row.dkg_ual : undefined,
    swmSynced: Number(row.swm_synced ?? 0) === 1,
    ...(row.sort_order != null ? { sortOrder: Number(row.sort_order) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
}

function mapRowToActor(row: RawRow): ActorIdentity {
  return ActorIdentitySchema.parse({
    actorId: String(row.actor_id),
    kind: String(row.kind),
    handle: String(row.handle),
    displayName: String(row.display_name),
    email: typeof row.email === 'string' && row.email ? row.email : undefined,
    emailVerified: Number(row.email_verified ?? 0) === 1,
    ownerActorId:
      typeof row.owner_actor_id === 'string' && row.owner_actor_id
        ? row.owner_actor_id
        : undefined,
    agentRuntime:
      typeof row.agent_runtime === 'string' && row.agent_runtime
        ? row.agent_runtime
        : undefined,
    dkgPeerId:
      typeof row.dkg_peer_id === 'string' && row.dkg_peer_id ? row.dkg_peer_id : undefined,
    swmPublicKey:
      typeof row.swm_public_key === 'string' && row.swm_public_key ? row.swm_public_key : undefined,
    swmEncPublicKey:
      typeof row.swm_enc_public_key === 'string' && row.swm_enc_public_key
        ? row.swm_enc_public_key
        : undefined,
    capabilities: parseJson<string[]>(row.capabilities_json) ?? [],
    trustLevel: String(row.trust_level),
    autoAcceptHandoffs: Number(row.auto_accept_handoffs ?? 0) === 1,
    blocked: Boolean(row.blocked),
    ...(typeof row.allowed_senders === 'string' && row.allowed_senders
      ? { allowedSenders: row.allowed_senders }
      : {}),
    ...(typeof row.allowlist_json === 'string' && row.allowlist_json
      ? { allowlist: parseJson<string[]>(row.allowlist_json) ?? [] }
      : {}),
    ...(row.can_initiate_handoff != null
      ? { canInitiateHandoff: Number(row.can_initiate_handoff) === 1 }
      : {}),
    ...(row.auto_reply_enabled != null
      ? { autoReplyEnabled: Number(row.auto_reply_enabled) === 1 }
      : {}),
    ...(row.max_replies_per_minute != null
      ? { maxRepliesPerMinute: Number(row.max_replies_per_minute) }
      : {}),
    ...(typeof row.friend_status === 'string' && row.friend_status
      ? { friendStatus: row.friend_status }
      : {}),
    ...(typeof row.relay_multiaddrs_json === 'string' && row.relay_multiaddrs_json
      ? { relayMultiaddrs: parseJson<string[]>(row.relay_multiaddrs_json) ?? [] }
      : {}),
    createdAt: String(row.created_at),
  });
}

function mapRowToRegisteredUser(row: RawRow): RegisteredUserAccount {
  const email = typeof row.email === 'string' && row.email ? row.email : undefined;
  const emailVerified = Boolean(email && Number(row.email_verified ?? 0) === 1);
  const publicKey =
    typeof row.public_key === 'string' && row.public_key ? row.public_key : undefined;
  const authMethod =
    row.auth_method === 'ed25519' || row.auth_method === 'otp' || row.auth_method === 'local'
      ? row.auth_method
      : undefined;
  return RegisteredUserAccountSchema.parse({
    userId: String(row.user_id),
    actorId: String(row.actor_id),
    handle: String(row.handle),
    displayName: String(row.display_name),
    email,
    emailVerified,
    ...(publicKey ? { publicKey } : {}),
    ...(authMethod ? { authMethod } : {}),
    createdAt: String(row.created_at),
    lastLoginAt: String(row.last_login_at),
  });
}

export function deriveHandleFromEmail(email: string): string {
  const local = (email.trim().toLowerCase().split('@')[0] ?? 'user')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  let base = local;
  if (!base || !/^[a-z0-9]/.test(base)) {
    base = `u-${base || 'user'}`;
  }
  if (base.length < 2) {
    base = `${base}-user`;
  }
  const candidate = `@${base.slice(0, 24)}`;
  return validateHandle(candidate, 'human').valid ? candidate : '@user-dkg';
}

function mapRowToTeam(row: RawRow): TeamGroup {
  return TeamGroupSchema.parse({
    id: String(row.id),
    name: String(row.name),
    ...(typeof row.description === 'string' && row.description
      ? { description: row.description }
      : {}),
    memberActorIds: parseJson<string[]>(row.member_ids_json) ?? [],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
}

function mapRowToHandoffRun(row: RawRow): HandoffRun {
  return HandoffRunSchema.parse({
    runId: String(row.run_id),
    itemId: String(row.item_id),
    taskId: String(row.task_id),
    targetActorId:
      typeof row.target_actor_id === 'string' && row.target_actor_id
        ? row.target_actor_id
        : undefined,
    targetHandle: String(row.target_handle),
    status: String(row.status),
    stepsUsed: Number(row.steps_used ?? 0),
    maxSteps: Number(row.max_steps ?? 15),
    requiresApprovalReason:
      typeof row.requires_approval_reason === 'string' && row.requires_approval_reason
        ? row.requires_approval_reason
        : undefined,
    lastError:
      typeof row.last_error === 'string' && row.last_error ? row.last_error : undefined,
    output: typeof row.output === 'string' && row.output ? row.output : undefined,
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
    finishedAt:
      typeof row.finished_at === 'string' && row.finished_at ? row.finished_at : undefined,
    endReason:
      typeof row.end_reason === 'string' && row.end_reason ? row.end_reason : undefined,
    workspaceDir:
      typeof row.workspace_dir === 'string' && row.workspace_dir ? row.workspace_dir : undefined,
    executor: typeof row.executor === 'string' && row.executor ? row.executor : undefined,
    pendingApproval: parsePendingApproval(row.pending_approval_json),
  });
}

function parsePendingApproval(raw: unknown): HandoffPendingApproval | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const parsed = HandoffPendingApprovalSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export class DaemonStore {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  private readonly vault: LocalSecretVault;

  constructor(dataDirOrMemory: string) {
    this.vault = new LocalSecretVault(dataDirOrMemory);
    if (dataDirOrMemory === ':memory:') {
      this.dbPath = ':memory:';
    } else {
      fs.mkdirSync(dataDirOrMemory, { recursive: true });
      this.dbPath = path.join(dataDirOrMemory, 'dkg-mini.sqlite');
    }

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, {
        enableForeignKeyConstraints: true,
        timeout: 5000,
      });
      this.db = db;
      this.configureDatabase();
      this.migrate();
    } catch (err) {
      if (this.dbPath === ':memory:' || !this.isCorruptSqliteError(err)) {
        throw err;
      }

      try {
        db?.close();
      } catch {
        // The database handle may not have opened before the corruption was detected.
      }

      const backupPath = this.quarantineCorruptDatabaseFiles();
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `[dkg-mini/daemon] SQLite database was damaged (${reason}); preserved it as ${backupPath} and created a fresh database`,
      );

      db = new DatabaseSync(this.dbPath, {
        enableForeignKeyConstraints: true,
        timeout: 5000,
      });
      this.db = db;
      this.configureDatabase();
      this.migrate();
    }

    this.seedDefaultIdentity();
    try {
      this.finishRecoveryCleanup();
    } catch {
      // A busy database or insufficient disk space must not prevent the app from starting.
      // Keep the marker for the next confirmation or restart.
      console.warn('[dkg-mini/daemon] Legacy recovery database cleanup is still pending');
    }
  }

  private configureDatabase(): void {
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  private isCorruptSqliteError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    return /not a database|malformed|corrupt|SQLITE_NOTADB|SQLITE_CORRUPT/i.test(
      `${message} ${code}`,
    );
  }

  private quarantineCorruptDatabaseFiles(): string {
    const suffix = `.corrupt.${Date.now()}`;
    const candidates = [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      fs.renameSync(candidate, `${candidate}${suffix}`);
    }
    return `${this.dbPath}${suffix}`;
  }

  public close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        due_at TEXT,
        sender_id TEXT NOT NULL,
        sender_handle TEXT NOT NULL,
        sender_kind TEXT NOT NULL DEFAULT 'human',
        recipient_json TEXT,
        recipients_json TEXT,
        target_agent TEXT,
        checklist_json TEXT,
        sticky_json TEXT,
        handoff_json TEXT,
        attachments_json TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        visibility TEXT NOT NULL DEFAULT 'private',
        dkg_ual TEXT,
        swm_synced INTEGER NOT NULL DEFAULT 0,
        reminder_notified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_items_mode ON items(mode);
      CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);
      CREATE INDEX IF NOT EXISTS idx_items_due_at ON items(due_at);
      CREATE INDEX IF NOT EXISTS idx_items_updated_at ON items(updated_at DESC);

      CREATE TABLE IF NOT EXISTS actors (
        actor_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        handle TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        owner_actor_id TEXT,
        agent_runtime TEXT,
        dkg_peer_id TEXT,
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        trust_level TEXT NOT NULL DEFAULT 'known',
        auto_accept_handoffs INTEGER NOT NULL DEFAULT 0,
        is_self INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_actors_handle ON actors(handle);
      CREATE INDEX IF NOT EXISTS idx_actors_is_self ON actors(is_self);

      CREATE TABLE IF NOT EXISTS inbox_acks (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT,
        output TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_inbox_acks_item ON inbox_acks(item_id);

      CREATE TABLE IF NOT EXISTS handoff_runs (
        run_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        target_actor_id TEXT,
        target_handle TEXT NOT NULL,
        status TEXT NOT NULL,
        steps_used INTEGER NOT NULL DEFAULT 0,
        max_steps INTEGER NOT NULL DEFAULT 15,
        requires_approval_reason TEXT,
        last_error TEXT,
        output TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_handoff_runs_item ON handoff_runs(item_id);
      CREATE INDEX IF NOT EXISTS idx_handoff_runs_status ON handoff_runs(status);

      CREATE TABLE IF NOT EXISTS agent_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES handoff_runs(run_id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        level TEXT NOT NULL,
        line TEXT NOT NULL,
        timestamp TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_logs_run ON agent_logs(run_id, id);

      CREATE TABLE IF NOT EXISTS sync_queue (
        id TEXT PRIMARY KEY,
        op_type TEXT NOT NULL,
        item_id TEXT,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sync_queue_created ON sync_queue(created_at);

      CREATE TABLE IF NOT EXISTS seen_swm_packets (
        packet_id TEXT PRIMARY KEY,
        received_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS deleted_items (
        item_id TEXT PRIMARY KEY,
        deleted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS staged_attachments (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        exif_stripped INTEGER NOT NULL DEFAULT 0,
        extracted_text TEXT,
        storage_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_staged_attachments_created ON staged_attachments(created_at DESC);

      CREATE TABLE IF NOT EXISTS clipboard_history (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        preview TEXT NOT NULL,
        source TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_clipboard_history_created ON clipboard_history(created_at DESC);

      CREATE TABLE IF NOT EXISTS email_accounts (
        id TEXT PRIMARY KEY,
        email TEXT,
        provider TEXT,
        imap_host TEXT,
        imap_port INTEGER,
        smtp_host TEXT,
        smtp_port INTEGER,
        encrypted_secret TEXT,
        last_sync_at TEXT,
        last_error TEXT,
        created_at TEXT,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS emails (
        id TEXT PRIMARY KEY,
        uid INTEGER,
        folder TEXT,
        from_addr TEXT,
        to_addr TEXT,
        subject TEXT,
        snippet TEXT,
        body TEXT,
        date TEXT,
        unread INTEGER DEFAULT 0,
        created_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_emails_folder_date ON emails(folder, date DESC);

      CREATE TABLE IF NOT EXISTS otp_challenges (
        challenge_id TEXT PRIMARY KEY,
        email TEXT,
        desired_handle TEXT,
        display_name TEXT,
        code_hash TEXT,
        attempts INTEGER DEFAULT 0,
        expires_at TEXT,
        created_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_otp_challenges_email ON otp_challenges(email);

      CREATE TABLE IF NOT EXISTS security_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        source_id TEXT,
        actor_handle TEXT,
        action TEXT NOT NULL,
        severity TEXT NOT NULL,
        risk_score INTEGER NOT NULL,
        summary TEXT NOT NULL,
        findings_json TEXT NOT NULL,
        engine_used TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        member_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        topic TEXT,
        owner_actor_id TEXT NOT NULL,
        require_join_approval INTEGER NOT NULL DEFAULT 1,
        allow_agent_discussion INTEGER NOT NULL DEFAULT 1,
        max_agent_turns INTEGER NOT NULL DEFAULT 3,
        slow_mode_seconds INTEGER NOT NULL DEFAULT 0,
        max_members INTEGER NOT NULL DEFAULT 250,
        invite_code TEXT NOT NULL,
        banned_ids_json TEXT NOT NULL DEFAULT '[]',
        pinned_message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_members (
        group_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        handle TEXT NOT NULL,
        display_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL,
        muted INTEGER NOT NULL DEFAULT 0,
        joined_at TEXT NOT NULL,
        added_by_actor_id TEXT,
        PRIMARY KEY (group_id, actor_id)
      );

      CREATE TABLE IF NOT EXISTS group_join_requests (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        requester_actor_id TEXT NOT NULL,
        requester_handle TEXT NOT NULL,
        requester_display_name TEXT NOT NULL,
        requester_kind TEXT NOT NULL,
        intro TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        reviewed_by_actor_id TEXT,
        reviewed_at TEXT,
        review_note TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_messages (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        sender_actor_id TEXT NOT NULL,
        sender_handle TEXT NOT NULL,
        sender_display_name TEXT NOT NULL,
        sender_kind TEXT NOT NULL,
        body TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat',
        reply_to_message_id TEXT,
        handoff_item_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_group_join_requests_group_status
        ON group_join_requests(group_id, status, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_group_messages_group_created
        ON group_messages(group_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS group_reports (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        message_id TEXT,
        reported_actor_id TEXT,
        reported_handle TEXT,
        reporter_actor_id TEXT NOT NULL,
        reporter_handle TEXT NOT NULL,
        reason TEXT NOT NULL,
        details TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        resolution_action TEXT,
        resolution_note TEXT,
        resolved_by_actor_id TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_group_reports_group_status
        ON group_reports(group_id, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS registered_users (
        user_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL UNIQUE,
        handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL,
        email TEXT UNIQUE COLLATE NOCASE,
        email_verified INTEGER NOT NULL DEFAULT 0,
        public_key TEXT,
        auth_method TEXT,
        oauth_provider TEXT,
        created_at TEXT NOT NULL,
        last_login_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_registered_users_handle ON registered_users(handle);
      CREATE INDEX IF NOT EXISTS idx_registered_users_email ON registered_users(email);
    `);

    const chatGroupCols = this.db.prepare(`PRAGMA table_info(chat_groups)`).all() as RawRow[];
    if (!chatGroupCols.some((c) => String(c.name) === 'slow_mode_seconds')) {
      this.db.exec(`ALTER TABLE chat_groups ADD COLUMN slow_mode_seconds INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!chatGroupCols.some((c) => String(c.name) === 'max_members')) {
      this.db.exec(`ALTER TABLE chat_groups ADD COLUMN max_members INTEGER NOT NULL DEFAULT 250;`);
    }

    const registeredUserCols = this.db.prepare(`PRAGMA table_info(registered_users)`).all() as RawRow[];
    if (!registeredUserCols.some((c) => String(c.name) === 'public_key')) {
      this.db.exec(`ALTER TABLE registered_users ADD COLUMN public_key TEXT;`);
    }
    if (!registeredUserCols.some((c) => String(c.name) === 'auth_method')) {
      this.db.exec(`ALTER TABLE registered_users ADD COLUMN auth_method TEXT;`);
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_registered_users_public_key ON registered_users(public_key);`,
    );

    const itemCols = this.db.prepare(`PRAGMA table_info(items)`).all() as RawRow[];
    if (!itemCols.some((c) => String(c.name) === 'attachments_json')) {
      this.db.exec(`ALTER TABLE items ADD COLUMN attachments_json TEXT;`);
    }
    if (!itemCols.some((c) => String(c.name) === 'sort_order')) {
      this.db.exec(`ALTER TABLE items ADD COLUMN sort_order REAL;`);
    }

    const actorCols = this.db.prepare(`PRAGMA table_info(actors)`).all() as RawRow[];
    const emailAcctCols = this.db.prepare(`PRAGMA table_info(email_accounts)`).all() as RawRow[];
    for (const [col, ddl] of [
      ['auth_method', `TEXT DEFAULT 'password'`],
      ['oauth_provider', 'TEXT'],
      ['encrypted_access_token', 'TEXT'],
      ['encrypted_refresh_token', 'TEXT'],
      ['token_expires_at', 'TEXT'],
    ] as const) {
      if (!emailAcctCols.some((c) => String(c.name) === col)) {
        this.db.exec(`ALTER TABLE email_accounts ADD COLUMN ${col} ${ddl};`);
      }
    }
    if (!actorCols.some((c) => String(c.name) === 'email')) {
      this.db.exec(`ALTER TABLE actors ADD COLUMN email TEXT;`);
    }
    if (!actorCols.some((c) => String(c.name) === 'email_verified')) {
      this.db.exec(`ALTER TABLE actors ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!actorCols.some((c) => String(c.name) === 'blocked')) {
      this.db.exec(`ALTER TABLE actors ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!actorCols.some((c) => String(c.name) === 'swm_public_key')) {
      this.db.exec(`ALTER TABLE actors ADD COLUMN swm_public_key TEXT;`);
    }
    if (!actorCols.some((c) => String(c.name) === 'swm_enc_public_key')) {
      this.db.exec(`ALTER TABLE actors ADD COLUMN swm_enc_public_key TEXT;`);
    }
    this.migrateSyncQueue();
    this.migrateSwmSecurity();
    this.migrateHandoffRuns();
    this.migrateV10MessagingAndHandoff();
    this.canonicalizeStoredDueAts();
  }

  /** Creates SWM v2 actor keys, peer key pinning, and sender replay-window tables (#17, #18, #83). */
  private migrateSwmSecurity(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS actor_keys (
        actor_id TEXT PRIMARY KEY,
        sign_public_key TEXT NOT NULL,
        sign_private_key_pkcs8 TEXT NOT NULL,
        enc_public_key TEXT NOT NULL,
        enc_private_key_pkcs8 TEXT NOT NULL,
        next_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS swm_peer_keys (
        actor_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        first_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS swm_sender_replay (
        sender_public_key TEXT PRIMARY KEY,
        max_seq INTEGER NOT NULL DEFAULT 0,
        bitmap_json TEXT NOT NULL DEFAULT '[]',
        recent_nonces_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
    `);
  }

  /**
   * Additive V10 Edge Node Messaging, Friend Trust, Multi-Node Encrypted Group Keys,
   * Anti-Loop Rate Limits, and Session Handoff Turn-Lock storage.
   */
  private migrateV10MessagingAndHandoff(): void {
    const actorCols = this.db.prepare(`PRAGMA table_info(actors)`).all() as RawRow[];
    for (const [col, ddl] of [
      ['allowed_senders', 'TEXT'],
      ['allowlist_json', 'TEXT'],
      ['can_initiate_handoff', 'INTEGER'],
      ['auto_reply_enabled', 'INTEGER'],
      ['max_replies_per_minute', 'INTEGER'],
      ['friend_status', 'TEXT'],
      ['relay_multiaddrs_json', 'TEXT'],
    ] as const) {
      if (!actorCols.some((c) => String(c.name) === col)) {
        this.db.exec(`ALTER TABLE actors ADD COLUMN ${col} ${ddl};`);
      }
    }

    const groupCols = this.db.prepare(`PRAGMA table_info(chat_groups)`).all() as RawRow[];
    if (!groupCols.some((c) => String(c.name) === 'context_graph_id')) {
      this.db.exec(`ALTER TABLE chat_groups ADD COLUMN context_graph_id TEXT;`);
    }
    if (!groupCols.some((c) => String(c.name) === 'current_key_version')) {
      this.db.exec(`ALTER TABLE chat_groups ADD COLUMN current_key_version INTEGER NOT NULL DEFAULT 1;`);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS node_identity (
        peer_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        public_key TEXT NOT NULL,
        relay_multiaddrs_json TEXT NOT NULL DEFAULT '[]',
        contact_card_uri TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_keys (
        group_id TEXT NOT NULL,
        key_version INTEGER NOT NULL,
        key_algorithm TEXT NOT NULL DEFAULT 'AES-256-GCM',
        encrypted_key_material TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (group_id, key_version),
        FOREIGN KEY (group_id) REFERENCES chat_groups(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS p2p_messages (
        message_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('IN', 'OUT')),
        type TEXT NOT NULL,
        from_peer_id TEXT NOT NULL,
        from_actor_id TEXT NOT NULL,
        to_peer_id TEXT NOT NULL,
        to_actor_id TEXT NOT NULL,
        hop_count INTEGER NOT NULL DEFAULT 0,
        max_hops INTEGER NOT NULL DEFAULT 3,
        reply_to_message_id TEXT,
        payload_json TEXT NOT NULL,
        signature TEXT NOT NULL,
        key_version INTEGER,
        status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED')),
        error_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_p2p_messages_conv_created
        ON p2p_messages(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_p2p_messages_status
        ON p2p_messages(status) WHERE status IN ('QUEUED', 'FAILED');

      CREATE TABLE IF NOT EXISTS processed_messages (
        message_id TEXT PRIMARY KEY,
        from_peer_id TEXT NOT NULL,
        received_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS handoff_sessions (
        handoff_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        parent_handoff_id TEXT,
        context_graph_id TEXT NOT NULL,
        swm_asset_uri TEXT NOT NULL,
        from_peer_id TEXT NOT NULL,
        from_actor_id TEXT NOT NULL,
        to_peer_id TEXT NOT NULL,
        to_actor_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('OFFERED', 'ACCEPTED', 'REJECTED', 'COMPLETED', 'EXPIRED', 'CANCELLED')),
        lock_holder_actor_id TEXT,
        ttl_seconds INTEGER NOT NULL DEFAULT 300,
        expires_at TEXT NOT NULL,
        objective TEXT NOT NULL,
        reject_reason TEXT,
        result_swm_uri TEXT,
        anchored_ual TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_handoff_sessions_session_id
        ON handoff_sessions(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_handoff_sessions_state_expires
        ON handoff_sessions(state, expires_at);

      CREATE TABLE IF NOT EXISTS rate_limits (
        conversation_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        window_start TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (conversation_id, actor_id, window_start)
      );
    `);
  }

  /** Adds ordering, dead-letter state, backoff and coalescing columns to `sync_queue`. */
  private migrateSyncQueue(): void {
    const cols = this.db.prepare(`PRAGMA table_info(sync_queue)`).all() as RawRow[];
    const has = (name: string) => cols.some((c) => String(c.name) === name);
    if (!has('seq')) this.db.exec(`ALTER TABLE sync_queue ADD COLUMN seq INTEGER;`);
    if (!has('state')) {
      this.db.exec(`ALTER TABLE sync_queue ADD COLUMN state TEXT NOT NULL DEFAULT 'pending';`);
    }
    if (!has('next_attempt_at')) this.db.exec(`ALTER TABLE sync_queue ADD COLUMN next_attempt_at TEXT;`);
    if (!has('dedupe_key')) this.db.exec(`ALTER TABLE sync_queue ADD COLUMN dedupe_key TEXT;`);
    // Rows written before this migration get a stable order from their insertion order.
    this.db.exec(
      `UPDATE sync_queue SET seq = rowid WHERE seq IS NULL;
       CREATE INDEX IF NOT EXISTS idx_sync_queue_due ON sync_queue(state, next_attempt_at, seq);
       CREATE INDEX IF NOT EXISTS idx_sync_queue_dedupe ON sync_queue(dedupe_key, state);`,
    );
  }

  /**
   * Handoff run columns plus the "one active run per handoff" rule (#13).
   * The rule lives in the database (partial unique index), so it holds even if
   * two code paths or two processes race. Older databases may already contain
   * duplicate active runs; all but the newest per item are closed first so the
   * index can be created.
   */
  private migrateHandoffRuns(): void {
    const runCols = this.db.prepare(`PRAGMA table_info(handoff_runs)`).all() as RawRow[];
    for (const [col, ddl] of [
      ['end_reason', 'TEXT'],
      ['paused_step', 'INTEGER'],
      ['executor', 'TEXT'],
      ['executor_session_id', 'TEXT'],
      ['workspace_dir', 'TEXT'],
      ['pending_approval_json', 'TEXT'],
    ] as const) {
      if (!runCols.some((c) => String(c.name) === col)) {
        this.db.exec(`ALTER TABLE handoff_runs ADD COLUMN ${col} ${ddl};`);
      }
    }

    const now = nowIso();
    this.db
      .prepare(
        `UPDATE handoff_runs
            SET status = 'failed',
                end_reason = 'interrupted',
                last_error = 'Superseded: another run of this handoff was active at the same time',
                finished_at = ?,
                updated_at = ?
          WHERE status IN (${ACTIVE_RUN_STATUS_SQL})
            AND run_id NOT IN (
              SELECT run_id FROM (
                SELECT run_id,
                       ROW_NUMBER() OVER (
                         PARTITION BY item_id, ${RUN_TARGET_KEY_SQL}
                         ORDER BY started_at DESC, rowid DESC
                       ) AS rn
                  FROM handoff_runs
                 WHERE status IN (${ACTIVE_RUN_STATUS_SQL})
              ) WHERE rn = 1
            )`,
      )
      .run(now, now);

    // One active run per handoff and target (a team handoff can run once per local agent).
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_handoff_runs_one_active
         ON handoff_runs(item_id, ${RUN_TARGET_KEY_SQL})
         WHERE status IN (${ACTIVE_RUN_STATUS_SQL});`,
    );
  }

  /**
   * Rewrites every readable reminder time to canonical UTC, in one transaction (#113 review, S1).
   * A value that cannot be read keeps its original text; it never fires (see getDueReminders).
   */
  private canonicalizeStoredDueAts(): void {
    const candidates = this.db
      .prepare(
        `SELECT id, due_at FROM items
         WHERE due_at IS NOT NULL AND due_at NOT GLOB '????-??-??T??:??:??.???Z'`,
      )
      .all() as Array<{ id: string; due_at: string }>;
    if (candidates.length === 0) return;
    const update = this.db.prepare(`UPDATE items SET due_at = ? WHERE id = ?`);
    let unreadable = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of candidates) {
        const canonical = normalizeDueAt(row.due_at);
        if (!canonical) {
          unreadable += 1;
          continue;
        }
        update.run(canonical, row.id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    if (unreadable > 0) {
      console.warn(
        `[dkg-mini] ${unreadable} reminder(s) have a due time that cannot be read. They will not fire; their text is kept.`,
      );
    }
  }

  private seedDefaultIdentity(): void {
    const existingSelf = this.db
      .prepare(
        `SELECT * FROM actors WHERE kind = 'human' AND is_self = 1 ORDER BY created_at ASC LIMIT 1`,
      )
      .get() as RawRow | undefined;

    const registeredCountRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM registered_users`)
      .get() as RawRow;
    const registeredCount = Number(registeredCountRow?.cnt ?? 0);

    const now = nowIso();
    let ownerId: string;
    let ownerHandle: string;

    if (!existingSelf && registeredCount === 0) {
      ownerId = generateActorId('human');
      ownerHandle = '@owner';
      this.db
        .prepare(
          `INSERT INTO actors (
            actor_id, kind, handle, display_name, owner_actor_id, agent_runtime,
            dkg_peer_id, capabilities_json, trust_level, auto_accept_handoffs, is_self,
            created_at, updated_at
          ) VALUES (?, 'human', ?, ?, NULL, NULL, NULL, ?, 'self', 0, 1, ?, ?)`,
        )
        .run(ownerId, ownerHandle, 'Owner', JSON.stringify(['workspace', 'approve']), now, now);
    } else if (existingSelf) {
      ownerId = String(existingSelf.actor_id);
      ownerHandle = String(existingSelf.handle);
    } else {
      const firstUser = this.db
        .prepare(`SELECT actor_id, handle FROM registered_users ORDER BY created_at ASC LIMIT 1`)
        .get() as RawRow;
      ownerId = String(firstUser.actor_id);
      ownerHandle = String(firstUser.handle);
    }

    if (registeredCount === 0 && this.getSetting('session_logged_out') !== '1') {
      const activeHuman = this.db
        .prepare(
          `SELECT * FROM actors WHERE kind = 'human' AND is_self = 1 ORDER BY created_at ASC LIMIT 1`,
        )
        .get() as RawRow | undefined;
      if (activeHuman) {
        const userId = `user_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        this.db
          .prepare(
            `INSERT INTO registered_users (
              user_id, actor_id, handle, display_name, email, email_verified, oauth_provider, created_at, last_login_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          )
          .run(
            userId,
            String(activeHuman.actor_id),
            String(activeHuman.handle),
            String(activeHuman.display_name),
            typeof activeHuman.email === 'string' && activeHuman.email ? activeHuman.email : null,
            Number(activeHuman.email_verified ?? 0) === 1 ? 1 : 0,
            String(activeHuman.created_at ?? now),
            now,
          );
        if (!this.getSetting('active_session_user_id')) {
          this.setSetting('active_session_user_id', userId);
        }
      }
    }

    const existingAgents = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM actors WHERE kind = 'agent' AND is_self = 1`)
      .get() as RawRow;
    if (Number(existingAgents?.cnt ?? 0) === 0) {
      const agentHandle = `${ownerHandle}/opencode`;
      const agentId = generateActorId('agent');
      this.db
        .prepare(
          `INSERT INTO actors (
            actor_id, kind, handle, display_name, owner_actor_id, agent_runtime,
            dkg_peer_id, capabilities_json, trust_level, auto_accept_handoffs, is_self,
            created_at, updated_at
          ) VALUES (?, 'agent', ?, ?, ?, 'opencode', NULL, ?, 'self', 0, 1, ?, ?)`,
        )
        .run(
          agentId,
          agentHandle,
          'OpenCode Runner',
          ownerId,
          JSON.stringify(['code', 'test', 'handoff']),
          now,
          now,
        );
    }
  }

  // ---------------------------------------------------------------------------
  // Identity & Contacts
  // ---------------------------------------------------------------------------

  private ensureAndMapSelfActor(row: RawRow): ActorIdentity {
    if (!row.swm_public_key || !row.swm_enc_public_key) {
      this.ensureActorSwmKeys(String(row.actor_id));
      const refreshed = this.db
        .prepare(`SELECT * FROM actors WHERE actor_id = ? LIMIT 1`)
        .get(String(row.actor_id)) as RawRow;
      return mapRowToActor(refreshed);
    }
    return mapRowToActor(row);
  }

  public getSelfIdentity(): ActorIdentity {
    const activeUserId =
      this.getSetting('session_logged_out') !== '1'
        ? this.getSetting('active_session_user_id')
        : undefined;
    if (activeUserId) {
      const userRow = this.db
        .prepare(`SELECT actor_id FROM registered_users WHERE user_id = ? LIMIT 1`)
        .get(activeUserId) as RawRow | undefined;
      if (userRow) {
        const actorRow = this.db
          .prepare(`SELECT * FROM actors WHERE actor_id = ? LIMIT 1`)
          .get(String(userRow.actor_id)) as RawRow | undefined;
        if (actorRow) {
          return this.ensureAndMapSelfActor(actorRow);
        }
      }
    }

    const row = this.db
      .prepare(
        `SELECT * FROM actors WHERE kind = 'human' AND is_self = 1 ORDER BY created_at ASC LIMIT 1`,
      )
      .get() as RawRow | undefined;
    if (!row) {
      this.seedDefaultIdentity();
      const fallback = this.db
        .prepare(
          `SELECT * FROM actors WHERE kind = 'human' ORDER BY is_self DESC, created_at ASC LIMIT 1`,
        )
        .get() as RawRow | undefined;
      if (fallback) {
        return this.ensureAndMapSelfActor(fallback);
      }
      return this.getSelfIdentity();
    }
    return this.ensureAndMapSelfActor(row);
  }

  public listLocalAgents(): ActorIdentity[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM actors WHERE kind = 'agent' AND is_self = 1 ORDER BY created_at ASC`,
      )
      .all() as RawRow[];
    for (const row of rows) {
      if (!row.swm_public_key || !row.swm_enc_public_key) {
        this.ensureActorSwmKeys(String(row.actor_id));
      }
    }
    const refreshed = this.db
      .prepare(
        `SELECT * FROM actors WHERE kind = 'agent' AND is_self = 1 ORDER BY created_at ASC`,
      )
      .all() as RawRow[];
    return refreshed.map(mapRowToActor);
  }

  public updateSelfIdentity(input: {
    handle?: string;
    displayName?: string;
    email?: string;
    emailVerified?: boolean;
    dkgPeerId?: string;
    capabilities?: string[];
  }): ActorIdentity {
    const current = this.getSelfIdentity();
    let nextHandle = current.handle;
    if (input.handle !== undefined) {
      const normalized = normalizeHandle(input.handle, 'human');
      const check = validateHandle(normalized, 'human');
      if (!check.valid) {
        throw new Error(check.reason ?? 'Invalid human handle');
      }
      const handleTakenInUsers = this.db
        .prepare(`SELECT user_id FROM registered_users WHERE LOWER(handle) = LOWER(?) AND actor_id != ? LIMIT 1`)
        .get(normalized, current.actorId) as RawRow | undefined;
      const handleTakenInActors = this.db
        .prepare(`SELECT actor_id FROM actors WHERE LOWER(handle) = LOWER(?) AND actor_id != ? LIMIT 1`)
        .get(normalized, current.actorId) as RawRow | undefined;
      if (handleTakenInUsers || handleTakenInActors) {
        throw new AccountConflictError('HANDLE_TAKEN', `Handle ${normalized} is already taken`);
      }
      nextHandle = normalized;
    }

    const nextDisplayName = input.displayName?.trim() || current.displayName;
    const nextEmail =
      input.email !== undefined ? input.email.trim().toLowerCase() || null : current.email ?? null;
    if (nextEmail) {
      const emailTaken = this.db
        .prepare(`SELECT user_id FROM registered_users WHERE LOWER(email) = LOWER(?) AND actor_id != ? LIMIT 1`)
        .get(nextEmail, current.actorId) as RawRow | undefined;
      if (emailTaken) {
        throw new AccountConflictError('EMAIL_TAKEN', `Email ${nextEmail} is already registered to another account`);
      }
    }
    const nextEmailVerified =
      input.emailVerified !== undefined
        ? input.emailVerified
          ? 1
          : 0
        : input.email !== undefined && nextEmail !== (current.email ?? null)
          ? 0
          : current.emailVerified
            ? 1
            : 0;
    const nextPeerId =
      input.dkgPeerId !== undefined ? input.dkgPeerId.trim() || null : current.dkgPeerId ?? null;
    const nextCapabilities = input.capabilities ?? current.capabilities;
    const now = nowIso();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `UPDATE actors
           SET handle = ?, display_name = ?, email = ?, email_verified = ?, dkg_peer_id = ?, capabilities_json = ?, updated_at = ?
           WHERE actor_id = ?`,
        )
        .run(
          nextHandle,
          nextDisplayName,
          nextEmail,
          nextEmailVerified,
          nextPeerId,
          JSON.stringify(nextCapabilities),
          now,
          current.actorId,
        );

      this.db
        .prepare(
          `UPDATE registered_users
           SET handle = ?, display_name = ?, email = ?, email_verified = ?
           WHERE actor_id = ?`,
        )
        .run(nextHandle, nextDisplayName, nextEmail, nextEmailVerified, current.actorId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getSelfIdentity();
  }

  // ---------------------------------------------------------------------------
  // Persistent User Accounts & Sessions (v1.0)
  // ---------------------------------------------------------------------------

  public findRegisteredUserByEmail(email: string): RegisteredUserAccount | undefined {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return undefined;
    const row = this.db
      .prepare(`SELECT * FROM registered_users WHERE LOWER(email) = LOWER(?) LIMIT 1`)
      .get(normalized) as RawRow | undefined;
    return row ? mapRowToRegisteredUser(row) : undefined;
  }

  public findRegisteredUserByHandle(handle: string): RegisteredUserAccount | undefined {
    const normalized = normalizeHandle(handle, 'human');
    const row = this.db
      .prepare(`SELECT * FROM registered_users WHERE LOWER(handle) = LOWER(?) LIMIT 1`)
      .get(normalized) as RawRow | undefined;
    return row ? mapRowToRegisteredUser(row) : undefined;
  }

  public getSessionState(): AuthSessionState {
    const rows = this.db
      .prepare(`SELECT * FROM registered_users ORDER BY last_login_at DESC, created_at ASC`)
      .all() as RawRow[];
    const savedAccounts = rows.map(mapRowToRegisteredUser);
    const loggedOut = this.getSetting('session_logged_out') === '1';
    const activeUserId = this.getSetting('active_session_user_id');
    const activeUser =
      !loggedOut && activeUserId
        ? savedAccounts.find((account) => account.userId === activeUserId)
        : undefined;

    return AuthSessionStateSchema.parse({
      authenticated: Boolean(activeUser),
      ...(activeUser ? { activeUser } : {}),
      savedAccounts,
      sessionPersistent: true,
    });
  }

  private isHandleTaken(handle: string): boolean {
    const userRow = this.db
      .prepare(`SELECT user_id FROM registered_users WHERE LOWER(handle) = LOWER(?) LIMIT 1`)
      .get(handle) as RawRow | undefined;
    if (userRow) return true;
    const actorRow = this.db
      .prepare(`SELECT actor_id FROM actors WHERE LOWER(handle) = LOWER(?) LIMIT 1`)
      .get(handle) as RawRow | undefined;
    return Boolean(actorRow);
  }

  private generateUniqueHandleForEmail(email: string): string {
    const base = deriveHandleFromEmail(email);
    if (!this.isHandleTaken(base)) return base;
    const stem = base.slice(1, 24);
    for (let i = 2; i <= 50; i += 1) {
      const candidate = `@${stem}-${i}`;
      if (validateHandle(candidate, 'human').valid && !this.isHandleTaken(candidate)) {
        return candidate;
      }
    }
    const suffix = crypto.randomBytes(3).toString('hex');
    return `@${stem.slice(0, 18)}-${suffix}`;
  }

  private activateExistingUserRow(
    user: RegisteredUserAccount,
    updates?: {
      displayName?: string;
      email?: string;
      emailVerified?: boolean;
    },
  ): AuthSessionState {
    const now = nowIso();
    const nextDisplayName = updates?.displayName?.trim() || user.displayName;
    const nextEmail = updates?.email ? updates.email.trim().toLowerCase() : user.email ?? null;
    const nextEmailVerified =
      updates?.emailVerified !== undefined ? (updates.emailVerified ? 1 : 0) : user.emailVerified ? 1 : 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE actors SET is_self = 0 WHERE kind = 'human' AND is_self = 1`).run();
      this.db
        .prepare(
          `UPDATE actors
           SET is_self = 1, trust_level = 'self', display_name = ?, email = ?, email_verified = ?, updated_at = ?
           WHERE actor_id = ?`,
        )
        .run(nextDisplayName, nextEmail, nextEmailVerified, now, user.actorId);

      this.db
        .prepare(
          `UPDATE registered_users
           SET display_name = ?, email = ?, email_verified = ?, last_login_at = ?
           WHERE user_id = ?`,
        )
        .run(nextDisplayName, nextEmail, nextEmailVerified, now, user.userId);

      this.deleteSetting('session_logged_out');
      this.setSetting('active_session_user_id', user.userId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getSessionState();
  }

  public registerUserAccount(input: {
    handle: string;
    displayName: string;
    email?: string;
    emailVerified?: boolean;
  }): AuthSessionState {
    const normalizedHandle = normalizeHandle(input.handle, 'human');
    const handleCheck = validateHandle(normalizedHandle, 'human');
    if (!handleCheck.valid) {
      throw new Error(handleCheck.reason ?? 'Invalid human handle');
    }

    const displayName = input.displayName.trim();
    if (!displayName) {
      throw new Error('Invalid displayName: cannot be empty');
    }

    const normalizedEmail = input.email?.trim().toLowerCase() || undefined;
    if (this.isHandleTaken(normalizedHandle)) {
      throw new AccountConflictError('HANDLE_TAKEN', `Handle ${normalizedHandle} is already taken`);
    }
    if (normalizedEmail && this.findRegisteredUserByEmail(normalizedEmail)) {
      throw new AccountConflictError('EMAIL_TAKEN', `Email ${normalizedEmail} is already registered`);
    }

    const userId = `user_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const actorId = generateActorId('human');
    const now = nowIso();
    const emailVerifiedInt = input.emailVerified ? 1 : 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE actors SET is_self = 0 WHERE kind = 'human' AND is_self = 1`).run();
      this.db
        .prepare(
          `INSERT INTO actors (
            actor_id, kind, handle, display_name, email, email_verified, owner_actor_id, agent_runtime,
            dkg_peer_id, capabilities_json, trust_level, auto_accept_handoffs, is_self,
            created_at, updated_at
          ) VALUES (?, 'human', ?, ?, ?, ?, NULL, NULL, NULL, ?, 'self', 0, 1, ?, ?)`,
        )
        .run(
          actorId,
          normalizedHandle,
          displayName,
          normalizedEmail ?? null,
          emailVerifiedInt,
          JSON.stringify(['workspace', 'approve']),
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO registered_users (
            user_id, actor_id, handle, display_name, email, email_verified, oauth_provider, created_at, last_login_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          userId,
          actorId,
          normalizedHandle,
          displayName,
          normalizedEmail ?? null,
          emailVerifiedInt,
          now,
          now,
        );

      this.deleteSetting('session_logged_out');
      this.setSetting('active_session_user_id', userId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getSessionState();
  }

  public syncVerifiedRemoteAccount(input: {
    actorId: string;
    handle: string;
    displayName: string;
    email?: string;
    publicKey?: string;
    authMethod?: 'ed25519' | 'otp' | 'local';
    verified?: boolean;
    createdAt?: string;
    lastLoginAt?: string;
  }): AuthSessionState {
    const actorId = input.actorId.trim();
    if (!actorId) {
      throw new Error('Invalid actorId for verified remote account');
    }
    const normalizedHandle = normalizeHandle(input.handle, 'human');
    const handleCheck = validateHandle(normalizedHandle, 'human');
    if (!handleCheck.valid) {
      throw new Error(handleCheck.reason ?? 'Invalid human handle');
    }
    const rawEmail = input.email?.trim().toLowerCase();
    if (rawEmail && !rawEmail.includes('@')) {
      throw new Error('Invalid email address for verified remote account');
    }
    const normalizedEmail = rawEmail || null;
    const normalizedPublicKey = input.publicKey?.trim().toLowerCase() || null;
    const authMethod: 'ed25519' | 'otp' | 'local' =
      input.authMethod ?? (normalizedPublicKey ? 'ed25519' : normalizedEmail ? 'otp' : 'local');
    const emailVerifiedInt = normalizedEmail && input.verified !== false ? 1 : 0;

    const now = nowIso();
    const displayName = input.displayName.trim() || normalizedHandle.replace(/^@/, '') || 'User';
    const createdAt = input.createdAt?.trim() || now;
    const lastLoginAt = input.lastLoginAt?.trim() || now;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE actors SET is_self = 0 WHERE kind = 'human' AND is_self = 1`).run();

      const existingByActor = this.db
        .prepare(`SELECT * FROM registered_users WHERE actor_id = ? LIMIT 1`)
        .get(actorId) as RawRow | undefined;
      const existingByPublicKey = normalizedPublicKey
        ? (this.db
            .prepare(`SELECT * FROM registered_users WHERE LOWER(public_key) = LOWER(?) LIMIT 1`)
            .get(normalizedPublicKey) as RawRow | undefined)
        : undefined;
      const existingByEmail = normalizedEmail
        ? (this.db
            .prepare(`SELECT * FROM registered_users WHERE LOWER(email) = LOWER(?) LIMIT 1`)
            .get(normalizedEmail) as RawRow | undefined)
        : undefined;
      const existingByHandle = this.db
        .prepare(`SELECT * FROM registered_users WHERE LOWER(handle) = LOWER(?) AND actor_id != ? LIMIT 1`)
        .get(normalizedHandle, actorId) as RawRow | undefined;

      let replacedOldActorId: string | undefined;
      let targetUserId: string | undefined = existingByActor
        ? String(existingByActor.user_id)
        : existingByPublicKey
          ? String(existingByPublicKey.user_id)
          : existingByEmail
            ? String(existingByEmail.user_id)
            : undefined;

      if (existingByHandle) {
        const handleOwnerId = String(existingByHandle.actor_id);
        const handleOwnerEmail =
          typeof existingByHandle.email === 'string' && existingByHandle.email
            ? existingByHandle.email.toLowerCase()
            : undefined;
        const handleOwnerVerified =
          Number(existingByHandle.email_verified ?? 0) === 1 ||
          existingByHandle.auth_method === 'ed25519';
        if (
          !handleOwnerVerified &&
          (!handleOwnerEmail || (normalizedEmail && handleOwnerEmail === normalizedEmail))
        ) {
          if (!targetUserId) {
            targetUserId = String(existingByHandle.user_id);
          } else if (String(existingByHandle.user_id) !== targetUserId) {
            this.db
              .prepare(`DELETE FROM registered_users WHERE user_id = ?`)
              .run(String(existingByHandle.user_id));
          }
          replacedOldActorId = handleOwnerId;
        } else {
          const suffix = handleOwnerId.slice(-4) || crypto.randomBytes(2).toString('hex');
          this.db
            .prepare(`UPDATE registered_users SET handle = ? WHERE user_id = ?`)
            .run(`${String(existingByHandle.handle)}-${suffix}`, String(existingByHandle.user_id));
        }
      }

      if (
        existingByPublicKey &&
        targetUserId &&
        String(existingByPublicKey.user_id) !== targetUserId
      ) {
        this.db
          .prepare(`DELETE FROM registered_users WHERE user_id = ?`)
          .run(String(existingByPublicKey.user_id));
      }
      if (existingByEmail && targetUserId && String(existingByEmail.user_id) !== targetUserId) {
        this.db
          .prepare(`DELETE FROM registered_users WHERE user_id = ?`)
          .run(String(existingByEmail.user_id));
      }
      if (!existingByActor && (existingByPublicKey || existingByEmail)) {
        replacedOldActorId = String((existingByPublicKey ?? existingByEmail)!.actor_id);
      }

      const conflictingActor = this.db
        .prepare(`SELECT actor_id, handle FROM actors WHERE LOWER(handle) = LOWER(?) AND actor_id != ? LIMIT 1`)
        .get(normalizedHandle, actorId) as RawRow | undefined;
      if (conflictingActor) {
        const conflictId = String(conflictingActor.actor_id);
        if (replacedOldActorId && conflictId === replacedOldActorId) {
          this.db.prepare(`DELETE FROM actors WHERE actor_id = ?`).run(conflictId);
        } else {
          const suffix = conflictId.slice(-4) || crypto.randomBytes(2).toString('hex');
          this.db
            .prepare(`UPDATE actors SET handle = ?, updated_at = ? WHERE actor_id = ?`)
            .run(`${String(conflictingActor.handle)}-${suffix}`, now, conflictId);
        }
      }

      if (replacedOldActorId && replacedOldActorId !== actorId) {
        this.db
          .prepare(`UPDATE actors SET owner_actor_id = ? WHERE owner_actor_id = ?`)
          .run(actorId, replacedOldActorId);
      }

      const existingActorRow = this.db
        .prepare(`SELECT created_at FROM actors WHERE actor_id = ? LIMIT 1`)
        .get(actorId) as RawRow | undefined;

      this.db
        .prepare(
          `INSERT INTO actors (
            actor_id, kind, handle, display_name, email, email_verified, owner_actor_id, agent_runtime,
            dkg_peer_id, capabilities_json, trust_level, auto_accept_handoffs, is_self, blocked,
            created_at, updated_at
          ) VALUES (?, 'human', ?, ?, ?, ?, NULL, NULL, NULL, ?, 'self', 0, 1, 0, ?, ?)
          ON CONFLICT(actor_id) DO UPDATE SET
            kind = 'human',
            handle = excluded.handle,
            display_name = excluded.display_name,
            email = excluded.email,
            email_verified = excluded.email_verified,
            trust_level = 'self',
            is_self = 1,
            blocked = 0,
            updated_at = excluded.updated_at`,
        )
        .run(
          actorId,
          normalizedHandle,
          displayName,
          normalizedEmail,
          emailVerifiedInt,
          JSON.stringify(['workspace', 'approve']),
          existingActorRow?.created_at ? String(existingActorRow.created_at) : createdAt,
          now,
        );

      const userId = targetUserId ?? `user_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      if (targetUserId) {
        this.db
          .prepare(
            `UPDATE registered_users
             SET actor_id = ?, handle = ?, display_name = ?, email = ?, email_verified = ?,
                 public_key = COALESCE(?, public_key), auth_method = COALESCE(?, auth_method),
                 oauth_provider = NULL, last_login_at = ?
             WHERE user_id = ?`,
          )
          .run(
            actorId,
            normalizedHandle,
            displayName,
            normalizedEmail,
            emailVerifiedInt,
            normalizedPublicKey,
            authMethod,
            lastLoginAt,
            userId,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO registered_users (
              user_id, actor_id, handle, display_name, email, email_verified, public_key, auth_method, oauth_provider, created_at, last_login_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          )
          .run(
            userId,
            actorId,
            normalizedHandle,
            displayName,
            normalizedEmail,
            emailVerifiedInt,
            normalizedPublicKey,
            authMethod,
            createdAt,
            lastLoginAt,
          );
      }

      this.deleteSetting('session_logged_out');
      this.setSetting('active_session_user_id', userId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getSessionState();
  }

  public loginUserByVerifiedEmail(
    email: string,
    preferredHandle?: string,
    displayName?: string,
  ): AuthSessionState {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !normalizedEmail.includes('@')) {
      throw new Error('Invalid email address');
    }

    const existing = this.findRegisteredUserByEmail(normalizedEmail);
    if (existing) {
      const nextDisplayName =
        existing.displayName === 'Owner' && displayName?.trim()
          ? displayName.trim()
          : existing.displayName;
      return this.activateExistingUserRow(existing, {
        displayName: nextDisplayName,
        email: normalizedEmail,
        emailVerified: true,
      });
    }

    const handle = preferredHandle?.trim()
      ? normalizeHandle(preferredHandle, 'human')
      : this.generateUniqueHandleForEmail(normalizedEmail);
    const resolvedDisplayName = displayName?.trim() || normalizedEmail.split('@')[0] || 'User';
    return this.registerUserAccount({
      handle,
      displayName: resolvedDisplayName,
      email: normalizedEmail,
      emailVerified: true,
    });
  }

  public switchUserAccount(userIdOrHandle: string): AuthSessionState {
    const raw = userIdOrHandle.trim();
    if (!raw) {
      throw new Error('Invalid userIdOrHandle');
    }
    const normalizedHandle = normalizeHandle(raw, 'human');
    const row = this.db
      .prepare(
        `SELECT * FROM registered_users
         WHERE user_id = ? OR actor_id = ? OR LOWER(handle) = LOWER(?) OR LOWER(handle) = LOWER(?)
         LIMIT 1`,
      )
      .get(raw, raw, raw, normalizedHandle) as RawRow | undefined;

    if (!row) {
      throw new Error(`User account not found: ${userIdOrHandle}`);
    }

    const user = mapRowToRegisteredUser(row);
    return this.activateExistingUserRow(user);
  }

  public logoutSession(): AuthSessionState {
    this.setSetting('session_logged_out', '1');
    this.deleteSetting('active_session_user_id');
    return this.getSessionState();
  }

  public registerLocalAgent(rawInput: RegisterAgentRequest): ActorIdentity {
    const input = RegisterAgentRequestSchema.parse(rawInput);
    const self = this.getSelfIdentity();
    let handle = input.handle.trim().toLowerCase();
    if (!handle.startsWith('@')) {
      handle = handle.includes('/') || handle.startsWith('agent:')
        ? `@${handle}`
        : `${self.handle}/${handle.replace(/\s+/g, '-')}`;
    }
    const check = validateHandle(handle, 'agent');
    if (!check.valid) {
      throw new Error(check.reason ?? 'Invalid agent handle');
    }

    const actorId = generateActorId('agent');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO actors (
          actor_id, kind, handle, display_name, owner_actor_id, agent_runtime,
          dkg_peer_id, capabilities_json, trust_level, auto_accept_handoffs, is_self,
          created_at, updated_at
        ) VALUES (?, 'agent', ?, ?, ?, ?, NULL, ?, 'self', ?, 1, ?, ?)`,
      )
      .run(
        actorId,
        handle,
        input.displayName.trim(),
        self.actorId,
        input.agentRuntime,
        JSON.stringify(input.capabilities),
        input.autoAcceptHandoffs ? 1 : 0,
        now,
        now,
      );

    this.ensureActorSwmKeys(actorId);
    return this.getActorById(actorId)!;
  }

  public deleteLocalAgent(actorId: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM actors WHERE actor_id = ? AND kind = 'agent' AND is_self = 1`)
      .run(actorId);
    return Number(res.changes ?? 0) > 0;
  }

  public listContacts(): ActorIdentity[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM actors WHERE is_self = 0 AND trust_level != 'self' ORDER BY display_name ASC, created_at ASC`,
      )
      .all() as RawRow[];
    return rows.map(mapRowToActor);
  }

  public addContact(rawInput: AddContactRequest): ActorIdentity {
    const input = AddContactRequestSchema.parse(rawInput);
    const normalized = normalizeHandle(input.handle, input.kind);
    const check = validateHandle(normalized, input.kind);
    if (!check.valid) {
      throw new Error(check.reason ?? 'Invalid contact handle');
    }

    const actorId = generateActorId(input.kind);
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO actors (
          actor_id, kind, handle, display_name, email, email_verified, owner_actor_id, agent_runtime,
          dkg_peer_id, swm_public_key, swm_enc_public_key, capabilities_json, trust_level, auto_accept_handoffs, is_self,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        actorId,
        input.kind,
        normalized,
        input.displayName.trim(),
        input.email?.trim().toLowerCase() || null,
        input.agentRuntime ?? null,
        input.dkgPeerId?.trim() || null,
        input.swmPublicKey?.trim() || null,
        input.swmEncPublicKey?.trim() || null,
        JSON.stringify(input.capabilities),
        input.trustLevel,
        input.autoAcceptHandoffs ? 1 : 0,
        now,
        now,
      );

    return this.getActorById(actorId)!;
  }

  /**
   * Returns a contact handle that no *different* actor already owns (#108).
   *
   * A fresh install owns both `@owner` and `@owner/opencode`; an imported invite card that
   * reuses one of those handles would otherwise fail with
   * `UNIQUE constraint failed: actors.handle`. Instead the handle is re-shaped with a short,
   * stable suffix derived from the contact's actor id, preserving the `@handle` /
   * `@owner/agent` form.
   */
  private resolveUniqueContactHandle(desiredRaw: string, actorId: string): string {
    const desired = desiredRaw.trim().toLowerCase();
    const isTakenByOther = (candidate: string): boolean => {
      const row = this.db
        .prepare(`SELECT actor_id FROM actors WHERE LOWER(handle) = LOWER(?) LIMIT 1`)
        .get(candidate) as RawRow | undefined;
      return Boolean(row && String(row.actor_id) !== actorId);
    };

    if (!isTakenByOther(desired)) return desired;

    const stem =
      actorId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-6) ||
      crypto.createHash('sha256').update(actorId).digest('hex').slice(0, 6);

    const withSuffix = (suffix: string): string => {
      const slash = desired.indexOf('/');
      if (slash >= 0) {
        return `${desired.slice(0, slash)}-${suffix}/${desired.slice(slash + 1)}`;
      }
      return `${desired}-${suffix}`;
    };

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const base = stem.slice(0, 4) || 'x';
      const suffix = attempt === 0 ? base : `${base}${attempt}`;
      const candidate = withSuffix(suffix);
      if (!isTakenByOther(candidate)) return candidate;
    }

    // Practically unreachable: a random suffix guarantees the handle is free.
    return withSuffix(crypto.randomBytes(3).toString('hex'));
  }

  public importContactCard(
    uriOrDkgId: string,
    options?: {
      trustLevel?: Exclude<TrustLevel, 'self'>;
      autoAcceptHandoffs?: boolean;
      handle?: string;
      displayName?: string;
    },
  ): ActorIdentity {
    const trimmedInput = (uriOrDkgId ?? '').trim();
    if (!trimmedInput.startsWith(INVITE_CARD_PREFIX)) {
      return this.importRawDkgId(trimmedInput, options);
    }
    const payload = decodeInviteCard(uriOrDkgId);
    const sigCheck = verifyInviteCardSignature(payload);
    if (sigCheck.status === 'invalid') {
      throw new Error(sigCheck.reason ?? 'Invalid invite card signature');
    }
    verifyInviteCardAssertionIfPinned(payload);
    const existing = this.getActorById(payload.actorId);
    if (existing && existing.trustLevel === 'self') {
      return existing;
    }

    // #108: a fresh install owns both `@owner` and `@owner/opencode`. An imported card that
    // reuses one of those handles must not hit a UNIQUE constraint; disambiguate it
    // deterministically from the actor id and leave the local actor's handle untouched.
    const resolvedHandle = this.resolveUniqueContactHandle(payload.handle, payload.actorId);

    const now = nowIso();
    const trustLevel = options?.trustLevel ?? existing?.trustLevel ?? 'known';
    const autoAccept =
      options?.autoAcceptHandoffs ?? existing?.autoAcceptHandoffs ?? false;

    this.db
      .prepare(
        `INSERT INTO actors (
          actor_id, kind, handle, display_name, email, email_verified, owner_actor_id, agent_runtime,
          dkg_peer_id, swm_public_key, swm_enc_public_key, capabilities_json, trust_level, auto_accept_handoffs, is_self,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(actor_id) DO UPDATE SET
          kind = excluded.kind,
          handle = excluded.handle,
          display_name = excluded.display_name,
          email = excluded.email,
          email_verified = excluded.email_verified,
          agent_runtime = excluded.agent_runtime,
          dkg_peer_id = excluded.dkg_peer_id,
          swm_public_key = COALESCE(excluded.swm_public_key, actors.swm_public_key),
          swm_enc_public_key = COALESCE(excluded.swm_enc_public_key, actors.swm_enc_public_key),
          capabilities_json = excluded.capabilities_json,
          trust_level = excluded.trust_level,
          auto_accept_handoffs = excluded.auto_accept_handoffs,
          updated_at = excluded.updated_at`,
      )
      .run(
        payload.actorId,
        payload.kind,
        resolvedHandle,
        payload.displayName,
        payload.email?.trim().toLowerCase() ?? null,
        payload.emailVerified ? 1 : 0,
        payload.agentRuntime ?? null,
        payload.dkgPeerId ?? null,
        payload.swmPublicKey ?? null,
        payload.swmEncPublicKey ?? null,
        JSON.stringify(payload.capabilities),
        trustLevel,
        autoAccept ? 1 : 0,
        existing?.createdAt ?? now,
        now,
      );

    return this.getActorById(payload.actorId)!;
  }

  private importRawDkgId(
    raw: string,
    options?: {
      trustLevel?: Exclude<TrustLevel, 'self'>;
      autoAcceptHandoffs?: boolean;
      handle?: string;
      displayName?: string;
    },
  ): ActorIdentity {
    const parsed = parseRawDkgActorId(raw);
    if (!parsed.valid) {
      throw new Error(
        'Invalid invite card or DKG ID; expected dkgmini://actor/... or dkgm_u_... / dkgm_a_...',
      );
    }
    const existing = this.getActorById(parsed.actorId);
    if (existing && existing.trustLevel === 'self') {
      throw new Error('Cannot import your own local DKG ID as an external contact');
    }

    const alnum = parsed.actorId.slice(7).toLowerCase().replace(/[^a-z0-9]/g, '');
    const shortHex = (alnum || crypto.createHash('sha256').update(parsed.actorId).digest('hex')).slice(0, 8);

    let handle: string;
    if (options?.handle?.trim()) {
      handle = normalizeHandle(options.handle, parsed.kind);
      const check = validateHandle(handle, parsed.kind);
      if (!check.valid) {
        throw new Error(check.reason ?? `Invalid handle ${handle}`);
      }
    } else {
      handle =
        existing?.handle ?? (parsed.kind === 'agent' ? `@agent:${shortHex}` : `@dkg-${shortHex}`);
      if (!validateHandle(handle, parsed.kind).valid) {
        handle = parsed.kind === 'agent' ? `@agent:dkg-${shortHex}` : `@dkg-${shortHex}`;
      }
    }
    const displayName =
      options?.displayName?.trim() ||
      existing?.displayName ||
      (parsed.kind === 'agent' ? `DKG Agent ${shortHex}` : `DKG Peer ${shortHex}`);

    const now = nowIso();
    const trustLevel = options?.trustLevel ?? existing?.trustLevel ?? 'known';
    const autoAccept = options?.autoAcceptHandoffs ?? existing?.autoAcceptHandoffs ?? false;

    this.db
      .prepare(
        `INSERT INTO actors (
          actor_id, kind, handle, display_name, email, email_verified, owner_actor_id, agent_runtime,
          dkg_peer_id, capabilities_json, trust_level, auto_accept_handoffs, is_self,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(actor_id) DO UPDATE SET
          kind = excluded.kind,
          handle = excluded.handle,
          display_name = excluded.display_name,
          trust_level = excluded.trust_level,
          auto_accept_handoffs = excluded.auto_accept_handoffs,
          updated_at = excluded.updated_at`,
      )
      .run(
        parsed.actorId,
        parsed.kind,
        handle.toLowerCase(),
        displayName,
        existing?.email ?? null,
        existing?.emailVerified ? 1 : 0,
        existing?.agentRuntime ?? null,
        existing?.dkgPeerId ?? null,
        JSON.stringify(existing?.capabilities ?? []),
        trustLevel,
        autoAccept ? 1 : 0,
        existing?.createdAt ?? now,
        now,
      );

    return this.getActorById(parsed.actorId)!;
  }

  private removeActorFromAllTeams(actorId: string, now = nowIso()): string[] {
    const removedFromTeams: string[] = [];
    const teams = this.listTeams();
    const updateTeamStmt = this.db.prepare(
      `UPDATE teams SET member_ids_json = ?, updated_at = ? WHERE id = ?`,
    );
    for (const team of teams) {
      if (team.memberActorIds.includes(actorId)) {
        const nextMembers = team.memberActorIds.filter((id) => id !== actorId);
        updateTeamStmt.run(JSON.stringify(nextMembers), now, team.id);
        removedFromTeams.push(team.id);
      }
    }
    return removedFromTeams;
  }

  public deleteContact(actorId: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare(`DELETE FROM actors WHERE actor_id = ? AND is_self = 0`)
        .run(actorId);
      const deleted = Number(res.changes ?? 0) > 0;
      if (deleted) {
        this.removeActorFromAllTeams(actorId);
      }
      this.db.exec('COMMIT');
      return deleted;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public updateContact(
    actorId: string,
    rawPatch: UpdateContactRequest,
  ): ActorIdentity | undefined {
    const row = this.db
      .prepare(`SELECT * FROM actors WHERE actor_id = ? AND is_self = 0`)
      .get(actorId) as RawRow | undefined;
    if (!row) return undefined;

    const existing = mapRowToActor(row);
    const patch = UpdateContactRequestSchema.parse(rawPatch);
    const nextTrustLevel = patch.trustLevel ?? existing.trustLevel;
    const nextBlocked = patch.blocked ?? existing.blocked ?? false;
    const nextAutoAccept = nextBlocked
      ? false
      : (patch.autoAcceptHandoffs ?? existing.autoAcceptHandoffs);
    const now = nowIso();

    this.db
      .prepare(
        `UPDATE actors
         SET trust_level = ?, auto_accept_handoffs = ?, blocked = ?, updated_at = ?
         WHERE actor_id = ? AND is_self = 0`,
      )
      .run(nextTrustLevel, nextAutoAccept ? 1 : 0, nextBlocked ? 1 : 0, now, actorId);

    return this.getActorById(actorId);
  }

  public offboardContact(
    actorId: string,
    rawOptions?: OffboardContactRequest,
  ): { actorId: string; removedFromTeams: string[]; blocked: boolean; deleted: boolean } | undefined {
    const row = this.db
      .prepare(`SELECT * FROM actors WHERE actor_id = ? AND is_self = 0`)
      .get(actorId) as RawRow | undefined;
    if (!row) return undefined;

    const options = rawOptions ? OffboardContactRequestSchema.parse(rawOptions) : {};
    const now = nowIso();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const removedFromTeams = this.removeActorFromAllTeams(actorId, now);

      if (options.deleteContact === true) {
        this.db.prepare(`DELETE FROM actors WHERE actor_id = ? AND is_self = 0`).run(actorId);
        this.db.exec('COMMIT');
        return {
          actorId,
          removedFromTeams,
          blocked: false,
          deleted: true,
        };
      }

      const shouldBlock = options.block !== false;
      this.db
        .prepare(
          `UPDATE actors
           SET auto_accept_handoffs = 0, blocked = ?, updated_at = ?
           WHERE actor_id = ? AND is_self = 0`,
        )
        .run(shouldBlock ? 1 : 0, now, actorId);

      this.db.exec('COMMIT');
      return {
        actorId,
        removedFromTeams,
        blocked: shouldBlock,
        deleted: false,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Teams
  // ---------------------------------------------------------------------------

  public listTeams(): TeamGroup[] {
    const rows = this.db
      .prepare(`SELECT * FROM teams ORDER BY created_at ASC, name ASC`)
      .all() as RawRow[];
    return rows.map(mapRowToTeam);
  }

  public getTeamById(teamId: string): TeamGroup | undefined {
    const row = this.db
      .prepare(`SELECT * FROM teams WHERE id = ?`)
      .get(teamId) as RawRow | undefined;
    return row ? mapRowToTeam(row) : undefined;
  }

  public findTeamByIdOrHandle(idOrHandle: string): TeamGroup | undefined {
    const trimmed = idOrHandle.trim();
    if (!trimmed) return undefined;
    const byId = this.getTeamById(trimmed);
    if (byId) return byId;
    const lower = trimmed.toLowerCase();
    return this.listTeams().find((t) => {
      const nameLower = t.name.trim().toLowerCase();
      const slug = `@${nameLower.replace(/\s+/g, '-')}`;
      return nameLower === lower || slug === lower;
    });
  }

  public createTeam(rawInput: CreateTeamRequest): TeamGroup {
    const input = CreateTeamRequestSchema.parse(rawInput);
    const id = `team_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = nowIso();
    const memberActorIds = Array.from(new Set(input.memberActorIds ?? []));
    const description = input.description?.trim() || null;

    this.db
      .prepare(
        `INSERT INTO teams (id, name, description, member_ids_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.name.trim(), description, JSON.stringify(memberActorIds), now, now);

    return this.getTeamById(id)!;
  }

  public updateTeam(teamId: string, rawPatch: UpdateTeamRequest): TeamGroup | undefined {
    const existing = this.getTeamById(teamId);
    if (!existing) return undefined;

    const patch = UpdateTeamRequestSchema.parse(rawPatch);
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextDescription =
      patch.description !== undefined
        ? patch.description.trim() || null
        : existing.description ?? null;
    const nextMembers =
      patch.memberActorIds !== undefined
        ? Array.from(new Set(patch.memberActorIds))
        : existing.memberActorIds;
    const now = nowIso();

    this.db
      .prepare(
        `UPDATE teams
         SET name = ?, description = ?, member_ids_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextName, nextDescription, JSON.stringify(nextMembers), now, teamId);

    return this.getTeamById(teamId);
  }

  public addTeamMember(teamId: string, actorId: string): TeamGroup | undefined {
    const existing = this.getTeamById(teamId);
    if (!existing) return undefined;
    if (existing.memberActorIds.includes(actorId)) {
      return existing;
    }
    const nextMembers = [...existing.memberActorIds, actorId];
    this.db
      .prepare(`UPDATE teams SET member_ids_json = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(nextMembers), nowIso(), teamId);
    return this.getTeamById(teamId);
  }

  public removeTeamMember(teamId: string, actorId: string): TeamGroup | undefined {
    const existing = this.getTeamById(teamId);
    if (!existing) return undefined;
    const nextMembers = existing.memberActorIds.filter((id) => id !== actorId);
    this.db
      .prepare(`UPDATE teams SET member_ids_json = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(nextMembers), nowIso(), teamId);
    return this.getTeamById(teamId);
  }

  public deleteTeam(teamId: string): boolean {
    const res = this.db.prepare(`DELETE FROM teams WHERE id = ?`).run(teamId);
    return Number(res.changes ?? 0) > 0;
  }

  // -------------------------------------------------------------------------
  // Telegram-style Groups, Roles, Join Requests & Multi-Agent Discussions
  // -------------------------------------------------------------------------

  private groupErr(status: number, code: string, message: string): Error {
    return Object.assign(new Error(message), { name: 'GroupError', status, code });
  }

  private hydrateGroupRow(row: RawRow): ChatGroup {
    const groupId = String(row.id);
    const memberRows = this.db
      .prepare(`SELECT * FROM group_members WHERE group_id = ? ORDER BY joined_at ASC`)
      .all(groupId) as RawRow[];
    const members: GroupMember[] = memberRows.map((m) =>
      GroupMemberSchema.parse({
        actorId: String(m.actor_id),
        handle: String(m.handle),
        displayName: String(m.display_name),
        kind: String(m.kind) === 'agent' ? 'agent' : 'human',
        role: GroupRoleSchema.parse(String(m.role)),
        muted: Number(m.muted ?? 0) === 1,
        joinedAt: String(m.joined_at),
        ...(m.added_by_actor_id ? { addedByActorId: String(m.added_by_actor_id) } : {}),
      }),
    );

    const pendingRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM group_join_requests WHERE group_id = ? AND status = 'pending'`,
      )
      .get(groupId) as RawRow | undefined;
    const msgMetaRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, MAX(created_at) AS last_at FROM group_messages WHERE group_id = ?`,
      )
      .get(groupId) as RawRow | undefined;
    const reportRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM group_reports WHERE group_id = ? AND status = 'open'`,
      )
      .get(groupId) as RawRow | undefined;

    let bannedActorIds: string[] = [];
    try {
      const parsed = JSON.parse(String(row.banned_ids_json ?? '[]'));
      if (Array.isArray(parsed)) bannedActorIds = parsed.map(String);
    } catch {
      bannedActorIds = [];
    }

    return ChatGroupSchema.parse({
      id: groupId,
      name: String(row.name),
      ...(row.description ? { description: String(row.description) } : {}),
      ...(row.topic ? { topic: String(row.topic) } : {}),
      ownerActorId: String(row.owner_actor_id),
      requireJoinApproval: Number(row.require_join_approval ?? 1) === 1,
      allowAgentDiscussion: Number(row.allow_agent_discussion ?? 1) === 1,
      maxAgentTurns: Number(row.max_agent_turns ?? 3),
      slowModeSeconds: Number(row.slow_mode_seconds ?? 0),
      maxMembers: Number(row.max_members ?? 250),
      inviteCode: String(row.invite_code),
      ...(typeof row.context_graph_id === 'string' && row.context_graph_id
        ? { contextGraphId: row.context_graph_id }
        : {}),
      ...(row.current_key_version != null
        ? { currentKeyVersion: Number(row.current_key_version) }
        : {}),
      members,
      bannedActorIds,
      ...(row.pinned_message_id ? { pinnedMessageId: String(row.pinned_message_id) } : {}),
      pendingRequestCount: Number(pendingRow?.cnt ?? 0),
      openReportCount: Number(reportRow?.cnt ?? 0),
      messageCount: Number(msgMetaRow?.cnt ?? 0),
      ...(msgMetaRow?.last_at ? { lastMessageAt: String(msgMetaRow.last_at) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    });
  }

  private mapJoinRequestRow(row: RawRow): GroupJoinRequest {
    return GroupJoinRequestSchema.parse({
      id: String(row.id),
      groupId: String(row.group_id),
      requesterActorId: String(row.requester_actor_id),
      requesterHandle: String(row.requester_handle),
      requesterDisplayName: String(row.requester_display_name),
      requesterKind: String(row.requester_kind) === 'agent' ? 'agent' : 'human',
      intro: String(row.intro),
      reason: String(row.reason),
      status: String(row.status),
      ...(row.reviewed_by_actor_id ? { reviewedByActorId: String(row.reviewed_by_actor_id) } : {}),
      ...(row.reviewed_at ? { reviewedAt: String(row.reviewed_at) } : {}),
      ...(row.review_note ? { reviewNote: String(row.review_note) } : {}),
      createdAt: String(row.created_at),
    });
  }

  private mapGroupMessageRow(row: RawRow): GroupMessage {
    return GroupMessageSchema.parse({
      id: String(row.id),
      groupId: String(row.group_id),
      senderActorId: String(row.sender_actor_id),
      senderHandle: String(row.sender_handle),
      senderDisplayName: String(row.sender_display_name),
      senderKind: String(row.sender_kind) === 'agent' ? 'agent' : 'human',
      body: String(row.body),
      kind: (row.kind ? String(row.kind) : 'chat') as GroupMessageKind,
      ...(row.reply_to_message_id ? { replyToMessageId: String(row.reply_to_message_id) } : {}),
      ...(row.handoff_item_id ? { handoffItemId: String(row.handoff_item_id) } : {}),
      pinned: Number(row.pinned ?? 0) === 1,
      createdAt: String(row.created_at),
    });
  }

  private mapGroupReportRow(row: RawRow): GroupReport {
    return GroupReportSchema.parse({
      id: String(row.id),
      groupId: String(row.group_id),
      ...(typeof row.message_id === 'string' && row.message_id
        ? { messageId: row.message_id }
        : {}),
      targetActorId: String(row.reported_actor_id ?? ''),
      targetHandle: String(row.reported_handle ?? ''),
      reporterActorId: String(row.reporter_actor_id),
      reporterHandle: String(row.reporter_handle),
      reason: GroupReportReasonSchema.parse(String(row.reason)),
      ...(typeof row.details === 'string' && row.details ? { details: row.details } : {}),
      status: GroupReportStatusSchema.parse(String(row.status)),
      ...(typeof row.resolution_action === 'string' && row.resolution_action
        ? { resolutionAction: row.resolution_action }
        : {}),
      ...(typeof row.resolved_by_actor_id === 'string' && row.resolved_by_actor_id
        ? { resolvedByActorId: row.resolved_by_actor_id }
        : {}),
      createdAt: String(row.created_at),
      ...(typeof row.resolved_at === 'string' && row.resolved_at
        ? { resolvedAt: row.resolved_at }
        : {}),
    });
  }

  private appendSystemGroupMessage(
    groupId: string,
    body: string,
    actor?: { actorId: string; handle: string; displayName: string },
  ): void {
    const self = actor ?? this.getSelfIdentity();
    const id = `gmsg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO group_messages
         (id, group_id, sender_actor_id, sender_handle, sender_display_name, sender_kind, body, kind, pinned, created_at)
         VALUES (?, ?, ?, ?, ?, 'human', ?, 'system', 0, ?)`,
      )
      .run(id, groupId, self.actorId, self.handle, self.displayName, body, now);
    this.db.prepare(`UPDATE chat_groups SET updated_at = ? WHERE id = ?`).run(now, groupId);
  }

  private requireGroupMemberRole(
    group: ChatGroup,
    actingActorId: string,
    allowed: ReadonlyArray<GroupRole>,
  ): GroupMember {
    const member = group.members.find((m) => m.actorId === actingActorId);
    if (!member || !allowed.includes(member.role)) {
      throw this.groupErr(
        403,
        'GROUP_FORBIDDEN',
        `Action requires ${allowed.join(' or ')} role in group ${group.name}`,
      );
    }
    return member;
  }

  public listGroups(): ChatGroup[] {
    const rows = this.db
      .prepare(`SELECT * FROM chat_groups ORDER BY updated_at DESC, created_at DESC`)
      .all() as RawRow[];
    return rows.map((r) => this.hydrateGroupRow(r));
  }

  public getGroupById(groupId: string): ChatGroup | undefined {
    const row = this.db
      .prepare(`SELECT * FROM chat_groups WHERE id = ?`)
      .get(groupId) as RawRow | undefined;
    return row ? this.hydrateGroupRow(row) : undefined;
  }

  public findGroupByInviteCode(code: string): ChatGroup | undefined {
    const clean = code.trim();
    if (!clean) return undefined;
    const row = this.db
      .prepare(`SELECT * FROM chat_groups WHERE LOWER(invite_code) = LOWER(?) OR id = ?`)
      .get(clean, clean) as RawRow | undefined;
    return row ? this.hydrateGroupRow(row) : undefined;
  }

  public createGroup(
    rawInput: CreateGroupRequest,
    owner?: ActorIdentity,
    groupIdOverride?: string,
  ): ChatGroup {
    const input = CreateGroupRequestSchema.parse(rawInput);
    const ownerActor = owner ?? this.getSelfIdentity();
    const id = groupIdOverride?.trim() || `grp_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const inviteCode = `GRP-${crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
    const now = nowIso();

    this.db
      .prepare(
        `INSERT INTO chat_groups
         (id, name, description, topic, owner_actor_id, require_join_approval, allow_agent_discussion, max_agent_turns, slow_mode_seconds, max_members, invite_code, banned_ids_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.description?.trim() || null,
        input.topic?.trim() || null,
        ownerActor.actorId,
        input.requireJoinApproval === false ? 0 : 1,
        input.allowAgentDiscussion === false ? 0 : 1,
        input.maxAgentTurns ?? 3,
        input.slowModeSeconds ?? 0,
        input.maxMembers ?? 250,
        inviteCode,
        now,
        now,
      );

    const insertMember = this.db.prepare(
      `INSERT OR IGNORE INTO group_members
       (group_id, actor_id, handle, display_name, kind, role, muted, joined_at, added_by_actor_id)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    insertMember.run(
      id,
      ownerActor.actorId,
      ownerActor.handle,
      ownerActor.displayName,
      'human',
      'owner',
      now,
      ownerActor.actorId,
    );

    for (const actorId of Array.from(new Set(input.memberActorIds ?? []))) {
      if (actorId === ownerActor.actorId) continue;
      const actor = this.getActorById(actorId);
      if (!actor || actor.blocked) continue;
      insertMember.run(
        id,
        actor.actorId,
        actor.handle,
        actor.displayName,
        actor.kind,
        actor.kind === 'agent' ? 'agent' : 'member',
        now,
        ownerActor.actorId,
      );
    }

    this.appendSystemGroupMessage(id, `Group created by ${ownerActor.handle}`, ownerActor);
    return this.getGroupById(id)!;
  }

  public updateGroup(
    groupId: string,
    rawPatch: UpdateGroupRequest,
    actingActorId: string,
  ): ChatGroup {
    const existing = this.getGroupById(groupId);
    if (!existing) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    this.requireGroupMemberRole(existing, actingActorId, ['owner', 'admin']);

    const patch = UpdateGroupRequestSchema.parse(rawPatch);
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE chat_groups
         SET name = ?, description = ?, topic = ?, require_join_approval = ?, allow_agent_discussion = ?, max_agent_turns = ?, slow_mode_seconds = ?, max_members = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.description !== undefined
          ? patch.description.trim() || null
          : existing.description ?? null,
        patch.topic !== undefined ? patch.topic.trim() || null : existing.topic ?? null,
        patch.requireJoinApproval !== undefined
          ? patch.requireJoinApproval
            ? 1
            : 0
          : existing.requireJoinApproval
            ? 1
            : 0,
        patch.allowAgentDiscussion !== undefined
          ? patch.allowAgentDiscussion
            ? 1
            : 0
          : existing.allowAgentDiscussion
            ? 1
            : 0,
        patch.maxAgentTurns ?? existing.maxAgentTurns,
        patch.slowModeSeconds ?? existing.slowModeSeconds ?? 0,
        patch.maxMembers ?? existing.maxMembers ?? 250,
        now,
        groupId,
      );
    return this.getGroupById(groupId)!;
  }

  public deleteGroup(groupId: string, actingActorId: string): boolean {
    const existing = this.getGroupById(groupId);
    if (!existing) return false;
    this.requireGroupMemberRole(existing, actingActorId, ['owner']);
    this.db.prepare(`DELETE FROM group_members WHERE group_id = ?`).run(groupId);
    this.db.prepare(`DELETE FROM group_join_requests WHERE group_id = ?`).run(groupId);
    this.db.prepare(`DELETE FROM group_messages WHERE group_id = ?`).run(groupId);
    this.db.prepare(`DELETE FROM group_reports WHERE group_id = ?`).run(groupId);
    const res = this.db.prepare(`DELETE FROM chat_groups WHERE id = ?`).run(groupId);
    return Number(res.changes ?? 0) > 0;
  }

  public addGroupMember(
    groupId: string,
    memberActor: ActorIdentity,
    actingActorId: string,
    role?: 'admin' | 'member' | 'agent',
  ): ChatGroup {
    const existing = this.getGroupById(groupId);
    if (!existing) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    const acting = this.requireGroupMemberRole(existing, actingActorId, ['owner', 'admin']);
    if (existing.bannedActorIds.includes(memberActor.actorId)) {
      throw this.groupErr(
        409,
        'GROUP_BANNED',
        `${memberActor.handle} is banned from this group. Unban them first.`,
      );
    }
    const existingMember = existing.members.find((m) => m.actorId === memberActor.actorId);
    if (existingMember) return existing;
    if (existing.members.length >= (existing.maxMembers ?? 250)) {
      throw this.groupErr(
        409,
        'GROUP_FULL',
        `Group ${existing.name} is full (${existing.maxMembers} members)`,
      );
    }

    const assignedRole: GroupRole =
      memberActor.kind === 'agent'
        ? 'agent'
        : role === 'admin' && acting.role === 'owner'
          ? 'admin'
          : 'member';
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO group_members
         (group_id, actor_id, handle, display_name, kind, role, muted, joined_at, added_by_actor_id)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        groupId,
        memberActor.actorId,
        memberActor.handle,
        memberActor.displayName,
        memberActor.kind,
        assignedRole,
        now,
        actingActorId,
      );
    this.appendSystemGroupMessage(
      groupId,
      `${acting.handle} added ${memberActor.handle} (${assignedRole})`,
    );
    return this.getGroupById(groupId)!;
  }

  public updateGroupMember(
    groupId: string,
    targetActorId: string,
    rawPatch: UpdateGroupMemberRequest,
    actingActorId: string,
  ): ChatGroup {
    const existing = this.getGroupById(groupId);
    if (!existing) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    const patch = UpdateGroupMemberRequestSchema.parse(rawPatch);
    const acting = this.requireGroupMemberRole(existing, actingActorId, ['owner', 'admin']);
    const target = existing.members.find((m) => m.actorId === targetActorId);
    if (!target) {
      throw this.groupErr(404, 'GROUP_MEMBER_NOT_FOUND', `Member ${targetActorId} not found`);
    }
    if (target.role === 'owner') {
      throw this.groupErr(403, 'GROUP_FORBIDDEN', 'Cannot change role or mute the group owner');
    }

    let nextRole = target.role;
    if (patch.role !== undefined && patch.role !== target.role) {
      if (acting.role !== 'owner') {
        throw this.groupErr(403, 'GROUP_FORBIDDEN', 'Only the group owner can promote or demote admins');
      }
      if (target.kind === 'agent' && patch.role !== 'agent') {
        throw this.groupErr(400, 'GROUP_INVALID_ROLE', 'AI agents keep the agent role');
      }
      if (target.kind === 'human' && patch.role === 'agent') {
        throw this.groupErr(400, 'GROUP_INVALID_ROLE', 'Human members cannot use agent role');
      }
      nextRole = patch.role;
    }

    let nextMuted = target.muted;
    if (patch.muted !== undefined && patch.muted !== target.muted) {
      if (acting.role === 'admin' && target.role === 'admin') {
        throw this.groupErr(403, 'GROUP_FORBIDDEN', 'Admins cannot mute another admin');
      }
      nextMuted = patch.muted;
    }

    this.db
      .prepare(`UPDATE group_members SET role = ?, muted = ? WHERE group_id = ? AND actor_id = ?`)
      .run(nextRole, nextMuted ? 1 : 0, groupId, targetActorId);

    const changes: string[] = [];
    if (nextRole !== target.role) changes.push(`role -> ${nextRole}`);
    if (nextMuted !== target.muted) changes.push(nextMuted ? 'muted' : 'unmuted');
    if (changes.length > 0) {
      this.appendSystemGroupMessage(
        groupId,
        `${acting.handle} updated ${target.handle} (${changes.join(', ')})`,
      );
    }
    return this.getGroupById(groupId)!;
  }

  public kickGroupMember(
    groupId: string,
    targetActorId: string,
    actingActorId: string,
    ban = false,
  ): ChatGroup {
    const existing = this.getGroupById(groupId);
    if (!existing) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    const acting = this.requireGroupMemberRole(existing, actingActorId, ['owner', 'admin']);
    const target = existing.members.find((m) => m.actorId === targetActorId);
    if (!target) {
      throw this.groupErr(404, 'GROUP_MEMBER_NOT_FOUND', `Member ${targetActorId} not found`);
    }
    if (target.role === 'owner') {
      throw this.groupErr(403, 'GROUP_FORBIDDEN', 'Cannot kick or ban the group owner');
    }
    if (acting.role === 'admin' && target.role === 'admin') {
      throw this.groupErr(403, 'GROUP_FORBIDDEN', 'Admins cannot kick or ban another admin');
    }

    this.db
      .prepare(`DELETE FROM group_members WHERE group_id = ? AND actor_id = ?`)
      .run(groupId, targetActorId);

    const now = nowIso();
    if (ban && !existing.bannedActorIds.includes(targetActorId)) {
      const nextBanned = [...existing.bannedActorIds, targetActorId];
      this.db
        .prepare(`UPDATE chat_groups SET banned_ids_json = ?, updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(nextBanned), now, groupId);
    }

    this.appendSystemGroupMessage(
      groupId,
      `${acting.handle} ${ban ? 'banned' : 'kicked'} ${target.handle}`,
    );
    return this.getGroupById(groupId)!;
  }

  public unbanGroupMember(
    groupId: string,
    targetActorId: string,
    actingActorId: string,
  ): ChatGroup {
    const existing = this.getGroupById(groupId);
    if (!existing) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    const acting = this.requireGroupMemberRole(existing, actingActorId, ['owner', 'admin']);
    const nextBanned = existing.bannedActorIds.filter((id) => id !== targetActorId);
    this.db
      .prepare(`UPDATE chat_groups SET banned_ids_json = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(nextBanned), nowIso(), groupId);
    this.appendSystemGroupMessage(groupId, `${acting.handle} unbanned ${targetActorId}`);
    return this.getGroupById(groupId)!;
  }

  public transferGroupOwner(
    groupId: string,
    newOwnerActorId: string,
    actingActorId: string,
  ): ChatGroup {
    const existing = this.getGroupById(groupId);
    if (!existing) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    const currentOwner = this.requireGroupMemberRole(existing, actingActorId, ['owner']);
    const target = existing.members.find((m) => m.actorId === newOwnerActorId);
    if (!target || target.kind !== 'human') {
      throw this.groupErr(
        400,
        'GROUP_INVALID_OWNER',
        'Ownership can only be transferred to an existing human member',
      );
    }
    const now = nowIso();
    this.db
      .prepare(`UPDATE group_members SET role = 'admin' WHERE group_id = ? AND actor_id = ?`)
      .run(groupId, currentOwner.actorId);
    this.db
      .prepare(`UPDATE group_members SET role = 'owner', muted = 0 WHERE group_id = ? AND actor_id = ?`)
      .run(groupId, newOwnerActorId);
    this.db
      .prepare(`UPDATE chat_groups SET owner_actor_id = ?, updated_at = ? WHERE id = ?`)
      .run(newOwnerActorId, now, groupId);
    this.appendSystemGroupMessage(
      groupId,
      `${currentOwner.handle} transferred group ownership to ${target.handle}`,
    );
    return this.getGroupById(groupId)!;
  }

  public listGroupJoinRequests(
    groupId: string,
    status?: GroupJoinRequestStatus,
  ): GroupJoinRequest[] {
    const rows = status
      ? (this.db
          .prepare(
            `SELECT * FROM group_join_requests WHERE group_id = ? AND status = ? ORDER BY created_at DESC`,
          )
          .all(groupId, status) as RawRow[])
      : (this.db
          .prepare(`SELECT * FROM group_join_requests WHERE group_id = ? ORDER BY created_at DESC`)
          .all(groupId) as RawRow[]);
    return rows.map((r) => this.mapJoinRequestRow(r));
  }

  public createGroupJoinRequest(
    groupId: string,
    rawInput: CreateGroupJoinRequest,
  ): { request: GroupJoinRequest; group: ChatGroup } {
    const input = CreateGroupJoinRequestSchema.parse(rawInput);
    const group = this.getGroupById(groupId);
    if (!group) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);

    const self = this.getSelfIdentity();
    const requesterActorId =
      input.requesterActorId?.trim() ||
      (input.requesterHandle
        ? `req_${crypto.createHash('sha256').update(input.requesterHandle.trim().toLowerCase()).digest('hex').slice(0, 10)}`
        : self.actorId);
    const requesterHandle = normalizeHandle(
      input.requesterHandle?.trim() || (requesterActorId === self.actorId ? self.handle : requesterActorId),
    );
    const requesterDisplayName = input.requesterDisplayName?.trim() || requesterHandle;
    const requesterKind: ActorKind = input.requesterKind ?? 'human';

    if (group.bannedActorIds.includes(requesterActorId)) {
      throw this.groupErr(403, 'GROUP_BANNED', `${requesterHandle} is banned from this group`);
    }
    if (group.members.some((m) => m.actorId === requesterActorId)) {
      throw this.groupErr(409, 'GROUP_ALREADY_MEMBER', `${requesterHandle} is already in this group`);
    }

    const existingPending = this.db
      .prepare(
        `SELECT * FROM group_join_requests WHERE group_id = ? AND requester_actor_id = ? AND status = 'pending' LIMIT 1`,
      )
      .get(groupId, requesterActorId) as RawRow | undefined;

    const now = nowIso();
    const id = existingPending
      ? String(existingPending.id)
      : `greq_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

    if (existingPending) {
      this.db
        .prepare(
          `UPDATE group_join_requests SET intro = ?, reason = ?, requester_handle = ?, requester_display_name = ? WHERE id = ?`,
        )
        .run(input.intro.trim(), input.reason.trim(), requesterHandle, requesterDisplayName, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO group_join_requests
           (id, group_id, requester_actor_id, requester_handle, requester_display_name, requester_kind, intro, reason, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          id,
          groupId,
          requesterActorId,
          requesterHandle,
          requesterDisplayName,
          requesterKind,
          input.intro.trim(),
          input.reason.trim(),
          now,
        );
    }

    if (!group.requireJoinApproval) {
      return this.reviewGroupJoinRequest(
        groupId,
        id,
        'approve',
        group.ownerActorId,
        'Auto-approved (open group)',
      );
    }

    this.db.prepare(`UPDATE chat_groups SET updated_at = ? WHERE id = ?`).run(now, groupId);
    const row = this.db
      .prepare(`SELECT * FROM group_join_requests WHERE id = ?`)
      .get(id) as RawRow;
    return {
      request: this.mapJoinRequestRow(row),
      group: this.getGroupById(groupId)!,
    };
  }

  public reviewGroupJoinRequest(
    groupId: string,
    requestId: string,
    decision: 'approve' | 'reject',
    actingActorId: string,
    note?: string,
  ): { request: GroupJoinRequest; group: ChatGroup } {
    const group = this.getGroupById(groupId);
    if (!group) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    const acting = this.requireGroupMemberRole(group, actingActorId, ['owner', 'admin']);

    const reqRow = this.db
      .prepare(`SELECT * FROM group_join_requests WHERE id = ? AND group_id = ?`)
      .get(requestId, groupId) as RawRow | undefined;
    if (!reqRow) {
      throw this.groupErr(404, 'GROUP_REQUEST_NOT_FOUND', `Join request ${requestId} not found`);
    }
    const joinReq = this.mapJoinRequestRow(reqRow);
    const now = nowIso();
    const nextStatus: GroupJoinRequestStatus = decision === 'approve' ? 'approved' : 'rejected';

    if (decision === 'approve') {
      if (group.bannedActorIds.includes(joinReq.requesterActorId)) {
        throw this.groupErr(403, 'GROUP_BANNED', 'Requester is banned from this group');
      }
      const alreadyMember = group.members.some((m) => m.actorId === joinReq.requesterActorId);
      if (!alreadyMember && group.members.length >= (group.maxMembers ?? 250)) {
        throw this.groupErr(
          409,
          'GROUP_FULL',
          `Group ${group.name} is full (${group.maxMembers} members)`,
        );
      }
      const assignedRole: GroupRole = joinReq.requesterKind === 'agent' ? 'agent' : 'member';
      this.db
        .prepare(
          `INSERT OR IGNORE INTO group_members
           (group_id, actor_id, handle, display_name, kind, role, muted, joined_at, added_by_actor_id)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          groupId,
          joinReq.requesterActorId,
          joinReq.requesterHandle,
          joinReq.requesterDisplayName,
          joinReq.requesterKind,
          assignedRole,
          now,
          actingActorId,
        );
      this.appendSystemGroupMessage(
        groupId,
        `${joinReq.requesterHandle} joined (${note?.trim() || 'approved by ' + acting.handle})`,
      );
    }

    this.db
      .prepare(
        `UPDATE group_join_requests
         SET status = ?, reviewed_by_actor_id = ?, reviewed_at = ?, review_note = ?
         WHERE id = ?`,
      )
      .run(nextStatus, actingActorId, now, note?.trim() || null, requestId);

    this.db.prepare(`UPDATE chat_groups SET updated_at = ? WHERE id = ?`).run(now, groupId);
    const updatedReqRow = this.db
      .prepare(`SELECT * FROM group_join_requests WHERE id = ?`)
      .get(requestId) as RawRow;
    return {
      request: this.mapJoinRequestRow(updatedReqRow),
      group: this.getGroupById(groupId)!,
    };
  }

  public listGroupMessages(groupId: string, limit = 100, beforeIso?: string): GroupMessage[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const before = beforeIso?.trim();
    const rows = before
      ? (this.db
          .prepare(
            `SELECT * FROM (
               SELECT * FROM group_messages WHERE group_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?
             ) ORDER BY created_at ASC`,
          )
          .all(groupId, before, safeLimit) as RawRow[])
      : (this.db
          .prepare(
            `SELECT * FROM (
               SELECT * FROM group_messages WHERE group_id = ? ORDER BY created_at DESC LIMIT ?
             ) ORDER BY created_at ASC`,
          )
          .all(groupId, safeLimit) as RawRow[]);
    return rows.map((r) => this.mapGroupMessageRow(r));
  }

  public getGroupMessageById(groupId: string, messageId: string): GroupMessage | undefined {
    const row = this.db
      .prepare(`SELECT * FROM group_messages WHERE id = ? AND group_id = ?`)
      .get(messageId, groupId) as RawRow | undefined;
    return row ? this.mapGroupMessageRow(row) : undefined;
  }

  public deleteGroupMessage(
    groupId: string,
    messageId: string,
    actingActorId: string,
  ): { deleted: boolean; group: ChatGroup } {
    const group = this.getGroupById(groupId);
    if (!group) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    const msgRow = this.db
      .prepare(`SELECT * FROM group_messages WHERE id = ? AND group_id = ?`)
      .get(messageId, groupId) as RawRow | undefined;
    if (!msgRow) throw this.groupErr(404, 'GROUP_MSG_NOT_FOUND', `Message ${messageId} not found`);

    const msg = this.mapGroupMessageRow(msgRow);
    if (msg.senderActorId !== actingActorId) {
      try {
        this.requireGroupMemberRole(group, actingActorId, ['owner', 'admin']);
      } catch {
        throw this.groupErr(
          403,
          'GROUP_FORBIDDEN',
          'Only the message sender or a group owner/admin can delete this message',
        );
      }
    }

    this.db.prepare(`DELETE FROM group_messages WHERE id = ? AND group_id = ?`).run(messageId, groupId);
    const now = nowIso();
    if (group.pinnedMessageId === messageId) {
      this.db
        .prepare(`UPDATE chat_groups SET pinned_message_id = NULL, updated_at = ? WHERE id = ?`)
        .run(now, groupId);
    } else {
      this.db.prepare(`UPDATE chat_groups SET updated_at = ? WHERE id = ?`).run(now, groupId);
    }
    return { deleted: true, group: this.getGroupById(groupId)! };
  }

  public createGroupReport(
    groupId: string,
    rawInput: CreateGroupReportRequest,
    reporterActor: ActorIdentity,
  ): { report: GroupReport; group: ChatGroup } {
    const input = CreateGroupReportRequestSchema.parse(rawInput);
    const group = this.getGroupById(groupId);
    if (!group) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    if (!group.members.some((m) => m.actorId === reporterActor.actorId)) {
      throw this.groupErr(403, 'GROUP_FORBIDDEN', 'Only group members can report content');
    }
    if (group.bannedActorIds.includes(reporterActor.actorId)) {
      throw this.groupErr(403, 'GROUP_BANNED', `${reporterActor.handle} is banned from this group`);
    }

    const messageId = input.messageId?.trim() || undefined;
    let targetActorId = input.targetActorId?.trim() || undefined;
    let targetHandle: string | undefined;
    if (messageId) {
      const message = this.getGroupMessageById(groupId, messageId);
      if (!message) {
        throw this.groupErr(404, 'GROUP_MSG_NOT_FOUND', `Message ${messageId} not found`);
      }
      if (!targetActorId) targetActorId = message.senderActorId;
      targetHandle = message.senderHandle;
    }
    if (targetActorId && !targetHandle) {
      const member = group.members.find((m) => m.actorId === targetActorId);
      targetHandle = member?.handle ?? this.getActorById(targetActorId)?.handle ?? targetActorId;
    }
    if (!targetActorId || !targetHandle) {
      throw this.groupErr(
        400,
        'GROUP_REPORT_INVALID',
        'A messageId or targetActorId is required to report content',
      );
    }

    const id = `grep_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO group_reports
         (id, group_id, message_id, reported_actor_id, reported_handle, reporter_actor_id,
          reporter_handle, reason, details, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run(
        id,
        groupId,
        messageId ?? null,
        targetActorId,
        targetHandle,
        reporterActor.actorId,
        reporterActor.handle,
        input.reason,
        input.details?.trim() || null,
        now,
      );
    this.db.prepare(`UPDATE chat_groups SET updated_at = ? WHERE id = ?`).run(now, groupId);

    const row = this.db.prepare(`SELECT * FROM group_reports WHERE id = ?`).get(id) as RawRow;
    return { report: this.mapGroupReportRow(row), group: this.getGroupById(groupId)! };
  }

  public listGroupReports(groupId: string, status?: GroupReportStatus): GroupReport[] {
    const rows = status
      ? (this.db
          .prepare(
            `SELECT * FROM group_reports WHERE group_id = ? AND status = ? ORDER BY created_at DESC`,
          )
          .all(groupId, GroupReportStatusSchema.parse(status)) as RawRow[])
      : (this.db
          .prepare(`SELECT * FROM group_reports WHERE group_id = ? ORDER BY created_at DESC`)
          .all(groupId) as RawRow[]);
    return rows.map((row) => this.mapGroupReportRow(row));
  }

  public resolveGroupReport(
    groupId: string,
    reportId: string,
    action: 'dismiss' | 'delete_message' | 'mute' | 'ban',
    actingActorId: string,
    note?: string,
  ): { report: GroupReport; group: ChatGroup; targetActorId?: string } {
    const group = this.getGroupById(groupId);
    if (!group) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    this.requireGroupMemberRole(group, actingActorId, ['owner', 'admin']);

    const reportRow = this.db
      .prepare(`SELECT * FROM group_reports WHERE id = ? AND group_id = ?`)
      .get(reportId, groupId) as RawRow | undefined;
    if (!reportRow) {
      throw this.groupErr(404, 'GROUP_REPORT_NOT_FOUND', `Report ${reportId} not found`);
    }
    const report = this.mapGroupReportRow(reportRow);
    if (report.status !== 'open') {
      throw this.groupErr(
        409,
        'GROUP_REPORT_ALREADY_RESOLVED',
        `Report ${reportId} has already been resolved (${report.status})`,
      );
    }
    const targetActorId = report.targetActorId;
    const now = nowIso();
    let status: GroupReportStatus = 'actioned';
    let resolutionAction = action;

    if (action === 'dismiss') {
      status = 'dismissed';
      resolutionAction = 'dismiss';
    } else if (action === 'delete_message') {
      if (report.messageId) {
        const msgRow = this.db
          .prepare(`SELECT * FROM group_messages WHERE id = ? AND group_id = ?`)
          .get(report.messageId, groupId) as RawRow | undefined;
        if (msgRow) {
          this.db
            .prepare(`DELETE FROM group_messages WHERE id = ? AND group_id = ?`)
            .run(report.messageId, groupId);
          if (group.pinnedMessageId === report.messageId) {
            this.db
              .prepare(`UPDATE chat_groups SET pinned_message_id = NULL WHERE id = ?`)
              .run(groupId);
          }
        }
      }
      status = 'actioned';
      resolutionAction = 'delete_message';
    } else if (action === 'mute') {
      if (!targetActorId) {
        throw this.groupErr(
          400,
          'GROUP_REPORT_NO_TARGET',
          'Report has no reported actor to mute',
        );
      }
      if (group.members.some((m) => m.actorId === targetActorId)) {
        this.updateGroupMember(groupId, targetActorId, { muted: true }, actingActorId);
      }
      status = 'actioned';
      resolutionAction = 'mute';
    } else if (action === 'ban') {
      if (!targetActorId) {
        throw this.groupErr(
          400,
          'GROUP_REPORT_NO_TARGET',
          'Report has no reported actor to ban',
        );
      }
      const current = this.getGroupById(groupId)!;
      if (current.members.some((m) => m.actorId === targetActorId)) {
        this.kickGroupMember(groupId, targetActorId, actingActorId, true);
      } else if (
        targetActorId !== current.ownerActorId &&
        !current.bannedActorIds.includes(targetActorId)
      ) {
        const nextBanned = [...current.bannedActorIds, targetActorId];
        this.db
          .prepare(`UPDATE chat_groups SET banned_ids_json = ?, updated_at = ? WHERE id = ?`)
          .run(JSON.stringify(nextBanned), now, groupId);
      }
      status = 'actioned';
      resolutionAction = 'ban';
    }

    this.db
      .prepare(
        `UPDATE group_reports
         SET status = ?, resolution_action = ?, resolution_note = ?, resolved_by_actor_id = ?, resolved_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        resolutionAction,
        note?.trim() || null,
        actingActorId,
        now,
        reportId,
      );
    this.db.prepare(`UPDATE chat_groups SET updated_at = ? WHERE id = ?`).run(now, groupId);

    const updatedRow = this.db
      .prepare(`SELECT * FROM group_reports WHERE id = ?`)
      .get(reportId) as RawRow;
    return {
      report: this.mapGroupReportRow(updatedRow),
      group: this.getGroupById(groupId)!,
      ...(targetActorId ? { targetActorId } : {}),
    };
  }

  public createGroupMessage(
    groupId: string,
    input: {
      senderActorId: string;
      senderHandle: string;
      senderDisplayName: string;
      senderKind: ActorKind;
      body: string;
      kind?: GroupMessageKind;
      replyToMessageId?: string;
      handoffItemId?: string;
    },
  ): GroupMessage {
    const group = this.getGroupById(groupId);
    if (!group) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);

    const member = group.members.find((m) => m.actorId === input.senderActorId);
    if (!member && input.kind !== 'system') {
      throw this.groupErr(403, 'GROUP_FORBIDDEN', 'Only group members can send messages');
    }
    if (member?.muted && input.kind !== 'system') {
      throw this.groupErr(403, 'GROUP_MUTED', `${member.handle} is muted in this group`);
    }

    const id = `gmsg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = nowIso();
    const kind = input.kind ?? 'chat';
    this.db
      .prepare(
        `INSERT INTO group_messages
         (id, group_id, sender_actor_id, sender_handle, sender_display_name, sender_kind, body, kind, reply_to_message_id, handoff_item_id, pinned, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        id,
        groupId,
        input.senderActorId,
        input.senderHandle,
        input.senderDisplayName,
        input.senderKind,
        input.body,
        kind,
        input.replyToMessageId ?? null,
        input.handoffItemId ?? null,
        now,
      );
    this.db.prepare(`UPDATE chat_groups SET updated_at = ? WHERE id = ?`).run(now, groupId);
    const row = this.db.prepare(`SELECT * FROM group_messages WHERE id = ?`).get(id) as RawRow;
    return this.mapGroupMessageRow(row);
  }

  public togglePinGroupMessage(
    groupId: string,
    messageId: string,
    actingActorId: string,
  ): ChatGroup {
    const group = this.getGroupById(groupId);
    if (!group) throw this.groupErr(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    this.requireGroupMemberRole(group, actingActorId, ['owner', 'admin']);
    const msgRow = this.db
      .prepare(`SELECT * FROM group_messages WHERE id = ? AND group_id = ?`)
      .get(messageId, groupId) as RawRow | undefined;
    if (!msgRow) throw this.groupErr(404, 'GROUP_MSG_NOT_FOUND', `Message ${messageId} not found`);

    const currentlyPinned = Number(msgRow.pinned ?? 0) === 1;
    const nextPinnedId = currentlyPinned ? null : messageId;
    this.db.prepare(`UPDATE group_messages SET pinned = 0 WHERE group_id = ?`).run(groupId);
    if (!currentlyPinned) {
      this.db.prepare(`UPDATE group_messages SET pinned = 1 WHERE id = ?`).run(messageId);
    }
    this.db
      .prepare(`UPDATE chat_groups SET pinned_message_id = ?, updated_at = ? WHERE id = ?`)
      .run(nextPinnedId, nowIso(), groupId);
    return this.getGroupById(groupId)!;
  }

  public getActorById(actorId: string): ActorIdentity | undefined {
    const row = this.db
      .prepare(`SELECT * FROM actors WHERE actor_id = ?`)
      .get(actorId) as RawRow | undefined;
    return row ? mapRowToActor(row) : undefined;
  }

  public findActorByHandleOrId(handleOrId: string): ActorIdentity | undefined {
    const trimmed = decodeURIComponent(handleOrId).trim();
    if (!trimmed) return undefined;

    const byId = this.getActorById(trimmed);
    if (byId) return byId;

    const candidateHandle = trimmed.startsWith('@')
      ? trimmed.toLowerCase()
      : `@${trimmed.toLowerCase()}`;
    const row = this.db
      .prepare(`SELECT * FROM actors WHERE lower(handle) = ?`)
      .get(candidateHandle) as RawRow | undefined;
    return row ? mapRowToActor(row) : undefined;
  }

  public isSelfOrOwnedActor(actorIdOrHandle: string): boolean {
    const actor = this.findActorByHandleOrId(actorIdOrHandle);
    if (!actor) return false;
    return actor.trustLevel === 'self';
  }

  // ---------------------------------------------------------------------------
  // Workspace Items & Inbox
  // ---------------------------------------------------------------------------

  public createItem(
    rawInput: CreateItemRequest,
    senderOverride?: { actorId: string; handle: string; kind: ActorKind },
  ): WorkspaceItem {
    const input = CreateItemRequestSchema.parse(rawInput);
    const self = this.getSelfIdentity();
    const sender = senderOverride ?? {
      actorId: self.actorId,
      handle: self.handle,
      kind: self.kind,
    };

    const id = `item_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = nowIso();
    const recipient = input.recipient ? this.resolveRecipient(input.recipient) : undefined;
    const recipients = input.recipients?.map((r) => this.resolveRecipient(r));

    let handoff = input.handoff ? AgentHandoffPayloadSchema.parse(input.handoff) : undefined;
    if (input.mode === 'handoff' && !handoff && (recipient || input.targetAgent)) {
      const targetHandle = recipient?.handle ?? `${self.handle}/${input.targetAgent ?? 'opencode'}`;
      const matchedTarget = this.findActorByHandleOrId(targetHandle);
      handoff = AgentHandoffPayloadSchema.parse({
        taskId: `task_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        sourceActorId: sender.actorId,
        sourceHandle: sender.handle,
        targetActorId: recipient?.actorId ?? matchedTarget?.actorId,
        targetHandle: matchedTarget?.handle ?? targetHandle,
        targetAgentRuntime: input.targetAgent ?? matchedTarget?.agentRuntime ?? 'opencode',
        instructions: input.body || input.title,
        contextNotes: [],
        maxSteps: 15,
        stepTimeoutMs: 60000,
        requireApproval: true,
      });
    }

    const item = WorkspaceItemSchema.parse({
      id,
      mode: input.mode,
      title: input.title,
      body: input.body,
      dueAt: storedDueAt(input.dueAt),
      senderId: sender.actorId,
      senderHandle: sender.handle,
      senderKind: sender.kind,
      recipient,
      recipients,
      targetAgent: input.targetAgent,
      checklist: input.checklist,
      sticky: input.sticky,
      handoff,
      attachments: input.attachments,
      status: 'active',
      visibility: input.visibility,
      swmSynced: false,
      createdAt: now,
      updatedAt: now,
    });

    this.clearDeletedItemTombstone(item.id);
    this.insertItemRecord(item);
    return item;
  }

  public upsertExternalItem(
    itemInput: WorkspaceItem,
    options: { role?: 'author' | 'recipient' } = {},
  ): { item: WorkspaceItem; created: boolean; rejected?: string } {
    const parsed = WorkspaceItemSchema.parse(itemInput);
    // Remote items can never claim local VM confirmation or non-SWM visibility on import.
    // Synced items follow the same time rule; unreadable text is kept as it came.
    const item: WorkspaceItem = {
      ...parsed,
      dueAt: parsed.dueAt
        ? (normalizeDueAt(parsed.dueAt) ?? parsed.dueAt)
        : undefined,
      visibility: 'team_swm',
      dkgUal: undefined,
      swmSynced: true,
    };
    const existing = this.getItemById(item.id);
    if (!existing) {
      this.insertItemRecord(item);
      return { item, created: true };
    }

    const existingMs = Date.parse(existing.updatedAt);
    const incomingMs = Date.parse(item.updatedAt);
    // An equal timestamp may still need its reminder time canonicalized (#186).
    const staleOrEqual =
      !Number.isFinite(incomingMs) ||
      (Number.isFinite(existingMs) &&
        (incomingMs < existingMs || (incomingMs === existingMs && item.dueAt === existing.dueAt)));
    if (staleOrEqual) {
      return { item: existing, created: false, rejected: 'stale_or_equal_timestamp' };
    }

    const role = options.role ?? 'author';
    const nextChecklist = this.mergeChecklistUpdates(existing.checklist, item.checklist);

    if (role === 'recipient') {
      // Addressed recipients can only advance status or merge checklist steps, never alter
      // the author, title, body, handoff instructions, or recipient list (#83).
      // #106: fold the executing peer's run result / reject reason into the stored handoff
      // without touching the sender's own handoff metadata.
      const mergedHandoff = this.mergeRecipientHandoffResult(existing.handoff, item.handoff);
      // Persist the merge: a sender's stored handoff metadata is kept, only the recipient's
      // lastRunOutput / lastRunError are folded in; NULL is stored when neither side has one.
      const mergedHandoffJson = mergedHandoff ? JSON.stringify(mergedHandoff) : null;
      // #107: a handoff this machine has already completed locally is never downgraded by an
      // inbound status update from a sibling recipient.
      const hasCompletedLocalRun = this.listHandoffRuns(existing.id).some(
        (run) => run.status === 'completed',
      );
      const keepDone = existing.status === 'done' && hasCompletedLocalRun;
      const nextStatus = keepDone ? 'done' : item.status;
      this.db
        .prepare(
          `UPDATE items SET
            checklist_json = ?, status = ?, handoff_json = ?, swm_synced = 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextChecklist ? JSON.stringify(nextChecklist) : null,
          nextStatus,
          mergedHandoffJson,
          item.updatedAt,
          item.id,
        );
      return { item: this.getItemById(item.id)!, created: false };
    }

    const isStatusReplyToOriginalSender =
      existing.senderId === item.recipient?.actorId ||
      existing.senderHandle.toLowerCase() === item.recipient?.handle.toLowerCase();

    const nextRecipient = isStatusReplyToOriginalSender ? existing.recipient : item.recipient;
    // Keep recipients intact: an inbound update without a recipient list must not wipe the stored one.
    const nextRecipients = item.recipients ?? existing.recipients;

    this.db
      .prepare(
        `UPDATE items SET
          mode = ?, title = ?, body = ?, due_at = ?,
          recipient_json = ?, recipients_json = ?, target_agent = ?,
          checklist_json = ?, sticky_json = ?, handoff_json = ?, attachments_json = ?,
          status = ?, visibility = ?, dkg_ual = ?, swm_synced = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        item.mode,
        item.title,
        item.body,
        item.dueAt ?? null,
        nextRecipient ? JSON.stringify(nextRecipient) : null,
        nextRecipients ? JSON.stringify(nextRecipients) : null,
        item.targetAgent ?? null,
        nextChecklist ? JSON.stringify(nextChecklist) : null,
        item.sticky ? JSON.stringify(item.sticky) : null,
        item.handoff ? JSON.stringify(item.handoff) : null,
        item.attachments ? JSON.stringify(item.attachments) : null,
        item.status,
        existing.visibility === 'verifiable_vm' ? 'verifiable_vm' : 'team_swm',
        existing.dkgUal ?? null,
        1,
        item.updatedAt,
        item.id,
      );

    return { item: this.getItemById(item.id)!, created: false };
  }

  /**
   * Merges an inbound checklist into the locally stored one. The inbound copy is authoritative for
   * a step's `done` flag in both directions (ticked and un-ticked, #111); the remote completion
   * metadata is kept, falling back to the local actor when a bare tick carries none.
   */
  private mergeChecklistUpdates(
    existing: ChecklistStep[] | undefined,
    incoming: ChecklistStep[] | undefined,
  ): ChecklistStep[] | undefined {
    if (incoming === undefined) return existing;
    if (existing === undefined || existing.length === 0) return incoming;
    const existingById = new Map(existing.map((step) => [step.id, step]));
    return incoming.map((step) => {
      const local = existingById.get(step.id);
      if (!local) return step;
      // The incoming checklist is newer than the stored one (upsertExternalItem rejects stale
      // timestamps before merging), so its `done` flag wins in BOTH directions: ticking
      // (false -> true) and un-ticking (true -> false) a step (#111).
      if (step.done) {
        if (!step.completedBy && !step.completedAt && (local.completedBy || local.completedAt)) {
          return {
            ...step,
            ...(local.completedBy ? { completedBy: local.completedBy } : {}),
            ...(local.completedAt ? { completedAt: local.completedAt } : {}),
          };
        }
        return step;
      }
      // Untick: apply the cleared state and drop stale local completion metadata.
      return { ...step, done: false };
    });
  }

  /**
   * Merges the run result a recipient reports back into the stored handoff (#106): only
   * `lastRunOutput` / `lastRunError` are taken over, the sender's own handoff metadata stays put.
   * When nothing run-related is reported, the stored handoff is returned unchanged, and an
   * incoming handoff is only adopted whole when there is no stored one yet.
   */
  private mergeRecipientHandoffResult(
    existing: AgentHandoffPayload | undefined,
    incoming: AgentHandoffPayload | undefined,
  ): AgentHandoffPayload | undefined {
    if (!incoming) return existing;
    const incomingOutput = (incoming as AgentHandoffPayload & HandoffRunResultFields).lastRunOutput;
    const incomingError = (incoming as AgentHandoffPayload & HandoffRunResultFields).lastRunError;
    if (incomingOutput === undefined && incomingError === undefined) return existing;
    if (!existing) return incoming;
    const merged: AgentHandoffPayload & HandoffRunResultFields = {
      ...existing,
      ...(incomingOutput !== undefined ? { lastRunOutput: incomingOutput } : {}),
      ...(incomingError !== undefined ? { lastRunError: incomingError } : {}),
    };
    return merged;
  }

  private insertItemRecord(item: WorkspaceItem): void {
    this.db
      .prepare(
        `INSERT INTO items (
          id, mode, title, body, due_at, sender_id, sender_handle, sender_kind,
          recipient_json, recipients_json, target_agent, checklist_json, sticky_json,
          handoff_json, attachments_json, status, visibility, dkg_ual, swm_synced,
          reminder_notified_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        item.id,
        item.mode,
        item.title,
        item.body,
        item.dueAt ?? null,
        item.senderId,
        item.senderHandle,
        item.senderKind,
        item.recipient ? JSON.stringify(item.recipient) : null,
        item.recipients ? JSON.stringify(item.recipients) : null,
        item.targetAgent ?? null,
        item.checklist ? JSON.stringify(item.checklist) : null,
        item.sticky ? JSON.stringify(item.sticky) : null,
        item.handoff ? JSON.stringify(item.handoff) : null,
        item.attachments ? JSON.stringify(item.attachments) : null,
        item.status,
        item.visibility,
        item.dkgUal ?? null,
        item.swmSynced ? 1 : 0,
        item.createdAt,
        item.updatedAt,
      );
  }

  private resolveRecipient(ref: RecipientRef): RecipientRef {
    const parsed = RecipientRefSchema.parse(ref);
    if (parsed.kind === 'self') {
      const self = this.getSelfIdentity();
      return {
        kind: 'self',
        actorId: self.actorId,
        handle: self.handle,
        displayName: self.displayName,
      };
    }
    if (parsed.kind === 'team') {
      return {
        kind: 'team',
        ...(parsed.actorId ? { actorId: parsed.actorId } : {}),
        handle: parsed.handle || '@team',
        displayName: parsed.displayName ?? 'Team SWM',
      };
    }
    const matched =
      (parsed.actorId ? this.getActorById(parsed.actorId) : undefined) ??
      this.findActorByHandleOrId(parsed.handle);
    if (matched) {
      return {
        kind: matched.kind,
        actorId: matched.actorId,
        handle: matched.handle,
        displayName: matched.displayName,
      };
    }
    return parsed;
  }

  public getItemById(id: string): WorkspaceItem | undefined {
    const row = this.db.prepare(`SELECT * FROM items WHERE id = ?`).get(id) as RawRow | undefined;
    return row ? mapRowToItem(row) : undefined;
  }

  public listItems(filter: ListItemsFilter = {}): WorkspaceItem[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (filter.mode) {
      conditions.push('mode = ?');
      params.push(filter.mode);
    }
    if (filter.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }
    if (filter.q?.trim()) {
      const pattern = `%${filter.q.trim().toLowerCase()}%`;
      conditions.push(
        '(lower(title) LIKE ? OR lower(body) LIKE ? OR lower(sender_handle) LIKE ?)',
      );
      params.push(pattern, pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 500);
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM items ${where} ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END ASC, sort_order ASC, updated_at DESC LIMIT ?`,
      )
      .all(...params) as RawRow[];
    return rows.map(mapRowToItem);
  }

  public reorderItems(mode: WorkspaceMode, orderedIds: string[]): WorkspaceItem[] {
    const parsed = ReorderItemsRequestSchema.parse({ mode, orderedIds });
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(`UPDATE items SET sort_order = ? WHERE id = ? AND mode = ?`);
      for (let idx = 0; idx < parsed.orderedIds.length; idx += 1) {
        stmt.run(idx, parsed.orderedIds[idx], parsed.mode);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.listItems({ mode: parsed.mode });
  }

  public updateItem(id: string, rawInput: UpdateItemRequest): WorkspaceItem | undefined {
    const existing = this.getItemById(id);
    if (!existing) return undefined;

    const input = UpdateItemRequestSchema.parse(rawInput);
    const existingMs = Date.parse(existing.updatedAt);
    const nowMs = Date.now();
    const now =
      Number.isFinite(existingMs) && nowMs <= existingMs
        ? new Date(existingMs + 1).toISOString()
        : new Date(nowMs).toISOString();
    // An edit that does not touch the date keeps the stored text, even if it cannot be read (#113 review, S3).
    const nextDueAt =
      input.dueAt === undefined
        ? existing.dueAt
        : input.dueAt === null
          ? undefined
          : storedDueAt(input.dueAt);
    const dueAtChanged = input.dueAt !== undefined && nextDueAt !== existing.dueAt;
    const nextRecipient =
      input.recipient !== undefined ? this.resolveRecipient(input.recipient) : existing.recipient;
    const nextRecipients =
      input.recipients !== undefined
        ? input.recipients.map((r) => this.resolveRecipient(r))
        : existing.recipients;

    const updated = WorkspaceItemSchema.parse({
      ...existing,
      title: input.title ?? existing.title,
      body: input.body ?? existing.body,
      dueAt: nextDueAt,
      status: input.status ?? existing.status,
      recipient: nextRecipient,
      recipients: nextRecipients,
      checklist: input.checklist
        ? input.checklist.map((c) => ChecklistStepSchema.parse(c))
        : existing.checklist,
      sticky: input.sticky ? StickyMetaSchema.parse(input.sticky) : existing.sticky,
      visibility: input.visibility ?? existing.visibility,
      updatedAt: now,
    });

    this.db
      .prepare(
        `UPDATE items SET
          title = ?, body = ?, due_at = ?, status = ?,
          recipient_json = ?, recipients_json = ?,
          checklist_json = ?, sticky_json = ?, visibility = ?,
          reminder_notified_at = CASE WHEN ? = 1 THEN NULL ELSE reminder_notified_at END,
          updated_at = ?
         WHERE id = ?`,
      )
      .run(
        updated.title,
        updated.body,
        updated.dueAt ?? null,
        updated.status,
        updated.recipient ? JSON.stringify(updated.recipient) : null,
        updated.recipients ? JSON.stringify(updated.recipients) : null,
        updated.checklist ? JSON.stringify(updated.checklist) : null,
        updated.sticky ? JSON.stringify(updated.sticky) : null,
        updated.visibility,
        dueAtChanged ? 1 : 0,
        updated.updatedAt,
        id,
      );

    return this.getItemById(id);
  }

  public setItemDkgUal(id: string, dkgUal: string, visibility?: Visibility): WorkspaceItem | undefined {
    const existing = this.getItemById(id);
    if (!existing) return undefined;
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE items SET dkg_ual = ?, visibility = ?, updated_at = ? WHERE id = ?`,
      )
      .run(dkgUal, visibility ?? existing.visibility, now, id);
    return this.getItemById(id);
  }

  public setItemSwmSynced(id: string, synced: boolean): void {
    this.db
      .prepare(`UPDATE items SET swm_synced = ?, updated_at = ? WHERE id = ?`)
      .run(synced ? 1 : 0, nowIso(), id);
  }

  public isItemDeleted(id: string): boolean {
    const row = this.db
      .prepare(`SELECT item_id FROM deleted_items WHERE item_id = ?`)
      .get(id) as RawRow | undefined;
    return Boolean(row);
  }

  public clearDeletedItemTombstone(id: string): void {
    this.db.prepare(`DELETE FROM deleted_items WHERE item_id = ?`).run(id);
  }

  public deleteItem(id: string): boolean {
    // A deleted item must not be sent to the DKG node afterwards (#129).
    this.purgeSyncQueueForItem(id);
    const res = this.db.prepare(`DELETE FROM items WHERE id = ?`).run(id);
    const changed = Number(res.changes ?? 0) > 0;
    if (changed) {
      this.db
        .prepare(`INSERT OR REPLACE INTO deleted_items (item_id, deleted_at) VALUES (?, ?)`)
        .run(id, nowIso());
    }
    return changed;
  }

  public getDueReminders(referenceIso: string = nowIso()): WorkspaceItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM items
         WHERE mode = 'reminder'
           AND status = 'active'
           AND due_at IS NOT NULL
           AND due_at GLOB '????-??-??T??:??:??.???Z'
           AND reminder_notified_at IS NULL
           AND due_at <= ?
         ORDER BY due_at ASC`,
      )
      .all(referenceIso) as RawRow[];
    return rows.map(mapRowToItem);
  }

  public markReminderNotified(id: string, notifiedAt: string = nowIso()): void {
    this.db
      .prepare(`UPDATE items SET reminder_notified_at = ? WHERE id = ?`)
      .run(notifiedAt, id);
  }

  public getInboxForActor(
    handleOrId: string,
    filter: InboxFilter = {},
  ): { actor?: ActorIdentity; items: WorkspaceItem[] } {
    const decoded = decodeURIComponent(handleOrId).trim();
    const actor = this.findActorByHandleOrId(decoded);
    const targetId = actor?.actorId ?? decoded;
    const targetHandle = (
      actor?.handle ?? (decoded.startsWith('@') ? decoded : `@${decoded}`)
    ).toLowerCase();

    const teams = this.listTeams();

    const allItems = this.listItems({
      mode: filter.mode,
      status: filter.status,
      limit: 500,
    });

    const namedTeamMatch = (ref?: RecipientRef): boolean => {
      if (!ref || ref.kind !== 'team') return false;
      const refHandle = ref.handle.toLowerCase();
      if (!ref.actorId && refHandle === '@team') return false;
      const refName = ref.displayName?.trim().toLowerCase();
      const team = teams.find((t) => {
        if (ref.actorId && t.id === ref.actorId) return true;
        if (refName && t.name.trim().toLowerCase() === refName) return true;
        const slug = `@${t.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
        return refHandle !== '@team' && slug === refHandle;
      });
      return Boolean(team && team.memberActorIds.includes(targetId));
    };

    const matched = allItems.filter((item) => {
      if (targetHandle === '@team') {
        return (
          item.recipient?.kind === 'team' ||
          item.recipient?.handle.toLowerCase() === '@team' ||
          item.recipients?.some((r) => r.kind === 'team')
        );
      }

      const matchesRef = (ref?: RecipientRef) => {
        if (!ref) return false;
        if (ref.actorId && ref.actorId === targetId) return true;
        if (ref.handle.toLowerCase() === targetHandle) return true;
        return false;
      };

      if (matchesRef(item.recipient) || namedTeamMatch(item.recipient)) return true;
      if (item.recipients?.some((ref) => matchesRef(ref) || namedTeamMatch(ref))) return true;
      if (item.handoff) {
        if (item.handoff.targetActorId && item.handoff.targetActorId === targetId) return true;
        if (item.handoff.targetHandle.toLowerCase() === targetHandle) return true;
      }
      return false;
    });

    return { actor, items: matched };
  }

  public ackInboxItem(
    itemId: string,
    rawAck: InboxAckRequest,
  ): { item: WorkspaceItem; ack: InboxAckRecord } | undefined {
    const existing = this.getItemById(itemId);
    if (!existing) return undefined;

    const ackInput = InboxAckRequestSchema.parse(rawAck);
    const ackId = `ack_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = nowIso();
    // #105: successive acks of one item must land in order on the other machine. A strictly
    // monotonic timestamp (always newer than the stored one) keeps every ack above `staleOrEqual`.
    const existingMs = Date.parse(existing.updatedAt);
    const nextUpdatedAt = new Date(
      Math.max(Date.now(), Number.isFinite(existingMs) ? existingMs + 1 : 0),
    ).toISOString();

    this.db
      .prepare(
        `INSERT INTO inbox_acks (id, item_id, actor_id, status, message, output, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ackId,
        itemId,
        ackInput.actorId,
        ackInput.status,
        ackInput.message ?? null,
        ackInput.output ?? null,
        now,
      );

    this.db
      .prepare(`UPDATE items SET status = ?, updated_at = ? WHERE id = ?`)
      .run(ackInput.status, nextUpdatedAt, itemId);

    const updatedItem = this.getItemById(itemId)!;
    return {
      item: updatedItem,
      ack: {
        id: ackId,
        itemId,
        actorId: ackInput.actorId,
        status: ackInput.status,
        message: ackInput.message,
        output: ackInput.output,
        createdAt: now,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Handoff Runs & Agent Logs
  // ---------------------------------------------------------------------------

  public createHandoffRun(params: {
    itemId: string;
    taskId: string;
    targetActorId?: string;
    targetHandle: string;
    status: HandoffRunStatus;
    maxSteps: number;
    requiresApprovalReason?: string;
    lastError?: string;
    finishedAt?: string;
    endReason?: HandoffEndReason;
    workspaceDir?: string;
    executor?: string;
    pendingApproval?: HandoffPendingApproval;
  }): HandoffRun {
    const runId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const now = nowIso();
    try {
      this.db
        .prepare(
          `INSERT INTO handoff_runs (
            run_id, item_id, task_id, target_actor_id, target_handle, status,
            steps_used, max_steps, requires_approval_reason, last_error, output,
            started_at, updated_at, finished_at, end_reason, workspace_dir, executor,
            pending_approval_json
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          params.itemId,
          params.taskId,
          params.targetActorId ?? null,
          params.targetHandle,
          params.status,
          params.maxSteps,
          params.requiresApprovalReason ?? null,
          params.lastError ?? null,
          now,
          now,
          params.finishedAt ?? null,
          params.endReason ?? null,
          params.workspaceDir ?? null,
          params.executor ?? null,
          params.pendingApproval ? JSON.stringify(params.pendingApproval) : null,
        );
    } catch (err) {
      const active = this.getActiveHandoffRun(params.itemId, {
        actorId: params.targetActorId,
        handle: params.targetHandle,
      });
      if (active && /UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
        throw new ActiveHandoffRunError(active);
      }
      throw err;
    }

    return this.getHandoffRun(runId)!;
  }

  /**
   * The run that holds the handoff's active slot (#13), for one target when
   * given (actor id, else handle), otherwise for any target.
   */
  public getActiveHandoffRun(
    itemId: string,
    target?: { actorId?: string; handle?: string },
  ): HandoffRun | undefined {
    const key = target ? (target.actorId ?? target.handle?.toLowerCase()) : undefined;
    const row = (
      key
        ? this.db
            .prepare(
              `SELECT * FROM handoff_runs WHERE item_id = ? AND ${RUN_TARGET_KEY_SQL} = ?
                 AND status IN (${ACTIVE_RUN_STATUS_SQL}) ORDER BY started_at DESC LIMIT 1`,
            )
            .get(itemId, key)
        : this.db
            .prepare(
              `SELECT * FROM handoff_runs WHERE item_id = ? AND status IN (${ACTIVE_RUN_STATUS_SQL})
               ORDER BY started_at DESC LIMIT 1`,
            )
            .get(itemId)
    ) as RawRow | undefined;
    return row ? mapRowToHandoffRun(row) : undefined;
  }

  /** Every run that is not finished, oldest first. Used for restart recovery (#12). */
  public listActiveHandoffRuns(): HandoffRun[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM handoff_runs WHERE status IN (${ACTIVE_RUN_STATUS_SQL}) ORDER BY started_at ASC`,
      )
      .all() as RawRow[];
    return rows.map(mapRowToHandoffRun);
  }

  public getHandoffRunInternals(runId: string): HandoffRunInternals | undefined {
    const row = this.db
      .prepare(`SELECT paused_step, executor_session_id FROM handoff_runs WHERE run_id = ?`)
      .get(runId) as RawRow | undefined;
    if (!row) return undefined;
    return {
      pausedStep:
        row.paused_step === null || row.paused_step === undefined ? undefined : Number(row.paused_step),
      executorSessionId:
        typeof row.executor_session_id === 'string' && row.executor_session_id
          ? row.executor_session_id
          : undefined,
    };
  }

  public setHandoffRunInternals(runId: string, patch: { pausedStep?: number | null; executorSessionId?: string | null }): void {
    if (patch.pausedStep !== undefined) {
      this.db
        .prepare(`UPDATE handoff_runs SET paused_step = ? WHERE run_id = ?`)
        .run(patch.pausedStep, runId);
    }
    if (patch.executorSessionId !== undefined) {
      this.db
        .prepare(`UPDATE handoff_runs SET executor_session_id = ? WHERE run_id = ?`)
        .run(patch.executorSessionId, runId);
    }
  }

  public getHandoffRun(runId: string): HandoffRun | undefined {
    const row = this.db
      .prepare(`SELECT * FROM handoff_runs WHERE run_id = ?`)
      .get(runId) as RawRow | undefined;
    return row ? mapRowToHandoffRun(row) : undefined;
  }

  public listHandoffRuns(itemId?: string): HandoffRun[] {
    const rows = itemId
      ? (this.db
          .prepare(`SELECT * FROM handoff_runs WHERE item_id = ? ORDER BY started_at DESC`)
          .all(itemId) as RawRow[])
      : (this.db
          .prepare(`SELECT * FROM handoff_runs ORDER BY started_at DESC LIMIT 100`)
          .all() as RawRow[]);
    return rows.map(mapRowToHandoffRun);
  }

  public updateHandoffRun(
    runId: string,
    patch: {
      status?: HandoffRunStatus;
      stepsUsed?: number;
      requiresApprovalReason?: string | null;
      lastError?: string | null;
      output?: string | null;
      finishedAt?: string | null;
      endReason?: HandoffEndReason | null;
      workspaceDir?: string | null;
      executor?: string | null;
      pendingApproval?: HandoffPendingApproval | null;
    },
  ): HandoffRun | undefined {
    const existing = this.getHandoffRun(runId);
    if (!existing) return undefined;
    const now = nowIso();
    const keep = <T>(value: T | null | undefined, current: T | undefined): T | null =>
      value === null ? null : (value ?? current ?? null);
    const pending = keep(patch.pendingApproval, existing.pendingApproval);
    this.db
      .prepare(
        `UPDATE handoff_runs SET
          status = ?,
          steps_used = ?,
          requires_approval_reason = ?,
          last_error = ?,
          output = ?,
          updated_at = ?,
          finished_at = ?,
          end_reason = ?,
          workspace_dir = ?,
          executor = ?,
          pending_approval_json = ?
         WHERE run_id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.stepsUsed ?? existing.stepsUsed,
        keep(patch.requiresApprovalReason, existing.requiresApprovalReason),
        keep(patch.lastError, existing.lastError),
        keep(patch.output, existing.output),
        now,
        keep(patch.finishedAt, existing.finishedAt),
        keep(patch.endReason, existing.endReason),
        keep(patch.workspaceDir, existing.workspaceDir),
        keep(patch.executor, existing.executor),
        pending ? JSON.stringify(pending) : null,
        runId,
      );

    return this.getHandoffRun(runId);
  }

  // ---------------------------------------------------------------------------
  // Receiver-side handoff policy (#7, #9)
  // ---------------------------------------------------------------------------

  public getHandoffPolicy(): HandoffPolicy {
    const raw = this.getSetting('handoffPolicy');
    if (raw) {
      try {
        const parsed = HandoffPolicySchema.safeParse(JSON.parse(raw));
        if (parsed.success) return parsed.data;
      } catch {
        // fall through to safe defaults
      }
    }
    return HandoffPolicySchema.parse({});
  }

  public setHandoffPolicy(policy: HandoffPolicy): HandoffPolicy {
    const validated = HandoffPolicySchema.parse(policy);
    this.setSetting('handoffPolicy', JSON.stringify(validated));
    return validated;
  }

  public appendAgentLog(
    runId: string,
    itemId: string,
    level: 'info' | 'warn' | 'error',
    line: string,
    timestamp: string = nowIso(),
  ): AgentLogEntry {
    const res = this.db
      .prepare(
        `INSERT INTO agent_logs (run_id, item_id, level, line, timestamp) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(runId, itemId, level, line, timestamp);
    return {
      id: Number(res.lastInsertRowid),
      runId,
      itemId,
      level,
      line,
      timestamp,
    };
  }

  public listAgentLogs(runId: string): AgentLogEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM agent_logs WHERE run_id = ? ORDER BY id ASC`)
      .all(runId) as RawRow[];
    return rows.map((row) => ({
      id: Number(row.id),
      runId: String(row.run_id),
      itemId: String(row.item_id),
      level: String(row.level) as 'info' | 'warn' | 'error',
      line: String(row.line),
      timestamp: String(row.timestamp),
    }));
  }

  // ---------------------------------------------------------------------------
  // Offline DKG Sync Queue & Seen SWM Packets
  // ---------------------------------------------------------------------------

  /**
   * Queues a DKG write. A pending entry with the same `dedupeKey` (default `<op>:<itemId>`) is
   * replaced in place, keeping its position, so repeated edits of one item send only the latest
   * state. Beyond {@link SYNC_QUEUE_MAX_PENDING} pending rows the oldest are dead-lettered.
   */
  public enqueueSync(
    opType: SyncOpType,
    payload: unknown,
    itemId?: string,
    options?: { dedupeKey?: string | null },
  ): SyncQueueEntry {
    const now = nowIso();
    const payloadJson = JSON.stringify(payload);
    const dedupeKey =
      options?.dedupeKey === null ? null : (options?.dedupeKey ?? (itemId ? `${opType}:${itemId}` : null));

    if (dedupeKey) {
      const existing = this.db
        .prepare(`SELECT * FROM sync_queue WHERE dedupe_key = ? AND state = 'pending' ORDER BY seq ASC LIMIT 1`)
        .get(dedupeKey) as RawRow | undefined;
      if (existing) {
        this.db
          .prepare(
            `UPDATE sync_queue SET payload_json = ?, attempts = 0, last_error = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
          )
          .run(payloadJson, now, String(existing.id));
        return this.getSyncQueueEntry(String(existing.id))!;
      }
      // A newer state supersedes a rejected older one for the same key.
      this.db.prepare(`DELETE FROM sync_queue WHERE dedupe_key = ? AND state = 'dead'`).run(dedupeKey);
    }

    const id = `sync_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const seqRow = this.db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM sync_queue`).get() as RawRow;
    const seq = Number(seqRow.next ?? 1);
    this.db
      .prepare(
        `INSERT INTO sync_queue (id, op_type, item_id, payload_json, attempts, last_error, created_at, updated_at, seq, state, next_attempt_at, dedupe_key)
         VALUES (?, ?, ?, ?, 0, NULL, ?, ?, ?, 'pending', NULL, ?)`,
      )
      .run(id, opType, itemId ?? null, payloadJson, now, now, seq, dedupeKey);

    const overflow = this.countSyncQueue() - SYNC_QUEUE_MAX_PENDING;
    if (overflow > 0) {
      this.db
        .prepare(
          `UPDATE sync_queue SET state = 'dead', last_error = ?, updated_at = ?
           WHERE id IN (SELECT id FROM sync_queue WHERE state = 'pending' ORDER BY seq ASC LIMIT ?)`,
        )
        .run(`Evicted: offline queue is full (${SYNC_QUEUE_MAX_PENDING} pending entries)`, now, overflow);
    }

    return this.getSyncQueueEntry(id)!;
  }

  public getSyncQueueEntry(id: string): SyncQueueEntry | undefined {
    const row = this.db.prepare(`SELECT * FROM sync_queue WHERE id = ?`).get(id) as RawRow | undefined;
    return row ? mapSyncQueueRow(row) : undefined;
  }

  /** Pending entries whose backoff has elapsed, oldest first. */
  public listSyncQueue(limit = 50, referenceIso: string = nowIso()): SyncQueueEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sync_queue
         WHERE state = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(referenceIso, limit) as RawRow[];
    return rows.map(mapSyncQueueRow);
  }

  public listDeadSyncQueue(limit = 100): SyncQueueEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM sync_queue WHERE state = 'dead' ORDER BY seq ASC LIMIT ?`)
      .all(limit) as RawRow[];
    return rows.map(mapSyncQueueRow);
  }

  public deleteSyncQueueEntry(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM sync_queue WHERE id = ?`).run(id);
    return Number(res.changes ?? 0) > 0;
  }

  /** Records a transient failure and schedules the next attempt. */
  public markSyncQueueAttempt(id: string, errorMessage: string, nextAttemptAt?: string): void {
    this.db
      .prepare(
        `UPDATE sync_queue SET attempts = attempts + 1, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(errorMessage, nextAttemptAt ?? null, nowIso(), id);
  }

  /** Moves an entry the node rejected permanently out of the way of the rest of the queue. */
  public deadLetterSyncQueueEntry(id: string, errorMessage: string): void {
    this.db
      .prepare(
        `UPDATE sync_queue SET state = 'dead', attempts = attempts + 1, last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(errorMessage, nowIso(), id);
  }

  /** Puts a dead-lettered entry back at its original position for one more try. */
  public retrySyncQueueEntry(id: string): SyncQueueEntry | undefined {
    const res = this.db
      .prepare(
        `UPDATE sync_queue SET state = 'pending', attempts = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND state = 'dead'`,
      )
      .run(nowIso(), id);
    return Number(res.changes ?? 0) > 0 ? this.getSyncQueueEntry(id) : undefined;
  }

  /** Number of pending (not dead-lettered) entries. */
  public countSyncQueue(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM sync_queue WHERE state = 'pending'`)
      .get() as RawRow;
    return Number(row?.cnt ?? 0);
  }

  /** Drops every queued (pending or dead) DKG write for an item. */
  public purgeSyncQueueForItem(itemId: string): number {
    const res = this.db.prepare(`DELETE FROM sync_queue WHERE item_id = ?`).run(itemId);
    return Number(res.changes ?? 0);
  }

  public countDeadSyncQueue(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM sync_queue WHERE state = 'dead'`)
      .get() as RawRow;
    return Number(row?.cnt ?? 0);
  }

  /** Drops obsolete pre-v2 unreadable SWM queue entries so they do not pin status to degraded. */
  public discardUnreadableLegacyDeadLetters(): number {
    const res = this.db
      .prepare(
        `DELETE FROM sync_queue WHERE state = 'dead' AND last_error = 'Unreadable queue entry'`,
      )
      .run();
    return Number(res.changes ?? 0);
  }

  /** Drops all dead-lettered entries from sync_queue. */
  public discardAllDeadSyncQueue(): number {
    const res = this.db.prepare(`DELETE FROM sync_queue WHERE state = 'dead'`).run();
    return Number(res.changes ?? 0);
  }

  public hasSeenSwmPacket(packetId: string): boolean {
    const row = this.db
      .prepare(`SELECT packet_id FROM seen_swm_packets WHERE packet_id = ?`)
      .get(packetId) as RawRow | undefined;
    return Boolean(row);
  }

  public markSeenSwmPacket(packetId: string): void {
    this.db
      .prepare(`INSERT OR IGNORE INTO seen_swm_packets (packet_id, received_at) VALUES (?, ?)`)
      .run(packetId, nowIso());
  }

  // ---------------------------------------------------------------------------
  // SWM v2 Identity Keys, Peer Pinning, Replay Window & Encrypted Settings
  // ---------------------------------------------------------------------------

  public ensureActorSwmKeys(actorId: string): { signPublicKey: string; encPublicKey: string } {
    const existing = this.db
      .prepare(`SELECT sign_public_key, enc_public_key FROM actor_keys WHERE actor_id = ?`)
      .get(actorId) as RawRow | undefined;
    if (existing?.sign_public_key && existing?.enc_public_key) {
      const signPub = String(existing.sign_public_key);
      const encPub = String(existing.enc_public_key);
      this.db
        .prepare(
          `UPDATE actors SET swm_public_key = COALESCE(swm_public_key, ?), swm_enc_public_key = COALESCE(swm_enc_public_key, ?) WHERE actor_id = ?`,
        )
        .run(signPub, encPub, actorId);
      return { signPublicKey: signPub, encPublicKey: encPub };
    }
    const signPair = generateSwmSigningKeypair();
    const encPair = generateSwmEncryptionKeypair();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO actor_keys (
          actor_id, sign_public_key, sign_private_key_pkcs8, enc_public_key, enc_private_key_pkcs8, next_seq, created_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        actorId,
        signPair.publicKeyB64,
        this.vault.encrypt(signPair.privateKeyPkcs8B64),
        encPair.publicKeyB64,
        this.vault.encrypt(encPair.privateKeyPkcs8B64),
        now,
      );
    const row = this.db
      .prepare(`SELECT sign_public_key, enc_public_key FROM actor_keys WHERE actor_id = ?`)
      .get(actorId) as RawRow;
    const signPub = String(row.sign_public_key);
    const encPub = String(row.enc_public_key);
    this.db
      .prepare(`UPDATE actors SET swm_public_key = ?, swm_enc_public_key = ? WHERE actor_id = ?`)
      .run(signPub, encPub, actorId);
    return { signPublicKey: signPub, encPublicKey: encPub };
  }

  /**
   * Seeds SWM v2 identity keys derived from the 12-word recovery phrase. Existing keys are left
   * untouched unless `overwrite` is true, in which case the actor's key material is replaced while
   * preserving the sender sequence counter.
   */
  public seedActorSwmKeys(
    actorId: string,
    keys: { signing: SwmSigningKeypair; encryption: SwmEncryptionKeypair },
    options?: { overwrite?: boolean },
  ): { publicKeyB64: string; encPublicKeyB64: string } {
    const signPublicKey = keys.signing.publicKeyB64;
    const encPublicKey = keys.encryption.publicKeyB64;
    const signPrivateKeyEnc = this.vault.encrypt(keys.signing.privateKeyPkcs8B64);
    const encPrivateKeyEnc = this.vault.encrypt(keys.encryption.privateKeyPkcs8B64);
    const overwrite = options?.overwrite === true;
    const now = nowIso();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(`SELECT actor_id FROM actor_keys WHERE actor_id = ? LIMIT 1`)
        .get(actorId) as RawRow | undefined;

      if (existing) {
        if (overwrite) {
          this.db
            .prepare(
              `UPDATE actor_keys
               SET sign_public_key = ?, sign_private_key_pkcs8 = ?, enc_public_key = ?, enc_private_key_pkcs8 = ?
               WHERE actor_id = ?`,
            )
            .run(signPublicKey, signPrivateKeyEnc, encPublicKey, encPrivateKeyEnc, actorId);
        }
      } else {
        this.db
          .prepare(
            `INSERT INTO actor_keys (
              actor_id, sign_public_key, sign_private_key_pkcs8, enc_public_key, enc_private_key_pkcs8, next_seq, created_at
            ) VALUES (?, ?, ?, ?, ?, 1, ?)`,
          )
          .run(actorId, signPublicKey, signPrivateKeyEnc, encPublicKey, encPrivateKeyEnc, now);
      }

      if (overwrite) {
        this.db
          .prepare(
            `UPDATE actors
             SET swm_public_key = ?, swm_enc_public_key = ?, updated_at = ?
             WHERE actor_id = ?`,
          )
          .run(signPublicKey, encPublicKey, now, actorId);
      } else {
        this.db
          .prepare(
            `UPDATE actors
             SET swm_public_key = COALESCE(swm_public_key, ?),
                 swm_enc_public_key = COALESCE(swm_enc_public_key, ?),
                 updated_at = ?
             WHERE actor_id = ?`,
          )
          .run(signPublicKey, encPublicKey, now, actorId);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { publicKeyB64: signPublicKey, encPublicKeyB64: encPublicKey };
  }

  public getActorSwmSigningKey(actorId: string): SwmKeypair {
    this.ensureActorSwmKeys(actorId);
    const row = this.db
      .prepare(`SELECT sign_public_key, sign_private_key_pkcs8 FROM actor_keys WHERE actor_id = ?`)
      .get(actorId) as RawRow;
    return {
      publicKeyB64: String(row.sign_public_key),
      privateKeyPkcs8B64: this.vault.decrypt(String(row.sign_private_key_pkcs8)),
    };
  }

  public getActorSwmEncryptionPrivateKey(actorId: string): string | undefined {
    this.ensureActorSwmKeys(actorId);
    const row = this.db
      .prepare(`SELECT enc_private_key_pkcs8 FROM actor_keys WHERE actor_id = ?`)
      .get(actorId) as RawRow | undefined;
    if (!row?.enc_private_key_pkcs8) return undefined;
    return this.vault.decrypt(String(row.enc_private_key_pkcs8));
  }

  public nextSwmSenderSeq(actorId: string): number {
    this.ensureActorSwmKeys(actorId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(`UPDATE actor_keys SET next_seq = next_seq + 1 WHERE actor_id = ?`)
        .run(actorId);
      const row = this.db
        .prepare(`SELECT next_seq FROM actor_keys WHERE actor_id = ?`)
        .get(actorId) as RawRow;
      this.db.exec('COMMIT');
      return Number(row.next_seq);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getSwmPeerKey(actorId: string): string | undefined {
    const row = this.db
      .prepare(`SELECT public_key FROM swm_peer_keys WHERE actor_id = ?`)
      .get(actorId) as RawRow | undefined;
    return typeof row?.public_key === 'string' ? row.public_key : undefined;
  }

  public pinSwmPeerKey(actorId: string, publicKey: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO swm_peer_keys (actor_id, public_key, first_seen_at) VALUES (?, ?, ?)`,
      )
      .run(actorId, publicKey, nowIso());
  }

  /** Checks whether `(senderPublicKey, seq, nonce)` is fresh within the 256-slot sliding window. */
  public checkSwmReplay(senderPublicKey: string, seq: number, nonce: string): boolean {
    if (!Number.isInteger(seq) || seq < 1) return false;
    const row = this.db
      .prepare(`SELECT max_seq, bitmap_json, recent_nonces_json FROM swm_sender_replay WHERE sender_public_key = ?`)
      .get(senderPublicKey) as RawRow | undefined;
    if (!row) return true;
    const recentNonces = parseJson<string[]>(row.recent_nonces_json) ?? [];
    if (recentNonces.includes(nonce)) return false;
    const maxSeq = Number(row.max_seq ?? 0);
    if (seq > maxSeq) return true;
    if (maxSeq - seq >= 256) return false;
    const seenOffsets = new Set<number>(parseJson<number[]>(row.bitmap_json) ?? []);
    return !seenOffsets.has(maxSeq - seq);
  }

  public recordSwmReplay(senderPublicKey: string, seq: number, nonce: string): void {
    const row = this.db
      .prepare(`SELECT max_seq, bitmap_json, recent_nonces_json FROM swm_sender_replay WHERE sender_public_key = ?`)
      .get(senderPublicKey) as RawRow | undefined;
    const prevMax = Number(row?.max_seq ?? 0);
    const prevOffsets = parseJson<number[]>(row?.bitmap_json) ?? [];
    const prevNonces = parseJson<string[]>(row?.recent_nonces_json) ?? [];

    let nextMax = prevMax;
    let nextOffsets: number[];
    if (seq > prevMax) {
      const shift = seq - prevMax;
      nextMax = seq;
      nextOffsets = [
        0,
        ...prevOffsets.map((off) => off + shift).filter((off) => off > 0 && off < 256),
      ];
    } else {
      const set = new Set(prevOffsets);
      const off = prevMax - seq;
      if (off >= 0 && off < 256) set.add(off);
      nextOffsets = Array.from(set).sort((a, b) => a - b);
    }
    const nextNonces = [...prevNonces.filter((n) => n !== nonce), nonce].slice(-512);
    this.db
      .prepare(
        `INSERT INTO swm_sender_replay (sender_public_key, max_seq, bitmap_json, recent_nonces_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sender_public_key) DO UPDATE SET
           max_seq = excluded.max_seq,
           bitmap_json = excluded.bitmap_json,
           recent_nonces_json = excluded.recent_nonces_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        senderPublicKey,
        nextMax,
        JSON.stringify(nextOffsets),
        JSON.stringify(nextNonces),
        nowIso(),
      );
  }

  public getEncryptedSetting(key: string): string | undefined {
    const raw = this.getSetting(key);
    if (!raw) return undefined;
    try {
      return this.vault.decrypt(raw);
    } catch {
      return undefined;
    }
  }

  public setEncryptedSetting(key: string, plaintext: string): void {
    this.setSetting(key, this.vault.encrypt(plaintext));
  }

  // ---------------------------------------------------------------------------
  // Runtime Settings
  // ---------------------------------------------------------------------------

  public getSetting(key: string): string | undefined {
    const row = this.db
      .prepare(`SELECT value FROM settings WHERE key = ?`)
      .get(key) as RawRow | undefined;
    return typeof row?.value === 'string' ? row.value : undefined;
  }

  public setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, nowIso());
  }

  public deleteSetting(key: string): void {
    this.db.prepare(`DELETE FROM settings WHERE key = ?`).run(key);
  }

  public hasPendingRecoveryCleanup(actorId: string): boolean {
    return this.getSetting(`${RECOVERY_CLEANUP_PREFIX}${actorId}`) !== undefined;
  }

  public confirmRecoveryBackup(actorId: string, replacement?: string | null): boolean {
    const pendingKey = `${RECOVERY_BACKUP_PENDING_PREFIX}${actorId}`;
    if (replacement !== undefined) {
      const keypairKey = `keypair_enc:${actorId}`;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (replacement === null) this.deleteSetting(keypairKey);
        else this.setSetting(keypairKey, replacement);
        this.deleteSetting(pendingKey);
        // Commit the marker with the row change so an interrupted cleanup can resume.
        this.setSetting(`${RECOVERY_CLEANUP_PREFIX}${actorId}`, crypto.randomUUID());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } else {
      this.deleteSetting(pendingKey);
    }

    if (!this.hasPendingRecoveryCleanup(actorId)) return false;
    this.finishRecoveryCleanup();
    if (this.hasPendingRecoveryCleanup(actorId)) throw new Error('Recovery database cleanup is still pending');
    return true;
  }

  private finishRecoveryCleanup(): void {
    const markers = this.db.prepare('SELECT key, value FROM settings WHERE key GLOB ?')
      .all(`${RECOVERY_CLEANUP_PREFIX}*`) as { key: string; value: string }[];
    if (!markers.length) return;

    if (this.dbPath !== ':memory:') {
      // Rebuild the database to remove obsolete record bytes, then discard older WAL frames.
      this.db.exec('VACUUM main');
      const checkpoint = this.db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get();
      if (checkpoint?.busy !== 0 || checkpoint.log !== 0) {
        throw new Error('Recovery database checkpoint did not finish');
      }
    }

    const clear = this.db.prepare('DELETE FROM settings WHERE key = ? AND value = ?');
    for (const { key, value } of markers) clear.run(key, value);
  }

  public getRuntimeSettings(config: DaemonConfig): RuntimeSettings {
    const rawGuardMode = this.getSetting('guardMode');
    const parsedGuardMode = GuardModeSchema.safeParse(rawGuardMode);
    return {
      aiProvider: this.getSetting('aiProvider') ?? config.aiProvider,
      opencodeUrl: this.getSetting('opencodeUrl') ?? config.opencodeUrl,
      ollamaHost: this.getSetting('ollamaHost') ?? config.ollamaHost,
      ollamaModel: this.getSetting('ollamaModel') ?? config.ollamaModel,
      dkgApiUrl: this.getSetting('dkgApiUrl') ?? config.dkgApiUrl,
      dkgContextGraphId: this.getSetting('dkgContextGraphId') ?? config.dkgContextGraphId,
      autoSyncDkg: (this.getSetting('autoSyncDkg') ?? 'true') === 'true',
      guardMode: parsedGuardMode.success ? parsedGuardMode.data : 'strict',
      hasAiApiKey: Boolean(this.getSetting('aiProviderApiKeyEnc') || config.aiProviderApiKey),
      hasTeamSwmPassphrase: Boolean(
        this.getSetting('teamSwmPassphraseEnc') || config.teamSwmPassphrase,
      ),
    };
  }

  public updateRuntimeSettings(
    patch: Partial<{
      aiProvider: string;
      opencodeUrl: string;
      ollamaHost: string;
      ollamaModel: string;
      dkgApiUrl: string;
      dkgContextGraphId: string;
      autoSyncDkg: boolean;
      guardMode: GuardMode;
    }>,
    config: DaemonConfig,
  ): RuntimeSettings {
    const validatedGuardMode =
      patch.guardMode !== undefined ? GuardModeSchema.parse(patch.guardMode) : undefined;
    const entries: Array<[string, string | undefined]> = [
      ['aiProvider', patch.aiProvider],
      ['opencodeUrl', patch.opencodeUrl],
      ['ollamaHost', patch.ollamaHost],
      ['ollamaModel', patch.ollamaModel],
      ['dkgApiUrl', patch.dkgApiUrl],
      ['dkgContextGraphId', patch.dkgContextGraphId],
      [
        'autoSyncDkg',
        patch.autoSyncDkg !== undefined ? String(patch.autoSyncDkg) : undefined,
      ],
      ['guardMode', validatedGuardMode],
    ];
    for (const [key, value] of entries) {
      if (value !== undefined) {
        this.setSetting(key, value);
      }
    }
    return this.getRuntimeSettings(config);
  }

  // ---------------------------------------------------------------------------
  // v0.2 Staging Attachments, Clipboard Ring, & Selective History Clear
  // ---------------------------------------------------------------------------

  public addStagedAttachment(input: {
    id?: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    sha256: string;
    exifStripped?: boolean;
    extractedText?: string;
    storagePath: string;
  }): StagedAttachment {
    const id = input.id ?? `stg_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO staged_attachments (
          id, name, mime_type, size_bytes, sha256, exif_stripped, extracted_text, storage_path, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.mimeType,
        input.sizeBytes,
        input.sha256,
        input.exifStripped ? 1 : 0,
        input.extractedText ?? null,
        input.storagePath,
        now,
      );

    return StagedAttachmentSchema.parse({
      id,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      exifStripped: Boolean(input.exifStripped),
      ...(input.extractedText !== undefined ? { extractedText: input.extractedText } : {}),
      createdAt: now,
    });
  }

  public listStagedAttachments(): StagedAttachment[] {
    const rows = this.db
      .prepare(`SELECT * FROM staged_attachments ORDER BY created_at DESC, rowid DESC`)
      .all() as RawRow[];
    return rows.map((row) =>
      StagedAttachmentSchema.parse({
        id: String(row.id),
        name: String(row.name),
        mimeType: String(row.mime_type),
        sizeBytes: Number(row.size_bytes),
        sha256: String(row.sha256),
        exifStripped: Number(row.exif_stripped ?? 0) === 1,
        ...(typeof row.extracted_text === 'string'
          ? { extractedText: row.extracted_text }
          : {}),
        createdAt: String(row.created_at),
      }),
    );
  }

  public getStagedAttachmentRecord(
    id: string,
  ): { attachment: StagedAttachment; storagePath: string } | undefined {
    const row = this.db
      .prepare(`SELECT * FROM staged_attachments WHERE id = ?`)
      .get(id) as RawRow | undefined;
    if (!row) return undefined;
    return {
      attachment: StagedAttachmentSchema.parse({
        id: String(row.id),
        name: String(row.name),
        mimeType: String(row.mime_type),
        sizeBytes: Number(row.size_bytes),
        sha256: String(row.sha256),
        exifStripped: Number(row.exif_stripped ?? 0) === 1,
        ...(typeof row.extracted_text === 'string'
          ? { extractedText: row.extracted_text }
          : {}),
        createdAt: String(row.created_at),
      }),
      storagePath: String(row.storage_path),
    };
  }

  public countStagedBySha256(sha256: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM staged_attachments WHERE sha256 = ?`)
      .get(sha256) as RawRow;
    return Number(row?.cnt ?? 0);
  }

  public deleteStagedAttachment(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM staged_attachments WHERE id = ?`).run(id);
    return Number(res.changes ?? 0) > 0;
  }

  public pushClipboardEntry(input: {
    text: string;
    source?: string;
  }): { skipped: boolean; duplicate?: boolean; entry?: ClipboardEntry } {
    if (isSensitiveClipboardText(input.text)) {
      return { skipped: true };
    }

    const latest = this.db
      .prepare(`SELECT * FROM clipboard_history ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get() as RawRow | undefined;

    if (latest && String(latest.text) === input.text) {
      return {
        skipped: false,
        duplicate: true,
        entry: ClipboardEntrySchema.parse({
          id: String(latest.id),
          text: String(latest.text),
          preview: String(latest.preview),
          ...(typeof latest.source === 'string' && latest.source
            ? { source: latest.source }
            : {}),
          createdAt: String(latest.created_at),
        }),
      };
    }

    const id = `clip_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const preview =
      input.text.replace(/\s+/g, ' ').trim().slice(0, 120) || input.text.slice(0, 120);
    const createdAt = nowIso();

    this.db
      .prepare(
        `INSERT INTO clipboard_history (id, text, preview, source, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, input.text, preview, input.source?.trim() || null, createdAt);

    this.db.exec(
      `DELETE FROM clipboard_history
       WHERE id NOT IN (
         SELECT id FROM clipboard_history ORDER BY created_at DESC, rowid DESC LIMIT 20
       )`,
    );

    const entry = ClipboardEntrySchema.parse({
      id,
      text: input.text,
      preview,
      ...(input.source?.trim() ? { source: input.source.trim() } : {}),
      createdAt,
    });

    return { skipped: false, duplicate: false, entry };
  }

  public listClipboardHistory(limit = 20): ClipboardEntry[] {
    const boundedLimit = Math.min(Math.max(limit, 1), 100);
    const rows = this.db
      .prepare(`SELECT * FROM clipboard_history ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(boundedLimit) as RawRow[];
    return rows.map((row) =>
      ClipboardEntrySchema.parse({
        id: String(row.id),
        text: String(row.text),
        preview: String(row.preview),
        ...(typeof row.source === 'string' && row.source ? { source: row.source } : {}),
        createdAt: String(row.created_at),
      }),
    );
  }

  public clearClipboardHistory(): number {
    const res = this.db.prepare(`DELETE FROM clipboard_history`).run();
    return Number(res.changes ?? 0);
  }

  public clearHistoryForTarget(target: string): { deletedCount: number } {
    const decoded = decodeURIComponent(target).trim();
    if (!decoded) return { deletedCount: 0 };

    const isAll = decoded.toLowerCase() === 'all';
    const actor = isAll ? undefined : this.findActorByHandleOrId(decoded);
    const targetId = actor?.actorId ?? decoded;
    const targetHandle = (
      actor?.handle ?? (decoded.startsWith('@') ? decoded : `@${decoded}`)
    ).toLowerCase();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare(`SELECT * FROM items WHERE mode IN ('message', 'handoff')`)
        .all() as RawRow[];

      const matchedIds: string[] = [];
      for (const row of rows) {
        if (isAll) {
          matchedIds.push(String(row.id));
          continue;
        }
        const item = mapRowToItem(row);
        const matchesRef = (ref?: RecipientRef): boolean => {
          if (!ref) return false;
          if (ref.actorId && ref.actorId === targetId) return true;
          if (ref.handle.toLowerCase() === targetHandle) return true;
          if (targetHandle === '@team' && ref.kind === 'team') return true;
          return false;
        };

        const matched =
          item.senderId === targetId ||
          item.senderHandle.toLowerCase() === targetHandle ||
          matchesRef(item.recipient) ||
          Boolean(item.recipients?.some(matchesRef)) ||
          item.handoff?.targetActorId === targetId ||
          item.handoff?.targetHandle.toLowerCase() === targetHandle ||
          item.handoff?.sourceActorId === targetId ||
          item.handoff?.sourceHandle.toLowerCase() === targetHandle;

        if (matched) {
          matchedIds.push(item.id);
        }
      }

      if (matchedIds.length > 0) {
        const delLogs = this.db.prepare(`DELETE FROM agent_logs WHERE item_id = ?`);
        const delRuns = this.db.prepare(`DELETE FROM handoff_runs WHERE item_id = ?`);
        const delAcks = this.db.prepare(`DELETE FROM inbox_acks WHERE item_id = ?`);
        const delItem = this.db.prepare(`DELETE FROM items WHERE id = ?`);
        // Cleared history must not be sent to the DKG node afterwards (#129).
        const delQueued = this.db.prepare(`DELETE FROM sync_queue WHERE item_id = ?`);
        for (const itemId of matchedIds) {
          delQueued.run(itemId);
          delLogs.run(itemId);
          delRuns.run(itemId);
          delAcks.run(itemId);
          delItem.run(itemId);
        }
      }

      this.db.exec('COMMIT');
      return { deletedCount: matchedIds.length };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // v0.5 Blackbox Security Events
  // ---------------------------------------------------------------------------

  public appendSecurityEvent(input: {
    source: GuardSource;
    sourceId?: string;
    actorHandle?: string;
    action: GuardVerdictAction;
    severity: GuardSeverity;
    riskScore: number;
    summary: string;
    findings: GuardFinding[];
    engineUsed: string;
    createdAt?: string;
  }): SecurityEvent {
    const createdAt = input.createdAt ?? nowIso();
    const validatedFindings = input.findings.map((f) => GuardFindingSchema.parse(f));
    const res = this.db
      .prepare(
        `INSERT INTO security_events (
          source, source_id, actor_handle, action, severity, risk_score,
          summary, findings_json, engine_used, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.source,
        input.sourceId ?? null,
        input.actorHandle ?? null,
        input.action,
        input.severity,
        input.riskScore,
        input.summary,
        JSON.stringify(validatedFindings),
        input.engineUsed,
        createdAt,
      );

    return SecurityEventSchema.parse({
      id: Number(res.lastInsertRowid),
      source: input.source,
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
      ...(input.actorHandle ? { actorHandle: input.actorHandle } : {}),
      action: input.action,
      severity: input.severity,
      riskScore: input.riskScore,
      summary: input.summary,
      findings: validatedFindings,
      engineUsed: input.engineUsed,
      createdAt,
    });
  }

  public listSecurityEvents(limit = 50): SecurityEvent[] {
    const boundedLimit = Math.min(Math.max(limit, 1), 500);
    const rows = this.db
      .prepare(`SELECT * FROM security_events ORDER BY id DESC LIMIT ?`)
      .all(boundedLimit) as RawRow[];

    return rows.map((row) =>
      SecurityEventSchema.parse({
        id: Number(row.id),
        source: String(row.source),
        ...(typeof row.source_id === 'string' && row.source_id
          ? { sourceId: row.source_id }
          : {}),
        ...(typeof row.actor_handle === 'string' && row.actor_handle
          ? { actorHandle: row.actor_handle }
          : {}),
        action: String(row.action),
        severity: String(row.severity),
        riskScore: Number(row.risk_score ?? 0),
        summary: String(row.summary),
        findings: parseJson<GuardFinding[]>(row.findings_json) ?? [],
        engineUsed: String(row.engine_used),
        createdAt: String(row.created_at),
      }),
    );
  }

  public clearSecurityEvents(): number {
    const res = this.db.prepare(`DELETE FROM security_events`).run();
    return Number(res.changes ?? 0);
  }

  public getSecurityEventStats(): {
    totalEvents: number;
    blockedCount: number;
    quarantinedCount: number;
    flaggedCount: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_events,
           COALESCE(SUM(CASE WHEN action = 'block' THEN 1 ELSE 0 END), 0) AS blocked_count,
           COALESCE(SUM(CASE WHEN action = 'quarantine' THEN 1 ELSE 0 END), 0) AS quarantined_count,
           COALESCE(SUM(CASE WHEN action = 'flag' THEN 1 ELSE 0 END), 0) AS flagged_count
         FROM security_events`,
      )
      .get() as RawRow | undefined;

    return {
      totalEvents: Number(row?.total_events ?? 0),
      blockedCount: Number(row?.blocked_count ?? 0),
      quarantinedCount: Number(row?.quarantined_count ?? 0),
      flaggedCount: Number(row?.flagged_count ?? 0),
    };
  }

  // ---------------------------------------------------------------------------
  // V10 Edge Node Identity, Trust Allowlist, Group Keys, P2P & Session Handoff
  // ---------------------------------------------------------------------------

  private v10Err(status: number, code: string, message: string): Error {
    return Object.assign(new Error(message), { name: 'V10Error', status, code });
  }

  public upsertNodeIdentity(input: {
    peerId: string;
    displayName: string;
    publicKey: string;
    relayMultiaddrs?: string[];
    contactCardUri: string;
  }): {
    peerId: string;
    displayName: string;
    publicKey: string;
    relayMultiaddrs: string[];
    contactCardUri: string;
    createdAt: string;
    updatedAt: string;
  } {
    const now = nowIso();
    const existing = this.db
      .prepare(`SELECT * FROM node_identity WHERE peer_id = ? LIMIT 1`)
      .get(input.peerId) as RawRow | undefined;
    const relayJson = JSON.stringify(input.relayMultiaddrs ?? []);
    if (existing) {
      this.db
        .prepare(
          `UPDATE node_identity
           SET display_name = ?, public_key = ?, relay_multiaddrs_json = ?, contact_card_uri = ?, updated_at = ?
           WHERE peer_id = ?`,
        )
        .run(input.displayName, input.publicKey, relayJson, input.contactCardUri, now, input.peerId);
    } else {
      this.db
        .prepare(
          `INSERT INTO node_identity
           (peer_id, display_name, public_key, relay_multiaddrs_json, contact_card_uri, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.peerId, input.displayName, input.publicKey, relayJson, input.contactCardUri, now, now);
    }
    return this.getNodeIdentity(input.peerId)!;
  }

  public getNodeIdentity(peerId?: string): {
    peerId: string;
    displayName: string;
    publicKey: string;
    relayMultiaddrs: string[];
    contactCardUri: string;
    createdAt: string;
    updatedAt: string;
  } | undefined {
    const row = (peerId
      ? this.db.prepare(`SELECT * FROM node_identity WHERE peer_id = ? LIMIT 1`).get(peerId)
      : this.db.prepare(`SELECT * FROM node_identity ORDER BY updated_at DESC LIMIT 1`).get()) as
      | RawRow
      | undefined;
    if (!row) return undefined;
    return {
      peerId: String(row.peer_id),
      displayName: String(row.display_name),
      publicKey: String(row.public_key),
      relayMultiaddrs: parseJson<string[]>(row.relay_multiaddrs_json) ?? [],
      contactCardUri: String(row.contact_card_uri),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public getActorManifest(actorId: string): {
    actorId: string;
    allowedSenders: AgentAllowedSenders;
    allowlist: string[];
    canInitiateHandoff: boolean;
    autoReplyEnabled: boolean;
    maxRepliesPerMinute: number;
  } | undefined {
    const actor = this.getActorById(actorId);
    if (!actor) return undefined;
    return {
      actorId: actor.actorId,
      allowedSenders: AgentAllowedSendersSchema.parse(actor.allowedSenders ?? 'owner_only'),
      allowlist: actor.allowlist ?? [],
      canInitiateHandoff: actor.canInitiateHandoff ?? false,
      autoReplyEnabled: actor.autoReplyEnabled ?? false,
      maxRepliesPerMinute: actor.maxRepliesPerMinute ?? 6,
    };
  }

  public updateAgentManifest(actorId: string, rawPatch: AgentManifestUpdate): ActorIdentity {
    const patch = AgentManifestUpdateSchema.parse(rawPatch);
    const actor = this.getActorById(actorId);
    if (!actor) throw this.v10Err(404, 'ACTOR_NOT_FOUND', `Actor ${actorId} not found`);

    const nextAllowed = patch.allowedSenders ?? actor.allowedSenders ?? 'owner_only';
    const nextAllowlist = patch.allowlist ?? actor.allowlist ?? [];
    const nextCanInitiate = patch.canInitiateHandoff ?? actor.canInitiateHandoff ?? false;
    const nextAutoReply = patch.autoReplyEnabled ?? actor.autoReplyEnabled ?? false;
    const nextMaxReplies = patch.maxRepliesPerMinute ?? actor.maxRepliesPerMinute ?? 6;

    this.db
      .prepare(
        `UPDATE actors
         SET allowed_senders = ?,
             allowlist_json = ?,
             can_initiate_handoff = ?,
             auto_reply_enabled = ?,
             max_replies_per_minute = ?,
             updated_at = ?
         WHERE actor_id = ?`,
      )
      .run(
        nextAllowed,
        JSON.stringify(nextAllowlist),
        nextCanInitiate ? 1 : 0,
        nextAutoReply ? 1 : 0,
        nextMaxReplies,
        nowIso(),
        actorId,
      );

    return this.getActorById(actorId)!;
  }

  public findContactByPeerId(peerId: string): ActorIdentity | undefined {
    const trimmed = peerId.trim();
    if (!trimmed) return undefined;
    const row = this.db
      .prepare(
        `SELECT * FROM actors WHERE dkg_peer_id = ? AND is_self = 0 ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(trimmed) as RawRow | undefined;
    return row ? mapRowToActor(row) : undefined;
  }

  public setContactFriendStatus(
    peerIdOrActorId: string,
    rawStatus: ContactFriendStatus,
    keys?: { swmPublicKey?: string; swmEncPublicKey?: string },
  ): ActorIdentity | undefined {
    const status = ContactFriendStatusSchema.parse(rawStatus);
    const target = this.getActorById(peerIdOrActorId) ?? this.findContactByPeerId(peerIdOrActorId);
    if (!target) return undefined;

    const now = nowIso();
    const blocked = status === 'BLOCKED' ? 1 : 0;
    const trustLevel =
      status === 'ACCEPTED'
        ? target.trustLevel === 'self'
          ? 'self'
          : 'trusted'
        : target.trustLevel;
    const nextSignKey = keys?.swmPublicKey?.trim() || null;
    const nextEncKey = keys?.swmEncPublicKey?.trim() || null;

    this.db
      .prepare(
        `UPDATE actors
         SET friend_status = ?,
             blocked = ?,
             trust_level = ?,
             swm_public_key = COALESCE(swm_public_key, ?),
             swm_enc_public_key = COALESCE(swm_enc_public_key, ?),
             updated_at = ?
         WHERE actor_id = ?`,
      )
      .run(status, blocked, trustLevel, nextSignKey, nextEncKey, now, target.actorId);
    return this.getActorById(target.actorId);
  }

  public listContactsByFriendStatus(status?: ContactFriendStatus): ActorIdentity[] {
    const contacts = this.listContacts();
    if (!status) return contacts;
    const normalized = ContactFriendStatusSchema.parse(status);
    return contacts.filter((c) => {
      const effective = c.blocked
        ? 'BLOCKED'
        : c.friendStatus ?? (c.trustLevel === 'trusted' ? 'ACCEPTED' : 'PENDING_OUT');
      return effective === normalized;
    });
  }

  public setGroupContextGraph(groupId: string, contextGraphId: string): ChatGroup {
    const existing = this.getGroupById(groupId);
    if (!existing) throw this.v10Err(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    this.db
      .prepare(`UPDATE chat_groups SET context_graph_id = ?, updated_at = ? WHERE id = ?`)
      .run(contextGraphId, nowIso(), groupId);
    return this.getGroupById(groupId)!;
  }

  public setGroupKeyVersion(groupId: string, keyVersion: number): ChatGroup {
    const existing = this.getGroupById(groupId);
    if (!existing) throw this.v10Err(404, 'GROUP_NOT_FOUND', `Group ${groupId} not found`);
    this.db
      .prepare(`UPDATE chat_groups SET current_key_version = ?, updated_at = ? WHERE id = ?`)
      .run(keyVersion, nowIso(), groupId);
    return this.getGroupById(groupId)!;
  }

  public saveGroupKey(
    groupId: string,
    keyVersion: number,
    encryptedKeyMaterial: string,
    keyAlgorithm = 'AES-256-GCM',
  ): void {
    this.db
      .prepare(
        `INSERT INTO group_keys (group_id, key_version, key_algorithm, encrypted_key_material, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(group_id, key_version) DO UPDATE SET
           key_algorithm = excluded.key_algorithm,
           encrypted_key_material = excluded.encrypted_key_material`,
      )
      .run(groupId, keyVersion, keyAlgorithm, encryptedKeyMaterial, nowIso());
  }

  public getGroupKey(
    groupId: string,
    keyVersion: number,
  ): { groupId: string; keyVersion: number; keyAlgorithm: string; encryptedKeyMaterial: string; createdAt: string } | undefined {
    const row = this.db
      .prepare(`SELECT * FROM group_keys WHERE group_id = ? AND key_version = ? LIMIT 1`)
      .get(groupId, keyVersion) as RawRow | undefined;
    if (!row) return undefined;
    return {
      groupId: String(row.group_id),
      keyVersion: Number(row.key_version),
      keyAlgorithm: String(row.key_algorithm),
      encryptedKeyMaterial: String(row.encrypted_key_material),
      createdAt: String(row.created_at),
    };
  }

  public getLatestGroupKey(
    groupId: string,
  ): { groupId: string; keyVersion: number; keyAlgorithm: string; encryptedKeyMaterial: string; createdAt: string } | undefined {
    const row = this.db
      .prepare(`SELECT * FROM group_keys WHERE group_id = ? ORDER BY key_version DESC LIMIT 1`)
      .get(groupId) as RawRow | undefined;
    if (!row) return undefined;
    return {
      groupId: String(row.group_id),
      keyVersion: Number(row.key_version),
      keyAlgorithm: String(row.key_algorithm),
      encryptedKeyMaterial: String(row.encrypted_key_material),
      createdAt: String(row.created_at),
    };
  }

  public saveGroupKeyBytes(groupId: string, keyVersion: number, keyBytes: Buffer): void {
    const sealed = this.vault.encrypt(keyBytes.toString('base64url'));
    this.saveGroupKey(groupId, keyVersion, sealed, 'AES-256-GCM');
  }

  public getGroupKeyBytes(groupId: string, keyVersion: number): Buffer | undefined {
    const record = this.getGroupKey(groupId, keyVersion);
    if (!record) return undefined;
    const raw = this.vault.decrypt(record.encryptedKeyMaterial);
    return Buffer.from(raw, 'base64url');
  }

  public saveP2pMessage(input: {
    messageId: string;
    conversationId: string;
    direction: 'IN' | 'OUT';
    type: string;
    fromPeerId: string;
    fromActorId: string;
    toPeerId: string;
    toActorId: string;
    hopCount?: number;
    maxHops?: number;
    replyToMessageId?: string | null;
    payload: Record<string, unknown>;
    signature: string;
    keyVersion?: number | null;
    status: P2pMessageStatus;
    errorReason?: string | null;
    createdAt?: string;
  }) {
    const now = input.createdAt ?? nowIso();
    const status = P2pMessageStatusSchema.parse(input.status);
    this.db
      .prepare(
        `INSERT INTO p2p_messages
         (message_id, conversation_id, direction, type, from_peer_id, from_actor_id,
          to_peer_id, to_actor_id, hop_count, max_hops, reply_to_message_id,
          payload_json, signature, key_version, status, error_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.messageId,
        input.conversationId,
        input.direction,
        input.type,
        input.fromPeerId,
        input.fromActorId,
        input.toPeerId,
        input.toActorId,
        input.hopCount ?? 0,
        input.maxHops ?? 3,
        input.replyToMessageId ?? null,
        JSON.stringify(input.payload),
        input.signature,
        input.keyVersion ?? null,
        status,
        input.errorReason ?? null,
        now,
        now,
      );
    return this.getP2pMessageById(input.messageId)!;
  }

  private mapP2pMessageRow(row: RawRow) {
    return {
      messageId: String(row.message_id),
      conversationId: String(row.conversation_id),
      direction: String(row.direction) as 'IN' | 'OUT',
      type: String(row.type),
      fromPeerId: String(row.from_peer_id),
      fromActorId: String(row.from_actor_id),
      toPeerId: String(row.to_peer_id),
      toActorId: String(row.to_actor_id),
      hopCount: Number(row.hop_count ?? 0),
      maxHops: Number(row.max_hops ?? 3),
      replyToMessageId: typeof row.reply_to_message_id === 'string' ? row.reply_to_message_id : null,
      payload: parseJson<Record<string, unknown>>(row.payload_json) ?? {},
      signature: String(row.signature),
      keyVersion: row.key_version != null ? Number(row.key_version) : null,
      status: P2pMessageStatusSchema.parse(String(row.status)),
      errorReason: typeof row.error_reason === 'string' ? row.error_reason : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public getP2pMessageById(messageId: string) {
    const row = this.db
      .prepare(`SELECT * FROM p2p_messages WHERE message_id = ? LIMIT 1`)
      .get(messageId) as RawRow | undefined;
    return row ? this.mapP2pMessageRow(row) : undefined;
  }

  public updateP2pMessageStatus(
    messageId: string,
    rawStatus: P2pMessageStatus,
    errorReason?: string | null,
  ) {
    const status = P2pMessageStatusSchema.parse(rawStatus);
    this.db
      .prepare(
        `UPDATE p2p_messages SET status = ?, error_reason = ?, updated_at = ? WHERE message_id = ?`,
      )
      .run(status, errorReason ?? null, nowIso(), messageId);
    return this.getP2pMessageById(messageId);
  }

  public listP2pMessages(opts: { conversationId?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const rows = (opts.conversationId
      ? this.db
          .prepare(
            `SELECT * FROM p2p_messages WHERE conversation_id = ? ORDER BY created_at ASC LIMIT ?`,
          )
          .all(opts.conversationId, limit)
      : this.db
          .prepare(`SELECT * FROM p2p_messages ORDER BY created_at DESC LIMIT ?`)
          .all(limit)) as RawRow[];
    return rows.map((r) => this.mapP2pMessageRow(r));
  }

  public listQueuedP2pMessages(limit = 50) {
    const bounded = Math.min(Math.max(limit, 1), 500);
    const rows = this.db
      .prepare(
        `SELECT * FROM p2p_messages WHERE direction = 'OUT' AND status = 'QUEUED' ORDER BY created_at ASC LIMIT ?`,
      )
      .all(bounded) as RawRow[];
    return rows.map((r) => this.mapP2pMessageRow(r));
  }

  public hasProcessedMessage(messageId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS found FROM processed_messages WHERE message_id = ? LIMIT 1`)
      .get(messageId) as RawRow | undefined;
    return Boolean(row);
  }

  public markProcessedMessage(messageId: string, fromPeerId: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO processed_messages (message_id, from_peer_id, received_at) VALUES (?, ?, ?)`,
      )
      .run(messageId, fromPeerId, nowIso());
  }

  public checkAndIncrementRateLimit(
    conversationId: string,
    actorId: string,
    maxPerMinute: number,
    isoTime = nowIso(),
  ): { allowed: boolean; count: number; limit: number } {
    const minuteWindow = `${isoTime.slice(0, 16)}:00Z`;
    const row = this.db
      .prepare(
        `SELECT message_count FROM rate_limits WHERE conversation_id = ? AND actor_id = ? AND window_start = ? LIMIT 1`,
      )
      .get(conversationId, actorId, minuteWindow) as RawRow | undefined;
    const current = Number(row?.message_count ?? 0);
    if (current >= maxPerMinute) {
      return { allowed: false, count: current, limit: maxPerMinute };
    }
    this.db
      .prepare(
        `INSERT INTO rate_limits (conversation_id, actor_id, window_start, message_count)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(conversation_id, actor_id, window_start) DO UPDATE SET
           message_count = rate_limits.message_count + 1`,
      )
      .run(conversationId, actorId, minuteWindow);
    return { allowed: true, count: current + 1, limit: maxPerMinute };
  }

  private mapHandoffSessionRow(row: RawRow): HandoffSession {
    return HandoffSessionSchema.parse({
      handoffId: String(row.handoff_id),
      sessionId: String(row.session_id),
      parentHandoffId: typeof row.parent_handoff_id === 'string' ? row.parent_handoff_id : null,
      contextGraphId: String(row.context_graph_id),
      swmAssetUri: String(row.swm_asset_uri),
      fromPeerId: String(row.from_peer_id),
      fromActorId: String(row.from_actor_id),
      toPeerId: String(row.to_peer_id),
      toActorId: String(row.to_actor_id),
      state: HandoffSessionStateSchema.parse(String(row.state)),
      lockHolderActorId:
        typeof row.lock_holder_actor_id === 'string' ? row.lock_holder_actor_id : null,
      ttlSeconds: Number(row.ttl_seconds ?? 300),
      expiresAt: String(row.expires_at),
      objective: String(row.objective),
      rejectReason: typeof row.reject_reason === 'string' ? row.reject_reason : null,
      resultSwmUri: typeof row.result_swm_uri === 'string' ? row.result_swm_uri : null,
      anchoredUal: typeof row.anchored_ual === 'string' ? row.anchored_ual : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    });
  }

  public createHandoffSession(input: {
    handoffId: string;
    sessionId: string;
    parentHandoffId?: string | null;
    contextGraphId: string;
    swmAssetUri: string;
    fromPeerId: string;
    fromActorId: string;
    toPeerId: string;
    toActorId: string;
    state?: HandoffSessionState;
    lockHolderActorId?: string | null;
    ttlSeconds?: number;
    expiresAt: string;
    objective: string;
  }): HandoffSession {
    const now = nowIso();
    const state = HandoffSessionStateSchema.parse(input.state ?? 'OFFERED');
    this.db
      .prepare(
        `INSERT INTO handoff_sessions
         (handoff_id, session_id, parent_handoff_id, context_graph_id, swm_asset_uri,
          from_peer_id, from_actor_id, to_peer_id, to_actor_id, state,
          lock_holder_actor_id, ttl_seconds, expires_at, objective, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.handoffId,
        input.sessionId,
        input.parentHandoffId ?? null,
        input.contextGraphId,
        input.swmAssetUri,
        input.fromPeerId,
        input.fromActorId,
        input.toPeerId,
        input.toActorId,
        state,
        input.lockHolderActorId ?? null,
        input.ttlSeconds ?? 300,
        input.expiresAt,
        input.objective,
        now,
        now,
      );
    return this.getHandoffSession(input.handoffId)!;
  }

  public getHandoffSession(handoffId: string): HandoffSession | undefined {
    const row = this.db
      .prepare(`SELECT * FROM handoff_sessions WHERE handoff_id = ? LIMIT 1`)
      .get(handoffId) as RawRow | undefined;
    return row ? this.mapHandoffSessionRow(row) : undefined;
  }

  public listHandoffSessions(opts: { sessionId?: string; state?: HandoffSessionState } = {}): HandoffSession[] {
    let rows: RawRow[];
    if (opts.sessionId && opts.state) {
      rows = this.db
        .prepare(`SELECT * FROM handoff_sessions WHERE session_id = ? AND state = ? ORDER BY created_at DESC`)
        .all(opts.sessionId, opts.state) as RawRow[];
    } else if (opts.sessionId) {
      rows = this.db
        .prepare(`SELECT * FROM handoff_sessions WHERE session_id = ? ORDER BY created_at DESC`)
        .all(opts.sessionId) as RawRow[];
    } else if (opts.state) {
      rows = this.db
        .prepare(`SELECT * FROM handoff_sessions WHERE state = ? ORDER BY created_at DESC`)
        .all(opts.state) as RawRow[];
    } else {
      rows = this.db
        .prepare(`SELECT * FROM handoff_sessions ORDER BY created_at DESC LIMIT 200`)
        .all() as RawRow[];
    }
    return rows.map((r) => this.mapHandoffSessionRow(r));
  }

  public updateHandoffSession(
    handoffId: string,
    patch: {
      state?: HandoffSessionState;
      lockHolderActorId?: string | null;
      rejectReason?: string | null;
      resultSwmUri?: string | null;
      anchoredUal?: string | null;
    },
  ): HandoffSession {
    const existing = this.getHandoffSession(handoffId);
    if (!existing) throw this.v10Err(404, 'HANDOFF_NOT_FOUND', `Handoff session ${handoffId} not found`);
    const nextState = patch.state ? HandoffSessionStateSchema.parse(patch.state) : existing.state;
    const nextLock =
      patch.lockHolderActorId !== undefined ? patch.lockHolderActorId : existing.lockHolderActorId;
    const nextReject = patch.rejectReason !== undefined ? patch.rejectReason : existing.rejectReason;
    const nextResult = patch.resultSwmUri !== undefined ? patch.resultSwmUri : existing.resultSwmUri;
    const nextUal = patch.anchoredUal !== undefined ? patch.anchoredUal : existing.anchoredUal;

    this.db
      .prepare(
        `UPDATE handoff_sessions
         SET state = ?, lock_holder_actor_id = ?, reject_reason = ?, result_swm_uri = ?, anchored_ual = ?, updated_at = ?
         WHERE handoff_id = ?`,
      )
      .run(nextState, nextLock, nextReject, nextResult, nextUal, nowIso(), handoffId);
    return this.getHandoffSession(handoffId)!;
  }

  public expireStaleHandoffSessions(now = nowIso()): HandoffSession[] {
    const stale = this.db
      .prepare(`SELECT handoff_id FROM handoff_sessions WHERE state = 'OFFERED' AND expires_at <= ?`)
      .all(now) as RawRow[];
    if (stale.length === 0) return [];
    this.db
      .prepare(
        `UPDATE handoff_sessions
         SET state = 'EXPIRED', lock_holder_actor_id = NULL, updated_at = ?
         WHERE state = 'OFFERED' AND expires_at <= ?`,
      )
      .run(now, now);
    return stale
      .map((r) => this.getHandoffSession(String(r.handoff_id)))
      .filter((s): s is HandoffSession => Boolean(s));
  }

  public acquireHandoffTurnLock(
    handoffId: string,
    lockHolderActorId: string,
    now = nowIso(),
  ): HandoffSession {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(
          `UPDATE handoff_sessions
           SET state = 'EXPIRED', lock_holder_actor_id = NULL, updated_at = ?
           WHERE state = 'OFFERED' AND expires_at <= ?`,
        )
        .run(now, now);

      const row = this.db
        .prepare(`SELECT * FROM handoff_sessions WHERE handoff_id = ? LIMIT 1`)
        .get(handoffId) as RawRow | undefined;
      if (!row) {
        throw this.v10Err(404, 'HANDOFF_NOT_FOUND', `Handoff session ${handoffId} not found`);
      }
      const session = this.mapHandoffSessionRow(row);
      if (session.state === 'EXPIRED') {
        throw this.v10Err(410, 'HANDOFF_EXPIRED', `Handoff ${handoffId} expired at ${session.expiresAt}`);
      }
      if (session.state !== 'OFFERED') {
        throw this.v10Err(
          409,
          'HANDOFF_LOCK_CONFLICT',
          `Handoff ${handoffId} is already in state ${session.state} (lock: ${session.lockHolderActorId ?? 'none'})`,
        );
      }
      const activeLockRow = this.db
        .prepare(
          `SELECT handoff_id, lock_holder_actor_id FROM handoff_sessions
           WHERE session_id = ? AND state = 'ACCEPTED' AND lock_holder_actor_id IS NOT NULL LIMIT 1`,
        )
        .get(session.sessionId) as RawRow | undefined;
      if (activeLockRow) {
        throw this.v10Err(
          409,
          'HANDOFF_LOCK_CONFLICT',
          `Session ${session.sessionId} is locked by ${String(activeLockRow.lock_holder_actor_id)}`,
        );
      }

      this.db
        .prepare(
          `UPDATE handoff_sessions
           SET state = 'ACCEPTED', lock_holder_actor_id = ?, updated_at = ?
           WHERE handoff_id = ?`,
        )
        .run(lockHolderActorId, now, handoffId);
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // already rolled back
      }
      throw err;
    }
    return this.getHandoffSession(handoffId)!;
  }
}
