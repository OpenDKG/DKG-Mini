// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import {
  ActorKindSchema,
  AgentHandoffPayloadSchema,
  AgentRuntimeSchema,
  BotMoodSchema,
  ChatGroupSchema,
  ChecklistStepSchema,
  ClipboardEntrySchema,
  GroupJoinRequestSchema,
  GroupMessageSchema,
  GroupReportReasonSchema,
  HandoffRunSchema,
  ItemStatusSchema,
  RecipientRefSchema,
  StagedAttachmentSchema,
  StickyMetaSchema,
  TrustLevelSchema,
  VisibilitySchema,
  WorkspaceItemSchema,
  WorkspaceModeSchema,
  type WorkspaceMode,
} from './schema.js';
import { ActorIdentitySchema } from './identity.js';

export interface ModeThemeToken {
  mode: WorkspaceMode;
  label: string;
  shortLabel: string;
  eyebrow: string;
  accentHex: string;
  secondaryHex: string;
  glowRgba: string;
  softTintRgba: string;
  description: string;
}

export const MODE_THEMES: Record<WorkspaceMode, ModeThemeToken> = {
  note: {
    mode: 'note',
    label: 'Notes',
    shortLabel: 'Note',
    eyebrow: 'WORKING MEMORY',
    accentHex: '#34d399',
    secondaryHex: '#10b981',
    glowRgba: 'rgba(52, 211, 153, 0.28)',
    softTintRgba: 'rgba(16, 185, 129, 0.12)',
    description: 'Quick structured thoughts & GraphRAG memory',
  },
  sticky: {
    mode: 'sticky',
    label: 'Stickies',
    shortLabel: 'Sticky',
    eyebrow: 'PINBOARD',
    accentHex: '#facc15',
    secondaryHex: '#fb923c',
    glowRgba: 'rgba(250, 204, 21, 0.28)',
    softTintRgba: 'rgba(251, 146, 60, 0.12)',
    description: 'Playful pinned cards & floating desk reminders',
  },
  reminder: {
    mode: 'reminder',
    label: 'Reminders',
    shortLabel: 'Remind',
    eyebrow: 'TEMPORAL TRIGGER',
    accentHex: '#fbbf24',
    secondaryHex: '#f97316',
    glowRgba: 'rgba(251, 191, 36, 0.30)',
    softTintRgba: 'rgba(249, 115, 22, 0.12)',
    description: 'Scheduled alerts & local desktop chimes',
  },
  plan: {
    mode: 'plan',
    label: 'Plans',
    shortLabel: 'Plan',
    eyebrow: 'EXECUTION GRAPH',
    accentHex: '#38bdf8',
    secondaryHex: '#06b6d4',
    glowRgba: 'rgba(56, 189, 248, 0.30)',
    softTintRgba: 'rgba(6, 182, 212, 0.12)',
    description: 'Checklists, milestones & verifiable progress',
  },
  message: {
    mode: 'message',
    label: 'DKG Chat',
    shortLabel: 'Chat',
    eyebrow: 'ENCRYPTED SWM CHAT',
    accentHex: '#f472b6',
    secondaryHex: '#ec4899',
    glowRgba: 'rgba(244, 114, 182, 0.30)',
    softTintRgba: 'rgba(236, 72, 153, 0.12)',
    description: 'Encrypted messages between humans & AI agents over DKG SWM',
  },
  group: {
    mode: 'group',
    label: 'Groups',
    shortLabel: 'Groups',
    eyebrow: 'TEAM & AGENT GROUPS',
    accentHex: '#2dd4bf',
    secondaryHex: '#14b8a6',
    glowRgba: 'rgba(45, 212, 191, 0.30)',
    softTintRgba: 'rgba(20, 184, 166, 0.14)',
    description: 'Telegram-style human + AI agent groups, join requests & handoffs',
  },
  handoff: {
    mode: 'handoff',
    label: 'Agent Handoff',
    shortLabel: 'Handoff',
    eyebrow: 'AUTONOMOUS DELEGATION',
    accentHex: '#a78bfa',
    secondaryHex: '#8b5cf6',
    glowRgba: 'rgba(167, 139, 250, 0.32)',
    softTintRgba: 'rgba(139, 92, 246, 0.14)',
    description: 'Guarded agent-to-agent task dispatch',
  },
};

