// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';

export const WORKSPACE_MODES = [
  'note',
  'sticky',
  'reminder',
  'plan',
  'message',
  'group',
  'handoff',
] as const;

export const WorkspaceModeSchema = z.enum(WORKSPACE_MODES);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

export const BOT_MOODS = [
  'idle',
  'peeking',
  'listening',
  'thinking',
  'sending',
  'happy',
  'alert',
  'error',
] as const;

export const BotMoodSchema = z.enum(BOT_MOODS);
export type BotMood = z.infer<typeof BotMoodSchema>;

export const VisibilitySchema = z.enum(['private', 'team_swm', 'verifiable_vm']);
export type Visibility = z.infer<typeof VisibilitySchema>;

export const ItemStatusSchema = z.enum([
  'draft',
  'active',
  'accepted',
  'running',
  'done',
  'failed',
]);
export type ItemStatus = z.infer<typeof ItemStatusSchema>;

export const ActorKindSchema = z.enum(['human', 'agent']);
export type ActorKind = z.infer<typeof ActorKindSchema>;

export const AgentRuntimeSchema = z.enum([
  'opencode',
  'antigravity',
  'claude-code',
  'ollama',
  'custom',
  'any',
]);
export type AgentRuntime = z.infer<typeof AgentRuntimeSchema>;

export const TrustLevelSchema = z.enum(['self', 'trusted', 'known', 'external']);
export type TrustLevel = z.infer<typeof TrustLevelSchema>;

export const RecipientRefSchema = z.object({
  kind: z.enum(['self', 'team', 'human', 'agent']),
  actorId: z.string().min(1).optional(),
  handle: z.string().min(1),
  displayName: z.string().optional(),
});
export type RecipientRef = z.infer<typeof RecipientRefSchema>;

export const ChecklistStepSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  done: z.boolean(),
  completedBy: z.string().optional(),
  completedAt: z.string().optional(),
});
export type ChecklistStep = z.infer<typeof ChecklistStepSchema>;

export const STICKY_COLORS = ['sun', 'peach', 'mint', 'sky', 'rose', 'lavender'] as const;
export const StickyColorSchema = z.enum(STICKY_COLORS);
export type StickyColor = z.infer<typeof StickyColorSchema>;

export const StickyMetaSchema = z.object({
  color: StickyColorSchema.default('sun'),
  pinned: z.boolean().default(false),
  rotation: z.number().min(-6).max(6).optional(),
});
export type StickyMeta = z.infer<typeof StickyMetaSchema>;

export const AgentHandoffPayloadSchema = z.object({
  taskId: z.string().min(1),
  sourceActorId: z.string().min(1),
  sourceHandle: z.string().min(1),
  targetActorId: z.string().min(1).optional(),
  targetHandle: z.string().min(1),
  targetAgentRuntime: AgentRuntimeSchema.default('any'),
  repoPath: z.string().optional(),
  branch: z.string().optional(),
  instructions: z.string().min(1),
  contextNotes: z.array(z.string().max(8000)).max(32).default([]),
  maxSteps: z.number().int().min(1).max(50).default(15),
  stepTimeoutMs: z.number().int().min(1000).max(600000).default(180000),
  /**
   * The sender's request for approval. The receiver may add approval because of it,
   * but `false` never removes an approval the receiver's policy requires.
   */
  requireApproval: z.boolean().default(true),
  lastRunOutput: z.string().optional(),
  lastRunError: z.string().optional(),
});
export type AgentHandoffPayload = z.infer<typeof AgentHandoffPayloadSchema>;

export const WorkspaceItemSchema = z.object({
  id: z.string().min(1),
  mode: WorkspaceModeSchema,
  title: z.string().min(1),
  body: z.string(),
  dueAt: z.string().optional(),
  senderId: z.string().min(1),
  senderHandle: z.string().min(1),
  senderKind: ActorKindSchema.default('human'),
  recipient: RecipientRefSchema.optional(),
  recipients: z.array(RecipientRefSchema).max(64).optional(),
  targetAgent: AgentRuntimeSchema.optional(),
  checklist: z.array(ChecklistStepSchema).max(100).optional(),
  sticky: StickyMetaSchema.optional(),
  handoff: AgentHandoffPayloadSchema.optional(),
  attachments: z.array(z.lazy(() => StagedAttachmentSchema)).max(20).optional(),
  status: ItemStatusSchema.default('active'),
  visibility: VisibilitySchema.default('private'),
  dkgUal: z.string().optional(),
  swmSynced: z.boolean().optional(),
  sortOrder: z.number().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkspaceItem = z.infer<typeof WorkspaceItemSchema>;

export const TeamGroupSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string().max(240).optional(),
  memberActorIds: z.array(z.string().max(128)).max(64).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TeamGroup = z.infer<typeof TeamGroupSchema>;

export const ICON_SHAPES = ['squircle', 'orb', 'hex', 'pebble'] as const;
export const IconShapeSchema = z.enum(ICON_SHAPES);
export type IconShape = z.infer<typeof IconShapeSchema>;

export const WINDOW_DISPLAY_MODES = [
  'expanded',
  'pill',
  'micro',
  'hidden',
  'capture_overlay',
  'capture_picker',
] as const;
export const WindowDisplayModeSchema = z.enum(WINDOW_DISPLAY_MODES);
export type WindowDisplayMode = z.infer<typeof WindowDisplayModeSchema>;

export const StagedAttachmentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().min(0),
  sha256: z.string().min(16),
  exifStripped: z.boolean().default(false),
  extractedText: z.string().optional(),
  createdAt: z.string(),
});
export type StagedAttachment = z.infer<typeof StagedAttachmentSchema>;

