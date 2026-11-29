// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HandoffPolicySchema } from '@dkg-mini/shared';
import type {
  AgentHandoffPayload,
  DaemonWsEvent,
  GuardScanResult,
  GuardSource,
  HandoffEndReason,
  HandoffPendingApproval,
  HandoffPolicy,
  HandoffRun,
  HandoffRunStatus,
  TrustLevel,
  WorkspaceItem,
} from '@dkg-mini/shared';
import type { DaemonConfig } from '../config.js';
import { ActiveHandoffRunError, type DaemonStore } from '../db.js';
import {
  analyzeCommand,
  COMMAND_RISK_TITLES,
  inspectInstructionText,
  resolveHandoffWorkspace,
  validateWorkspaceRoot,
  type CommandAnalysis,
} from '../sandbox.js';
import { BlackboxGuard, maxFindingSeverity } from '../security/blackbox.js';
import {
  MAX_LOG_LINE_BYTES,
  MAX_RUN_ERROR_BYTES,
  MAX_RUN_LOG_BYTES,
  MAX_RUN_OUTPUT_BYTES,
  previewForLog,
  truncateMiddle,
} from './output-limits.js';
import type { FetchLike } from './parser.js';
import {
  OpenCodeExecution,
  abortOpenCodeSession,
  buildOpenCodePermissionRules,
} from './opencode-driver.js';

export interface AgentStepInput {
  run: HandoffRun;
  item: WorkspaceItem;
  handoff: AgentHandoffPayload;
  step: number;
  previousErrors: string[];
  /** The receiver-chosen working directory of this run. */
  workspaceDir: string;
  /** Aborted when the step times out or the run is cancelled. */
  signal: AbortSignal;
  /** Set when the human approved the request this step was paused on. */
  approval?: 'granted';
}

export interface AgentStepResult {
  done: boolean;
  output?: string;
  error?: string;
  /** A real command the agent wants to run (checked by the command check). */
  proposedCommand?: string;
  /** The executor is blocked on a permission request until the human answers. */
  approvalRequest?: { tool: string; target?: string; requestId?: string };
  /** End the run now (for example the executor is unreachable). */
  fatal?: boolean;
  endReason?: HandoffEndReason;
}

/** A custom step function (tests and embedders). */
export type AgentStepExecutor = (input: AgentStepInput) => Promise<AgentStepResult>;

/** One executor instance per run. */
export interface AgentExecution {
  readonly executor: string;
  step(input: AgentStepInput): Promise<AgentStepResult>;
  /** Reject the request the run is paused on (if any). */
  rejectPending?(message?: string): Promise<void>;
  /** Stop the agent's work. Must be safe to call more than once. */
  abort(reason: string): Promise<void>;
}

export interface AgentRunnerOptions {
  store: DaemonStore;
  config: DaemonConfig;
  broadcast: (event: DaemonWsEvent) => void;
  guard?: BlackboxGuard;
  apiKeyResolver?: () => string;
  executor?: AgentStepExecutor;
  fetchFn?: FetchLike;
  onRunStatusChange?: (run: HandoffRun, item: WorkspaceItem) => Promise<void> | void;
  /** Data directory for per-handoff scratch folders (defaults to config.dataDir). */
  dataDir?: string;
  /** Poll interval for OpenCode (ms). */
  pollMs?: number;
}

export interface StartRunResult {
  run: HandoffRun;
  /** False when the handoff already had an active run, which is returned instead (#13). */
  created: boolean;
  /** True when the target lives on another machine: nothing runs here (#103). */
  remoteTarget?: boolean;
}

/** A run is in a state that does not allow the requested action. */
export class HandoffStateError extends Error {
  public readonly status = 409;
}

/**
 * Compatibility helper: the label of the first destructive or denied finding
 * in one command, as parsed by the command check (not a word list).
 */
export function detectDestructiveCommand(text: string): string | undefined {
  return analyzeCommand(text).findings[0]?.label;
}

function normalizeErrorKey(err: string): string {
  return err.trim().toLowerCase().replace(/\s+/g, ' ');
}

function buildHandoffFromItem(item: WorkspaceItem, store: DaemonStore): AgentHandoffPayload {
  if (item.handoff) return item.handoff;
  const self = store.getSelfIdentity();
  return {
    taskId: `task_${item.id}`,
    sourceActorId: item.senderId,
    sourceHandle: item.senderHandle,
    targetActorId: item.recipient?.actorId,
    targetHandle: item.recipient?.handle ?? `${self.handle}/opencode`,
    targetAgentRuntime: item.targetAgent ?? 'opencode',
    instructions: item.body || item.title,
    contextNotes: [],
    maxSteps: 15,
    stepTimeoutMs: 60_000,
    requireApproval: true,
  };
}

function buildPrompt(handoff: AgentHandoffPayload): string {
  return [
    `Task ID: ${handoff.taskId}`,
    `From: ${handoff.sourceHandle}`,
    `Target: ${handoff.targetHandle}`,
    handoff.branch ? `Branch: ${handoff.branch}` : '',
    `Instructions: ${handoff.instructions}`,
    handoff.contextNotes.length ? `Context:\n${handoff.contextNotes.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

class StepTimeoutError extends Error {}
class RunStoppedError extends Error {}

async function runWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  stopSignal: AbortSignal,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let onStop: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new StepTimeoutError(`Step timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        onStop = () => reject(new RunStoppedError('Run stopped'));
        if (stopSignal.aborted) onStop();
        else stopSignal.addEventListener('abort', onStop, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onStop) stopSignal.removeEventListener('abort', onStop);
  }
}

/** Ollama has no tools: it can only answer in text. Nothing is executed. */
class OllamaTextExecution implements AgentExecution {
  public readonly executor = 'ollama-text';

  constructor(
    private readonly host: string,
    private readonly model: string,
    private readonly fetchFn: FetchLike,
  ) {}

