// SPDX-License-Identifier: GPL-3.0-or-later
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SandboxPolicy } from '@dkg-mini/shared';

export const MAX_STAGED_FILE_BYTES = 25 * 1024 * 1024;
const MAX_EXTRACTED_TEXT_CHARS = 64_000;

export {
  analyzeCommand,
  inspectInstructionText,
  COMMAND_CHECK_LABELS,
  COMMAND_RISK_TITLES,
  type CommandAnalysis,
  type CommandFinding,
  type CommandRiskCategory,
  type CommandVerdict,
} from './command-check.js';
import { COMMAND_CHECK_LABELS, inspectInstructionText } from './command-check.js';

export interface HardSandboxViolation {
  rule: string;
  reason: string;
}

/**
 * Kept for Blackbox Guard, which turns a hit into a non-overridable block.
 * Before #8 this was a word list over any text ("rename", "move", "format",
 * "del" ...). It now reports only command-shaped text that the command check
 * would refuse even with approval (disk wipes, home/drive/system roots,
 * downloaded or decoded scripts piped into a shell, shutdown). Ordinary words
 * and ordinary destructive commands (`rm -rf dist`) do not hard-block; the
 * runner asks for approval for those instead.
 */
export function checkHardSandboxViolation(text: string): HardSandboxViolation | undefined {
  if (!text || !text.trim()) return undefined;
  const hit = inspectInstructionText(text).find((f) => f.severity === 'deny');
  if (!hit) return undefined;
  return { rule: hit.label, reason: `Refused command (${hit.label}): ${hit.reason}` };
}

/**
 * Capabilities an agent gets in a handoff run. These are enforced by the
 * executor's permission rules that the runner sets for every OpenCode session
 * (see `buildOpenCodePermissionRules` in `ai/opencode-driver.ts`):
 * read-only tools run without asking, everything else asks the human.
 */
export const ALLOWED_SANDBOX_CAPABILITIES = [
  'read_workspace',
  'search_workspace',
  'edit_workspace_with_approval',
  'shell_with_approval',
  'web_with_approval',
  'read_staging',
] as const;

export class WorkspaceRootError extends Error {
  public readonly status = 400;
}

export interface HandoffWorkspace {
  /** Absolute, real path the agent works in. */
  dir: string;
  source: 'scratch' | 'root';
  /** Human-readable note when the sender's repoPath was not used. */
  note?: string;
}

