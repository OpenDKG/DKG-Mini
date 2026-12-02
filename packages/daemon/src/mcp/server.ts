// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import {
  AgentHandoffPayloadSchema,
  AgentRuntimeSchema,
  ItemStatusSchema,
  WorkspaceModeSchema,
  normalizeHandle,
  type ActorIdentity,
  type AgentRuntime,
  type ChecklistStep,
  type CreateItemRequest,
  type DaemonWsEvent,
  type GuardScanResult,
  type GuardSource,
  type HandoffRun,
  type ItemStatus,
  type RecipientRef,
  type WorkspaceItem,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import { loadConfig, type DaemonConfig } from '../config.js';
import type { DaemonStore, InboxAckRecord } from '../db.js';
import type { SwmAntiSpamGuard } from '../security/antispam.js';
import { maxFindingSeverity, type BlackboxGuard } from '../security/blackbox.js';
import type { DkgWikiBridge } from '../wiki.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
const SERVER_NAME = 'dkg-mini-mcp';
const SERVER_VERSION = '1.2.0';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpServerInfo {
  protocolVersions: readonly string[];
  serverInfo: {
    name: string;
    version: string;
  };
  transport: 'http-jsonrpc';
  httpUrl: string;
  stdioCommand: string;
  tools: Array<{ name: string; description: string }>;
  resources: Array<{ uri: string; name: string; mimeType: string }>;
}

export interface McpAgentSummary {
  actorId: string;
  handle: string;
  displayName: string;
  kind: 'human' | 'agent';
  agentRuntime?: AgentRuntime;
  capabilities: string[];
  trustLevel: string;
  blocked: boolean;
}

export interface McpSendAgentMessageInput {
  fromAgent: string;
  toAgent: string;
  title?: string;
  message: string;
  threadId?: string;
  mode?: 'message' | 'handoff';
  priority?: 'normal' | 'urgent';
}

export interface McpReadInboxInput {
  agent: string;
  mode?: WorkspaceMode;
  status?: ItemStatus;
  limit?: number;
}

export interface McpAckMessageInput {
  itemId: string;
  actor: string;
  status: 'accepted' | 'running' | 'done' | 'failed';
  message?: string;
  output?: string;
}

export interface McpDispatchHandoffInput {
  title: string;
  goal: string;
  instructions?: string;
  fromAgent?: string;
  targetAgent: string;
  files?: string[];
}

export interface McpCreateNoteOrPlanInput {
  mode: 'note' | 'plan';
  title: string;
  body?: string;
  steps?: string[];
}

export interface DkgMiniMcpServerOptions {
  store: DaemonStore;
  config?: DaemonConfig;
  guard?: BlackboxGuard;
  antiSpam?: SwmAntiSpamGuard;
  wikiBridge?: DkgWikiBridge;
  broadcast?: (event: DaemonWsEvent) => void;
  onItemCreated?: (item: WorkspaceItem) => Promise<void> | void;
  onHandoffCreated?: (
    item: WorkspaceItem,
    run?: HandoffRun,
  ) => Promise<HandoffRun | void> | HandoffRun | void;
  onInboxAck?: (
    item: WorkspaceItem,
    ack: {
      actorId: string;
      status: ItemStatus;
      message?: string;
      output?: string;
    },
  ) => Promise<boolean | void> | boolean | void;
}

interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'dkg_list_agents',
    description:
      'List local and trusted remote human/agent identities available for DKG-Mini coordination.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['all', 'human', 'agent'] },
        includeBlocked: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dkg_send_agent_message',
    description:
      'Send a structured message or lightweight handoff from one agent/handle to another through DKG-Mini.',
    inputSchema: {
      type: 'object',
      required: ['fromAgent', 'toAgent', 'message'],
      properties: {
        fromAgent: { type: 'string', minLength: 1 },
        toAgent: { type: 'string', minLength: 1 },
        title: { type: 'string' },
        message: { type: 'string', minLength: 1 },
        threadId: { type: 'string' },
        mode: { type: 'string', enum: ['message', 'handoff'] },
        priority: { type: 'string', enum: ['normal', 'urgent'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dkg_read_inbox',
    description: 'Read inbox messages and handoffs addressed to a given agent handle or actorId.',
    inputSchema: {
      type: 'object',
      required: ['agent'],
      properties: {
        agent: { type: 'string', minLength: 1 },
        mode: {
          type: 'string',
          enum: ['note', 'sticky', 'reminder', 'plan', 'message', 'handoff'],
        },
        status: {
          type: 'string',
          enum: ['draft', 'active', 'accepted', 'running', 'done', 'failed'],
        },
        limit: { type: 'number', minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dkg_ack_message',
    description:
      'Acknowledge or update execution status (accepted, running, done, failed) for an inbox item.',
    inputSchema: {
      type: 'object',
      required: ['itemId', 'actor', 'status'],
      properties: {
        itemId: { type: 'string', minLength: 1 },
        actor: { type: 'string', minLength: 1 },
        status: { type: 'string', enum: ['accepted', 'running', 'done', 'failed'] },
        message: { type: 'string' },
        output: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dkg_dispatch_handoff',
    description:
      'Dispatch a guarded autonomous agent handoff with goal, instructions, and optional file context.',
    inputSchema: {
      type: 'object',
      required: ['title', 'goal', 'targetAgent'],
      properties: {
        title: { type: 'string', minLength: 1 },
        goal: { type: 'string', minLength: 1 },
        instructions: { type: 'string' },
        fromAgent: { type: 'string' },
        targetAgent: { type: 'string', minLength: 1 },
        files: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dkg_create_note_or_plan',
    description: 'Create a local workspace note or structured checklist plan in DKG-Mini.',
    inputSchema: {
      type: 'object',
      required: ['mode', 'title'],
      properties: {
        mode: { type: 'string', enum: ['note', 'plan'] },
        title: { type: 'string', minLength: 1 },
        body: { type: 'string' },
        steps: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dkg_get_status',
    description: 'Return DKG-Mini daemon status, self handle, active guard mode, and counts.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

const RESOURCE_DEFINITIONS: McpResourceDefinition[] = [
  {
    uri: 'dkgmini://status',
    name: 'DKG-Mini Daemon Status',
    description: 'Live daemon status, self handle, guard mode, and item/agent counts.',
    mimeType: 'application/json',
  },
  {
    uri: 'dkgmini://agents',
    name: 'DKG-Mini Agents Directory',
    description: 'Local and trusted remote actors registered in DKG-Mini.',
    mimeType: 'application/json',
  },
  {
    uri: 'dkgmini://items',
    name: 'DKG-Mini Workspace Items',
    description: 'Recent workspace notes, plans, reminders, messages, and handoffs.',
    mimeType: 'application/json',
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeJsonRpcSuccess(id: unknown, result: unknown): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    result,
  };
}

function makeJsonRpcError(
  id: unknown,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function toolOk(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function toolError(message: string, details?: Record<string, unknown>): McpToolCallResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: false, error: message, ...details }, null, 2),
      },
    ],
    isError: true,
  };
}

function toNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function deriveMessageTitle(explicitTitle: string | undefined, message: string, toHandle: string): string {
  const cleanTitle = explicitTitle?.trim();
  if (cleanTitle) return cleanTitle.slice(0, 200);
  const firstLine = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    return firstLine.length > 96 ? `${firstLine.slice(0, 95)}…` : firstLine;
  }
  return `Message to ${toHandle}`.slice(0, 200);
}

function inferAgentRuntime(actor: ActorIdentity | undefined, handle: string): AgentRuntime {
  if (actor?.agentRuntime) return actor.agentRuntime;
  const lower = handle.toLowerCase();
  const candidates: AgentRuntime[] = ['opencode', 'antigravity', 'claude-code', 'ollama', 'custom'];
  for (const candidate of candidates) {
    if (lower.includes(candidate)) return candidate;
  }
  const parsed = AgentRuntimeSchema.safeParse(lower.replace(/^@(?:agent:)?/, ''));
  return parsed.success ? parsed.data : 'custom';
}

export class DkgMiniMcpServer {
  private readonly store: DaemonStore;
  private readonly config: DaemonConfig;
  private readonly guard?: BlackboxGuard;
  private readonly antiSpam?: SwmAntiSpamGuard;
  private readonly wikiBridge?: DkgWikiBridge;
  private readonly proxiedWikiToolNames = new Set<string>();
  private readonly broadcast?: (event: DaemonWsEvent) => void;
  private readonly onItemCreated?: (item: WorkspaceItem) => Promise<void> | void;
  private readonly onHandoffCreated?: (
    item: WorkspaceItem,
    run?: HandoffRun,
  ) => Promise<HandoffRun | void> | HandoffRun | void;
  private readonly onInboxAck?: (
    item: WorkspaceItem,
    ack: {
      actorId: string;
      status: ItemStatus;
      message?: string;
      output?: string;
    },
  ) => Promise<boolean | void> | boolean | void;

  constructor(options: DkgMiniMcpServerOptions) {
    this.store = options.store;
    this.config = options.config ?? loadConfig();
    this.guard = options.guard;
    this.antiSpam = options.antiSpam;
    this.wikiBridge = options.wikiBridge;
    this.broadcast = options.broadcast;
    this.onItemCreated = options.onItemCreated;
    this.onHandoffCreated = options.onHandoffCreated;
    this.onInboxAck = options.onInboxAck;
  }

  public getInfo(baseUrl: string): McpServerInfo {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    return {
      protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      },
      transport: 'http-jsonrpc',
      httpUrl: `${cleanBase}/mcp`,
      stdioCommand: 'dkg-mini-mcp',
      tools: TOOL_DEFINITIONS.map((tool) => ({
        name: tool.name,
        description: tool.description,
      })),
      resources: RESOURCE_DEFINITIONS.map((res) => ({
        uri: res.uri,
        name: res.name,
        mimeType: res.mimeType,
      })),
    };
  }

  public async handleJsonRpcRequest(
    rawBody: unknown,
  ): Promise<Record<string, unknown> | null> {
    if (!isRecord(rawBody)) {
      return makeJsonRpcError(null, -32600, 'Invalid Request: expected JSON-RPC object');
    }

    const id = 'id' in rawBody ? rawBody.id : undefined;
    const isNotification = id === undefined;

    if (rawBody.jsonrpc !== '2.0' || typeof rawBody.method !== 'string' || !rawBody.method.trim()) {
      return makeJsonRpcError(id ?? null, -32600, 'Invalid Request: missing jsonrpc "2.0" or method');
    }

    const method = rawBody.method.trim();
    const params = rawBody.params;

    if (method === 'notifications/initialized' || (isNotification && method.startsWith('notifications/'))) {
      return null;
    }

    try {
      switch (method) {
        case 'initialize': {
          const requestedVersion =
            isRecord(params) && typeof params.protocolVersion === 'string'
              ? params.protocolVersion
              : undefined;
          const negotiatedVersion =
            requestedVersion &&
            (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
              ? requestedVersion
              : SUPPORTED_PROTOCOL_VERSIONS[0];

          return makeJsonRpcSuccess(id, {
            protocolVersion: negotiatedVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
          });
        }

        case 'ping':
          return makeJsonRpcSuccess(id, {});

        case 'tools/list': {
          const mergedTools = await this.listAllTools();
          return makeJsonRpcSuccess(id, { tools: mergedTools });
        }

        case 'tools/call': {
          if (!isRecord(params) || typeof params.name !== 'string' || !params.name.trim()) {
            return makeJsonRpcError(id, -32602, 'Invalid params: tools/call requires tool name');
          }
          const toolName = params.name.trim();
          const args = params.arguments === undefined ? {} : params.arguments;
          if (!isRecord(args)) {
            return makeJsonRpcError(id, -32602, 'Invalid params: tool arguments must be an object');
          }
          const knownLocal = TOOL_DEFINITIONS.some((t) => t.name === toolName);
          if (knownLocal) {
            const result = await this.executeTool(toolName, args);
            if (isNotification) return null;
            return makeJsonRpcSuccess(id, result);
          }
          if (this.wikiBridge?.isMcpConfigured()) {
            if (!this.proxiedWikiToolNames.has(toolName)) {
              await this.listAllTools();
            }
            if (this.proxiedWikiToolNames.has(toolName)) {
              const result = await this.wikiBridge.callMcpTool(toolName, args);
              if (isNotification) return null;
              return makeJsonRpcSuccess(id, result);
            }
          }
          return makeJsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
        }

        case 'resources/list':
          return makeJsonRpcSuccess(id, { resources: RESOURCE_DEFINITIONS });

        case 'resources/read': {
          if (!isRecord(params) || typeof params.uri !== 'string' || !params.uri.trim()) {
            return makeJsonRpcError(id, -32602, 'Invalid params: resources/read requires uri');
          }
          const uri = params.uri.trim();
          const content = this.readResource(uri);
          if (!content) {
            return makeJsonRpcError(id, -32602, `Resource not found: ${uri}`);
          }
          return makeJsonRpcSuccess(id, { contents: [content] });
        }

        default:
          if (isNotification) return null;
          return makeJsonRpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      if (isNotification) return null;
      return makeJsonRpcError(
        id,
        -32603,
        err instanceof Error ? err.message : 'Internal MCP error',
      );
    }
  }

  private async listAllTools(): Promise<McpToolDefinition[]> {
    const localNames = new Set(TOOL_DEFINITIONS.map((t) => t.name));
    this.proxiedWikiToolNames.clear();
    if (!this.wikiBridge?.isMcpConfigured()) {
      return TOOL_DEFINITIONS;
    }
    const wikiTools = await this.wikiBridge.listMcpTools();
    const extra: McpToolDefinition[] = [];
    for (const tool of wikiTools) {
      if (localNames.has(tool.name)) continue;
      this.proxiedWikiToolNames.add(tool.name);
      extra.push(tool);
    }
    return [...TOOL_DEFINITIONS, ...extra];
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    switch (name) {
      case 'dkg_list_agents':
        return this.handleListAgents(args);
      case 'dkg_send_agent_message':
        return this.handleSendAgentMessage(args);
      case 'dkg_read_inbox':
        return this.handleReadInbox(args);
      case 'dkg_ack_message':
        return this.handleAckMessage(args);
      case 'dkg_dispatch_handoff':
        return this.handleDispatchHandoff(args);
      case 'dkg_create_note_or_plan':
        return this.handleCreateNoteOrPlan(args);
      case 'dkg_get_status':
        return toolOk(this.buildStatusSummary());
      default:
        return toolError(`Unsupported tool: ${name}`);
    }
  }

  private collectAgentSummaries(options?: {
    kind?: 'all' | 'human' | 'agent';
    includeBlocked?: boolean;
  }): McpAgentSummary[] {
    const self = this.store.getSelfIdentity();
    const localAgents = this.store.listLocalAgents();
    const contacts = this.store.listContacts();

    const seen = new Set<string>();
    const allActors: ActorIdentity[] = [];
    for (const actor of [self, ...localAgents, ...contacts]) {
      if (seen.has(actor.actorId)) continue;
      seen.add(actor.actorId);
      allActors.push(actor);
    }

    return allActors
      .filter((actor) => {
        if (!options?.includeBlocked && actor.blocked) return false;
        if (options?.kind && options.kind !== 'all' && actor.kind !== options.kind) return false;
        return true;
      })
      .map((actor) => ({
        actorId: actor.actorId,
        handle: actor.handle,
        displayName: actor.displayName,
        kind: actor.kind,
        agentRuntime: actor.agentRuntime,
        capabilities: actor.capabilities,
        trustLevel: actor.trustLevel,
        blocked: Boolean(actor.blocked),
      }));
  }

  private handleListAgents(args: Record<string, unknown>): McpToolCallResult {
    const kindRaw = toNonEmptyString(args.kind);
    const kind =
      kindRaw === 'human' || kindRaw === 'agent' || kindRaw === 'all' ? kindRaw : 'all';
    const includeBlocked = args.includeBlocked === true;
    const agents = this.collectAgentSummaries({ kind, includeBlocked });
    return toolOk({
      count: agents.length,
      agents,
    });
  }

  private async checkGuard(
    text: string,
    source: GuardSource,
    actorHandle?: string,
  ): Promise<
    { allowed: true } | { allowed: false; result: McpToolCallResult; scan: GuardScanResult }
  > {
    if (!this.guard) return { allowed: true };
    const settings = this.store.getRuntimeSettings(this.config);
    const scan = await this.guard.scan({
      text,
      source,
      mode: settings.guardMode,
      trustLevel: 'self',
    });

    if (scan.findings.length > 0) {
      const event = this.store.appendSecurityEvent({
        source,
        actorHandle,
        action: scan.action,
        severity: maxFindingSeverity(scan.findings),
        riskScore: scan.riskScore,
        summary: scan.findings.map((f) => f.message).slice(0, 3).join('; '),
        findings: scan.findings,
        engineUsed: scan.engineUsed,
      });
      this.broadcast?.({ type: 'security_event', event });
    }

    if (!scan.safe || scan.action === 'block' || scan.action === 'quarantine') {
      const summary = scan.findings.map((f) => f.message).slice(0, 3).join('; ');
      return {
        allowed: false,
        scan,
        result: toolError(
          `Blackbox Guard (${scan.action}) blocked unsafe MCP content: ${summary || 'policy violation'}`,
          {
            guardAction: scan.action,
            riskScore: scan.riskScore,
            findings: scan.findings,
          },
        ),
      };
    }

    return { allowed: true };
  }

  private resolveTargetRecipient(
    targetRef: string,
    preferAgentKind = true,
  ): { recipient: RecipientRef; matchedActor?: ActorIdentity; blocked: boolean } {
    const trimmed = targetRef.trim();
    if (trimmed.toLowerCase() === '@team' || trimmed.toLowerCase() === 'team') {
      return {
        recipient: {
          kind: 'team',
          handle: '@team',
          displayName: 'Team SWM',
        },
        blocked: false,
      };
    }

    const matched = this.store.findActorByHandleOrId(trimmed);
    if (matched) {
      return {
        recipient: {
          kind:
            matched.kind === 'agent'
              ? 'agent'
              : matched.trustLevel === 'self'
                ? 'self'
                : 'human',
          actorId: matched.actorId,
          handle: matched.handle,
          displayName: matched.displayName,
        },
        matchedActor: matched,
        blocked: Boolean(matched.blocked),
      };
    }

    const withAt = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
    const inferredKind =
      withAt.includes('/') || withAt.toLowerCase().startsWith('@agent:') || preferAgentKind
        ? 'agent'
        : 'human';
    const normalized = normalizeHandle(
      withAt.includes('/') ? withAt : trimmed,
      inferredKind,
    );
    return {
      recipient: {
        kind: inferredKind,
        handle: normalized,
      },
      blocked: false,
    };
  }

  private resolveSenderOverride(
    fromAgent: string | undefined,
  ): { actorId: string; handle: string; kind: 'human' | 'agent' } | undefined {
    if (!fromAgent?.trim()) return undefined;
    const matched = this.store.findActorByHandleOrId(fromAgent.trim());
    if (!matched) return undefined;
    return {
      actorId: matched.actorId,
      handle: matched.handle,
      kind: matched.kind,
    };
  }

  private async handleSendAgentMessage(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const fromAgent = toNonEmptyString(args.fromAgent);
    const toAgent = toNonEmptyString(args.toAgent);
    const message = toNonEmptyString(args.message);
    if (!fromAgent || !toAgent || !message) {
      return toolError('dkg_send_agent_message requires non-empty fromAgent, toAgent, and message');
    }

    const modeRaw = toNonEmptyString(args.mode);
    if (modeRaw && modeRaw !== 'message' && modeRaw !== 'handoff') {
      return toolError(`Invalid mode "${modeRaw}": expected "message" or "handoff"`);
    }
    const mode: 'message' | 'handoff' = modeRaw === 'handoff' ? 'handoff' : 'message';

    const priorityRaw = toNonEmptyString(args.priority);
    if (priorityRaw && priorityRaw !== 'normal' && priorityRaw !== 'urgent') {
      return toolError(`Invalid priority "${priorityRaw}": expected "normal" or "urgent"`);
    }
    const priority = priorityRaw === 'urgent' ? 'urgent' : 'normal';

    const senderOverride = this.resolveSenderOverride(fromAgent);
    if (!senderOverride) {
      return toolError(
        `Unknown sender "${fromAgent}": no registered agent or contact matches this handle. Message was not sent.`,
        { code: 'unknown_sender', fromAgent },
      );
    }

    const resolvedTarget = this.resolveTargetRecipient(toAgent, true);
    if (resolvedTarget.blocked) {
      return toolError(`Recipient ${resolvedTarget.recipient.handle} is blocked`);
    }

    const targetIsLocal =
      resolvedTarget.recipient.kind !== 'team' &&
      resolvedTarget.recipient.handle.toLowerCase() !== '@team' &&
      (resolvedTarget.recipient.actorId
        ? this.store.isSelfOrOwnedActor(resolvedTarget.recipient.actorId)
        : this.store.isSelfOrOwnedActor(resolvedTarget.recipient.handle));

    const explicitTitle = toNonEmptyString(args.title);
    const title = deriveMessageTitle(explicitTitle, message, resolvedTarget.recipient.handle);
    const threadId =
      toNonEmptyString(args.threadId) ??
      `thread_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const guardSource: GuardSource = mode === 'handoff' ? 'handoff_input' : 'ai_assist';
    const guardCheck = await this.checkGuard(
      [title, message].join('\n'),
      guardSource,
      senderOverride?.handle ?? fromAgent,
    );
    if (!guardCheck.allowed) {
      return guardCheck.result;
    }

    if (this.antiSpam) {
      const targetKey = resolvedTarget.recipient.handle.toLowerCase();
      const spamCheck = this.antiSpam.checkOutbound({
        mode,
        title,
        body: message,
        targetKeys: [targetKey],
        isTeamBroadcast: targetKey === '@team',
      });
      if (!spamCheck.allowed) {
        return toolError(spamCheck.reason ?? 'Anti-spam guard rejected outbound message', {
          code: spamCheck.code,
          retryAfterSec: spamCheck.retryAfterSec,
        });
      }
    }

    const effectiveSender = senderOverride ?? {
      actorId: this.store.getSelfIdentity().actorId,
      handle: this.store.getSelfIdentity().handle,
      kind: this.store.getSelfIdentity().kind,
    };

    const createReq: CreateItemRequest = {
      mode,
      title,
      body: message,
      recipient: resolvedTarget.recipient,
      recipients: [resolvedTarget.recipient],
      targetAgent:
        mode === 'handoff'
          ? inferAgentRuntime(resolvedTarget.matchedActor, resolvedTarget.recipient.handle)
          : undefined,
      handoff:
        mode === 'handoff'
          ? AgentHandoffPayloadSchema.parse({
              taskId: `task_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
              sourceActorId: effectiveSender.actorId,
              sourceHandle: effectiveSender.handle,
              targetActorId: resolvedTarget.recipient.actorId,
              targetHandle: resolvedTarget.recipient.handle,
              targetAgentRuntime: inferAgentRuntime(
                resolvedTarget.matchedActor,
                resolvedTarget.recipient.handle,
              ),
              instructions: message,
              contextNotes: [`thread:${threadId}`, `priority:${priority}`],
              maxSteps: 15,
              stepTimeoutMs: 60_000,
              requireApproval: true,
            })
          : undefined,
      visibility: targetIsLocal ? 'private' : 'team_swm',
    };

    const item = this.store.createItem(createReq, senderOverride);
    this.broadcast?.({ type: 'item_created', item });
    this.broadcast?.({
      type: 'inbox_delivery',
      recipientHandle: resolvedTarget.recipient.handle,
      item,
    });
    this.broadcast?.({
      type: 'peek_notification',
      id: `peek_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      mode: item.mode,
      title: priority === 'urgent' ? `[URGENT] ${item.title}` : item.title,
      body: item.body,
      itemId: item.id,
      actionLabel: mode === 'handoff' ? 'Run' : 'Open',
      timestamp: new Date().toISOString(),
    });

    if (this.onItemCreated) {
      await this.onItemCreated(item);
    }

    return toolOk({
      itemId: item.id,
      threadId,
      status: item.status,
      fromHandle: item.senderHandle,
      toHandle: resolvedTarget.recipient.handle,
      mode: item.mode,
      priority,
    });
  }

  private handleReadInbox(args: Record<string, unknown>): McpToolCallResult {
    const agent = toNonEmptyString(args.agent);
    if (!agent) {
      return toolError('dkg_read_inbox requires a non-empty agent handle or actorId');
    }

    let mode: WorkspaceMode | undefined;
    if (args.mode !== undefined) {
      const parsedMode = WorkspaceModeSchema.safeParse(args.mode);
      if (!parsedMode.success) {
        return toolError(`Invalid mode filter: ${String(args.mode)}`);
      }
      mode = parsedMode.data;
    }

    let status: ItemStatus | undefined;
    if (args.status !== undefined) {
      const parsedStatus = ItemStatusSchema.safeParse(args.status);
      if (!parsedStatus.success) {
        return toolError(`Invalid status filter: ${String(args.status)}`);
      }
      status = parsedStatus.data;
    }

    const rawLimit = typeof args.limit === 'number' ? Math.floor(args.limit) : undefined;
    const inbox = this.store.getInboxForActor(agent, { mode, status });
    const items =
      rawLimit !== undefined && rawLimit > 0 ? inbox.items.slice(0, rawLimit) : inbox.items;

    return toolOk({
      agent: inbox.actor?.handle ?? agent,
      count: items.length,
      items,
    });
  }

  private async handleAckMessage(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const itemId = toNonEmptyString(args.itemId);
    const actor = toNonEmptyString(args.actor);
    const statusRaw = toNonEmptyString(args.status);
    if (!itemId || !actor || !statusRaw) {
      return toolError('dkg_ack_message requires itemId, actor, and status');
    }

    if (
      statusRaw !== 'accepted' &&
      statusRaw !== 'running' &&
      statusRaw !== 'done' &&
      statusRaw !== 'failed'
    ) {
      return toolError(
        `Invalid status "${statusRaw}": expected accepted, running, done, or failed`,
      );
    }

    const message = typeof args.message === 'string' ? args.message : undefined;
    const output = typeof args.output === 'string' ? args.output : undefined;
    if (message || output) {
      const guardCheck = await this.checkGuard(
        [message, output].filter(Boolean).join('\n'),
        'handoff_step',
        actor,
      );
      if (!guardCheck.allowed) {
        return guardCheck.result;
      }
    }

    const resolvedActor = this.store.findActorByHandleOrId(actor);
    const resolvedActorId = resolvedActor?.actorId ?? actor;

    const result: { item: WorkspaceItem; ack: InboxAckRecord } | undefined =
      this.store.ackInboxItem(itemId, {
        actorId: resolvedActorId,
        status: statusRaw,
        message,
        output,
      });

    if (!result) {
      return toolError(`Item ${itemId} not found`);
    }

    this.broadcast?.({ type: 'item_updated', item: result.item });

    if (result.item.visibility !== 'private' && this.onInboxAck) {
      try {
        const ackPayload: {
          actorId: string;
          status: ItemStatus;
          message?: string;
          output?: string;
        } = {
          actorId: result.ack.actorId,
          status: statusRaw,
          ...(message !== undefined ? { message } : {}),
          ...(output !== undefined ? { output } : {}),
        };
        void Promise.resolve(this.onInboxAck(result.item, ackPayload)).catch(() => {});
      } catch {
        // Ack delivery failures must never break the tool result.
      }
    }

    return toolOk({
      ok: true,
      itemId: result.item.id,
      actorId: result.ack.actorId,
      status: result.ack.status,
      ack: result.ack,
      item: result.item,
    });
  }

  private async handleDispatchHandoff(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const title = toNonEmptyString(args.title);
    const goal = toNonEmptyString(args.goal);
    const targetAgent = toNonEmptyString(args.targetAgent);
    if (!title || !goal || !targetAgent) {
      return toolError('dkg_dispatch_handoff requires title, goal, and targetAgent');
    }

    const instructions = toNonEmptyString(args.instructions);
    const fromAgent = toNonEmptyString(args.fromAgent);
    const files = Array.isArray(args.files)
      ? args.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      : [];

    const senderOverride = this.resolveSenderOverride(fromAgent);
    const resolvedTarget = this.resolveTargetRecipient(targetAgent, true);
    if (resolvedTarget.blocked) {
      return toolError(`Target agent ${resolvedTarget.recipient.handle} is blocked`);
    }

    const targetIsLocal =
      resolvedTarget.recipient.kind !== 'team' &&
      resolvedTarget.recipient.handle.toLowerCase() !== '@team' &&
      (resolvedTarget.recipient.actorId
        ? this.store.isSelfOrOwnedActor(resolvedTarget.recipient.actorId)
        : this.store.isSelfOrOwnedActor(resolvedTarget.recipient.handle));

    const combinedBody = instructions ? `${goal}\n\n${instructions}` : goal;
    const guardCheck = await this.checkGuard(
      [title, goal, instructions, ...files].filter(Boolean).join('\n'),
      'handoff_input',
      senderOverride?.handle ?? fromAgent ?? this.store.getSelfIdentity().handle,
    );
    if (!guardCheck.allowed) {
      return guardCheck.result;
    }

    if (this.antiSpam) {
      const targetKey = resolvedTarget.recipient.handle.toLowerCase();
      const spamCheck = this.antiSpam.checkOutbound({
        mode: 'handoff',
        title,
        body: combinedBody,
        targetKeys: [targetKey],
        isTeamBroadcast: targetKey === '@team',
      });
      if (!spamCheck.allowed) {
        return toolError(spamCheck.reason ?? 'Anti-spam guard rejected handoff', {
          code: spamCheck.code,
          retryAfterSec: spamCheck.retryAfterSec,
        });
      }
    }

    const effectiveSender = senderOverride ?? {
      actorId: this.store.getSelfIdentity().actorId,
      handle: this.store.getSelfIdentity().handle,
      kind: this.store.getSelfIdentity().kind,
    };

    const taskId = `task_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const runtime = inferAgentRuntime(
      resolvedTarget.matchedActor,
      resolvedTarget.recipient.handle,
    );

    const item = this.store.createItem(
      {
        mode: 'handoff',
        title: title.slice(0, 200),
        body: combinedBody,
        recipient: resolvedTarget.recipient,
        recipients: [resolvedTarget.recipient],
        targetAgent: runtime,
        handoff: AgentHandoffPayloadSchema.parse({
          taskId,
          sourceActorId: effectiveSender.actorId,
          sourceHandle: effectiveSender.handle,
          targetActorId: resolvedTarget.recipient.actorId,
          targetHandle: resolvedTarget.recipient.handle,
          targetAgentRuntime: runtime,
          instructions: instructions ?? goal,
          contextNotes: files.map((file) => `file:${file}`),
          maxSteps: 15,
          stepTimeoutMs: 60_000,
          requireApproval: true,
        }),
        visibility: targetIsLocal ? 'private' : 'team_swm',
      },
      senderOverride,
    );

    let handoffRun: HandoffRun | undefined;
    if (targetIsLocal) {
      if (this.onHandoffCreated) {
        const hookResult = await this.onHandoffCreated(item);
        if (hookResult) {
          handoffRun = hookResult;
        } else {
          handoffRun = this.store.listHandoffRuns(item.id)[0];
        }
      }

      if (!handoffRun) {
        handoffRun = this.store.createHandoffRun({
          itemId: item.id,
          taskId,
          targetActorId: resolvedTarget.recipient.actorId,
          targetHandle: resolvedTarget.recipient.handle,
          status: 'queued',
          maxSteps: 15,
        });
      }
    }
    // A remote target executes the handoff on its own machine, so the sender must not
    // create any executable run (queued/awaiting_approval/running/completed) for it
    // (#103 delivery.handoff.mcp.not-run-on-sender). Delivery happens over SWM instead.

    this.broadcast?.({ type: 'item_created', item });
    this.broadcast?.({
      type: 'inbox_delivery',
      recipientHandle: resolvedTarget.recipient.handle,
      item,
    });
    if (handoffRun) {
      this.broadcast?.({ type: 'handoff_status', run: handoffRun });
    }

    if (this.onItemCreated) {
      await this.onItemCreated(item);
    }

    return toolOk({
      itemId: item.id,
      taskId,
      ...(handoffRun ? { runId: handoffRun.runId, status: handoffRun.status } : {}),
      fromHandle: item.senderHandle,
      toHandle: resolvedTarget.recipient.handle,
      item,
      ...(handoffRun ? { handoffRun } : {}),
    });
  }

  private async handleCreateNoteOrPlan(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const mode = toNonEmptyString(args.mode);
    const title = toNonEmptyString(args.title);
    if ((mode !== 'note' && mode !== 'plan') || !title) {
      return toolError('dkg_create_note_or_plan requires mode ("note" | "plan") and title');
    }

    const body = typeof args.body === 'string' ? args.body : '';
    const steps = Array.isArray(args.steps)
      ? args.steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : [];

    const guardCheck = await this.checkGuard(
      [title, body, ...steps].filter(Boolean).join('\n'),
      'ai_assist',
      this.store.getSelfIdentity().handle,
    );
    if (!guardCheck.allowed) {
      return guardCheck.result;
    }

    const checklist: ChecklistStep[] | undefined =
      mode === 'plan' && steps.length > 0
        ? steps.map((text, idx) => ({
            id: `step_${idx + 1}_${crypto.randomUUID().replace(/-/g, '').slice(0, 6)}`,
            text: text.trim(),
            done: false,
          }))
        : undefined;

    const item = this.store.createItem({
      mode,
      title: title.slice(0, 200),
      body:
        body ||
        (checklist ? checklist.map((s, idx) => `${idx + 1}. ${s.text}`).join('\n') : ''),
      checklist,
      visibility: 'private',
    });

    this.broadcast?.({ type: 'item_created', item });
    if (this.onItemCreated) {
      await this.onItemCreated(item);
    }

    return toolOk({
      ok: true,
      itemId: item.id,
      mode: item.mode,
      title: item.title,
      checklistCount: item.checklist?.length ?? 0,
      item,
    });
  }

  private buildStatusSummary() {
    const self = this.store.getSelfIdentity();
    const settings = this.store.getRuntimeSettings(this.config);
    const localAgents = this.store.listLocalAgents();
    const contactAgents = this.store
      .listContacts()
      .filter((actor) => actor.kind === 'agent' && !actor.blocked);
    const activeItems = this.store.listItems({ status: 'active', limit: 500 }).length;

    return {
      daemonOnline: true,
      selfHandle: self.handle,
      guardMode: settings.guardMode,
      totalAgents: localAgents.length + contactAgents.length,
      activeItems,
    };
  }

  private readResource(
    uri: string,
  ): { uri: string; mimeType: string; text: string } | undefined {
    if (uri === 'dkgmini://status') {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(this.buildStatusSummary(), null, 2),
      };
    }
    if (uri === 'dkgmini://agents') {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(
          { agents: this.collectAgentSummaries({ kind: 'all', includeBlocked: true }) },
          null,
          2,
        ),
      };
    }
    if (uri === 'dkgmini://items') {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({ items: this.store.listItems({ limit: 50 }) }, null, 2),
      };
    }
    return undefined;
  }
}