  public async step(input: AgentStepInput): Promise<AgentStepResult> {
    try {
      const res = await this.fetchFn(`${this.host}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: input.signal,
        body: JSON.stringify({
          model: this.model,
          stream: false,
          messages: [
            { role: 'system', content: 'You are a concise assistant. Answer the task in text. You cannot run commands.' },
            { role: 'user', content: buildPrompt(input.handoff) },
          ],
        }),
      });
      if (!res.ok) {
        return {
          done: false,
          fatal: true,
          endReason: 'executor_unavailable',
          error: `Ollama at ${this.host} answered HTTP ${res.status}. Nothing was run.`,
        };
      }
      const data = (await res.json()) as { message?: { content?: string } };
      const text = data.message?.content?.trim();
      if (!text) {
        return { done: false, fatal: true, endReason: 'executor_error', error: 'Ollama returned an empty answer.' };
      }
      return { done: true, output: `[Ollama text answer; nothing was executed] ${text}` };
    } catch (err) {
      if (input.signal.aborted) throw err;
      return {
        done: false,
        fatal: true,
        endReason: 'executor_unavailable',
        error: `Ollama is not reachable at ${this.host}. Nothing was run.`,
      };
    }
  }

  public async abort(): Promise<void> {
    // the fetch is cancelled through the step signal
  }
}

interface LiveRun {
  execution: AgentExecution;
  controller: AbortController;
  workspaceDir: string;
  promise?: Promise<HandoffRun>;
  stopped: boolean;
  aborting?: Promise<void>;
}

const ACTIVE: ReadonlySet<HandoffRunStatus> = new Set(['queued', 'awaiting_approval', 'accepted', 'running']);

export class AgentRunner {
  private readonly store: DaemonStore;
  private readonly config: DaemonConfig;
  private readonly broadcast: (event: DaemonWsEvent) => void;
  private readonly guard: BlackboxGuard;
  private readonly customExecutor?: AgentStepExecutor;
  private readonly fetchFn: FetchLike;
  private readonly discoverOpenCode: boolean;
  private readonly onRunStatusChange?: (run: HandoffRun, item: WorkspaceItem) => Promise<void> | void;
  private readonly dataDir: string;
  private readonly pollMs: number;
  private readonly live = new Map<string, LiveRun>();

  constructor(options: AgentRunnerOptions) {
    this.store = options.store;
    this.config = options.config;
    this.broadcast = options.broadcast;
    this.guard = options.guard ?? new BlackboxGuard();
    this.fetchFn = options.fetchFn ?? fetch;
    this.discoverOpenCode = !options.fetchFn;
    this.onRunStatusChange = options.onRunStatusChange;
    this.customExecutor = options.executor;
    this.dataDir = options.dataDir ?? options.config.dataDir;
    this.pollMs = options.pollMs ?? 500;
    this.recoverInterruptedRuns();
  }

  // ---------------------------------------------------------------------------
  // Restart recovery (#12)
  // ---------------------------------------------------------------------------

  /**
   * Runs found unfinished at start-up belonged to a previous daemon process.
   * A run that has not started (waiting for its start approval) stays
   * approvable. A run of a stateless custom executor paused on a step keeps its
   * persisted paused step. Everything else is closed as `interrupted`, and a
   * leftover OpenCode session is told to abort.
   */
  private recoverInterruptedRuns(): void {
    for (const run of this.store.listActiveHandoffRuns()) {
      const internals = this.store.getHandoffRunInternals(run.runId);
      const notStarted = run.status === 'awaiting_approval' && run.pendingApproval?.kind !== 'tool' && !internals?.executorSessionId;
      const statelessPause =
        run.status === 'awaiting_approval' && run.pendingApproval?.kind === 'tool' && run.executor === 'custom' && this.customExecutor !== undefined;
      if (notStarted || statelessPause || run.executor === 'remote') continue;

      const reason = 'Interrupted by a daemon restart before it finished. Nothing more will run; start it again if needed.';
      const updated = this.store.updateHandoffRun(run.runId, {
        status: 'failed',
        endReason: 'interrupted',
        lastError: reason,
        finishedAt: new Date().toISOString(),
        pendingApproval: null,
        requiresApprovalReason: null,
      })!;
      this.store.setHandoffRunInternals(run.runId, { pausedStep: null });
      const item = this.store.updateItem(run.itemId, { status: 'failed' }) ?? this.store.getItemById(run.itemId);
      this.store.appendAgentLog(run.runId, run.itemId, 'error', reason);
      if (internals?.executorSessionId && run.executor === 'opencode') {
        void abortOpenCodeSession({
          baseUrl: this.store.getRuntimeSettings(this.config).opencodeUrl,
          directory: run.workspaceDir,
          sessionId: internals.executorSessionId,
          fetchFn: this.fetchFn,
        });
      }
      if (item) void this.notifyStatusChange(updated, item);
    }
  }

  // ---------------------------------------------------------------------------
  // Receiver-side trust (#9)
  // ---------------------------------------------------------------------------

  /**
   * The trust level of who really sent this item, decided by the receiver.
   * Items that arrived over SWM are remote: they can never be "self", and a
   * handoff payload that names a different source than the item's sender is
   * treated as external.
   */
  private resolveReceiverTrust(item: WorkspaceItem, handoff: AgentHandoffPayload): {
    trust: TrustLevel;
    remote: boolean;
    autoAccept: boolean;
  } {
    const remote = item.swmSynced === true;
    // A remote item is trusted only through the contact its senderId names, and
    // only when that contact's handle is the item's senderHandle. A handle on
    // its own proves nothing: anyone can claim one (review S1).
    const byId = this.store.getActorById(item.senderId);
    const actor = remote
      ? byId && byId.handle.toLowerCase() === (item.senderHandle ?? '').toLowerCase()
        ? byId
        : undefined
      : (byId ?? this.store.findActorByHandleOrId(item.senderHandle));
    let trust: TrustLevel = this.store.isSelfOrOwnedActor(item.senderId) ? 'self' : (actor?.trustLevel ?? 'external');
    if (actor?.blocked) trust = 'external';
    if (remote) {
      if (trust === 'self') trust = 'external';
      if (handoff.sourceActorId && handoff.sourceActorId !== item.senderId) trust = 'external';
    }
    return { trust, remote, autoAccept: Boolean(actor?.autoAcceptHandoffs) };
  }

  // ---------------------------------------------------------------------------
  // Start / approve / reject / cancel
  // ---------------------------------------------------------------------------

  public startRun(item: WorkspaceItem, options?: { bypassApproval?: boolean }): HandoffRun {
    return this.startRunDetailed(item, options).run;
  }

  /**
   * Starts a run, or returns the handoff's existing active run (#13).
   * `bypassApproval` is for local code only (it skips the start approval, never
   * the executor's per-step approvals).
   */
  public startRunDetailed(item: WorkspaceItem, options?: { bypassApproval?: boolean }): StartRunResult {
    const handoff = buildHandoffFromItem(item, this.store);
    const target = { actorId: handoff.targetActorId, handle: handoff.targetHandle };
    const remoteTarget = this.remoteTargetOf(handoff);
    const existing = this.store.getActiveHandoffRun(item.id, target);
    if (existing) return { run: existing, created: false, ...(remoteTarget ? { remoteTarget: true } : {}) };
    try {
      if (remoteTarget) {
        return { run: this.createRemoteTargetRecord(item, handoff, remoteTarget), created: false, remoteTarget: true };
      }
      return { run: this.createRun(item, options), created: true };
    } catch (err) {
      if (err instanceof ActiveHandoffRunError) return { run: err.activeRun, created: false };
      throw err;
    }
  }

  /**
   * #103: a handoff whose target is a contact on another machine must never be
   * executed here. Returns that contact's handle, or undefined when the target
   * is you, one of your agents, or not a known remote actor.
   */
  private remoteTargetOf(handoff: AgentHandoffPayload): string | undefined {
    const ids = [handoff.targetActorId, handoff.targetHandle].filter((x): x is string => Boolean(x));
    for (const id of ids) {
      if (this.store.isSelfOrOwnedActor(id)) return undefined;
      const actor = this.store.getActorById(id) ?? this.store.findActorByHandleOrId(id);
      if (actor) {
        return this.store.isSelfOrOwnedActor(actor.actorId) ? undefined : actor.handle;
      }
    }
    return undefined;
  }

  /** A record that the handoff went to another machine. It never executes and is not recovered. */
  private createRemoteTargetRecord(item: WorkspaceItem, handoff: AgentHandoffPayload, remote: string): HandoffRun {
    const run = this.store.createHandoffRun({
      itemId: item.id,
      taskId: handoff.taskId,
      targetActorId: handoff.targetActorId,
      targetHandle: handoff.targetHandle,
      status: 'queued',
      maxSteps: handoff.maxSteps,
      executor: 'remote',
    });
    const updated = this.store.updateHandoffRun(run.runId, {
      output: `Sent to ${remote} on another machine. It runs there; this machine does not execute it.`,
    })!;
    this.log(run.runId, item.id, 'info', `Not executed here: ${remote} is on another machine.`);
    this.broadcast({ type: 'handoff_status', run: updated });
    return updated;
  }

  private executorNameFor(handoff: AgentHandoffPayload): string {
    if (this.customExecutor) return 'custom';
    return handoff.targetAgentRuntime === 'ollama' ? 'ollama-text' : 'opencode';
  }

  private buildGuardText(item: WorkspaceItem, handoff: AgentHandoffPayload): string {
    const attachmentTexts = (item.attachments ?? [])
      .map((a) => a.extractedText)
      .filter((t): t is string => Boolean(t && t.trim()));
    return [handoff.instructions, ...handoff.contextNotes, ...attachmentTexts].join('\n');
  }

  private createRun(item: WorkspaceItem, options?: { bypassApproval?: boolean }): HandoffRun {
    const handoff = buildHandoffFromItem(item, this.store);
    const combinedText = this.buildGuardText(item, handoff);
    const guardMode = this.store.getRuntimeSettings(this.config).guardMode;
    const policy = this.store.getHandoffPolicy();
    const { trust, remote, autoAccept } = this.resolveReceiverTrust(item, handoff);
    const workspace = resolveHandoffWorkspace({
      dataDir: this.dataDir,
      itemId: item.id,
      repoPath: handoff.repoPath,
      workspaceRoots: policy.workspaceRoots,
    });
    const executor = this.executorNameFor(handoff);
    const base = {
      itemId: item.id,
      taskId: handoff.taskId,
      targetActorId: handoff.targetActorId,
      targetHandle: handoff.targetHandle,
      maxSteps: handoff.maxSteps,
      workspaceDir: workspace.dir,
      executor,
    };
    const scan = this.guard.scanSync({ text: combinedText, source: 'handoff_input', mode: guardMode, trustLevel: trust });

    if (scan.action === 'block') {
      this.recordAndBroadcastSecurityEvent('handoff_input', item.id, handoff.sourceHandle, scan);
      const summary = scan.findings.map((f) => f.message).slice(0, 2).join('; ');
      const errorMsg = `BLACKBOX_BLOCKED: ${summary || 'Blackbox Guard blocked handoff input'}`;
      const run = this.store.createHandoffRun({
        ...base,
        status: 'failed',
        endReason: 'blocked',
        lastError: errorMsg,
        finishedAt: new Date().toISOString(),
      });
      const failedItem = this.store.updateItem(item.id, { status: 'failed' }) ?? item;
      this.log(run.runId, item.id, 'error', errorMsg);
      this.broadcast({ type: 'item_updated', item: failedItem });
      this.broadcast({ type: 'handoff_status', run });
      this.broadcast({ type: 'bot_mood', mood: 'error', reason: errorMsg });
      this.emitPeekNotification({ mode: 'handoff', title: `Blackbox blocked: ${item.title}`, body: errorMsg, itemId: item.id, actionLabel: 'Inspect' });
      void this.notifyStatusChange(run, failedItem);
      return run;
    }

    // Approval before start is the receiver's decision (#9).
    const reasons: string[] = [];
    if (scan.action === 'quarantine') {
      this.recordAndBroadcastSecurityEvent('handoff_input', item.id, handoff.sourceHandle, scan);
      reasons.push(`Blackbox Guard flagged potential threat: ${scan.findings.map((f) => f.message).slice(0, 2).join('; ')}`);
    } else if (scan.action === 'flag' && scan.findings.length > 0) {
      this.recordAndBroadcastSecurityEvent('handoff_input', item.id, handoff.sourceHandle, scan);
    }
    if (!options?.bypassApproval) {
      const autoStart =
        (trust === 'self' && !remote && policy.autoStartSelf) ||
        (trust === 'trusted' && autoAccept && policy.autoStartTrustedContacts);
      if (!autoStart) {
        reasons.push(
          remote || trust !== 'self'
            ? `Handoff from ${item.senderHandle} (${trust}) needs your approval before it runs`
            : 'Your settings require approval for local handoffs',
        );
      }
      if (handoff.requireApproval) {
        reasons.push('The sender asked for approval (requireApproval=true)');
      }
      for (const hint of inspectInstructionText(combinedText, { workspaceDir: workspace.dir, dataDir: this.realDataDir() }).slice(0, 3)) {
        reasons.push(`Instructions contain a risky command (${COMMAND_RISK_TITLES[hint.category ?? 'data_loss']}, ${hint.label}): \`${hint.segment}\``);
      }
    }
    if (workspace.note) reasons.push(workspace.note);

