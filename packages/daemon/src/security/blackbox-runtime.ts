// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';

export const UMANITEK_BLACKBOX_COMMIT = '4377c90b050f9ab861723ae0a27bfc8e7eb9ac0d';
export const UMANITEK_BLACKBOX_VERSION = '1.7.2';
export const UMANITEK_TARBALL_URL = 'https://github.com/umanitek/agent-blackbox/archive/4377c90b050f9ab861723ae0a27bfc8e7eb9ac0d.tar.gz';

const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 256 * 1024;
const TRUNCATION_MARKER = '\n...[truncated]';
const MIN_PYTHON_MAJOR = 3;
const MIN_PYTHON_MINOR = 10;

function stripWindowsExtendedPrefix(filePath: string): string {
  return filePath.replace(/^\\\\\?\\/, '');
}

function collectModuleDirs(): string[] {
  const dirs = new Set<string>();
  const addDir = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (trimmed) dirs.add(stripWindowsExtendedPrefix(trimmed));
  };
  try {
    addDir(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    // ignore invalid import.meta.url
  }
  if (typeof __dirname === 'string' && __dirname) {
    addDir(__dirname);
  }
  const entry = process.argv[1]?.trim();
  if (entry) {
    try {
      addDir(path.dirname(path.resolve(entry)));
    } catch {
      // ignore invalid argv[1]
    }
  }
  return Array.from(dirs);
}

export type InstallState = 'not_installed' | 'installing' | 'ready' | 'error';

export interface BlackboxManifest {
  version: string;
  commit: string;
  installedAt: string;
  pythonBin: string;
  upstreamDir: string;
}

export interface UmanitekBlackboxRuntimeOptions {
  dataDir?: string;
  upstreamDir?: string;
  pythonBin?: string;
  shimPath?: string;
  fetchFn?: typeof fetch;
}

export interface RuntimePaths {
  rootDir?: string;
  upstreamDir?: string;
  hermesHome?: string;
  blackboxHome?: string;
  venvDir?: string;
  manifestPath?: string;
  shimPath: string;
}

export interface PythonResolution {
  bin: string;
  args: string[];
}

export interface RunProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
  maxOutputBytes?: number;
}

export interface FetchReadableStream {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<void>;
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncateText(value: string, max = 500): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 3))}...`;
}

function appendCapped(current: string, chunk: string, cap: number): string {
  if (current.endsWith(TRUNCATION_MARKER)) return current;
  const combined = current + chunk;
  if (combined.length <= cap) return combined;
  const prefix = combined.slice(0, Math.max(0, cap - TRUNCATION_MARKER.length));
  return `${prefix}${TRUNCATION_MARKER}`;
}

export function runProcess(bin: string, args: string[], options: RunProcessOptions = {}): Promise<RunProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputExceeded = false;
    let timer: NodeJS.Timeout | undefined;
    const maxOutputBytes = options.maxOutputBytes ?? 20 * 1024 * 1024;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };

    const killForOverflow = () => {
      if (outputExceeded) return;
      outputExceeded = true;
      if (timer) clearTimeout(timer);
      child.kill('SIGKILL');
    };

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        finish(() => {
          child.kill('SIGKILL');
          reject(new Error(`Process timed out after ${options.timeoutMs}ms: ${bin}`));
        });
      }, options.timeoutMs);
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled || outputExceeded) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        killForOverflow();
        return;
      }
      stdout = appendCapped(stdout, chunk.toString('utf8'), MAX_CAPTURE_BYTES);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled || outputExceeded) return;
      stderrBytes += chunk.length;
      if (stderrBytes > maxOutputBytes) {
        killForOverflow();
        return;
      }
      stderr = appendCapped(stderr, chunk.toString('utf8'), MAX_CAPTURE_BYTES);
    });

    child.on('error', (error) => {
      finish(() => reject(error));
    });

    child.on('close', (code, signal) => {
      finish(() => {
        if (outputExceeded || stdoutBytes > maxOutputBytes || stderrBytes > maxOutputBytes) {
          reject(new Error(`Process output exceeded ${maxOutputBytes} bytes: ${bin}`));
          return;
        }
        resolve({ code, signal, stdout, stderr });
      });
    });

    child.stdin?.on('error', () => {});
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    } else {
      child.stdin?.end();
    }
  });
}

function parseJsonResponse(stdout: string): Record<string, unknown> {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // keep scanning previous lines
    }
  }
  throw new Error(`Invalid JSON response from Umanitek Blackbox shim: ${truncateText(stdout, 400)}`);
}

function pythonVersionFromOutput(output: string): { major: number; minor: number } | null {
  const match = output.match(/Python\s+(\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function isSupportedPythonVersion(version: { major: number; minor: number }): boolean {
  return version.major > MIN_PYTHON_MAJOR || (version.major === MIN_PYTHON_MAJOR && version.minor >= MIN_PYTHON_MINOR);
}

function isModuleNotFoundError(message: string): boolean {
  return /ModuleNotFoundError|No module named/i.test(message);
}

const TAR_EXTRACT_SCRIPT = `
import os
import shutil
import sys
import tarfile

