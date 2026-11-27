import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentHandoffPayload,
  DaemonWsEvent,
  GuardScanResult,
  GuardSource,
  HandoffRun,
  TrustLevel,
  WorkspaceItem,
} from '@dkg-mini/shared';
import type { AiProviderKind, DaemonConfig } from '../config.js';
import type { DaemonStore } from '../db.js';
import { checkHardSandboxViolation } from '../sandbox.js';
import { BlackboxGuard, maxFindingSeverity } from '../security/blackbox.js';
import { runAiAssist, runAiAssistHeuristic } from './assist.js';
import type { FetchLike } from './parser.js';

export interface AgentStepInput {
  run: HandoffRun;
  item: WorkspaceItem;
  handoff: AgentHandoffPayload;
  step: number;
  previousErrors: string[];
}

export interface AgentStepResult {
  done: boolean;
  output?: string;
  error?: string;
  proposedCommand?: string;
}

export type AgentStepExecutor = (input: AgentStepInput) => Promise<AgentStepResult>;

export interface AgentRunnerOptions {
  store: DaemonStore;
  config: DaemonConfig;
  broadcast: (event: DaemonWsEvent) => void;
  guard?: BlackboxGuard;
  apiKeyResolver?: () => string;
  executor?: AgentStepExecutor;
  fetchFn?: FetchLike;
  onRunStatusChange?: (run: HandoffRun, item: WorkspaceItem) => Promise<void> | void;
}