    const needsApproval = scan.action === 'quarantine' || (!options?.bypassApproval && reasons.length > 0);
    if (needsApproval) {
      const where = `Runs in ${workspace.dir} via ${executor}`;
      const pendingApproval: HandoffPendingApproval = {
        kind: 'start',
        risk: reasons.some((r) => r.startsWith('Instructions contain') || r.startsWith('Blackbox')) ? 'destructive' : 'normal',
        reasons,
        senderTrust: trust,
        workspaceDir: workspace.dir,
        runtime: executor,
      };
      const reason = `${reasons.map((r) => r.replace(/\.+$/, '')).join('; ')}. ${where}.`;
      const run = this.store.createHandoffRun({
        ...base,
        status: 'awaiting_approval',
        requiresApprovalReason: reason,
        pendingApproval,
      });
      this.log(run.runId, item.id, 'warn', reason);
      if (scan.action === 'flag' && scan.findings.length > 0) {
        this.log(run.runId, item.id, 'warn', `Blackbox Guard flagged (${guardMode}): ${scan.findings.map((f) => f.message).join('; ')}`);
      }
      this.broadcast({ type: 'handoff_status', run });
      this.broadcast({ type: 'bot_mood', mood: 'alert', reason });
      this.emitPeekNotification({
        mode: 'handoff',
        title: scan.action === 'quarantine' ? `Guard approval needed: ${item.title}` : `Approval needed: ${item.title}`,
        body: reason,
        itemId: item.id,
        actionLabel: 'Approve',
      });
      void this.notifyStatusChange(run, item);
      return run;
    }