archive = sys.argv[1]
dest = sys.argv[2]
skip = {'website', 'web', 'docs', 'ui-tui', 'tests', 'tests-js', 'evals', 'assets', 'docker', '.github'}
os.makedirs(dest, exist_ok=True)
dest_real = os.path.realpath(dest)

with tarfile.open(archive, 'r:gz') as tar:
    for member in tar.getmembers():
        name = member.name.replace(chr(92), '/')
        parts = [part for part in name.split('/') if part not in ('', '.')]
        if not parts:
            continue
        parts = parts[1:]
        if not parts:
            continue
        if any(part == '..' for part in parts):
            continue
        if parts[0] in skip:
            continue
        target = os.path.join(dest, *parts)
        target_real = os.path.realpath(target)
        if target_real != dest_real and not target_real.startswith(dest_real + os.sep):
            continue
        if member.isdir():
            os.makedirs(target, exist_ok=True)
        elif member.isfile():
            parent = os.path.dirname(target)
            if parent:
                os.makedirs(parent, exist_ok=True)
            src = tar.extractfile(member)
            if src is None:
                continue
            with open(target, 'wb') as out:
                shutil.copyfileobj(src, out)
`.trim();

export class UmanitekBlackboxRuntime {
  private readonly options: UmanitekBlackboxRuntimeOptions;
  private readonly managedUpstreamDir: string;
  private installState: InstallState = 'not_installed';
  private installError: string | undefined;
  private installPromise: Promise<BlackboxManifest> | undefined;

  constructor(options: UmanitekBlackboxRuntimeOptions = {}) {
    this.options = options;
    const dataDir = options.dataDir?.trim();
    this.managedUpstreamDir = dataDir ? path.join(path.resolve(dataDir), 'blackbox', 'upstream') : '';
  }

  private resolveExplicitUpstreamDir(): string | undefined {
    const explicit = this.options.upstreamDir?.trim() || process.env.BLACKBOX_UPSTREAM_DIR?.trim();
    if (!explicit) return undefined;
    try {
      return path.resolve(explicit);
    } catch {
      return undefined;
    }
  }

  public getPaths(): RuntimePaths {
    const dataDir = this.options.dataDir?.trim();
    const rootDir = dataDir ? path.resolve(dataDir, 'blackbox') : undefined;
    const explicitUpstreamDir = this.resolveExplicitUpstreamDir();
    const upstreamDir = explicitUpstreamDir ?? (rootDir ? path.join(rootDir, 'upstream') : undefined);

    return {
      ...(rootDir ? { rootDir } : {}),
      ...(upstreamDir ? { upstreamDir } : {}),
      ...(rootDir ? { hermesHome: path.join(rootDir, 'hermes') } : {}),
      ...(rootDir ? { blackboxHome: path.join(rootDir, 'home') } : {}),
      ...(rootDir ? { venvDir: path.join(rootDir, 'venv') } : {}),
      ...(rootDir ? { manifestPath: path.join(rootDir, 'manifest.json') } : {}),
      shimPath: this.resolveShimPath(),
    };
  }

  private resolveShimPath(): string {
    const explicit = this.options.shimPath?.trim();
    if (explicit) {
      return path.resolve(explicit);
    }

    const moduleDirs = collectModuleDirs();
    const execDir = stripWindowsExtendedPrefix(path.dirname(process.execPath));
    const candidates = [
      ...moduleDirs.flatMap((dir) => [
        path.join(dir, 'blackbox_shim.py'),
        path.join(dir, 'security', 'blackbox_shim.py'),
        path.resolve(dir, '..', 'security', 'blackbox_shim.py'),
        path.resolve(dir, '..', '..', 'src', 'security', 'blackbox_shim.py'),
      ]),
      ...(execDir
        ? [
            path.join(execDir, 'daemon', 'dist', 'blackbox_shim.py'),
            path.join(execDir, 'resources', 'daemon', 'dist', 'blackbox_shim.py'),
          ]
        : []),
      path.resolve(process.cwd(), 'dist', 'blackbox_shim.py'),
      path.resolve(process.cwd(), 'dist', 'security', 'blackbox_shim.py'),
      path.resolve(process.cwd(), 'src', 'security', 'blackbox_shim.py'),
      path.resolve(process.cwd(), 'packages', 'daemon', 'src', 'security', 'blackbox_shim.py'),
    ];

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        // ignore and try next candidate
      }
    }

    return path.resolve(process.cwd(), 'src', 'security', 'blackbox_shim.py');
  }

  public async resolvePython(): Promise<PythonResolution | null> {
    const paths = this.getPaths();
    const candidates: PythonResolution[] = [];
    const push = (bin: string | undefined, args: string[] = []) => {
      const trimmed = bin?.trim();
      if (trimmed) candidates.push({ bin: trimmed, args });
    };

    push(this.options.pythonBin);
    push(process.env.BLACKBOX_PYTHON_BIN);

    if (paths.venvDir) {
      const venvPython = process.platform === 'win32'
        ? path.join(paths.venvDir, 'Scripts', 'python.exe')
        : path.join(paths.venvDir, 'bin', 'python');
      candidates.push({ bin: venvPython, args: [] });
    }

    candidates.push(
      { bin: 'python', args: [] },
      { bin: 'python3', args: [] },
      { bin: 'py', args: ['-3'] },
    );

    const seen = new Set<string>();
    for (const candidate of candidates) {
      const key = `${candidate.bin}::${candidate.args.join('::')}`;
      if (seen.has(key)) continue;
      seen.add(key);

      if (path.isAbsolute(candidate.bin)) {
        try {
          if (!fs.existsSync(candidate.bin)) continue;
        } catch {
          continue;
        }
      }

      try {
        const result = await runProcess(candidate.bin, [...candidate.args, '--version'], {
          timeoutMs: 5000,
          maxOutputBytes: 1024 * 1024,
        });
        const version = pythonVersionFromOutput(`${result.stdout}\n${result.stderr}`);
        if (result.code === 0 && version && isSupportedPythonVersion(version)) {
          return candidate;
        }
      } catch {
        // try next candidate
      }
    }

    return null;
  }

  public hasValidUpstream(dir?: string): boolean {
    const paths = this.getPaths();
    const explicitUpstream = this.resolveExplicitUpstreamDir();
    const candidates = new Set<string>();
    const addCandidate = (value: string | undefined) => {
      const trimmed = value?.trim();
      if (!trimmed) return;
      try {
        candidates.add(path.resolve(trimmed));
      } catch {
        // ignore malformed paths
      }
    };

    addCandidate(dir);
    addCandidate(explicitUpstream);
    addCandidate(this.managedUpstreamDir);

    for (const candidate of candidates) {
      try {
        const guardInit = path.join(candidate, 'plugins', 'blackbox', 'guard', '__init__.py');
        if (fs.existsSync(guardInit)) return true;
      } catch {
        // keep checking other candidates
      }
    }

    // An explicit override is valid when the resolved shim exists and the
    // resolved upstream directory exists, even if the guard layout differs.
    if (explicitUpstream) {
      try {
        const resolvedShimPath = path.resolve(paths.shimPath);
        if (
          fs.statSync(resolvedShimPath).isFile()
          && fs.statSync(explicitUpstream).isDirectory()
        ) {
          return true;
        }
      } catch {
        // ignore and report invalid
      }
    }

    return false;
  }

  public isInstalled(): boolean {
    return this.hasValidUpstream(this.getPaths().upstreamDir);
  }

  public hasExplicitOverride(): boolean {
    return Boolean(
      this.options.upstreamDir?.trim()
      || this.options.shimPath?.trim()
      || this.options.pythonBin?.trim()
      || process.env.BLACKBOX_UPSTREAM_DIR?.trim()
      || process.env.BLACKBOX_PYTHON_BIN?.trim(),
    );
  }

  public getInstallState(): InstallState {
    if (this.installState === 'installing' || this.installState === 'error') {
      return this.installState;
    }
    if (this.isInstalled()) {
      this.installState = 'ready';
      return 'ready';
    }
    this.installState = 'not_installed';
    return 'not_installed';
  }

  public getInstallError(): string | undefined {
    return this.installError;
  }

  public readManifest(): BlackboxManifest | null {
    const manifestPath = this.getPaths().manifestPath;
    if (!manifestPath) return null;
    try {
      if (!fs.existsSync(manifestPath)) return null;
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<BlackboxManifest>;
      if (!parsed || typeof parsed !== 'object') return null;
      if (
        typeof parsed.version !== 'string'
        || typeof parsed.commit !== 'string'
        || typeof parsed.installedAt !== 'string'
        || typeof parsed.pythonBin !== 'string'
        || typeof parsed.upstreamDir !== 'string'
      ) {
        return null;
      }
      return {
        version: parsed.version,
        commit: parsed.commit,
        installedAt: parsed.installedAt,
        pythonBin: parsed.pythonBin,
        upstreamDir: parsed.upstreamDir,
      };
    } catch {
      return null;
    }
  }

  public install(): Promise<BlackboxManifest> {
    if (!this.installPromise) {
      this.installPromise = this.installInternal().finally(() => {
        this.installPromise = undefined;
      });
    }
    return this.installPromise;
  }

  private async installInternal(): Promise<BlackboxManifest> {
    this.installState = 'installing';
    this.installError = undefined;

    try {
      const paths = this.getPaths();
      const rootDir = paths.rootDir;
      if (!rootDir) {
        throw new Error('dataDir is required to install Umanitek Blackbox');
      }

      if (!this.managedUpstreamDir) {
        throw new Error('dataDir is required to install Umanitek Blackbox');
      }
      // Always install into the daemon-managed directory, never an external override.
      const targetUpstream = path.resolve(this.managedUpstreamDir);
      this.assertManagedUpstreamTarget(targetUpstream);
      const python = await this.resolvePython();
      if (!python) {
        throw new Error('Python 3.10+ required to install Umanitek Blackbox');
      }

      const downloadsDir = path.join(rootDir, 'downloads');
      const archivePath = path.join(downloadsDir, 'agent-blackbox.tar.gz');
      const tempUpstream = path.join(path.dirname(targetUpstream), 'upstream.tmp');

      await fsPromises.mkdir(downloadsDir, { recursive: true });
      if (paths.hermesHome) await fsPromises.mkdir(paths.hermesHome, { recursive: true });
      if (paths.blackboxHome) await fsPromises.mkdir(paths.blackboxHome, { recursive: true });

      const rmOpts = { recursive: true, force: true, maxRetries: 6, retryDelay: 120 } as const;
      await fsPromises.rm(tempUpstream, rmOpts);
      let extractedFromCache = false;
      try {
        if (fs.existsSync(archivePath) && fs.statSync(archivePath).size > 1_000_000) {
          await this.extractTarball(python, archivePath, tempUpstream);
          extractedFromCache = true;
        }
      } catch {
        await fsPromises.rm(archivePath, { force: true }).catch(() => undefined);
        await fsPromises.rm(tempUpstream, rmOpts).catch(() => undefined);
        extractedFromCache = false;
      }
      if (!extractedFromCache) {
        await this.downloadTarball(archivePath);
        await fsPromises.rm(tempUpstream, rmOpts);
        await this.extractTarball(python, archivePath, tempUpstream);
      }

      await fsPromises.rm(targetUpstream, rmOpts);
      await fsPromises.mkdir(path.dirname(targetUpstream), { recursive: true });
      try {
        await fsPromises.rename(tempUpstream, targetUpstream);
      } catch {
        await fsPromises.cp(tempUpstream, targetUpstream, { recursive: true });
        await fsPromises.rm(tempUpstream, rmOpts);
      }

      let activePython = python;
      try {
        await this.probeHealth(activePython, targetUpstream);
      } catch (error) {
        if (!isModuleNotFoundError(errorMessage(error))) {
          throw error;
        }
        if (!paths.venvDir) {
          throw new Error('Cannot bootstrap Python virtualenv without dataDir');
        }
        activePython = await this.bootstrapVenv(python, paths.venvDir);
        await this.probeHealth(activePython, targetUpstream);
      }

      const manifest: BlackboxManifest = {
        version: UMANITEK_BLACKBOX_VERSION,
        commit: UMANITEK_BLACKBOX_COMMIT,
        installedAt: new Date().toISOString(),
        pythonBin: activePython.bin,
        upstreamDir: targetUpstream,
      };

      if (paths.manifestPath) {
        await this.writeManifestAtomic(paths.manifestPath, manifest);
      }

      this.installState = 'ready';
      this.installError = undefined;
      return manifest;
    } catch (error) {
      const message = errorMessage(error);
      this.installState = 'error';
      this.installError = message;
      throw error instanceof Error ? error : new Error(message);
    }
  }

  public async ensureManifest(pythonBin: string, upstreamDir: string): Promise<void> {
    const manifestPath = this.getPaths().manifestPath;
    if (!manifestPath || !this.managedUpstreamDir) return;
    if (fs.existsSync(manifestPath)) return;
    if (path.resolve(upstreamDir) !== path.resolve(this.managedUpstreamDir)) return;
    const manifest: BlackboxManifest = {
      version: UMANITEK_BLACKBOX_VERSION,
      commit: UMANITEK_BLACKBOX_COMMIT,
      installedAt: new Date().toISOString(),
      pythonBin,
      upstreamDir: path.resolve(upstreamDir),
    };
    await this.writeManifestAtomic(manifestPath, manifest);
  }

  private assertManagedUpstreamTarget(target: string): void {
    if (!this.managedUpstreamDir) {
      throw new Error('dataDir is required to install Umanitek Blackbox');
    }
    if (path.resolve(target) !== path.resolve(this.managedUpstreamDir)) {
      throw new Error(`Refusing to install outside managed upstream directory: ${target}`);
    }
  }

  private async writeManifestAtomic(manifestPath: string, manifest: BlackboxManifest): Promise<void> {
    await fsPromises.mkdir(path.dirname(manifestPath), { recursive: true });
    const tmpPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fsPromises.writeFile(tmpPath, JSON.stringify(manifest, null, 2), 'utf8');
      fs.renameSync(tmpPath, manifestPath);
    } catch (error) {
      await fsPromises.rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async downloadTarball(dest: string): Promise<void> {
    const fetchFn = this.options.fetchFn ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!fetchFn) {
      throw new Error('fetch is not available to download Umanitek Blackbox');
    }

    const response = await fetchFn(UMANITEK_TARBALL_URL, {
      redirect: 'follow',
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`Failed to download Umanitek Blackbox: HTTP ${response.status}`);
    }

    const contentLengthHeader = response.headers.get('content-length');
    const contentLength = contentLengthHeader ? Number(contentLengthHeader) : 0;
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
      throw new Error(`Umanitek Blackbox archive exceeds ${MAX_DOWNLOAD_BYTES} bytes`);
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const body = response.body as unknown as FetchReadableStream | null;

    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > MAX_DOWNLOAD_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Umanitek Blackbox archive exceeds ${MAX_DOWNLOAD_BYTES} bytes`);
        }
        chunks.push(chunk);
      }
    } else {
      const arrayBuffer = await response.arrayBuffer();
      const chunk = Buffer.from(arrayBuffer);
      total = chunk.length;
      if (total > MAX_DOWNLOAD_BYTES) {
        throw new Error(`Umanitek Blackbox archive exceeds ${MAX_DOWNLOAD_BYTES} bytes`);
      }
      chunks.push(chunk);
    }

    const tmpDest = `${dest}.part`;
    try {
      await fsPromises.mkdir(path.dirname(dest), { recursive: true });
      await fsPromises.writeFile(tmpDest, Buffer.concat(chunks, total));
      await fsPromises.rename(tmpDest, dest);
    } catch (error) {
      await fsPromises.rm(tmpDest, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async extractTarball(python: PythonResolution, archivePath: string, destDir: string): Promise<void> {
    const result = await runProcess(python.bin, [...python.args, '-c', TAR_EXTRACT_SCRIPT, archivePath, destDir], {
      timeoutMs: 120000,
      maxOutputBytes: 4 * 1024 * 1024,
    });
    if (result.code !== 0) {
      throw new Error(`Failed to extract Umanitek Blackbox archive: ${result.stderr || result.stdout || `exit ${result.code}`}`);
    }
  }

  private async bootstrapVenv(python: PythonResolution, venvDir: string): Promise<PythonResolution> {
    await fsPromises.rm(venvDir, { recursive: true, force: true });
    const venvResult = await runProcess(python.bin, [...python.args, '-m', 'venv', venvDir], {
      timeoutMs: 180000,
      maxOutputBytes: 10 * 1024 * 1024,
    });
    if (venvResult.code !== 0) {
      throw new Error(`Failed to create Python virtualenv: ${venvResult.stderr || venvResult.stdout || `exit ${venvResult.code}`}`);
    }

    const venvPython = process.platform === 'win32'
      ? path.join(venvDir, 'Scripts', 'python.exe')
      : path.join(venvDir, 'bin', 'python');

    const pipResult = await runProcess(
      venvPython,
      ['-m', 'pip', 'install', '--disable-pip-version-check', 'pyyaml', 'cryptography>=41,<52', 'psutil>=5.9,<9'],
      { timeoutMs: 300000, maxOutputBytes: 20 * 1024 * 1024 },
    );
    if (pipResult.code !== 0) {
      throw new Error(`Failed to install Umanitek Blackbox Python dependencies: ${pipResult.stderr || pipResult.stdout || `exit ${pipResult.code}`}`);
    }

    return { bin: venvPython, args: [] };
  }

  private async probeHealth(python: PythonResolution, upstreamDir: string): Promise<Record<string, unknown>> {
    const paths = this.getPaths();
    return this.runShimRequest(python, {
      op: 'health',
      hermesHome: paths.hermesHome,
      blackboxHome: paths.blackboxHome,
      upstreamDir,
    }, 45000);
  }

  private async runShimRequest(
    python: PythonResolution,
    request: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const shimPath = this.getPaths().shimPath;
    if (!fs.existsSync(shimPath)) {
      throw new Error(`Umanitek Blackbox shim not found at ${shimPath}`);
    }

    const payload = {
      ...request,
      id: typeof request.id === 'string' ? request.id : `bb-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    };

    const result = await runProcess(python.bin, [...python.args, shimPath], {
      input: `${JSON.stringify(payload)}\n`,
      timeoutMs,
      maxOutputBytes: 8 * 1024 * 1024,
    });

    if (result.signal || result.code !== 0) {
      const reason = result.signal
        ? `terminated by signal ${result.signal}`
        : `exited with code ${result.code ?? 'null'}`;
      const stderr = result.stderr ? `: ${truncateText(result.stderr, 800)}` : '';
      throw new Error(`Umanitek Blackbox shim ${reason}${stderr}`);
    }

    let response: Record<string, unknown>;
    try {
      response = parseJsonResponse(result.stdout);
    } catch (parseError) {
      const stderr = result.stderr ? `: ${truncateText(result.stderr, 400)}` : '';
      throw new Error(`${errorMessage(parseError)}${stderr}`);
    }

    if (response.ok === false) {
      throw new Error(String(response.error ?? `Umanitek Blackbox shim exited with code ${result.code ?? 'unknown'}`));
    }

    return response;
  }
}