export const OPENDKG_LINKS = {
  website: 'https://opendkg.org/',
  githubRepo: 'https://github.com/OpenDKG/DKG-Sidekick',
  githubOrg: 'https://github.com/OpenDKG',
  donateUrl: 'https://opendkg.org/donate/',
  ethAddress: '0xFac745f39D832BC6A7B6D7F306928aBDC2C6a8ED',
  license: 'GPL-3.0-or-later',
} as const;

const DUE_AT_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
// Date and time, with `T` or a space, optional seconds and fraction, and an optional zone (Z or +hh:mm).
const DUE_AT_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})?$/i;

/** Options for reading a zone-less date-time (#113 review, B1). */
export interface DueAtReadOptions {
  /** The user's offset from UTC in minutes (east is positive), if the request supplies it. */
  utcOffsetMinutes?: number;
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * The one reading rule for reminder times, used by the parser, the create path and the migration:
 * - a date-time with Z or an offset is converted to UTC;
 * - a zone-less date-time is read in the zone the request supplies, else the machine's local zone;
 * - a date-only value is UTC midnight;
 * - an impossible date (2026-02-30) or an unreadable value gives null.
 * Returns canonical UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`).
 */
export function normalizeDueAt(raw: string, options: DueAtReadOptions = {}): string | null {
  const value = raw.trim();
  const dateOnly = DUE_AT_DATE_ONLY.exec(value);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isRealCalendarDate(year, month, day)) return null;
    return new Date(Date.UTC(year, month - 1, day)).toISOString();
  }

  const match = DUE_AT_DATE_TIME.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const millis = match[7] ? Math.floor(Number(`0.${match[7]}`) * 1000) : 0;
  if (!isRealCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return null;

  const zone = match[8];
  let ms: number;
  if (zone) {
    const wallClockUtc = Date.UTC(year, month - 1, day, hour, minute, second, millis);
    if (zone.toUpperCase() === 'Z') {
      ms = wallClockUtc;
    } else {
      const sign = zone[0] === '-' ? -1 : 1;
      const offsetHours = Number(zone.slice(1, 3));
      const offsetMinutes = Number(zone.slice(4, 6));
      if (offsetHours > 23 || offsetMinutes > 59) return null;
      ms = wallClockUtc - sign * (offsetHours * 60 + offsetMinutes) * 60_000;
    }
  } else if (typeof options.utcOffsetMinutes === 'number' && Number.isFinite(options.utcOffsetMinutes)) {
    ms = Date.UTC(year, month - 1, day, hour, minute, second, millis) - options.utcOffsetMinutes * 60_000;
  } else {
    ms = new Date(year, month - 1, day, hour, minute, second, millis).getTime();
  }
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

const DueAtSchema = z.string().refine((value) => normalizeDueAt(value) !== null, {
  message: 'dueAt must be a readable date, for example 2026-11-29T15:00:00+01:00',
});

export const CreateItemRequestSchema = z.object({
  mode: WorkspaceModeSchema,
  title: z.string().min(1).max(200),
  body: z.string().max(512 * 1024).default(''),
  dueAt: DueAtSchema.optional(),
  recipient: RecipientRefSchema.optional(),
  recipients: z.array(RecipientRefSchema).max(64).optional(),
  targetAgent: AgentRuntimeSchema.optional(),
  checklist: z.array(ChecklistStepSchema).max(100).optional(),
  sticky: StickyMetaSchema.optional(),
  handoff: AgentHandoffPayloadSchema.optional(),
  attachments: z.array(StagedAttachmentSchema).max(20).optional(),
  visibility: VisibilitySchema.default('private'),
});
export type CreateItemRequest = z.infer<typeof CreateItemRequestSchema>;

export const UpdateItemRequestSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  body: z.string().max(512 * 1024).optional(),
  dueAt: DueAtSchema.nullable().optional(),
  status: ItemStatusSchema.optional(),
  recipient: RecipientRefSchema.optional(),
  recipients: z.array(RecipientRefSchema).max(64).optional(),
  checklist: z.array(ChecklistStepSchema).max(100).optional(),
  sticky: StickyMetaSchema.optional(),
  visibility: VisibilitySchema.optional(),
});
export type UpdateItemRequest = z.infer<typeof UpdateItemRequestSchema>;

export const ParseIntentRequestSchema = z.object({
  text: z.string().min(1).max(4000),
  preferredMode: WorkspaceModeSchema.optional(),
  recipient: RecipientRefSchema.optional(),
  recipients: z.array(RecipientRefSchema).max(64).optional(),
  visibility: VisibilitySchema.default('private'),
  autoSave: z.boolean().default(true),
  /** The user's UTC offset in minutes, used to read a zone-less reminder time (#113 review). */
  utcOffsetMinutes: z.number().int().min(-840).max(840).optional(),
});
export type ParseIntentRequest = z.infer<typeof ParseIntentRequestSchema>;

export const SaveCaptureRequestSchema = z.object({
  name: z.string().min(1).max(255),
  kind: z.enum(['screenshot', 'recording']),
  mimeType: z.string().min(1).max(128),
  base64Data: z.string().min(1),
  stageToDropShelf: z.boolean().optional(),
});
export type SaveCaptureRequest = z.infer<typeof SaveCaptureRequestSchema>;

export const ParseIntentResultSchema = z.object({
  mode: WorkspaceModeSchema,
  title: z.string().min(1),
  body: z.string(),
  dueAt: z.string().optional(),
  /** Set when the model's reminder time could not be read; the item is saved without a due time. */
  dueAtWarning: z.string().optional(),
  recipientHandle: z.string().optional(),
  recipientKind: z.enum(['self', 'team', 'human', 'agent']).optional(),
  targetAgent: AgentRuntimeSchema.optional(),
  checklist: z.array(ChecklistStepSchema).optional(),
  stickyColor: StickyMetaSchema.shape.color.optional(),
  handoffInstructions: z.string().optional(),
  providerUsed: z.string(),
});
export type ParseIntentResult = z.infer<typeof ParseIntentResultSchema>;

export const AiAssistActionSchema = z.enum([
  'draft',
  'improve',
  'shorten',
  'expand',
  'translate',
  'checklist',
  'reply',
  'sticky',
  'reminder',
  'handoff',
  'custom',
]);
export type AiAssistAction = z.infer<typeof AiAssistActionSchema>;

export const AiAssistToneSchema = z.enum([
  'concise',
  'professional',
  'friendly',
  'technical',
  'casual',
]);
export type AiAssistTone = z.infer<typeof AiAssistToneSchema>;

export const AiAssistRequestSchema = z.object({
  mode: WorkspaceModeSchema,
  action: AiAssistActionSchema.default('draft'),
  prompt: z.string().min(1).max(4000),
  currentTitle: z.string().max(300).optional(),
  currentBody: z.string().max(8000).optional(),
  context: z.string().max(4000).optional(),
  tone: AiAssistToneSchema.default('concise'),
  targetLanguage: z.string().max(48).optional(),
});
export type AiAssistRequest = z.infer<typeof AiAssistRequestSchema>;

export const AiAssistResponseSchema = z.object({
  title: z.string().optional(),
  subject: z.string().optional(),
  text: z.string().min(1),
  checklist: z.array(ChecklistStepSchema).optional(),
  stickyColor: StickyMetaSchema.shape.color.optional(),
  dueAt: z.string().optional(),
  guardWarning: z.string().optional(),
  providerUsed: z.string(),
});
export type AiAssistResponse = z.infer<typeof AiAssistResponseSchema>;

export const GuardModeSchema = z.enum(['strict', 'hitl', 'audit']);
export type GuardMode = z.infer<typeof GuardModeSchema>;

export const GuardSeveritySchema = z.enum(['low', 'medium', 'high', 'critical']);
export type GuardSeverity = z.infer<typeof GuardSeveritySchema>;

export const ServiceHealthStateSchema = z.enum(['running', 'degraded', 'offline']);
export type ServiceHealthState = z.infer<typeof ServiceHealthStateSchema>;

export const ServiceHealthEntrySchema = z.object({
  service: z.enum(['blackbox', 'dkg']),
  state: ServiceHealthStateSchema,
  summary: z.string(),
  detail: z.string().optional(),
  autoRepairEnabled: z.boolean(),
  repairing: z.boolean(),
  repairAttempts: z.number().int().min(0),
  lastCheckedAt: z.string(),
  lastRepairAt: z.string().optional(),
  lastRepairResult: z.string().optional(),
  nextRetryAt: z.string().optional(),
});
export type ServiceHealthEntry = z.infer<typeof ServiceHealthEntrySchema>;

export const ServicesHealthSnapshotSchema = z.object({
  overall: ServiceHealthStateSchema,
  blackbox: ServiceHealthEntrySchema,
  dkg: ServiceHealthEntrySchema,
  updatedAt: z.string(),
});
export type ServicesHealthSnapshot = z.infer<typeof ServicesHealthSnapshotSchema>;

export const GuardCategorySchema = z.enum([
  'prompt_injection',
  'secret_exfiltration',
  'dangerous_command',
  'suspicious_dependency',
  'phishing_drainer',
  'obfuscation',
]);
export type GuardCategory = z.infer<typeof GuardCategorySchema>;

export const GuardSourceSchema = z.enum([
  'handoff_input',
  'handoff_step',
  'swm_inbound',
  'email_inbound',
  'ai_assist',
  'dropshelf_file',
  'manual_scan',
]);
export type GuardSource = z.infer<typeof GuardSourceSchema>;

export const GuardVerdictActionSchema = z.enum(['allow', 'flag', 'quarantine', 'block']);
export type GuardVerdictAction = z.infer<typeof GuardVerdictActionSchema>;

export const GuardFindingSchema = z.object({
  ruleId: z.string(),
  category: GuardCategorySchema,
  severity: GuardSeveritySchema,
  message: z.string(),
  excerpt: z.string().max(160).optional(),
  engine: z.enum(['local_heuristic', 'umanitek_blackbox']).default('local_heuristic'),
});
export type GuardFinding = z.infer<typeof GuardFindingSchema>;

/** How much of a scan was actually evaluated by the pinned Umanitek Agent Blackbox shim. */
export const UmanitekCoverageSchema = z.enum([
  'evaluated',
  'not_installed',
  'unavailable',
  'timed_out',
  'guard_error',
]);
export type UmanitekCoverage = z.infer<typeof UmanitekCoverageSchema>;

export const GuardScanResultSchema = z.object({
  safe: z.boolean(),
  action: GuardVerdictActionSchema,
  riskScore: z.number().int().min(0).max(100),
  mode: GuardModeSchema,
  engineUsed: z.enum(['local_heuristic', 'umanitek_blackbox', 'hybrid']),
  findings: z.array(GuardFindingSchema),
  checkedAt: z.string(),
  /** Umanitek coverage for this scan; absent means the caller used the synchronous local fast-path. */
  umanitekCoverage: UmanitekCoverageSchema.optional(),
  /** Human-readable reason a scan fell back from Umanitek to the local fast-path rules. */
  degradedReason: z.string().optional(),
});
export type GuardScanResult = z.infer<typeof GuardScanResultSchema>;

export const SecurityEventSchema = z.object({
  id: z.number().int().optional(),
  source: GuardSourceSchema,
  sourceId: z.string().optional(),
  actorHandle: z.string().optional(),
  action: GuardVerdictActionSchema,
  severity: GuardSeveritySchema,
  riskScore: z.number().int().min(0).max(100),
  summary: z.string(),
  findings: z.array(GuardFindingSchema),
  engineUsed: z.string(),
  createdAt: z.string(),
});
export type SecurityEvent = z.infer<typeof SecurityEventSchema>;

/** Lifecycle state of the on-demand, managed Umanitek Agent Blackbox runtime install. */
export const UmanitekInstallStateSchema = z.enum([
  'not_installed',
  'installing',
  'ready',
  'degraded',
  'error',
]);
export type UmanitekInstallState = z.infer<typeof UmanitekInstallStateSchema>;

/** Which engine actually produced the guard decisions. */
export const BlackboxActiveEngineSchema = z.enum([
  'umanitek_blackbox',
  'local_heuristic',
  'degraded',
]);
export type BlackboxActiveEngine = z.infer<typeof BlackboxActiveEngineSchema>;

export const BlackboxStatusSchema = z.object({
  mode: GuardModeSchema,
  umanitekCliAvailable: z.boolean(),
  umanitekCliPath: z.string().optional(),
  totalEvents: z.number().int().min(0),
  blockedCount: z.number().int().min(0),
  quarantinedCount: z.number().int().min(0),
  flaggedCount: z.number().int().min(0),
  healthState: ServiceHealthStateSchema.optional(),
  lastError: z.string().optional(),
  /** True once the managed Umanitek runtime files are unpacked on disk. */
  umanitekRuntimeInstalled: z.boolean().optional(),
  /** True only when the pinned Umanitek shim answered a live health probe. */
  umanitekRuntimeReady: z.boolean().optional(),
  umanitekVersion: z.string().optional(),
  umanitekUpstreamCommit: z.string().optional(),
  umanitekInstallState: UmanitekInstallStateSchema.optional(),
  umanitekInstallError: z.string().optional(),
  umanitekRulesetSyncedAt: z.string().optional(),
  umanitekRulesetCount: z.number().int().min(0).optional(),
  activeEngine: BlackboxActiveEngineSchema.optional(),
});
export type BlackboxStatus = z.infer<typeof BlackboxStatusSchema>;

export const InboxAckRequestSchema = z.object({
  actorId: z.string().min(1),
  status: z.enum(['accepted', 'running', 'done', 'failed']),
  message: z.string().optional(),
  output: z.string().optional(),
});
export type InboxAckRequest = z.infer<typeof InboxAckRequestSchema>;

export const RegisterAgentRequestSchema = z.object({
  handle: z.string().min(3),
  displayName: z.string().min(1).max(64),
  agentRuntime: AgentRuntimeSchema.default('opencode'),
  capabilities: z.array(z.string().max(64)).max(32).default([]),
  autoAcceptHandoffs: z.boolean().default(false),
});
export type RegisterAgentRequest = z.infer<typeof RegisterAgentRequestSchema>;

export const AddContactRequestSchema = z.object({
  kind: ActorKindSchema,
  handle: z.string().min(3),
  displayName: z.string().min(1).max(64),
  email: z.string().email().optional(),
  agentRuntime: AgentRuntimeSchema.optional(),
  dkgPeerId: z.string().optional(),
  swmPublicKey: z.string().min(32).optional(),
  swmEncPublicKey: z.string().min(32).optional(),
  capabilities: z.array(z.string().max(64)).max(32).default([]),
  trustLevel: z.enum(['trusted', 'known', 'external']).default('known'),
  autoAcceptHandoffs: z.boolean().default(false),
});
export type AddContactRequest = z.infer<typeof AddContactRequestSchema>;

export const UpdateContactRequestSchema = z.object({
  trustLevel: TrustLevelSchema.exclude(['self']).optional(),
  autoAcceptHandoffs: z.boolean().optional(),
  blocked: z.boolean().optional(),
});
export type UpdateContactRequest = z.infer<typeof UpdateContactRequestSchema>;

export const OffboardContactRequestSchema = z.object({
  block: z.boolean().optional(),
  deleteContact: z.boolean().optional(),
});
export type OffboardContactRequest = z.infer<typeof OffboardContactRequestSchema>;

export const CreateTeamRequestSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(240).optional(),
  memberActorIds: z.array(z.string().min(1)).max(64).optional(),
});
export type CreateTeamRequest = z.infer<typeof CreateTeamRequestSchema>;

export const UpdateTeamRequestSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  description: z.string().max(240).optional(),
  memberActorIds: z.array(z.string().min(1)).max(64).optional(),
});
export type UpdateTeamRequest = z.infer<typeof UpdateTeamRequestSchema>;

export const ReorderItemsRequestSchema = z.object({
  mode: WorkspaceModeSchema,
  orderedIds: z.array(z.string().min(1)).min(1).max(200),
});
export type ReorderItemsRequest = z.infer<typeof ReorderItemsRequestSchema>;

export const RegisteredUserAccountSchema = z.object({
  userId: z.string().min(1),
  actorId: z.string().min(1),
  handle: z.string().min(3),
  displayName: z.string().min(1),
  email: z.string().email().optional(),
  emailVerified: z.boolean().default(false),
  publicKey: z.string().optional(),
  authMethod: z.enum(['ed25519', 'otp', 'local']).optional(),
  createdAt: z.string(),
  lastLoginAt: z.string(),
});
export type RegisteredUserAccount = z.infer<typeof RegisteredUserAccountSchema>;

export const AuthSessionStateSchema = z.object({
  authenticated: z.boolean(),
  activeUser: RegisteredUserAccountSchema.optional(),
  savedAccounts: z.array(RegisteredUserAccountSchema),
  sessionPersistent: z.literal(true),
});
export type AuthSessionState = z.infer<typeof AuthSessionStateSchema>;

export const HarnessStatusSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  detected: z.boolean(),
  running: z.boolean(),
  detectionSource: z.array(z.string()),
  configPath: z.string(),
  mcpSupported: z.boolean(),
  mcpTransport: z.enum(['http', 'stdio', 'none']),
  mcpSnippet: z.string(),
  notes: z.string(),
});
export type HarnessStatus = z.infer<typeof HarnessStatusSchema>;

export const ApiKeyProviderInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  envVar: z.string().min(1),
  configured: z.boolean(),
  requiresApiKey: z.boolean(),
  docsUrl: z.string(),
});
export type ApiKeyProviderInfo = z.infer<typeof ApiKeyProviderInfoSchema>;

export const HarnessesReportSchema = z.object({
  checkedAt: z.string(),
  mcpHttpUrl: z.string(),
  mcpStdioCommand: z.string(),
  harnesses: z.array(HarnessStatusSchema),
  apiKeyProviders: z.array(ApiKeyProviderInfoSchema),
});
export type HarnessesReport = z.infer<typeof HarnessesReportSchema>;

export const UpdateStatusSchema = z.object({
  currentVersion: z.string(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean(),
  publishedAt: z.string().optional(),
  summaryText: z.string().optional(),
  releaseNotesText: z.string().optional(),
  releaseUrl: z.string().optional(),
  dismissedVersion: z.string().optional(),
  checkForUpdates: z.boolean(),
  lastCheckedAt: z.string().optional(),
  lastCheckSucceeded: z.boolean(),
});
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

export const DkgWikiStatusSchema = z.object({
  url: z.string(),
  reachable: z.boolean(),
  repoUrl: z.string(),
  hasToken: z.boolean(),
  lastError: z.string().optional(),
});
export type DkgWikiStatus = z.infer<typeof DkgWikiStatusSchema>;

export const OtpRequestResponseSchema = z.object({
  challengeId: z.string().min(1),
  email: z.string().email(),
  desiredHandle: z.string().min(3).optional(),
  mode: z.enum(['login', 'register']).default('register'),
  existingHandle: z.string().optional(),
  expiresAt: z.string(),
  delivery: z.enum(['opendkg_auth', 'local_dev']),
  message: z.string(),
  authServiceUrl: z.string().optional(),
  devCode: z.string().optional(),
});
export type OtpRequestResponse = z.infer<typeof OtpRequestResponseSchema>;

export const DkgStatusSchema = z.object({
  connected: z.boolean(),
  url: z.string(),
  peerId: z.string().optional(),
  contextGraphId: z.string(),
  queuedSyncCount: z.number().int().min(0).default(0),
  lastError: z.string().optional(),
  healthState: ServiceHealthStateSchema.optional(),
  /** One-line, user-facing description of `healthState`. */
  summary: z.string().optional(),
  /** Offline-queue entries the node rejected; they wait for retry or removal by the user. */
  deadLetterCount: z.number().int().min(0).optional(),
  /** True once the team context graph exists on the node (created or joined). */
  contextGraphReady: z.boolean().optional(),
  /** `curator` created the team graph on this node; `member` joined by invite; `pending` awaits approval. */
  teamRole: z.enum(['curator', 'member', 'pending']).optional(),
  nodeVersion: z.string().optional(),
  lastWriteOkAt: z.string().optional(),
  lastPollOkAt: z.string().optional(),
  /** Active SWM team key identifier (`kid_...`) for key-mismatch comparison (#112). */
  swmKeyFingerprint: z.string().optional(),
  /** Count of recent inbound v2 packets addressed to the team that failed decryption (#112). */
  undecryptableCount: z.number().int().min(0).optional(),
  /** Count of legacy v1 packets rejected without decryption. */
  rejectedLegacyCount: z.number().int().min(0).optional(),
  /** Whether the local DKG node's on-chain async publisher is enabled and ready (#238). */
  asyncPublisherAvailable: z.boolean().optional(),
  /** Machine reason when `asyncPublisherAvailable === false` (e.g. `publisher_disabled`). */
  asyncPublisherReason: z.string().optional(),
  /** Optional operational wallet address reported by the local DKG node for funding guidance. */
  operationalWalletAddress: z.string().optional(),
  checkedAt: z.string(),
});
export type DkgStatus = z.infer<typeof DkgStatusSchema>;

/** Lifecycle state of the on-demand, managed V10 DKG node installed by this daemon (Wave 5C-1). */
export const ManagedDkgNodeStateSchema = z.enum([
  'not_installed',
  'installing',
  'starting',
  'running',
  'stopped',
  'error',
]);
export type ManagedDkgNodeState = z.infer<typeof ManagedDkgNodeStateSchema>;

/** Snapshot of the managed DKG node as reported by the daemon's `DkgNodeSupervisor` (#219). */
export const ManagedDkgNodeStatusSchema = z.object({
  state: ManagedDkgNodeStateSchema,
  enabled: z.boolean(),
  installed: z.boolean(),
  phase: z.string().optional(),
  progressPct: z.number().optional(),
  pid: z.number().int().optional(),
  nodeDir: z.string(),
  nodeHomeDir: z.string(),
  apiUrl: z.string().optional(),
  version: z.string().optional(),
  lastError: z.string().optional(),
  updatedAt: z.string(),
});
export type ManagedDkgNodeStatus = z.infer<typeof ManagedDkgNodeStatusSchema>;

/** A Verifiable Memory anchor request and its on-chain job, as tracked by the daemon. */
export const VmAnchorStateSchema = z.object({
  itemId: z.string(),
  state: z.enum(['pending', 'confirmed', 'failed']),
  jobId: z.string().optional(),
  /** UAL reserved by the node for this asset; only authoritative once `state` is `confirmed`. */
  kaUal: z.string().optional(),
  error: z.string().optional(),
  requestedAt: z.string(),
  updatedAt: z.string(),
});
export type VmAnchorState = z.infer<typeof VmAnchorStateSchema>;

export const CreateGroupRequestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(240).optional(),
  topic: z.string().trim().max(240).optional(),
  requireJoinApproval: z.boolean().optional(),
  allowAgentDiscussion: z.boolean().optional(),
  maxAgentTurns: z.number().int().min(1).max(6).optional(),
  slowModeSeconds: z.number().int().min(0).max(300).optional(),
  maxMembers: z.number().int().min(2).max(500).optional(),
  memberActorIds: z.array(z.string().min(1)).max(64).optional(),
});
export type CreateGroupRequest = z.infer<typeof CreateGroupRequestSchema>;

export const UpdateGroupRequestSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(240).optional(),
  topic: z.string().trim().max(240).optional(),
  requireJoinApproval: z.boolean().optional(),
  allowAgentDiscussion: z.boolean().optional(),
  maxAgentTurns: z.number().int().min(1).max(6).optional(),
  slowModeSeconds: z.number().int().min(0).max(300).optional(),
  maxMembers: z.number().int().min(2).max(500).optional(),
});
export type UpdateGroupRequest = z.infer<typeof UpdateGroupRequestSchema>;

export const AddGroupMemberRequestSchema = z.object({
  actorId: z.string().min(1),
  role: z.enum(['admin', 'member', 'agent']).optional(),
});
export type AddGroupMemberRequest = z.infer<typeof AddGroupMemberRequestSchema>;

export const UpdateGroupMemberRequestSchema = z.object({
  role: z.enum(['admin', 'member', 'agent']).optional(),
  muted: z.boolean().optional(),
});
export type UpdateGroupMemberRequest = z.infer<typeof UpdateGroupMemberRequestSchema>;

export const CreateGroupJoinRequestSchema = z.object({
  requesterActorId: z.string().min(1).optional(),
  requesterHandle: z.string().trim().min(1).max(64).optional(),
  requesterDisplayName: z.string().trim().min(1).max(80).optional(),
  requesterKind: ActorKindSchema.optional(),
  intro: z.string().trim().min(1).max(300),
  reason: z.string().trim().min(1).max(500),
  inviteCode: z.string().trim().min(1).max(64).optional(),
});
export type CreateGroupJoinRequest = z.infer<typeof CreateGroupJoinRequestSchema>;

export const ReviewGroupJoinRequestSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(240).optional(),
});
export type ReviewGroupJoinRequest = z.infer<typeof ReviewGroupJoinRequestSchema>;

export const SendGroupMessageRequestSchema = z.object({
  body: z.string().trim().min(1).max(16000),
  replyToMessageId: z.string().min(1).optional(),
  triggerAgents: z.boolean().optional(),
});
export type SendGroupMessageRequest = z.infer<typeof SendGroupMessageRequestSchema>;

export const GroupHandoffRequestSchema = z.object({
  targetActorId: z.string().min(1),
  instructions: z.string().trim().min(1).max(8000),
  maxSteps: z.number().int().min(1).max(50).optional(),
  requireApproval: z.boolean().optional(),
});
export type GroupHandoffRequest = z.infer<typeof GroupHandoffRequestSchema>;

export const GroupDiscussRequestSchema = z.object({
  topic: z.string().trim().max(500).optional(),
  maxTurns: z.number().int().min(1).max(6).optional(),
});
export type GroupDiscussRequest = z.infer<typeof GroupDiscussRequestSchema>;

export const CreateGroupReportRequestSchema = z.object({
  messageId: z.string().min(1).optional(),
  targetActorId: z.string().min(1).optional(),
  reason: GroupReportReasonSchema,
  details: z.string().trim().max(500).optional(),
});
export type CreateGroupReportRequest = z.infer<typeof CreateGroupReportRequestSchema>;

export const ResolveGroupReportRequestSchema = z.object({
  action: z.enum(['dismiss', 'delete_message', 'mute', 'ban']),
  note: z.string().trim().max(240).optional(),
});
export type ResolveGroupReportRequest = z.infer<typeof ResolveGroupReportRequestSchema>;

export const DaemonWsEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bot_mood'), mood: BotMoodSchema, reason: z.string().optional() }),
  z.object({ type: z.literal('item_created'), item: WorkspaceItemSchema }),
  z.object({ type: z.literal('item_updated'), item: WorkspaceItemSchema }),
  z.object({ type: z.literal('item_deleted'), itemId: z.string() }),
  z.object({
    type: z.literal('handoff_log'),
    runId: z.string(),
    itemId: z.string(),
    level: z.enum(['info', 'warn', 'error']),
    line: z.string(),
    timestamp: z.string(),
  }),
  z.object({ type: z.literal('handoff_status'), run: HandoffRunSchema }),
  z.object({ type: z.literal('dkg_status'), status: DkgStatusSchema }),
  z.object({
    type: z.literal('inbox_delivery'),
    recipientHandle: z.string(),
    item: WorkspaceItemSchema,
  }),
  z.object({ type: z.literal('reminder_alert'), item: WorkspaceItemSchema }),
  z.object({
    type: z.literal('identity_updated'),
    self: ActorIdentitySchema.optional(),
  }),
  z.object({
    type: z.literal('history_cleared'),
    target: z.string(),
    deletedCount: z.number().int().min(0),
  }),
  z.object({
    type: z.literal('staging_updated'),
    attachments: z.array(StagedAttachmentSchema),
  }),
  z.object({
    type: z.literal('clipboard_updated'),
    entry: ClipboardEntrySchema,
  }),
  z.object({
    type: z.literal('peek_notification'),
    id: z.string(),
    mode: WorkspaceModeSchema,
    title: z.string(),
    body: z.string(),
    itemId: z.string().optional(),
    actionLabel: z.string().optional(),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('security_event'),
    event: SecurityEventSchema,
  }),
  z.object({
    type: z.literal('services_health'),
    health: ServicesHealthSnapshotSchema,
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('auth_session_changed'),
    authenticated: z.boolean(),
    userId: z.string().optional(),
    handle: z.string().optional(),
  }),
  z.object({
    type: z.literal('group_updated'),
    group: ChatGroupSchema,
  }),
  z.object({
    type: z.literal('group_deleted'),
    groupId: z.string(),
  }),
  z.object({
    type: z.literal('group_message'),
    groupId: z.string(),
    message: GroupMessageSchema,
  }),
  z.object({
    type: z.literal('group_join_request'),
    groupId: z.string(),
    request: GroupJoinRequestSchema,
  }),
  z.object({
    type: z.literal('group_discussion_state'),
    groupId: z.string(),
    running: z.boolean(),
    activeAgentHandle: z.string().optional(),
    turn: z.number().int().min(0).optional(),
    maxTurns: z.number().int().min(1).optional(),
  }),
]);
export type DaemonWsEvent = z.infer<typeof DaemonWsEventSchema>;
