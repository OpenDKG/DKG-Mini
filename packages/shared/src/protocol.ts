import { z } from 'zod';
import {
  ActorKindSchema,
  AgentHandoffPayloadSchema,
  AgentRuntimeSchema,
  BotMoodSchema,
  ChecklistStepSchema,
  ClipboardEntrySchema,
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
    label: 'Mail & Chat',
    shortLabel: 'Mail',
    eyebrow: 'SWM CORRESPONDENCE',
    accentHex: '#f472b6',
    secondaryHex: '#ec4899',
    glowRgba: 'rgba(244, 114, 182, 0.30)',
    softTintRgba: 'rgba(236, 72, 153, 0.12)',
    description: 'Encrypted team mail for humans & agents',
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
  githubRepo: 'https://github.com/a-51-50/DKG-Mini',
  githubOrg: 'https://github.com/OpenDKG',
  donateUrl: 'https://opendkg.org/donate/',
  ethAddress: '0xFac745f39D832BC6A7B6D7F306928aBDC2C6a8ED',
  license: 'GPL-3.0',
} as const;

export const CreateItemRequestSchema = z.object({
  mode: WorkspaceModeSchema,
  title: z.string().min(1).max(200),
  body: z.string().default(''),
  dueAt: z.string().optional(),
  recipient: RecipientRefSchema.optional(),
  recipients: z.array(RecipientRefSchema).optional(),
  targetAgent: AgentRuntimeSchema.optional(),
  checklist: z.array(ChecklistStepSchema).optional(),
  sticky: StickyMetaSchema.optional(),
  handoff: AgentHandoffPayloadSchema.optional(),
  attachments: z.array(StagedAttachmentSchema).optional(),
  visibility: VisibilitySchema.default('private'),
});
export type CreateItemRequest = z.infer<typeof CreateItemRequestSchema>;

export const UpdateItemRequestSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  body: z.string().optional(),
  dueAt: z.string().nullable().optional(),
  status: ItemStatusSchema.optional(),
  recipient: RecipientRefSchema.optional(),
  recipients: z.array(RecipientRefSchema).optional(),
  checklist: z.array(ChecklistStepSchema).optional(),
  sticky: StickyMetaSchema.optional(),
  visibility: VisibilitySchema.optional(),
});
export type UpdateItemRequest = z.infer<typeof UpdateItemRequestSchema>;