export const ClipboardEntrySchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  preview: z.string().min(1),
  source: z.string().optional(),
  createdAt: z.string(),
});
export type ClipboardEntry = z.infer<typeof ClipboardEntrySchema>;

export const UiScaleSchema = z.enum(['compact', 'comfortable', 'large']);
export type UiScale = z.infer<typeof UiScaleSchema>;

export const UiCustomizationSchema = z.object({
  iconShape: IconShapeSchema.default('squircle'),
  uiScale: UiScaleSchema.default('comfortable'),
  customModeAccents: z.partialRecord(WorkspaceModeSchema, z.string()).optional(),
  globalAccentOverride: z.string().optional(),
  hoverExpandEnabled: z.boolean().default(true),
  hoverExpandDelayMs: z.number().int().min(40).max(800).default(150),
  hoverCollapseDelayMs: z.number().int().min(150).max(2000).default(420),
  focusDndMode: z.boolean().default(false),
  voiceTtsEnabled: z.boolean().default(false),
});
export type UiCustomization = z.infer<typeof UiCustomizationSchema>;

export const SandboxLayerSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  guarantee: z.string().min(1),
});
export type SandboxLayer = z.infer<typeof SandboxLayerSchema>;

export const SandboxPolicySchema = z.object({
  allowedCapabilities: z.array(z.string()),
  /** Commands the last-line command check treats as destructive (approval) or denied. */
  forbiddenOperations: z.array(z.string()),
  stagingDir: z.string(),
  /** Protection layers that are actually enforced, each with its exact guarantee. */
  layers: z.array(SandboxLayerSchema).optional(),
  /** True only when the agent runs inside an OS-level sandbox. Not implemented yet. */
  osIsolation: z.boolean().optional(),
});
export type SandboxPolicy = z.infer<typeof SandboxPolicySchema>;

/**
 * Receiver-side handoff policy. Trust decisions belong to the receiving user,
 * never to the handoff payload. The defaults need no setup and are safe.
 */
export const HandoffPolicySchema = z.object({
  /** Handoffs created on this machine (sender is you or one of your agents) start without a start approval. */
  autoStartSelf: z.boolean().default(true),
  /** Trusted contacts for whom you enabled autoAcceptHandoffs start without a start approval. */
  autoStartTrustedContacts: z.boolean().default(true),
  /** File edits inside the workspace do not ask (self and trusted senders only). Shell and web steps always ask. */
  allowEditsWithoutAsking: z.boolean().default(false),
  /** Absolute directories you allow agents to work in. A sender's repoPath is honoured only inside one of these. */
  workspaceRoots: z.array(z.string().min(1)).max(32).default([]),
});
export type HandoffPolicy = z.infer<typeof HandoffPolicySchema>;

export const HandoffEndReasonSchema = z.enum([
  'completed',
  'rejected',
  'cancelled',
  'timed_out',
  'max_steps',
  'circuit_broken',
  'interrupted',
  'denied',
  'blocked',
  'executor_error',
  'executor_unavailable',
]);
export type HandoffEndReason = z.infer<typeof HandoffEndReasonSchema>;

export const HandoffPendingApprovalSchema = z.object({
  /** `start`: the run has not started yet. `tool`: the agent is blocked on one tool call. */
  kind: z.enum(['start', 'tool']),
  tool: z.string().optional(),
  command: z.string().optional(),
  target: z.string().optional(),
  risk: z.enum(['normal', 'destructive']).default('normal'),
  reasons: z.array(z.string()).default([]),
  senderTrust: TrustLevelSchema.optional(),
  workspaceDir: z.string().optional(),
  runtime: z.string().optional(),
});
export type HandoffPendingApproval = z.infer<typeof HandoffPendingApprovalSchema>;

export const HandoffRunStatusSchema = z.enum([
  'queued',
  'awaiting_approval',
  'accepted',
  'running',
  'completed',
  'failed',
  'circuit_broken',
  'rejected',
]);
export type HandoffRunStatus = z.infer<typeof HandoffRunStatusSchema>;