    const run = this.store.createHandoffRun({ ...base, status: 'running' });
    const updatedItem = this.store.updateItem(item.id, { status: 'running' }) ?? item;
    this.broadcast({ type: 'item_updated', item: updatedItem });
    this.broadcast({ type: 'handoff_status', run });
    this.broadcast({ type: 'bot_mood', mood: 'thinking', reason: `Running ${handoff.targetHandle}` });
    this.log(run.runId, item.id, 'info', `Started run for ${handoff.targetHandle} (maxSteps=${handoff.maxSteps}) in ${workspace.dir} via ${executor}`);
    if (scan.action === 'flag' && scan.findings.length > 0) {
      this.log(run.runId, item.id, 'warn', `Blackbox Guard flagged (${guardMode}): ${scan.findings.map((f) => f.message).join('; ')}`);
    }
    const live = this.createLive(run, updatedItem, handoff, workspace.dir, trust, policy.allowEditsWithoutAsking);
    this.launch(run.runId, updatedItem, handoff, live, { startStep: 1 });
    return run;
  }

  private createLive(
    run: HandoffRun,
    item: WorkspaceItem,
    handoff: AgentHandoffPayload,
    workspaceDir: string,
    trust: TrustLevel,
    allowEditsWithoutAsking: boolean,
  ): LiveRun {
    const settings = this.store.getRuntimeSettings(this.config);
    let execution: AgentExecution;
    if (this.customExecutor) {
      const fn = this.customExecutor;
      execution = { executor: 'custom', step: (input) => fn(input), abort: async () => undefined };
    } else if (handoff.targetAgentRuntime === 'ollama') {
      execution = new OllamaTextExecution(settings.ollamaHost, settings.ollamaModel, this.fetchFn);
    } else {
      execution = new OpenCodeExecution({
        baseUrl: settings.opencodeUrl,
        allowProcessScan: this.discoverOpenCode,
        directory: workspaceDir,
        prompt: buildPrompt(handoff),
        title: `dkg-mini handoff ${handoff.taskId}`,
        rules: buildOpenCodePermissionRules({
          allowEdits: allowEditsWithoutAsking && (trust === 'self' || trust === 'trusted'),
        }),
        fetchFn: this.fetchFn,
        pollMs: this.pollMs,
        onSessionCreated: (sessionId) => {
          this.store.setHandoffRunInternals(run.runId, { executorSessionId: sessionId });
          this.log(run.runId, item.id, 'info', `OpenCode session ${sessionId} created in ${workspaceDir}`);
        },
      });
    }
    const live: LiveRun = { execution, controller: new AbortController(), workspaceDir, stopped: false };
    this.live.set(run.runId, live);
    return live;
  }

  private launch(
    runId: string,
    item: WorkspaceItem,
    handoff: AgentHandoffPayload,
    live: LiveRun,
    loopOptions: { startStep: number; approvedStep?: number; skipInputScan?: boolean },
  ): void {
    const promise = this.executeLoop(runId, item, handoff, live, loopOptions).catch(async (err) => {
      if (live.stopped) return undefined as unknown as HandoffRun;
      const message = `Runner error: ${err instanceof Error ? err.message : String(err)}`;
      try {
        return await this.finish(runId, item, live, { status: 'failed', endReason: 'executor_error', error: message, abort: true });
      } catch {
        return undefined as unknown as HandoffRun;
      }
    });
    live.promise = promise;
    void promise.finally(() => {
      if (live.promise === promise) live.promise = undefined;
    });
  }

  public approveRun(runId: string): HandoffRun {
    const run = this.store.getHandoffRun(runId);
    if (!run) {
      throw new Error(`Handoff run ${runId} not found`);
    }
    if (run.executor === 'remote') {
      throw new HandoffStateError(`Handoff run ${runId} is addressed to an agent on another machine and cannot run here`);
    }
    if (run.status !== 'awaiting_approval') {
      throw new HandoffStateError(`Handoff run ${runId} is not awaiting approval (status=${run.status})`);
    }
    const item = this.store.getItemById(run.itemId);
    if (!item) {
      throw new Error(`Workspace item ${run.itemId} not found`);
    }
    const handoff = buildHandoffFromItem(item, this.store);
    if (
      this.remoteTargetOf({
        ...handoff,
        targetHandle: run.targetHandle,
        ...(run.targetActorId ? { targetActorId: run.targetActorId } : {}),
      })
    ) {
      throw new HandoffStateError(`Handoff run ${runId} is addressed to an agent on another machine and cannot run here`);
    }
    const internals = this.store.getHandoffRunInternals(runId);
    let live = this.live.get(runId);

    if (run.pendingApproval?.kind === 'tool' && !live && run.executor !== 'custom') {
      const finished = this.store.updateHandoffRun(runId, {
        status: 'failed',
        endReason: 'interrupted',
        lastError: 'The agent session for this approval no longer exists (daemon restarted). Nothing more will run.',
        finishedAt: new Date().toISOString(),
        pendingApproval: null,
      })!;
      this.broadcast({ type: 'handoff_status', run: finished });
      throw new HandoffStateError(`Handoff run ${runId} can no longer be resumed; its agent session is gone`);
    }

    const pausedStep = internals?.pausedStep;
    const startStep = pausedStep ?? (run.stepsUsed > 0 ? run.stepsUsed + 1 : 1);
    const approvedStep = pausedStep ?? (run.stepsUsed > 0 ? startStep : undefined);
    const skipInputScan = run.pendingApproval?.kind === 'start';

    const updatedRun = this.store.updateHandoffRun(runId, {
      status: 'running',
      requiresApprovalReason: null,
      pendingApproval: null,
    })!;
    this.store.setHandoffRunInternals(runId, { pausedStep: null });
    const updatedItem = this.store.updateItem(item.id, { status: 'running' }) ?? item;

    this.log(runId, item.id, 'info', `Human approval granted; resuming execution at step ${startStep}`);
    this.broadcast({ type: 'item_updated', item: updatedItem });
    this.broadcast({ type: 'handoff_status', run: updatedRun });
    this.broadcast({ type: 'bot_mood', mood: 'thinking', reason: 'Approved handoff running' });

    if (!live) {
      const { trust } = this.resolveReceiverTrust(item, handoff);
      const policy = this.store.getHandoffPolicy();
      const workspaceDir =
        run.workspaceDir ??
        resolveHandoffWorkspace({ dataDir: this.dataDir, itemId: item.id, repoPath: handoff.repoPath, workspaceRoots: policy.workspaceRoots }).dir;
      live = this.createLive(updatedRun, updatedItem, handoff, workspaceDir, trust, policy.allowEditsWithoutAsking);
    }
    this.launch(runId, updatedItem, handoff, live, { startStep, approvedStep, skipInputScan });
    return updatedRun;
  }

  /**
   * Rejects a run waiting for approval, or cancels a running one (#12). The
   * agent is stopped: a pending OpenCode permission is rejected and the session
   * is aborted. Works in every unfinished state.
   */
  public rejectRun(runId: string, reason = 'Rejected by user'): HandoffRun {
    const run = this.store.getHandoffRun(runId);
    if (!run) {
      throw new Error(`Handoff run ${runId} not found`);
    }
    if (!ACTIVE.has(run.status)) {
      throw new HandoffStateError(`Handoff run ${runId} cannot be rejected in status=${run.status}`);
    }
    reason = truncateMiddle(reason, MAX_RUN_ERROR_BYTES);
    const endReason: HandoffEndReason = run.status === 'running' || run.status === 'accepted' ? 'cancelled' : 'rejected';
    const live = this.live.get(runId);
    if (live) {
      live.stopped = true;
      live.controller.abort();
      live.aborting = (async () => {
        await live.execution.rejectPending?.(reason).catch(() => undefined);
        await live.execution.abort(reason).catch(() => undefined);
      })();
      this.live.delete(runId);
      this.pendingAborts.set(runId, live.aborting);
      void live.aborting.finally(() => this.pendingAborts.delete(runId));
    }

    const now = new Date().toISOString();
    const updatedRun = this.store.updateHandoffRun(runId, {
      status: 'rejected',
      endReason,
      lastError: reason,
      finishedAt: now,
      pendingApproval: null,
      requiresApprovalReason: null,
    })!;
    this.store.setHandoffRunInternals(runId, { pausedStep: null });
    const updatedItem = this.store.updateItem(run.itemId, { status: 'failed' });

    this.log(runId, run.itemId, 'warn', endReason === 'cancelled' ? `Handoff cancelled: ${reason}` : `Handoff rejected: ${reason}`);
    if (updatedItem) {
      this.broadcast({ type: 'item_updated', item: updatedItem });
      void this.notifyStatusChange(updatedRun, updatedItem);
    }
    this.broadcast({ type: 'handoff_status', run: updatedRun });
    this.broadcast({ type: 'bot_mood', mood: 'idle', reason });
    this.logBytes.delete(runId);

    return updatedRun;
  }

  public cancelRun(runId: string, reason = 'Cancelled by user'): HandoffRun {
    return this.rejectRun(runId, reason);
  }

  /**
   * Stops every live execution without writing to the database (daemon
   * shutdown). OpenCode sessions are told to abort; the runs stay as they are
   * and are reconciled by restart recovery on the next start (#12).
   */
  public async shutdown(options: { abortExecutors?: boolean } = {}): Promise<void> {
    const lives = [...this.live.values()];
    this.live.clear();
    await Promise.all(
      lives.map(async (live) => {
        live.stopped = true;
        live.controller.abort();
        if (options.abortExecutors !== false) {
          await live.execution.abort('daemon shutting down').catch(() => undefined);
        }
      }),
    );
  }

  public getPolicy(): HandoffPolicy {
    return this.store.getHandoffPolicy();
  }

  /** Validates and saves the receiver policy. Workspace roots are checked and stored as real paths. */
  public updatePolicy(raw: unknown): HandoffPolicy {
    const current = this.store.getHandoffPolicy();
    const merged = HandoffPolicySchema.parse({ ...current, ...(raw && typeof raw === 'object' ? raw : {}) });
    merged.workspaceRoots = [...new Set(merged.workspaceRoots.map((r) => validateWorkspaceRoot(r)))];
    return this.store.setHandoffPolicy(merged);
  }

  private readonly pendingAborts = new Map<string, Promise<void>>();

  /** Resolves when the run's current execution (or its cancellation) has settled. */
  public async waitForRun(runId: string): Promise<HandoffRun | undefined> {
    const live = this.live.get(runId);
    if (live?.promise) {
      await live.promise;
    }
    const aborting = this.pendingAborts.get(runId);
    if (aborting) await aborting;
    return this.store.getHandoffRun(runId);
  }

  // ---------------------------------------------------------------------------
  // Execution loop: step limit, timeout, command check, circuit breaker (#10, #11)
  // ---------------------------------------------------------------------------

  private async executeLoop(
    runId: string,
    item: WorkspaceItem,
    handoff: AgentHandoffPayload,
    live: LiveRun,
    loopOptions: { startStep: number; approvedStep?: number; skipInputScan?: boolean },
  ): Promise<HandoffRun> {
    const maxSteps = Math.max(1, Math.min(handoff.maxSteps ?? 15, 50));
    const stepTimeoutMs = Math.max(1000, Math.min(handoff.stepTimeoutMs ?? 60_000, 300_000));
    const previousErrors: string[] = [];
    let lastErrorNorm = '';
    let consecutiveSameErrors = 0;
    let run = this.store.getHandoffRun(runId)!;

    // Async Umanitek Blackbox deep scan runs before the first step only when an
    // external Umanitek runtime is actually installed (local heuristics already ran
    // synchronously in createRun; skipping this await preserves immediate step start).
    if (loopOptions.startStep === 1 && !loopOptions.skipInputScan && this.guard.getCliInfo().runtimeInstalled) {
      const guardMode = this.store.getRuntimeSettings(this.config).guardMode;
      const trust = this.resolveReceiverTrust(item, handoff).trust;
      const guardResult = await this.guard.scan({
        text: this.buildGuardText(item, handoff),
        source: 'handoff_input',
        mode: guardMode,
        trustLevel: trust,
      });

      if (live.stopped || live.controller.signal.aborted) return run;

      if (
        guardResult.action === 'block' ||
        guardResult.action === 'quarantine' ||
        guardResult.findings.some((f) => f.engine === 'umanitek_blackbox')
      ) {
        this.recordAndBroadcastSecurityEvent('handoff_input', item.id, handoff.sourceHandle, guardResult);
      }

      if (guardResult.action === 'block') {
        const summary = guardResult.findings.map((f) => f.message).slice(0, 2).join('; ');
        const errorMsg = `BLACKBOX_BLOCKED: Umanitek Blackbox blocked handoff input${summary ? ` — ${summary}` : ''}`;
        return this.finish(runId, item, live, {
          status: 'failed',
          endReason: 'blocked',
          error: errorMsg,
          stepsUsed: 0,
          abort: true,
          peekTitle: `Blackbox blocked: ${item.title}`,
        });
      }

      if (guardResult.action === 'quarantine') {
        const summary =
          guardResult.findings.map((f) => f.message).slice(0, 2).join('; ') || 'Umanitek Blackbox quarantine';
        const reasons = [`Blackbox Guard flagged potential threat: ${summary}`];
        const reason = `${reasons.map((r) => r.replace(/\.+$/, '')).join('; ')}. Runs in ${live.workspaceDir} via ${live.execution.executor}.`;
        this.store.setHandoffRunInternals(runId, { pausedStep: null });
        run = this.store.updateHandoffRun(runId, {
          status: 'awaiting_approval',
          stepsUsed: 0,
          requiresApprovalReason: reason,
          pendingApproval: {
            kind: 'start',
            risk: 'destructive',
            reasons,
            senderTrust: trust,
            workspaceDir: live.workspaceDir,
            runtime: live.execution.executor,
          },
        })!;
        this.log(runId, item.id, 'warn', reason);
        this.broadcast({ type: 'handoff_status', run });
        this.broadcast({ type: 'bot_mood', mood: 'alert', reason });
        this.emitPeekNotification({
          mode: 'handoff',
          title: `Guard approval needed: ${item.title}`,
          body: reason,
          itemId: item.id,
          actionLabel: 'Approve',
        });
        await this.notifyStatusChange(run, item);
        return run;
      }

      if (guardResult.action === 'flag' && guardResult.findings.length > 0) {
        this.log(
          runId,
          item.id,
          'warn',
          `Blackbox Guard flagged handoff input (${guardMode}): ${guardResult.findings.map((f) => f.message).join('; ')}`,
        );
      }
    }

    for (let step = loopOptions.startStep; step <= maxSteps; step++) {
      if (live.stopped) return run;
      const stepController = new AbortController();
      const onRunAbort = () => stepController.abort();
      live.controller.signal.addEventListener('abort', onRunAbort, { once: true });

      let stepResult: AgentStepResult;
      try {
        stepResult = await runWithTimeout(
          live.execution.step({
            run,
            item,
            handoff,
            step,
            previousErrors,
            workspaceDir: live.workspaceDir,
            signal: stepController.signal,
            ...(step === loopOptions.approvedStep ? { approval: 'granted' as const } : {}),
          }),
          stepTimeoutMs,
          () => stepController.abort(),
          live.controller.signal,
        );
      } catch (err) {
        if (live.stopped || err instanceof RunStoppedError) return run;
        if (err instanceof StepTimeoutError) {
          return this.finish(runId, item, live, {
            status: 'failed',
            endReason: 'timed_out',
            error: `Step ${step} timed out after ${stepTimeoutMs} ms; the agent was stopped.`,
            stepsUsed: step,
            abort: true,
          });
        }
        stepResult = { done: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        live.controller.signal.removeEventListener('abort', onRunAbort);
      }
      if (live.stopped) return run;
      // Size limits (review S3): everything below stores or broadcasts the capped text.
      if (stepResult.output) stepResult = { ...stepResult, output: truncateMiddle(stepResult.output, MAX_RUN_OUTPUT_BYTES) };
      if (stepResult.error) stepResult = { ...stepResult, error: truncateMiddle(stepResult.error, MAX_RUN_ERROR_BYTES) };

      if (stepResult.fatal) {
        return this.finish(runId, item, live, {
          status: 'failed',
          endReason: stepResult.endReason ?? 'executor_error',
          error: stepResult.error ?? 'The executor failed',
          stepsUsed: Math.max(0, step - 1),
          abort: true,
        });
      }

      const approvalReasons: string[] = [];
      let analysis: CommandAnalysis | undefined;
      if (stepResult.proposedCommand) {
        analysis = analyzeCommand(stepResult.proposedCommand, { workspaceDir: live.workspaceDir, dataDir: this.realDataDir() });
        const guardMode = this.store.getRuntimeSettings(this.config).guardMode;
        const trustLevel = this.resolveReceiverTrust(item, handoff).trust;
        const stepScan = await this.guard.scan({
          text: stepResult.proposedCommand,
          source: 'handoff_step',
          mode: guardMode,
          trustLevel,
          toolName: 'run_command',
          toolArgs: { command: stepResult.proposedCommand },
        });
        if (stepScan.findings.length > 0) {
          this.recordAndBroadcastSecurityEvent('handoff_step', item.id, handoff.targetHandle, stepScan);
        }

        if (analysis.verdict === 'deny' || stepScan.action === 'block') {
          const denied = analysis.findings.find((f) => f.severity === 'deny');
          const errorMsg = denied
            ? `COMMAND_DENIED: ${denied.reason} (${denied.label}: \`${denied.segment}\`). This cannot be approved.`
            : `BLACKBOX_BLOCKED: ${stepScan.findings.map((f) => f.message).slice(0, 2).join('; ') || 'Blackbox Guard blocked step command'}`;
          await live.execution.rejectPending?.(errorMsg).catch(() => undefined);
          if (live.stopped) return run;
          return this.finish(runId, item, live, {
            status: 'failed',
            endReason: 'denied',
            error: errorMsg,
            stepsUsed: step,
            abort: true,
            peekTitle: `Command refused: ${item.title}`,
          });
        }
        if (step !== loopOptions.approvedStep) {
          for (const f of analysis.findings.filter((x) => x.severity === 'destructive').slice(0, 3)) {
            approvalReasons.push(`${COMMAND_RISK_TITLES[f.category ?? 'data_loss']} (${f.label}): ${f.reason}: \`${f.segment}\``);
          }
          if (stepScan.action === 'quarantine') {
            approvalReasons.push(`Blackbox Guard flagged potential threat: ${stepScan.findings.map((f) => f.message).slice(0, 2).join('; ')}`);
          }
        }
        if (stepScan.action === 'flag' && stepScan.findings.length > 0) {
          this.log(runId, item.id, 'warn', `Blackbox Guard flagged step (${guardMode}): ${stepScan.findings.map((f) => f.message).join('; ')}`);
        }
      }

      if (stepResult.approvalRequest || approvalReasons.length > 0) {
        const req = stepResult.approvalRequest;
        if (req) {
          const what = stepResult.proposedCommand
            ? `\`${stepResult.proposedCommand}\``
            : req.target
              ? req.target
              : 'this step';
          approvalReasons.unshift(`The agent wants to use ${req.tool} on ${what}`);
        }
        const reason = approvalReasons.join('; ');
        this.store.setHandoffRunInternals(runId, { pausedStep: step });
        run = this.store.updateHandoffRun(runId, {
          status: 'awaiting_approval',
          stepsUsed: step - 1,
          requiresApprovalReason: reason,
          pendingApproval: {
            kind: 'tool',
            tool: req?.tool ?? 'command',
            command: stepResult.proposedCommand,
            target: req?.target,
            risk: analysis && analysis.verdict !== 'ask' ? 'destructive' : 'normal',
            reasons: approvalReasons,
            workspaceDir: live.workspaceDir,
            runtime: live.execution.executor,
          },
        })!;
        this.log(runId, item.id, 'warn', reason);
        this.broadcast({ type: 'handoff_status', run });
        this.broadcast({ type: 'bot_mood', mood: 'alert', reason });
        this.emitPeekNotification({ mode: 'handoff', title: `Approval needed: ${item.title}`, body: reason, itemId: item.id, actionLabel: 'Approve' });
        await this.notifyStatusChange(run, item);
        return run;
      }

      if (stepResult.error) {
        const norm = normalizeErrorKey(stepResult.error);
        if (norm === lastErrorNorm) {
          consecutiveSameErrors += 1;
        } else {
          lastErrorNorm = norm;
          consecutiveSameErrors = 1;
        }
        previousErrors.push(stepResult.error);
        this.log(runId, item.id, 'error', `Step ${step}/${maxSteps} error (${consecutiveSameErrors}/3): ${stepResult.error}`);
        run = this.store.updateHandoffRun(runId, { stepsUsed: step, lastError: stepResult.error })!;
        this.broadcast({ type: 'handoff_status', run });

        if (consecutiveSameErrors >= 3) {
          return this.finish(runId, item, live, {
            status: 'circuit_broken',
            endReason: 'circuit_broken',
            error: `Circuit breaker tripped after 3 consecutive identical errors: ${stepResult.error}`,
            stepsUsed: step,
            abort: true,
            peekTitle: `Handoff failed: ${item.title}`,
          });
        }
        continue;
      }

      lastErrorNorm = '';
      consecutiveSameErrors = 0;
      if (stepResult.output) {
        this.log(runId, item.id, 'info', `Step ${step}/${maxSteps}: ${previewForLog(stepResult.output)}`);
      }
      run = this.store.updateHandoffRun(runId, { stepsUsed: step, output: stepResult.output ?? run.output })!;
      this.broadcast({ type: 'handoff_status', run });

      if (stepResult.done) {
        return this.finish(runId, item, live, {
          status: 'completed',
          endReason: 'completed',
          output: stepResult.output ?? 'Completed',
          stepsUsed: step,
          abort: false,
        });
      }
    }

    return this.finish(runId, item, live, {
      status: 'failed',
      endReason: 'max_steps',
      error: `Exceeded maxSteps (${maxSteps}) without completion; the agent was stopped.`,
      stepsUsed: maxSteps,
      abort: true,
    });
  }

  private async finish(
    runId: string,
    item: WorkspaceItem,
    live: LiveRun,
    outcome: {
      status: HandoffRunStatus;
      endReason: HandoffEndReason;
      error?: string;
      output?: string;
      stepsUsed?: number;
      abort: boolean;
      peekTitle?: string;
    },
  ): Promise<HandoffRun> {
    if (outcome.abort) {
      await live.execution.abort(outcome.error ?? outcome.endReason).catch(() => undefined);
    }
    if (live.stopped) return this.store.getHandoffRun(runId) ?? (undefined as unknown as HandoffRun);
    live.stopped = true;
    this.live.delete(runId);

    if (outcome.output) outcome = { ...outcome, output: truncateMiddle(outcome.output, MAX_RUN_OUTPUT_BYTES) };
    if (outcome.error) outcome = { ...outcome, error: truncateMiddle(outcome.error, MAX_RUN_ERROR_BYTES) };
    const run = this.store.updateHandoffRun(runId, {
      status: outcome.status,
      endReason: outcome.endReason,
      ...(outcome.stepsUsed !== undefined ? { stepsUsed: outcome.stepsUsed } : {}),
      ...(outcome.error ? { lastError: outcome.error } : {}),
      ...(outcome.output ? { output: outcome.output } : {}),
      finishedAt: new Date().toISOString(),
      pendingApproval: null,
      requiresApprovalReason: null,
    })!;
    this.store.setHandoffRunInternals(runId, { pausedStep: null });
    const success = outcome.status === 'completed';
    const finalItem = this.store.updateItem(item.id, { status: success ? 'done' : 'failed' }) ?? item;
    if (success) {
      this.log(runId, item.id, 'info', `Completed in ${run.stepsUsed} step(s).`);
    } else {
      this.log(runId, item.id, 'error', outcome.error ?? outcome.endReason);
    }
    this.broadcast({ type: 'item_updated', item: finalItem });
    this.broadcast({ type: 'handoff_status', run });
    this.broadcast({
      type: 'bot_mood',
      mood: success ? 'happy' : 'error',
      reason: success ? `Handoff ${run.targetHandle} completed` : (outcome.error ?? outcome.endReason),
    });
    this.emitPeekNotification({
      mode: 'handoff',
      title: outcome.peekTitle ?? (success ? `Handoff done: ${item.title}` : `Handoff failed: ${item.title}`),
      body: previewForLog(success ? (outcome.output ?? `Completed by ${run.targetHandle}`) : (outcome.error ?? outcome.endReason)),
      itemId: item.id,
      actionLabel: success ? 'View' : 'Inspect',
    });
    await this.notifyStatusChange(run, finalItem);
    this.logBytes.delete(runId);
    return run;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Log bytes stored per run in this process (review S3). */
  private readonly logBytes = new Map<string, number>();

  /** The data folder as a real path, so the command check compares like with like (#219 hard deny). */
  private realDataDir(): string {
    try {
      return fs.realpathSync(this.dataDir);
    } catch {
      return path.resolve(this.dataDir);
    }
  }

  private log(runId: string, itemId: string, level: 'info' | 'warn' | 'error', rawLine: string): void {
    let line = truncateMiddle(rawLine, MAX_LOG_LINE_BYTES);
    const used = this.logBytes.get(runId) ?? 0;
    if (used >= MAX_RUN_LOG_BYTES) return;
    const size = Buffer.byteLength(line);
    if (used + size > MAX_RUN_LOG_BYTES) {
      line = `[log limit of ${MAX_RUN_LOG_BYTES} bytes reached for this run: later lines are not stored]`;
      this.logBytes.set(runId, MAX_RUN_LOG_BYTES);
    } else {
      this.logBytes.set(runId, used + size);
    }
    const entry = this.store.appendAgentLog(runId, itemId, level, line);
    this.broadcast({ type: 'handoff_log', runId, itemId, level, line, timestamp: entry.timestamp });
  }

  private emitPeekNotification(input: {
    mode: 'note' | 'sticky' | 'reminder' | 'plan' | 'message' | 'handoff';
    title: string;
    body: string;
    itemId?: string;
    actionLabel?: string;
  }): void {
    this.broadcast({
      type: 'peek_notification',
      id: `peek_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      mode: input.mode,
      title: input.title,
      body: input.body,
      itemId: input.itemId,
      actionLabel: input.actionLabel,
      timestamp: new Date().toISOString(),
    });
  }

  private recordAndBroadcastSecurityEvent(
    source: GuardSource,
    sourceId: string,
    actorHandle: string,
    scan: GuardScanResult,
  ): void {
    if (scan.findings.length === 0) return;
    const event = this.store.appendSecurityEvent({
      source,
      sourceId,
      actorHandle,
      action: scan.action,
      severity: maxFindingSeverity(scan.findings),
      riskScore: scan.riskScore,
      summary: scan.findings.map((f) => f.message).slice(0, 3).join('; '),
      findings: scan.findings,
      engineUsed: scan.engineUsed,
    });
    this.broadcast({ type: 'security_event', event });
  }

  private async notifyStatusChange(run: HandoffRun, item: WorkspaceItem): Promise<void> {
    if (!this.onRunStatusChange) return;
    try {
      await this.onRunStatusChange(run, item);
    } catch {
      // Status propagation errors are logged/queued inside DKG bridge
    }
  }
}