export const ParseIntentRequestSchema = z.object({
  text: z.string().min(1).max(4000),
  preferredMode: WorkspaceModeSchema.optional(),
  recipient: RecipientRefSchema.optional(),
  recipients: z.array(RecipientRefSchema).optional(),
  visibility: VisibilitySchema.default('private'),
  autoSave: z.boolean().default(true),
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

export const GuardScanResultSchema = z.object({
  safe: z.boolean(),
  action: GuardVerdictActionSchema,
  riskScore: z.number().int().min(0).max(100),
  mode: GuardModeSchema,
  engineUsed: z.enum(['local_heuristic', 'umanitek_blackbox', 'hybrid']),
  findings: z.array(GuardFindingSchema),
  checkedAt: z.string(),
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

export const BlackboxStatusSchema = z.object({
  mode: GuardModeSchema,
  umanitekCliAvailable: z.boolean(),
  umanitekCliPath: z.string().optional(),
  totalEvents: z.number().int().min(0),
  blockedCount: z.number().int().min(0),
  quarantinedCount: z.number().int().min(0),
  flaggedCount: z.number().int().min(0),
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
  capabilities: z.array(z.string()).default([]),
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
  capabilities: z.array(z.string()).default([]),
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
  memberActorIds: z.array(z.string().min(1)).optional(),
});
export type CreateTeamRequest = z.infer<typeof CreateTeamRequestSchema>;

export const UpdateTeamRequestSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  description: z.string().max(240).optional(),
  memberActorIds: z.array(z.string().min(1)).optional(),
});
export type UpdateTeamRequest = z.infer<typeof UpdateTeamRequestSchema>;

export const ReorderItemsRequestSchema = z.object({
  mode: WorkspaceModeSchema,
  orderedIds: z.array(z.string().min(1)).min(1),
});
export type ReorderItemsRequest = z.infer<typeof ReorderItemsRequestSchema>;

export const EmailProviderPresetSchema = z.enum(['gmail', 'outlook', 'icloud', 'custom']);
export type EmailProviderPreset = z.infer<typeof EmailProviderPresetSchema>;

export const OAuthEmailProviderSchema = z.enum(['google', 'microsoft']);
export type OAuthEmailProvider = z.infer<typeof OAuthEmailProviderSchema>;

export const OAuthIntentSchema = z.enum(['mail', 'auth', 'auth_and_mail']);
export type OAuthIntent = z.infer<typeof OAuthIntentSchema>;

export const RegisteredUserAccountSchema = z.object({
  userId: z.string().min(1),
  actorId: z.string().min(1),
  handle: z.string().min(3),
  displayName: z.string().min(1),
  email: z.string().email().optional(),
  emailVerified: z.boolean().default(false),
  oauthProvider: OAuthEmailProviderSchema.optional(),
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

export const EmailAccountStatusSchema = z.object({
  connected: z.boolean(),
  email: z.string().email().optional(),
  provider: EmailProviderPresetSchema.optional(),
  imapHost: z.string().optional(),
  imapPort: z.number().int().optional(),
  smtpHost: z.string().optional(),
  smtpPort: z.number().int().optional(),
  lastSyncAt: z.string().optional(),
  lastError: z.string().optional(),
  authMethod: z.enum(['password', 'oauth2']).optional(),
  oauthProvider: OAuthEmailProviderSchema.optional(),
});
export type EmailAccountStatus = z.infer<typeof EmailAccountStatusSchema>;

export const OAuthStartRequestSchema = z.object({
  provider: OAuthEmailProviderSchema,
  intent: OAuthIntentSchema.optional(),
  preferredHandle: z.string().trim().min(2).max(64).optional(),
  clientId: z.string().trim().min(4).max(256).optional(),
  clientSecret: z.string().trim().max(256).optional(),
  openBrowser: z.boolean().optional(),
});
export type OAuthStartRequest = z.infer<typeof OAuthStartRequestSchema>;

export const OAuthProviderStatusSchema = z.object({
  configured: z.boolean(),
  clientIdConfigured: z.boolean(),
  redirectUri: z.string(),
  setupHint: z.string(),
});
export type OAuthProviderStatus = z.infer<typeof OAuthProviderStatusSchema>;

export const OAuthCapabilitiesSchema = z.object({
  google: OAuthProviderStatusSchema,
  microsoft: OAuthProviderStatusSchema,
});
export type OAuthCapabilities = z.infer<typeof OAuthCapabilitiesSchema>;

export const EmailMessageSchema = z.object({
  id: z.string().min(1),
  uid: z.number().int().optional(),
  folder: z.enum(['inbox', 'sent']),
  from: z.string(),
  to: z.string(),
  subject: z.string(),
  snippet: z.string(),
  body: z.string(),
  date: z.string(),
  unread: z.boolean().default(false),
});
export type EmailMessage = z.infer<typeof EmailMessageSchema>;

export const OtpRequestResponseSchema = z.object({
  challengeId: z.string().min(1),
  email: z.string().email(),
  desiredHandle: z.string().min(3),
  expiresAt: z.string(),
  delivery: z.enum(['smtp', 'smtp_required']),
  message: z.string(),
});
export type OtpRequestResponse = z.infer<typeof OtpRequestResponseSchema>;

export const DkgStatusSchema = z.object({
  connected: z.boolean(),
  url: z.string(),
  peerId: z.string().optional(),
  contextGraphId: z.string(),
  queuedSyncCount: z.number().int().min(0).default(0),
  lastError: z.string().optional(),
  checkedAt: z.string(),
});
export type DkgStatus = z.infer<typeof DkgStatusSchema>;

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
    type: z.literal('mail_synced'),
    count: z.number().int().min(0),
  }),
  z.object({
    type: z.literal('security_event'),
    event: SecurityEventSchema,
  }),
  z.object({
    type: z.literal('oauth_completed'),
    provider: OAuthEmailProviderSchema,
    email: z.string().email(),
    intent: OAuthIntentSchema,
    userId: z.string().optional(),
    handle: z.string().optional(),
    displayName: z.string().optional(),
  }),
  z.object({
    type: z.literal('auth_session_changed'),
    authenticated: z.boolean(),
    userId: z.string().optional(),
    handle: z.string().optional(),
  }),
]);
export type DaemonWsEvent = z.infer<typeof DaemonWsEventSchema>;
