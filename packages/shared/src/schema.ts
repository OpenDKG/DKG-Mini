import { z } from 'zod';

export const WORKSPACE_MODES = [
  'note',
  'sticky',
  'reminder',
  'plan',
  'message',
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
  contextNotes: z.array(z.string()).default([]),
  maxSteps: z.number().int().min(1).max(50).default(15),
  stepTimeoutMs: z.number().int().min(1000).max(300000).default(60000),
  requireApproval: z.boolean().default(true),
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
  recipients: z.array(RecipientRefSchema).optional(),
  targetAgent: AgentRuntimeSchema.optional(),
  checklist: z.array(ChecklistStepSchema).optional(),
  sticky: StickyMetaSchema.optional(),
  handoff: AgentHandoffPayloadSchema.optional(),
  attachments: z.array(z.lazy(() => StagedAttachmentSchema)).optional(),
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
  memberActorIds: z.array(z.string()).default([]),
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

export const UiCustomizationSchema = z.object({
  iconShape: IconShapeSchema.default('squircle'),
  customModeAccents: z.record(WorkspaceModeSchema, z.string()).optional(),
  globalAccentOverride: z.string().optional(),
  hoverExpandEnabled: z.boolean().default(true),
  hoverExpandDelayMs: z.number().int().min(40).max(800).default(150),
  hoverCollapseDelayMs: z.number().int().min(150).max(2000).default(420),
  focusDndMode: z.boolean().default(false),
  voiceTtsEnabled: z.boolean().default(false),
});
export type UiCustomization = z.infer<typeof UiCustomizationSchema>;

export const SandboxPolicySchema = z.object({
  allowedCapabilities: z.array(z.string()),
  forbiddenOperations: z.array(z.string()),
  stagingDir: z.string(),
});
export type SandboxPolicy = z.infer<typeof SandboxPolicySchema>;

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
});
export type HandoffRun = z.infer<typeof HandoffRunSchema>;