export const HandoffRunSchema = z.object({
  runId: z.string().min(1),
  itemId: z.string().min(1),
  taskId: z.string().min(1),
  targetActorId: z.string().optional(),
  targetHandle: z.string().min(1),
  status: HandoffRunStatusSchema,
  stepsUsed: z.number().int().min(0).default(0),
  maxSteps: z.number().int().min(1).default(15),
  requiresApprovalReason: z.string().optional(),
  lastError: z.string().optional(),
  output: z.string().optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().optional(),
  /** Why a finished run ended (timed out, cancelled, interrupted by restart, ...). */
  endReason: HandoffEndReasonSchema.optional(),
  /** The directory the agent works in, chosen by the receiver. */
  workspaceDir: z.string().optional(),
  /** Which executor runs the task (`opencode`, `ollama-text`, `custom`). */
  executor: z.string().optional(),
  /** What the human is asked to approve while `status` is `awaiting_approval`. */
  pendingApproval: HandoffPendingApprovalSchema.optional(),
});
export type HandoffRun = z.infer<typeof HandoffRunSchema>;

/** Run statuses that still hold the handoff's single active-run slot. */
export const ACTIVE_HANDOFF_RUN_STATUSES = ['queued', 'awaiting_approval', 'accepted', 'running'] as const;

export const GroupRoleSchema = z.enum(['owner', 'admin', 'member', 'agent']);
export type GroupRole = z.infer<typeof GroupRoleSchema>;

export const GroupMemberSchema = z.object({
  actorId: z.string().min(1),
  handle: z.string().min(1),
  displayName: z.string().min(1),
  kind: ActorKindSchema,
  role: GroupRoleSchema,
  muted: z.boolean().default(false),
  joinedAt: z.string(),
  addedByActorId: z.string().optional(),
});
export type GroupMember = z.infer<typeof GroupMemberSchema>;

export const GroupJoinRequestStatusSchema = z.enum(['pending', 'approved', 'rejected']);
export type GroupJoinRequestStatus = z.infer<typeof GroupJoinRequestStatusSchema>;

export const GroupJoinRequestSchema = z.object({
  id: z.string().min(1),
  groupId: z.string().min(1),
  requesterActorId: z.string().min(1),
  requesterHandle: z.string().min(1),
  requesterDisplayName: z.string().min(1),
  requesterKind: ActorKindSchema,
  intro: z.string().min(1).max(300),
  reason: z.string().min(1).max(500),
  status: GroupJoinRequestStatusSchema,
  reviewedByActorId: z.string().optional(),
  reviewedAt: z.string().optional(),
  reviewNote: z.string().optional(),
  createdAt: z.string(),
});
export type GroupJoinRequest = z.infer<typeof GroupJoinRequestSchema>;

export const GroupMessageKindSchema = z.enum(['chat', 'handoff', 'system']);
export type GroupMessageKind = z.infer<typeof GroupMessageKindSchema>;

export const GroupMessageSchema = z.object({
  id: z.string().min(1),
  groupId: z.string().min(1),
  senderActorId: z.string().min(1),
  senderHandle: z.string().min(1),
  senderDisplayName: z.string().min(1),
  senderKind: ActorKindSchema,
  body: z.string().min(1).max(16000),
  kind: GroupMessageKindSchema.default('chat'),
  replyToMessageId: z.string().optional(),
  handoffItemId: z.string().optional(),
  pinned: z.boolean().default(false),
  createdAt: z.string(),
});
export type GroupMessage = z.infer<typeof GroupMessageSchema>;

export const ChatGroupSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string().max(240).optional(),
  topic: z.string().max(240).optional(),
  ownerActorId: z.string().min(1),
  requireJoinApproval: z.boolean().default(true),
  allowAgentDiscussion: z.boolean().default(true),
  maxAgentTurns: z.number().int().min(1).max(6).default(3),
  slowModeSeconds: z.number().int().min(0).max(300).optional(),
  maxMembers: z.number().int().min(2).max(500).optional(),
  inviteCode: z.string().min(4),
  contextGraphId: z.string().optional(),
  currentKeyVersion: z.number().int().min(1).optional(),
  members: z.array(GroupMemberSchema).default([]),
  bannedActorIds: z.array(z.string()).default([]),
  pinnedMessageId: z.string().optional(),
  pendingRequestCount: z.number().int().min(0).default(0),
  openReportCount: z.number().int().min(0).optional(),
  messageCount: z.number().int().min(0).default(0),
  lastMessageAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ChatGroup = z.infer<typeof ChatGroupSchema>;

export const GroupReportReasonSchema = z.enum([
  'spam',
  'harassment',
  'illegal',
  'malicious_handoff',
  'other',
]);
export type GroupReportReason = z.infer<typeof GroupReportReasonSchema>;

export const GroupReportStatusSchema = z.enum(['open', 'dismissed', 'actioned']);
export type GroupReportStatus = z.infer<typeof GroupReportStatusSchema>;

export const GroupReportSchema = z.object({
  id: z.string().min(1),
  groupId: z.string().min(1),
  messageId: z.string().optional(),
  targetActorId: z.string().min(1),
  targetHandle: z.string().min(1),
  reporterActorId: z.string().min(1),
  reporterHandle: z.string().min(1),
  reason: GroupReportReasonSchema,
  details: z.string().optional(),
  status: GroupReportStatusSchema.default('open'),
  resolvedByActorId: z.string().optional(),
  resolvedAt: z.string().optional(),
  resolutionAction: z.string().optional(),
  createdAt: z.string(),
});
export type GroupReport = z.infer<typeof GroupReportSchema>;