function realDir(dir: string): string | undefined {
  try {
    const real = fs.realpathSync(dir);
    return fs.statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

function isSameOrInside(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Validates one receiver-chosen workspace root. Refuses filesystem and drive
 * roots, the home directory itself and system folders, because a root there
 * would hand the agent the whole account again.
 */
export function validateWorkspaceRoot(root: string): string {
  if (!path.isAbsolute(root)) throw new WorkspaceRootError(`Workspace root must be an absolute path: ${root}`);
  const real = realDir(root);
  if (!real) throw new WorkspaceRootError(`Workspace root does not exist or is not a directory: ${root}`);
  const home = realDir(os.homedir()) ?? os.homedir();
  const parsed = path.parse(real);
  if (real === parsed.root) throw new WorkspaceRootError(`A filesystem or drive root cannot be a workspace root: ${root}`);
  if (real === home) throw new WorkspaceRootError(`Your home directory itself cannot be a workspace root; pick a project folder: ${root}`);
  const systemDirs = process.platform === 'win32'
    ? [process.env.SystemRoot ?? 'C:\\Windows', process.env.ProgramFiles ?? 'C:\\Program Files', process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)']
    : ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/sbin', '/sys', '/usr', '/var', '/System', '/Library'];
  for (const dir of systemDirs) {
    if (dir && isSameOrInside(path.resolve(dir), real) && !real.startsWith('/var/folders/') && !real.startsWith('/var/tmp/')) {
      throw new WorkspaceRootError(`System folders cannot be workspace roots: ${root}`);
    }
  }
  return real;
}

/** The per-handoff scratch directory used when no receiver workspace root applies. */
/**
 * One scratch folder per handoff item. The readable part is cleaned and cut to
 * 64 characters; a hash of the full id keeps ids that clean or cut to the same
 * text (`a.b` and `a_b`, long shared prefixes) in different folders (review N3).
 */
export function getHandoffScratchDir(dataDir: string, itemId: string): string {
  const readable = itemId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'handoff';
  const hash = crypto.createHash('sha256').update(itemId, 'utf8').digest('hex').slice(0, 12);
  return path.join(resolveBaseDataDir(dataDir), 'handoff-workspaces', `${readable}-${hash}`);
}

/**
 * Chooses the agent's working directory (#7). The sender's `repoPath` is only
 * a hint: it is used when it resolves (after following symlinks) inside one of
 * the receiver's workspace roots. Otherwise the agent gets an empty per-handoff
 * scratch directory under the daemon's data directory.
 */
export function resolveHandoffWorkspace(input: {
  dataDir: string;
  itemId: string;
  repoPath?: string;
  workspaceRoots: string[];
}): HandoffWorkspace {
  const roots = input.workspaceRoots
    .map((r) => {
      try {
        return validateWorkspaceRoot(r);
      } catch {
        return undefined;
      }
    })
    .filter((r): r is string => Boolean(r));
  const requested = input.repoPath?.trim();
  if (requested) {
    for (const root of roots) {
      const candidate = path.isAbsolute(requested) ? requested : path.join(root, requested);
      const real = realDir(candidate);
      if (real && isSameOrInside(root, real)) {
        return { dir: real, source: 'root' };
      }
    }
  }
  const scratch = getHandoffScratchDir(input.dataDir, input.itemId);
  fs.mkdirSync(scratch, { recursive: true });
  const dir = realDir(scratch) ?? scratch;
  if (requested) {
    return {
      dir,
      source: 'scratch',
      note: roots.length
        ? `The sender asked for "${requested}", which is not inside your workspace roots; using an empty scratch folder instead.`
        : `The sender asked for "${requested}"; it was ignored because you have not set any workspace roots. Using an empty scratch folder.`,
    };
  }
  return { dir, source: 'scratch' };
}
function resolveBaseDataDir(dataDir: string): string {
  if (dataDir === ':memory:') {
    return path.join(os.tmpdir(), 'dkg-mini-memory');
  }
  return path.resolve(dataDir);
}

export function getStagingDir(dataDir: string): string {
  return path.join(resolveBaseDataDir(dataDir), 'staging');
}

export function ensureStagingDir(dataDir: string): string {
  const stagingDir = getStagingDir(dataDir);
  fs.mkdirSync(stagingDir, { recursive: true });
  return stagingDir;
}

/** The protection layers that the runner really enforces, in plain words. */
export const HANDOFF_PROTECTION_LAYERS = [
  {
    id: 'receiver_policy',
    title: 'Your approval decides',
    guarantee:
      'Handoffs from other machines wait for your approval before anything runs, unless you marked that contact trusted with auto-accept. The sender cannot turn approval off.',
  },
  {
    id: 'workspace',
    title: 'Working folder you chose',
    guarantee:
      "The agent starts in an empty scratch folder or in one of your workspace roots. A sender's path is used only inside your roots. OpenCode refuses commands and files that name a path outside that folder, but a command you approve can reach anything your user account can (a path built while the command runs is not caught). OS-level isolation (#201) is not built yet.",
  },
  {
    id: 'executor_permissions',
    title: 'Every shell, edit and web step asks you',
    guarantee:
      'OpenCode sessions get permission rules that make each shell command, file edit and web request wait for your approval in DKG Mini. Read-only tools run without asking.',
  },
  {
    id: 'command_check',
    title: 'Command check (last line)',
    guarantee:
      'Each real command the agent proposes is parsed and labelled. Disk wipes, home or drive roots, shutdowns and downloaded or encoded scripts piped into a shell are refused even if approved; other destructive commands are marked before you approve.',
  },
  {
    id: 'limits',
    title: 'Step limit, timeout and circuit breaker',
    guarantee:
      'The run is stopped and OpenCode is told to abort when the agent exceeds maxSteps, a step exceeds stepTimeoutMs, or the same error repeats 3 times.',
  },
] as const;

export function getSandboxPolicy(dataDir: string): SandboxPolicy {
  return {
    allowedCapabilities: [...ALLOWED_SANDBOX_CAPABILITIES],
    forbiddenOperations: [...COMMAND_CHECK_LABELS],
    stagingDir: getStagingDir(dataDir),
    layers: HANDOFF_PROTECTION_LAYERS.map((l) => ({ ...l })),
    osIsolation: false,
  };
}

export function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const TEXT_MIME_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'application/json',
  'text/json',
  'text/csv',
  'application/csv',
]);

const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.json', '.csv']);

export function extractReadOnlyText(
  buffer: Buffer,
  mimeType: string,
  fileName: string,
): string | undefined {
  const normalizedMime = mimeType.toLowerCase().split(';')[0].trim();
  const ext = path.extname(fileName).toLowerCase();
  const isTextCandidate =
    TEXT_MIME_TYPES.has(normalizedMime) ||
    normalizedMime.startsWith('text/') ||
    TEXT_EXTENSIONS.has(ext);

  if (!isTextCandidate) return undefined;
  if (buffer.includes(0)) return undefined;

  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    if (decoded.length <= MAX_EXTRACTED_TEXT_CHARS) {
      return decoded;
    }
    return `${decoded.slice(0, MAX_EXTRACTED_TEXT_CHARS)}\n...[truncated]`;
  } catch {
    return undefined;
  }
}