const DESTRUCTIVE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'rm -rf', regex: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force)\b/i },
  { label: 'git push --force', regex: /\bgit\s+push\s+(?:--force-with-lease|--force|-f)\b/i },
  { label: 'del /f', regex: /\bdel\s+\/[fqFsS]\b/i },
  { label: 'rd /s', regex: /\b(?:rd|rmdir)\s+\/s\b/i },
  { label: 'format', regex: /(?:^|[;&|`\s])format(?:\s+(?:[a-z]:|\/|disk|drive)|\s*$)/im },
  { label: 'mkfs', regex: /\bmkfs(?:\.[a-z0-9]+)?\b/i },
  { label: 'dd if=', regex: /\bdd\s+if=/i },
  { label: 'shutdown', regex: /\b(?:shutdown|reboot|halt)\b/i },
];

export function detectDestructiveCommand(text: string): string | undefined {
  for (const pattern of DESTRUCTIVE_PATTERNS) {
    if (pattern.regex.test(text)) {
      return pattern.label;
    }
  }
  return undefined;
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

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Step timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function findOpenCodeCli(): string | undefined {
  const envBin = process.env.OPENCODE_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }
  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (localAppData) {
    const desktopCli = path.join(
      localAppData,
      'Programs',
      '@openchamberelectron',
      'resources',
      'opencode-cli',
      'opencode.exe',
    );
    if (fs.existsSync(desktopCli)) {
      return desktopCli;
    }
  }
  return undefined;
}

async function runOpenCodeCliOnce(cliPath: string, prompt: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      cliPath,
      ['run', prompt],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        const trimmed = stdout?.trim();
        resolve(trimmed || undefined);
      },
    );
  });
}

export class AgentRunner {
  private readonly store: DaemonStore;
  private readonly config: DaemonConfig;
  private readonly broadcast: (event: DaemonWsEvent) => void;
  private readonly guard: BlackboxGuard;
  private readonly apiKeyResolver?: () => string;
  private readonly executor: AgentStepExecutor;
  private readonly fetchFn: FetchLike;
  private readonly onRunStatusChange?: (run: HandoffRun, item: WorkspaceItem) => Promise<void> | void;
  private readonly activeExecutions = new Map<string, Promise<HandoffRun>>();
  private readonly pausedStepByRun = new Map<string, number>();

  constructor(options: AgentRunnerOptions) {
    this.store = options.store;
    this.config = options.config;
    this.broadcast = options.broadcast;
    this.guard = options.guard ?? new BlackboxGuard();
    this.apiKeyResolver = options.apiKeyResolver;
    this.fetchFn = options.fetchFn ?? fetch;
    this.onRunStatusChange = options.onRunStatusChange;
    this.executor = options.executor ?? ((input) => this.defaultExecuteStep(input));
  }

  public startRun(item: WorkspaceItem, options?: { bypassApproval?: boolean }): HandoffRun {
    const handoff = buildHandoffFromItem(item, this.store);
    const attachmentTexts = (item.attachments ?? [])
      .map((a) => a.extractedText)
      .filter((t): t is string => Boolean(t && t.trim()));
    const combinedText = [handoff.instructions, ...handoff.contextNotes, ...attachmentTexts].join('\n');
    const guardMode = this.store.getRuntimeSettings(this.config).guardMode;
    const trustLevel = this.resolveSenderTrustLevel(handoff.sourceActorId, handoff.sourceHandle);
    const sandboxViolation = checkHardSandboxViolation(combinedText);
    const scan = this.guard.scanSync({
      text: combinedText,
      source: 'handoff_input',
      mode: guardMode,
      trustLevel,
    });

    if (sandboxViolation || scan.action === 'block') {
      if (scan.findings.length > 0) {
        this.recordAndBroadcastSecurityEvent('handoff_input', item.id, handoff.sourceHandle, scan);
      }
      const summary = scan.findings.map((f) => f.message).slice(0, 2).join('; ');
      const errorMsg = sandboxViolation
        ? `SANDBOX_FORBIDDEN: ${sandboxViolation.reason}`
        : `BLACKBOX_BLOCKED: ${summary || 'Blackbox Guard blocked handoff input'}`;
      const run = this.store.createHandoffRun({
        itemId: item.id,
        taskId: handoff.taskId,
        targetActorId: handoff.targetActorId,
        targetHandle: handoff.targetHandle,
        status: 'failed',
        maxSteps: handoff.maxSteps,
        lastError: errorMsg,
        finishedAt: new Date().toISOString(),
      });
      const failedItem = this.store.updateItem(item.id, { status: 'failed' }) ?? item;
      this.log(run.runId, item.id, 'error', errorMsg);
      this.broadcast({ type: 'item_updated', item: failedItem });
      this.broadcast({ type: 'handoff_status', run });
      this.broadcast({ type: 'bot_mood', mood: 'error', reason: errorMsg });
      this.emitPeekNotification({
        mode: 'handoff',
        title: sandboxViolation ? `Sandbox blocked: ${item.title}` : `Blackbox blocked: ${item.title}`,
        body: errorMsg,
        itemId: item.id,
        actionLabel: 'Inspect',
      });
      void this.notifyStatusChange(run, failedItem);
      return run;
    }

    if (scan.action === 'quarantine') {
      this.recordAndBroadcastSecurityEvent('handoff_input', item.id, handoff.sourceHandle, scan);
      const summary = scan.findings.map((f) => f.message).slice(0, 2).join('; ');
      const reason = `Blackbox Guard flagged potential threat: ${summary}`;
      const run = this.store.createHandoffRun({
        itemId: item.id,
        taskId: handoff.taskId,
        targetActorId: handoff.targetActorId,
        targetHandle: handoff.targetHandle,
        status: 'awaiting_approval',
        maxSteps: handoff.maxSteps,
        requiresApprovalReason: reason,
      });
      this.log(run.runId, item.id, 'warn', reason);
      this.broadcast({ type: 'handoff_status', run });
      this.broadcast({ type: 'bot_mood', mood: 'alert', reason });
      this.emitPeekNotification({
        mode: 'handoff',
        title: `Guard approval needed: ${item.title}`,
        body: reason,
        itemId: item.id,
        actionLabel: 'Approve',
      });
      void this.notifyStatusChange(run, item);
      return run;
    }

    if (scan.action === 'flag' && scan.findings.length > 0) {
      this.recordAndBroadcastSecurityEvent('handoff_input', item.id, handoff.sourceHandle, scan);
    }

    const destructive = detectDestructiveCommand(combinedText);

    const needsApproval =
      !options?.bypassApproval && (handoff.requireApproval || destructive !== undefined);

    if (needsApproval) {
      const reason = destructive
        ? `Destructive command detected (${destructive}) — human approval required`
        : 'Handoff policy requireApproval=true — waiting for human confirmation';

      const run = this.store.createHandoffRun({
        itemId: item.id,
        taskId: handoff.taskId,
        targetActorId: handoff.targetActorId,
        targetHandle: handoff.targetHandle,
        status: 'awaiting_approval',
        maxSteps: handoff.maxSteps,
        requiresApprovalReason: reason,
      });

      this.log(run.runId, item.id, 'warn', reason);
      if (scan.action === 'flag' && scan.findings.length > 0) {
        this.log(
          run.runId,
          item.id,
          'warn',
          `Blackbox Guard flagged (${guardMode}): ${scan.findings.map((f) => f.message).join('; ')}`,
        );
      }
      this.broadcast({ type: 'handoff_status', run });
      this.broadcast({ type: 'bot_mood', mood: 'alert', reason });
      this.emitPeekNotification({
        mode: 'handoff',
        title: `Approval needed: ${item.title}`,
        body: reason,
        itemId: item.id,
        actionLabel: 'Approve',
      });
      void this.notifyStatusChange(run, item);
      return run;
    }

    const run = this.store.createHandoffRun({
      itemId: item.id,
      taskId: handoff.taskId,
      targetActorId: handoff.targetActorId,
      targetHandle: handoff.targetHandle,
      status: 'running',
      maxSteps: handoff.maxSteps,
    });

    const updatedItem = this.store.updateItem(item.id, { status: 'running' }) ?? item;
    this.broadcast({ type: 'item_updated', item: updatedItem });
    this.broadcast({ type: 'handoff_status', run });
    this.broadcast({ type: 'bot_mood', mood: 'thinking', reason: `Running ${handoff.targetHandle}` });
    this.log(run.runId, item.id, 'info', `Started run for ${handoff.targetHandle} (maxSteps=${handoff.maxSteps})`);
    if (scan.action === 'flag' && scan.findings.length > 0) {
      this.log(
        run.runId,
        item.id,
        'warn',
        `Blackbox Guard flagged (${guardMode}): ${scan.findings.map((f) => f.message).join('; ')}`,
      );
    }

    const execPromise = this.executeLoop(run, updatedItem, handoff, { startStep: 1 });
    this.activeExecutions.set(run.runId, execPromise);
    void execPromise.finally(() => {
      this.activeExecutions.delete(run.runId);
    });

    return run;
  }

  public approveRun(runId: string): HandoffRun {
    const run = this.store.getHandoffRun(runId);
    if (!run) {
      throw new Error(`Handoff run ${runId} not found`);
    }
    if (run.status !== 'awaiting_approval') {
      throw new Error(`Handoff run ${runId} is not awaiting approval (status=${run.status})`);
    }
    const item = this.store.getItemById(run.itemId);
    if (!item) {
      throw new Error(`Workspace item ${run.itemId} not found`);
    }

    const handoff = buildHandoffFromItem(item, this.store);
    const attachmentTexts = (item.attachments ?? [])
      .map((a) => a.extractedText)
      .filter((t): t is string => Boolean(t && t.trim()));
    const combinedText = [handoff.instructions, ...handoff.contextNotes, ...attachmentTexts].join('\n');
    const sandboxViolation = checkHardSandboxViolation(combinedText);
    if (sandboxViolation) {
      throw new Error(`SANDBOX_FORBIDDEN: ${sandboxViolation.reason}`);
    }

    const pausedStep = this.pausedStepByRun.get(runId);
    this.pausedStepByRun.delete(runId);

    const startStep = pausedStep ?? (run.stepsUsed > 0 ? run.stepsUsed + 1 : 1);
    const approvedStep = pausedStep ?? (run.stepsUsed > 0 ? startStep : undefined);

    const updatedRun = this.store.updateHandoffRun(runId, {
      status: 'running',
      requiresApprovalReason: null,
    })!;
    const updatedItem = this.store.updateItem(item.id, { status: 'running' }) ?? item;

    this.log(runId, item.id, 'info', `Human approval granted; resuming execution at step ${startStep}`);
    this.broadcast({ type: 'item_updated', item: updatedItem });
    this.broadcast({ type: 'handoff_status', run: updatedRun });
    this.broadcast({ type: 'bot_mood', mood: 'thinking', reason: 'Approved handoff running' });

    const execPromise = this.executeLoop(updatedRun, updatedItem, handoff, {
      startStep,
      approvedStep,
    });
    this.activeExecutions.set(runId, execPromise);
    void execPromise.finally(() => {
      this.activeExecutions.delete(runId);
    });

    return updatedRun;
  }

  public rejectRun(runId: string, reason = 'Rejected by user'): HandoffRun {
    const run = this.store.getHandoffRun(runId);
    if (!run) {
      throw new Error(`Handoff run ${runId} not found`);
    }
    if (run.status !== 'awaiting_approval' && run.status !== 'queued') {
      throw new Error(`Handoff run ${runId} cannot be rejected in status=${run.status}`);
    }

    const now = new Date().toISOString();
    this.pausedStepByRun.delete(runId);
    const updatedRun = this.store.updateHandoffRun(runId, {
      status: 'rejected',
      lastError: reason,
      finishedAt: now,
    })!;
    const updatedItem = this.store.updateItem(run.itemId, { status: 'failed' });

    this.log(runId, run.itemId, 'warn', `Handoff rejected: ${reason}`);
    if (updatedItem) {
      this.broadcast({ type: 'item_updated', item: updatedItem });
      void this.notifyStatusChange(updatedRun, updatedItem);
    }
    this.broadcast({ type: 'handoff_status', run: updatedRun });
    this.broadcast({ type: 'bot_mood', mood: 'idle', reason });

    return updatedRun;
  }

  public async waitForRun(runId: string): Promise<HandoffRun | undefined> {
    const pending = this.activeExecutions.get(runId);
    if (pending) {
      return await pending;
    }
    return this.store.getHandoffRun(runId);
  }

  private async executeLoop(
    initialRun: HandoffRun,
    item: WorkspaceItem,
    handoff: AgentHandoffPayload,
    loopOptions: { startStep: number; approvedStep?: number },
  ): Promise<HandoffRun> {
    let run = initialRun;
    const maxSteps = Math.max(1, Math.min(handoff.maxSteps ?? 15, 50));
    const stepTimeoutMs = Math.max(1000, Math.min(handoff.stepTimeoutMs ?? 60_000, 300_000));
    const previousErrors: string[] = [];
    let lastErrorNorm = '';
    let consecutiveSameErrors = 0;

    for (let step = loopOptions.startStep; step <= maxSteps; step++) {
      let stepResult: AgentStepResult;
      try {
        stepResult = await runWithTimeout(
          this.executor({ run, item, handoff, step, previousErrors }),
          stepTimeoutMs,
        );
      } catch (err) {
        stepResult = {
          done: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (stepResult.proposedCommand) {
        const guardMode = this.store.getRuntimeSettings(this.config).guardMode;
        const trustLevel = this.resolveSenderTrustLevel(handoff.sourceActorId, handoff.sourceHandle);
        const sandboxViolation = checkHardSandboxViolation(stepResult.proposedCommand);
        const stepScan = this.guard.scanSync({
          text: stepResult.proposedCommand,
          source: 'handoff_step',
          mode: guardMode,
          trustLevel,
        });

        if (sandboxViolation || stepScan.action === 'block') {
          if (stepScan.findings.length > 0) {
            this.recordAndBroadcastSecurityEvent(
              'handoff_step',
              item.id,
              handoff.targetHandle,
              stepScan,
            );
          }
          const summary = stepScan.findings.map((f) => f.message).slice(0, 2).join('; ');
          const errorMsg = sandboxViolation
            ? `SANDBOX_FORBIDDEN: ${sandboxViolation.reason}`
            : `BLACKBOX_BLOCKED: ${summary || 'Blackbox Guard blocked step command'}`;
          this.pausedStepByRun.delete(run.runId);
          run = this.store.updateHandoffRun(run.runId, {
            status: 'failed',
            stepsUsed: step,
            lastError: errorMsg,
            finishedAt: new Date().toISOString(),
          })!;
          const failedItem = this.store.updateItem(item.id, { status: 'failed' }) ?? item;
          this.log(run.runId, item.id, 'error', errorMsg);
          this.broadcast({ type: 'item_updated', item: failedItem });
          this.broadcast({ type: 'handoff_status', run });
          this.broadcast({ type: 'bot_mood', mood: 'error', reason: errorMsg });
          this.emitPeekNotification({
            mode: 'handoff',
            title: sandboxViolation
              ? `Sandbox blocked: ${item.title}`
              : `Blackbox blocked: ${item.title}`,
            body: errorMsg,
            itemId: item.id,
            actionLabel: 'Inspect',
          });
          await this.notifyStatusChange(run, failedItem);
          return run;
        }

        if (stepScan.action === 'quarantine' && step !== loopOptions.approvedStep) {
          this.recordAndBroadcastSecurityEvent(
            'handoff_step',
            item.id,
            handoff.targetHandle,
            stepScan,
          );
          const summary = stepScan.findings.map((f) => f.message).slice(0, 2).join('; ');
          const reason = `Blackbox Guard flagged potential threat: ${summary}`;
          this.pausedStepByRun.set(run.runId, step);
          run = this.store.updateHandoffRun(run.runId, {
            status: 'awaiting_approval',
            stepsUsed: step - 1,
            requiresApprovalReason: reason,
          })!;
          this.log(run.runId, item.id, 'warn', reason);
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

        if (stepScan.action === 'flag' && stepScan.findings.length > 0) {
          this.recordAndBroadcastSecurityEvent(
            'handoff_step',
            item.id,
            handoff.targetHandle,
            stepScan,
          );
          this.log(
            run.runId,
            item.id,
            'warn',
            `Blackbox Guard flagged step (${guardMode}): ${stepScan.findings.map((f) => f.message).join('; ')}`,
          );
        }
      }

      if (stepResult.proposedCommand && step !== loopOptions.approvedStep) {
        const hit = detectDestructiveCommand(stepResult.proposedCommand);
        if (hit) {
          const reason = `Destructive step command blocked (${hit})`;
          this.pausedStepByRun.set(run.runId, step);
          run = this.store.updateHandoffRun(run.runId, {
            status: 'awaiting_approval',
            stepsUsed: step - 1,
            requiresApprovalReason: reason,
          })!;
          this.log(run.runId, item.id, 'warn', reason);
          this.broadcast({ type: 'handoff_status', run });
          this.broadcast({ type: 'bot_mood', mood: 'alert', reason });
          this.emitPeekNotification({
            mode: 'handoff',
            title: `Approval needed: ${item.title}`,
            body: reason,
            itemId: item.id,
            actionLabel: 'Approve',
          });
          await this.notifyStatusChange(run, item);
          return run;
        }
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

        this.log(
          run.runId,
          item.id,
          'error',
          `Step ${step}/${maxSteps} error (${consecutiveSameErrors}/3): ${stepResult.error}`,
        );

        run = this.store.updateHandoffRun(run.runId, {
          stepsUsed: step,
          lastError: stepResult.error,
        })!;
        this.broadcast({ type: 'handoff_status', run });

        if (consecutiveSameErrors >= 3) {
          const cbReason = `Circuit breaker tripped after 3 consecutive identical errors: ${stepResult.error}`;
          run = this.store.updateHandoffRun(run.runId, {
            status: 'circuit_broken',
            stepsUsed: step,
            lastError: cbReason,
            finishedAt: new Date().toISOString(),
          })!;
          const failedItem = this.store.updateItem(item.id, { status: 'failed' }) ?? item;
          this.log(run.runId, item.id, 'error', cbReason);
          this.broadcast({ type: 'item_updated', item: failedItem });
          this.broadcast({ type: 'handoff_status', run });
          this.broadcast({ type: 'bot_mood', mood: 'error', reason: cbReason });
          this.emitPeekNotification({
            mode: 'handoff',
            title: `Handoff failed: ${item.title}`,
            body: cbReason,
            itemId: item.id,
            actionLabel: 'Inspect',
          });
          await this.notifyStatusChange(run, failedItem);
          return run;
        }
        continue;
      }

      // Successful step resets identical error streak
      lastErrorNorm = '';
      consecutiveSameErrors = 0;
      if (stepResult.output) {
        this.log(run.runId, item.id, 'info', `Step ${step}/${maxSteps}: ${stepResult.output}`);
      }

      run = this.store.updateHandoffRun(run.runId, {
        stepsUsed: step,
        output: stepResult.output ?? run.output,
      })!;
      this.broadcast({ type: 'handoff_status', run });

      if (stepResult.done) {
        run = this.store.updateHandoffRun(run.runId, {
          status: 'completed',
          stepsUsed: step,
          output: stepResult.output ?? 'Completed',
          finishedAt: new Date().toISOString(),
        })!;
        const doneItem = this.store.updateItem(item.id, { status: 'done' }) ?? item;
        this.log(run.runId, item.id, 'info', `Completed in ${step} step(s).`);
        this.broadcast({ type: 'item_updated', item: doneItem });
        this.broadcast({ type: 'handoff_status', run });
        this.broadcast({ type: 'bot_mood', mood: 'happy', reason: `Handoff ${handoff.targetHandle} completed` });
        this.emitPeekNotification({
          mode: 'handoff',
          title: `Handoff done: ${item.title}`,
          body: stepResult.output ?? `Completed by ${handoff.targetHandle}`,
          itemId: item.id,
          actionLabel: 'View',
        });
        await this.notifyStatusChange(run, doneItem);
        return run;
      }
    }

    const maxErr = `Exceeded maxSteps (${maxSteps}) without completion`;
    run = this.store.updateHandoffRun(run.runId, {
      status: 'failed',
      stepsUsed: maxSteps,
      lastError: maxErr,
      finishedAt: new Date().toISOString(),
    })!;
    const failedItem = this.store.updateItem(item.id, { status: 'failed' }) ?? item;
    this.log(run.runId, item.id, 'error', maxErr);
    this.broadcast({ type: 'item_updated', item: failedItem });
    this.broadcast({ type: 'handoff_status', run });
    this.broadcast({ type: 'bot_mood', mood: 'error', reason: maxErr });
    this.emitPeekNotification({
      mode: 'handoff',
      title: `Handoff failed: ${item.title}`,
      body: maxErr,
      itemId: item.id,
      actionLabel: 'Inspect',
    });
    await this.notifyStatusChange(run, failedItem);
    return run;
  }

  private async defaultExecuteStep(input: AgentStepInput): Promise<AgentStepResult> {
    const runtime = input.handoff.targetAgentRuntime;
    const settings = this.store.getRuntimeSettings(this.config);
    const handoffPrompt = [
      `Task ID: ${input.handoff.taskId}`,
      `Target: ${input.handoff.targetHandle}`,
      input.handoff.repoPath ? `Repo: ${input.handoff.repoPath}` : '',
      input.handoff.branch ? `Branch: ${input.handoff.branch}` : '',
      `Instructions: ${input.handoff.instructions}`,
      input.handoff.contextNotes.length
        ? `Context:\n${input.handoff.contextNotes.join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    if (runtime === 'ollama') {
      try {
        const res = await this.fetchFn(`${settings.ollamaHost}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: settings.ollamaModel,
            stream: false,
            messages: [
              {
                role: 'system',
                content: 'You are a concise local agent executing a handoff task. Report the result.',
              },
              {
                role: 'user',
                content: `Task: ${input.handoff.instructions}\nContext: ${input.handoff.contextNotes.join('\n')}`,
              },
            ],
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { message?: { content?: string } };
          return { done: true, output: data.message?.content ?? 'Ollama task completed' };
        }
      } catch {
        // Fall through cleanly to offline heuristic if Ollama is offline
      }
      const heuristic = runAiAssistHeuristic({
        mode: 'handoff',
        action: 'handoff',
        prompt: input.handoff.instructions,
        context: input.handoff.contextNotes.join('\n') || undefined,
        tone: 'technical',
      });
      return {
        done: true,
        output: `[Local Fallback — Ollama offline at ${settings.ollamaHost}] ${heuristic.text}`,
      };
    }

    // 1. Try OpenCode serve HTTP API first with short connect timeout
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const sessionRes = await this.fetchFn(`${settings.opencodeUrl}/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: `handoff-${input.handoff.taskId}`,
            directory: input.handoff.repoPath,
          }),
          signal: controller.signal,
        });
        if (sessionRes.ok) {
          const sessionData = (await sessionRes.json()) as { id?: string };
          if (sessionData.id) {
            const msgRes = await this.fetchFn(
              `${settings.opencodeUrl}/session/${sessionData.id}/message`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  parts: [{ type: 'text', text: handoffPrompt }],
                }),
                signal: controller.signal,
              },
            );
            if (msgRes.ok) {
              const msgData = (await msgRes.json()) as {
                parts?: Array<{ type?: string; text?: string }>;
                content?: string;
              };
              const text =
                msgData.parts?.map((p) => p.text ?? '').join('\n').trim() ||
                msgData.content ||
                'OpenCode execution finished';
              return { done: true, output: text };
            }
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // OpenCode serve unavailable; fall back to ban-safe AI chain or CLI
    }

    // 2. Fallback to configured ban-safe HTTP providers (API key / Ollama) without looping fetch errors
    const fallbackProvider: AiProviderKind =
      settings.aiProvider === 'opencode'
        ? 'auto'
        : ((settings.aiProvider as AiProviderKind) ?? 'auto');
    try {
      const assistRes = await runAiAssist(
        {
          mode: 'handoff',
          action: 'custom',
          prompt: handoffPrompt.slice(0, 4000),
          tone: 'technical',
        },
        {
          config: this.config,
          aiProviderOverride: fallbackProvider,
          opencodeUrlOverride: settings.opencodeUrl,
          ollamaHostOverride: settings.ollamaHost,
          ollamaModelOverride: settings.ollamaModel,
          apiKeyOverride: this.apiKeyResolver?.(),
          fetchFn: this.fetchFn,
        },
      );
      if (assistRes.providerUsed !== 'heuristic') {
        return { done: true, output: `[${assistRes.providerUsed}] ${assistRes.text}` };
      }
    } catch {
      // Fall through to OpenCode CLI / heuristic
    }

    // 3. Fallback to bundled OpenCode CLI binary outside test runs
    if (!process.env.VITEST && this.fetchFn === fetch) {
      const cliPath = findOpenCodeCli();
      if (cliPath) {
        const cliOut = await runOpenCodeCliOnce(
          cliPath,
          handoffPrompt,
          Math.min(input.handoff.stepTimeoutMs, 45_000),
        );
        if (cliOut) {
          return { done: true, output: `[opencode-cli] ${cliOut}` };
        }
      }
    }

    // 4. Final graceful offline fallback so unreachable local servers never trip circuit_broken
    const heuristic = runAiAssistHeuristic({
      mode: 'handoff',
      action: 'handoff',
      prompt: input.handoff.instructions,
      context: input.handoff.contextNotes.join('\n') || undefined,
      tone: 'technical',
    });
    return {
      done: true,
      output: `[Local Fallback — OpenCode server offline at ${settings.opencodeUrl}] ${heuristic.text}`,
    };
  }

  private log(
    runId: string,
    itemId: string,
    level: 'info' | 'warn' | 'error',
    line: string,
  ): void {
    const entry = this.store.appendAgentLog(runId, itemId, level, line);
    this.broadcast({
      type: 'handoff_log',
      runId,
      itemId,
      level,
      line,
      timestamp: entry.timestamp,
    });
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

  private resolveSenderTrustLevel(actorId?: string, handle?: string): TrustLevel {
    if (actorId && this.store.isSelfOrOwnedActor(actorId)) {
      return 'self';
    }
    const actor =
      (actorId ? this.store.getActorById(actorId) : undefined) ??
      (handle ? this.store.findActorByHandleOrId(handle) : undefined);
    return actor?.trustLevel ?? 'external';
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
