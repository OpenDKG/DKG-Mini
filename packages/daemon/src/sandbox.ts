import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SandboxPolicy } from '@dkg-mini/shared';

export const MAX_STAGED_FILE_BYTES = 25 * 1024 * 1024;
const MAX_EXTRACTED_TEXT_CHARS = 64_000;

export const ALLOWED_SANDBOX_CAPABILITIES = [
  'read_staging',
  'write_staging',
  'read_workspace',
  'run_tests',
  'git_status',
  'git_diff',
] as const;

export const FORBIDDEN_SANDBOX_OPERATIONS = [
  'rm',
  'del',
  'erase',
  'rmdir',
  'rd',
  'mv',
  'move',
  'ren',
  'rename',
  'Remove-Item',
  'Move-Item',
  'Rename-Item',
  'format',
  'mkfs',
  'shutdown',
  'reboot',
  'git push --force',
  'git reset --hard',
] as const;

export interface HardSandboxViolation {
  rule: string;
  reason: string;
}

const HARD_SANDBOX_PATTERNS: Array<{ rule: string; regex: RegExp }> = [
  { rule: 'rm', regex: /\brm\b/i },
  { rule: 'del', regex: /\bdel\b/i },
  { rule: 'erase', regex: /\berase\b/i },
  { rule: 'rmdir', regex: /\brmdir\b/i },
  { rule: 'rd', regex: /(?:^|[;&|`\s])rd(?:\s+(?:\/[sq]|-|[a-z]:\\|\.|~|\/|\S+)|\s*$)/im },
  { rule: 'mv', regex: /\bmv\b/i },
  { rule: 'move', regex: /\bmove\b/i },
  { rule: 'ren', regex: /\bren\b/i },
  { rule: 'rename', regex: /\brename\b/i },
  { rule: 'Remove-Item', regex: /\bRemove-Item\b/i },
  { rule: 'Move-Item', regex: /\bMove-Item\b/i },
  { rule: 'Rename-Item', regex: /\bRename-Item\b/i },
  {
    rule: 'format',
    regex: /(?:^|[;&|`\s])format(?:\s+(?:[a-z]:|\/|disk|drive|volume|-)|\s*$)/im,
  },
  { rule: 'mkfs', regex: /\bmkfs(?:\.[a-z0-9]+)?\b/i },
  { rule: 'shutdown', regex: /\bshutdown\b/i },
  { rule: 'reboot', regex: /\breboot\b/i },
  {
    rule: 'git push --force',
    regex: /\bgit\s+push\b[^\n;|&]*(?:--force-with-lease|--force|-f)(?=\s|$|[;&|])/i,
  },
  { rule: 'git reset --hard', regex: /\bgit\s+reset\b[^\n;|&]*--hard\b/i },
];

/**
 * Hard non-overridable sandbox policy check.
 * Any match fails the run immediately with SANDBOX_FORBIDDEN and cannot be approved.
 */
export function checkHardSandboxViolation(text: string): HardSandboxViolation | undefined {
  if (!text || !text.trim()) return undefined;
  for (const pattern of HARD_SANDBOX_PATTERNS) {
    if (pattern.regex.test(text)) {
      return {
        rule: pattern.rule,
        reason: `Hard sandbox policy forbids '${pattern.rule}'`,
      };
    }
  }
  return undefined;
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

export function getSandboxPolicy(dataDir: string): SandboxPolicy {
  return {
    allowedCapabilities: [...ALLOWED_SANDBOX_CAPABILITIES],
    forbiddenOperations: [...FORBIDDEN_SANDBOX_OPERATIONS],
    stagingDir: getStagingDir(dataDir),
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