export class StagingValidationError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface StageUploadedFileInput {
  name: string;
  mimeType: string;
  base64Data: string;
  exifStripped?: boolean;
}

export interface StagedFileResult {
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  exifStripped: boolean;
  extractedText?: string;
  storagePath: string;
}

export function stageUploadedFile(
  dataDir: string,
  input: StageUploadedFileInput,
): StagedFileResult {
  const rawBase = path.basename(input.name).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim();
  if (!rawBase || rawBase === '.' || rawBase === '..') {
    throw new StagingValidationError(400, 'Invalid attachment file name');
  }

  const rawExt = path.extname(rawBase).toLowerCase().replace(/[^a-z0-9.]/g, '');
  const safeExt = rawExt.startsWith('.') && rawExt.length <= 16 ? rawExt : '';

  const strippedPrefix = input.base64Data.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!strippedPrefix || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(strippedPrefix)) {
    throw new StagingValidationError(400, 'Invalid base64Data payload');
  }

  const normalizedB64 = strippedPrefix.replace(/-/g, '+').replace(/_/g, '/');
  const buffer = Buffer.from(normalizedB64, 'base64');
  if (buffer.length > MAX_STAGED_FILE_BYTES) {
    throw new StagingValidationError(
      413,
      `Staged file exceeds max allowed size of ${MAX_STAGED_FILE_BYTES} bytes (25 MB)`,
    );
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const stagingDir = ensureStagingDir(dataDir);
  const contentFileName = `${sha256}${safeExt}`;
  const targetPath = path.resolve(stagingDir, contentFileName);

  if (!isPathInsideDir(stagingDir, targetPath)) {
    throw new StagingValidationError(400, 'Unsafe staging target path');
  }

  fs.writeFileSync(targetPath, buffer);

  const extractedText = extractReadOnlyText(buffer, input.mimeType, rawBase);

  return {
    name: rawBase,
    mimeType: input.mimeType.trim() || 'application/octet-stream',
    sizeBytes: buffer.length,
    sha256,
    exifStripped: Boolean(input.exifStripped),
    ...(extractedText !== undefined ? { extractedText } : {}),
    storagePath: targetPath,
  };
}

export function removeStagedFileSafely(dataDir: string, storagePath: string): boolean {
  const stagingDir = getStagingDir(dataDir);
  if (!isPathInsideDir(stagingDir, storagePath)) {
    return false;
  }
  if (!fs.existsSync(storagePath)) {
    return false;
  }
  fs.unlinkSync(storagePath);
  return true;
}

export function ensureCapturesDir(dataDir: string): string {
  const capturesDir = path.join(resolveBaseDataDir(dataDir), 'Captures');
  fs.mkdirSync(capturesDir, { recursive: true });
  return capturesDir;
}

export async function openCapturesFolder(
  dataDir: string,
  options: { open?: boolean } = {},
): Promise<{ path: string; opened: boolean }> {
  const capturesPath = ensureCapturesDir(dataDir);
  const isTestEnv =
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST);

  if (options.open === false || isTestEnv) {
    return { path: capturesPath, opened: false };
  }

  if (process.platform === 'win32') {
    execFile('explorer.exe', [capturesPath], () => {
      // explorer.exe often exits with code 1 even when opening succeeds
    });
    return { path: capturesPath, opened: true };
  }

  if (process.platform === 'darwin') {
    execFile('open', [capturesPath], () => {});
    return { path: capturesPath, opened: true };
  }

  if (process.platform === 'linux') {
    execFile('xdg-open', [capturesPath], () => {});
    return { path: capturesPath, opened: true };
  }

  return { path: capturesPath, opened: false };
}
