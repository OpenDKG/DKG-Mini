// SPDX-License-Identifier: GPL-3.0-or-later
//
// Post-install, on-demand bootstrapper and supervisor for a local OriginTrail DKG V10 node
// (#219). A fresh install stays in ZERO-NETWORK STANDBY: the constructor records paths only,
// and `autoStartIfEnabled()` spawns nothing and touches no network unless the user opted in
// (`managedDkgNodeEnabled === 'true'`) AND the installed node entrypoint exists on disk.
// This preserves `api.privacy.no-outbound-on-first-run` and #116.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { ManagedDkgNodeState, ManagedDkgNodeStatus } from '@dkg-mini/shared';

/** The exact node package the bootstrapper installs into `<dataDir>/dkg-node`. */
export const DKG_NODE_PACKAGE = '@origintrail-official/dkg@10.1.3';

const DEFAULT_BACKOFF_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000];
const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024;
const PROBE_INTERVAL_MS = 400;
const PROBE_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 10_000;
const ENABLED_SETTING = 'managedDkgNodeEnabled';

/** Minimal settings-store surface the supervisor needs (sync or async implementations both work). */
export interface DkgNodeSupervisorStore {
  getSetting(key: string): Promise<string | undefined> | string | undefined;
  setSetting(key: string, value: string): Promise<void> | void;
}

export interface DkgNodeSupervisorOptions {
  dataDir: string;
  store: DkgNodeSupervisorStore;
  /** Base URL of the managed node's API; when omitted the node's own `api.port` file is used. */
  apiUrl?: string;
  /** Dynamic fallback URL consulted when neither explicit `apiUrl` nor `api.port` is available. */
  resolveConfiguredApiUrl?: () => string | undefined;
  spawnFn?: typeof spawn;
  probeFn?: (url: string) => Promise<boolean>;
  installFn?: (nodeDir: string, onProgress: (phase: string, pct: number) => void) => Promise<void>;
  backoffMs?: number[];
  maxLogBytes?: number;
  /** Overrides the installed node entrypoint (default `<nodeDir>/node_modules/@origintrail-official/dkg/dist/cli.js`). */
  entrypointPath?: string;
  logger?: { info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void };
  onReady?: () => void;
  /** Checks whether an external/shared local DKG node is already running and authorized. */
  checkExternalNode?: () => Promise<{ available: boolean; url?: string; version?: string }>;
}

export interface InstallAndStartOptions {
  tarballPath?: string;
  expectedSha256?: string;
}

function normalizeSha256(raw: string): string {
  return raw.trim().replace(/^sha256:/i, '').toLowerCase();
}

/** Quotes an argument for `cmd.exe /d /s /c "..."` so paths with spaces and trailing backslashes survive intact. */
export function quoteWindowsCmdArg(arg: string): string {
  const escaped = String(arg)
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/g, '$1$1');
  return `"${escaped}"`;
}

/** Builds a Windows `cmd.exe /d /s /c` spawn invocation without `shell: true` (`DEP0190`). */
export function buildWindowsCmdInvocation(
  command: string,
  args: readonly string[],
): { command: string; args: string[]; options: SpawnOptions } {
  const inner = [quoteWindowsCmdArg(command), ...args.map(quoteWindowsCmdArg)].join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${inner}"`],
    options: { shell: false, windowsVerbatimArguments: true },
  };
}

export class DkgNodeSupervisor {
  public readonly nodeDir: string;
  public readonly nodeHomeDir: string;
  public readonly logFilePath: string;

  private readonly store: DkgNodeSupervisorStore;
  private readonly apiUrl?: string;
  private readonly resolveConfiguredApiUrl?: () => string | undefined;
  private readonly spawnFn: typeof spawn;
  private readonly probeFn?: (url: string) => Promise<boolean>;
  private readonly installFn?: (nodeDir: string, onProgress: (phase: string, pct: number) => void) => Promise<void>;
  private readonly backoffMs: readonly number[];
  private readonly maxLogBytes: number;
  private readonly entrypoint: string;
  private readonly logger?: { info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void };
  private readonly onReady?: () => void;
  private readonly checkExternalNode?: () => Promise<{ available: boolean; url?: string; version?: string }>;

  private state: ManagedDkgNodeState = 'not_installed';
  private phase: string | undefined;
  private progressPct: number | undefined;
  private pid: number | undefined;
  private resolvedApiUrl: string | undefined;
  private version: string | undefined;
  private lastError: string | undefined;
  private updatedAt = new Date().toISOString();
  private enabledCached = false;

  private child: ChildProcess | undefined;
  /**
   * The most recently spawned managed-node child. Unlike `child`, this is NOT cleared by the
   * crash handler, so `stop()` can always land its `kill()` on the process the supervisor owns
   * even after an unexpected exit has already dropped `child` and armed a restart.
   */
  private lastChild: ChildProcess | undefined;
  private intentionalStop = false;
  private restartIndex = 0;
  private restartTimer: NodeJS.Timeout | undefined;
  private lateReadyTimer: NodeJS.Timeout | undefined;
  private installInFlight: Promise<void> | undefined;
  private launchInFlight: Promise<boolean> | undefined;

  constructor(options: DkgNodeSupervisorOptions) {
    // ZERO-NETWORK STANDBY: only record paths. No spawns, no fs probes, no installs, no mkdirs.
    this.nodeDir = path.join(options.dataDir, 'dkg-node');
    this.nodeHomeDir = path.join(options.dataDir, 'dkg-node-home');
    this.logFilePath = path.join(options.dataDir, 'logs', 'dkg-node.log');
    this.store = options.store;
    this.apiUrl = options.apiUrl;
    this.resolveConfiguredApiUrl = options.resolveConfiguredApiUrl;
    this.spawnFn = options.spawnFn ?? spawn;
    this.probeFn = options.probeFn;
    this.installFn = options.installFn;
    this.backoffMs = options.backoffMs && options.backoffMs.length > 0 ? options.backoffMs : DEFAULT_BACKOFF_MS;
    this.maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.entrypoint = options.entrypointPath ?? this.defaultEntrypoint();
    this.logger = options.logger;
    this.onReady = options.onReady;
    this.checkExternalNode = options.checkExternalNode;
  }

  private defaultEntrypoint(): string {
    return path.join(this.nodeDir, 'node_modules', '@origintrail-official', 'dkg', 'dist', 'cli.js');
  }

  private prepareRuntimeShimEnv(nodeDir: string): NodeJS.ProcessEnv {
    const shimDir = path.join(nodeDir, '.runtime-bin');
    fs.mkdirSync(shimDir, { recursive: true });
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(shimDir, 'node.cmd'), `@echo off\r\n"${process.execPath}" %*\r\n`);
    } else {
      const target = path.join(shimDir, 'node');
      try {
        fs.rmSync(target, { force: true });
        fs.symlinkSync(process.execPath, target, 'file');
      } catch {
        try {
          fs.writeFileSync(target, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
          fs.chmodSync(target, 0o755);
        } catch {
          // best effort: PATH prepending is still harmless without a working shim
        }
      }
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    env.PATH = shimDir + path.delimiter + (process.env.PATH ?? '');
    if (process.platform === 'win32' && process.env.Path !== undefined) {
      env.Path = shimDir + path.delimiter + process.env.Path;
    }
    return env;
  }

  private resolveNpmCliPath(): string | undefined {
    const isFile = (candidate: string): boolean => {
      try {
        return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    };

    const explicit = process.env.DKG_MINI_NPM_CLI?.trim();
    if (explicit && isFile(explicit)) return explicit;

    const execDir = path.dirname(process.execPath);
    const entryDir = process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : '';
    const extractedNpmDir = path.join(path.dirname(this.nodeDir), 'npm-runtime');
    const extractedNpmCli = path.join(extractedNpmDir, 'bin', 'npm-cli.js');

    const bundledCandidates = [
      extractedNpmCli,
      ...(entryDir
        ? [
            path.join(entryDir, '..', 'npm', 'bin', 'npm-cli.js'),
            path.join(entryDir, 'npm', 'bin', 'npm-cli.js'),
          ]
        : []),
    ];
    for (const candidate of bundledCandidates) {
      if (isFile(candidate)) return candidate;
    }

    const archiveCandidates = [
      process.env.DKG_MINI_NPM_ARCHIVE?.trim() ?? '',
      ...(entryDir
        ? [
            path.join(entryDir, '..', 'npm-runtime.tar.gz'),
            path.join(entryDir, 'npm-runtime.tar.gz'),
          ]
        : []),
      path.join(execDir, 'resources', 'daemon', 'npm-runtime.tar.gz'),
      path.join(execDir, '..', 'resources', 'daemon', 'npm-runtime.tar.gz'),
    ].filter((entry) => entry.length > 0);

    for (const archive of archiveCandidates) {
      if (!isFile(archive)) continue;
      try {
        const tmpDir = `${extractedNpmDir}.tmp-${process.pid}`;
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.mkdirSync(tmpDir, { recursive: true });
        execFileSync('tar', ['-xzf', archive, '-C', tmpDir], {
          stdio: 'pipe',
          timeout: 60_000,
          windowsHide: true,
        });
        if (isFile(path.join(tmpDir, 'bin', 'npm-cli.js'))) {
          fs.rmSync(extractedNpmDir, { recursive: true, force: true });
          fs.renameSync(tmpDir, extractedNpmDir);
          if (isFile(extractedNpmCli)) return extractedNpmCli;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (err) {
        this.appendLog(
          `Failed to unpack bundled npm runtime from ${archive}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    const execCandidates = [
      path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ];
    for (const candidate of execCandidates) {
      if (isFile(candidate)) return candidate;
    }

    const pathValue = process.env.PATH ?? process.env.Path ?? '';
    for (const dir of pathValue.split(path.delimiter).filter((entry) => entry.length > 0)) {
      const roots = [dir];
      try {
        const real = fs.realpathSync(dir);
        if (real && real !== dir) roots.push(real);
      } catch {
        // ignore unresolvable PATH entry
      }
      for (const root of roots) {
        const fromPath = [
          path.join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
          path.join(root, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ];
        for (const candidate of fromPath) {
          if (isFile(candidate)) return candidate;
        }
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Rotating log writer
  // ---------------------------------------------------------------------------

  /** Appends node/npm output to the log file, rotating once to `.1` when the cap would be exceeded. */
  private appendLog(text: string): void {
    try {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
      const buf = Buffer.from(text, 'utf8');
      let size = 0;
      try {
        size = fs.statSync(this.logFilePath).size;
      } catch {
        size = 0;
      }
      if (size + buf.length > this.maxLogBytes) this.rotateLog();
      fs.appendFileSync(this.logFilePath, buf);
    } catch (err) {
      this.logger?.warn('managed DKG node log write failed', err);
    }
  }

  private rotateLog(): void {
    const rotated = `${this.logFilePath}.1`;
    try {
      if (fs.existsSync(rotated)) fs.rmSync(rotated, { force: true });
      fs.renameSync(this.logFilePath, rotated);
    } catch {
      // Windows cannot rename over an existing file: copy, then remove the original.
      try {
        fs.copyFileSync(this.logFilePath, rotated);
        fs.rmSync(this.logFilePath, { force: true });
      } catch (err) {
        this.logger?.warn('managed DKG node log rotation failed', err);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Settings helpers
  // ---------------------------------------------------------------------------

  private async getEnabled(): Promise<boolean> {
    const raw = await this.store.getSetting(ENABLED_SETTING);
    const enabled = raw === 'true';
    this.enabledCached = enabled;
    return enabled;
  }

  /** Sync view of the enabled flag: uses the store directly when it is synchronous, else the cache. */
  private readEnabledSync(): boolean {
    try {
      const raw = this.store.getSetting(ENABLED_SETTING);
      if (typeof raw === 'string') {
        this.enabledCached = raw === 'true';
      } else if (raw && typeof (raw as { then?: unknown }).then === 'function') {
        void (raw as Promise<string | undefined>)
          .then((v) => {
            this.enabledCached = v === 'true';
          })
          .catch(() => {});
      }
    } catch {
      // keep the cached value
    }
    return this.enabledCached;
  }

  private touch(): void {
    this.updatedAt = new Date().toISOString();
  }

  // ---------------------------------------------------------------------------
  // Zero-network standby autostart
  // ---------------------------------------------------------------------------

  /**
   * Starts the managed node only when the user previously opted in AND the entrypoint exists.
   * On a fresh install this returns without a single spawn, fs probe or network call.
   */
  public async autoStartIfEnabled(): Promise<void> {
    try {
      const enabled = await this.getEnabled();
      if (enabled !== true) return;
      if (!fs.existsSync(this.entrypoint)) return;
      await this.launchAndProbe();
    } catch (err) {
      this.logger?.error('managed DKG node auto-start failed', err);
    }
  }

  // ---------------------------------------------------------------------------
  // Install (checksum-verified, single-flight) + start
  // ---------------------------------------------------------------------------

  /** Single-flight: concurrent callers await the same in-flight install/start run. */
  public installAndStart(opts: InstallAndStartOptions = {}): Promise<void> {
    if (this.installInFlight) return this.installInFlight;
    this.installInFlight = this.doInstallAndStart(opts).finally(() => {
      this.installInFlight = undefined;
    });
    return this.installInFlight;
  }

  private async doInstallAndStart(opts: InstallAndStartOptions): Promise<void> {
    const tarball = opts.tarballPath?.trim() || process.env.DKG_NODE_TARBALL?.trim() || undefined;
    const expected = opts.expectedSha256?.trim() || process.env.DKG_NODE_SHA256?.trim() || undefined;

    // Fail closed: a tarball without a hash (or a hash without a tarball) is a configuration
    // error, never a reason to install unverified bits.
    if (tarball || expected) {
      if (!tarball || !expected) {
        this.failClosed(
          `Checksum verification requires both a tarball and a SHA-256 hash (got ${
            tarball ? 'tarball only' : 'hash only'
          }); refusing to install`,
        );
      }
      let actual: string;
      try {
        actual = await this.hashFile(tarball!);
      } catch (err) {
        this.failClosed(`Could not read node tarball ${tarball}: ${(err as Error).message}`);
      }
      if (actual !== normalizeSha256(expected!)) {
        this.failClosed(
          `SHA-256 mismatch for ${tarball}: expected ${normalizeSha256(expected!)}, got ${actual}; refusing to install`,
        );
      }
      this.logger?.info(`Verified managed DKG node tarball ${tarball} (sha256 ${actual})`);
    }

    if (!tarball && !expected && (await this.adoptExistingNodeIfAvailable())) {
      await this.store.setSetting(ENABLED_SETTING, 'true');
      this.enabledCached = true;
      return;
    }

    this.state = 'installing';
    this.phase = 'installing';
    this.progressPct = 0;
    this.lastError = undefined;
    this.touch();
    try {
      const pkgSpec = tarball ?? DKG_NODE_PACKAGE;
      const install =
        this.installFn ??
        ((nodeDir: string, onProgress: (phase: string, pct: number) => void) =>
          this.defaultInstall(nodeDir, onProgress, pkgSpec));
      await install(this.nodeDir, (phase, pct) => {
        this.phase = phase;
        this.progressPct = pct;
        this.touch();
      });
    } catch (err) {
      this.state = 'error';
      this.lastError = `Managed DKG node install failed: ${(err as Error).message}`;
      this.phase = undefined;
      this.progressPct = undefined;
      this.touch();
      this.logger?.error(this.lastError);
      throw err;
    }

    if (!fs.existsSync(this.entrypoint)) {
      this.state = 'error';
      this.lastError = `Install finished but the node entrypoint is missing at ${this.entrypoint}`;
      this.phase = undefined;
      this.progressPct = undefined;
      this.touch();
      throw new Error(this.lastError);
    }

    this.phase = 'installed';
    this.progressPct = 100;
    this.touch();

    await this.store.setSetting(ENABLED_SETTING, 'true');
    this.enabledCached = true;

    await this.launchAndProbe();
  }

  /** Sets the error state and rejects; never spawns anything. */
  private failClosed(message: string): never {
    this.state = 'error';
    this.lastError = message;
    this.phase = undefined;
    this.progressPct = undefined;
    this.touch();
    this.logger?.error(message);
    throw new Error(message);
  }

  private hashFile(file: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(file);
      stream.on('data', (chunk) => hash.update(chunk as Buffer));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  /** Default installer: `npm --prefix <nodeDir> install --omit=dev --no-audit --no-fund <pkg>`, hidden window, piped into the rotating log. */
  private defaultInstall(
    nodeDir: string,
    onProgress: (phase: string, pct: number) => void,
    pkgSpec = DKG_NODE_PACKAGE,
  ): Promise<void> {
    fs.mkdirSync(nodeDir, { recursive: true });
    const packageJsonPath = path.join(nodeDir, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
      try {
        fs.writeFileSync(packageJsonPath, `${JSON.stringify({ private: true }, null, 2)}\n`);
      } catch {
        // best effort: npm can still install without a package.json
      }
    }
    if (!fs.existsSync(this.entrypoint) && fs.existsSync(path.join(nodeDir, 'node_modules'))) {
      try {
        fs.rmSync(path.join(nodeDir, 'node_modules'), { recursive: true, force: true });
      } catch {
        // best effort
      }
    }

    return new Promise<void>((resolve, reject) => {
      onProgress('downloading-packages', 10);
      const installEnv = this.prepareRuntimeShimEnv(nodeDir);
      const args = ['--prefix', nodeDir, 'install', '--omit=dev', '--no-audit', '--no-fund', pkgSpec];
      const stderrTail: string[] = [];
      let settled = false;

      const tail = (): string => (stderrTail.length > 0 ? stderrTail[stderrTail.length - 1]! : '');
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        if (err) {
          reject(err);
        } else {
          onProgress('packages-installed', 90);
          resolve();
        }
      };

      const run = (cmd: string, argv: string[], extra: SpawnOptions = {}): ChildProcess => {
        const child = this.spawnFn(cmd, argv, {
          cwd: nodeDir,
          env: installEnv,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...extra,
        });
        child.stdout?.on('data', (chunk) => this.appendLog(String(chunk)));
        child.stderr?.on('data', (chunk) => {
          const text = String(chunk);
          this.appendLog(text);
          for (const line of text.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            stderrTail.push(trimmed);
            if (stderrTail.length > 20) stderrTail.shift();
          }
        });
        return child;
      };

      const npmCli = this.resolveNpmCliPath();
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const primary = npmCli
        ? run(process.execPath, [npmCli, ...args])
        : process.platform === 'win32'
          ? (() => {
              const win = buildWindowsCmdInvocation(npmCmd, args);
              return run(win.command, win.args, win.options);
            })()
          : run(npmCmd, args);

      primary.on('error', (err) => {
        // npm missing from PATH: fall back to the npm-cli.js shipped with this runtime.
        const npmCliFallbackPath = path.join(
          path.dirname(process.execPath),
          'node_modules',
          'npm',
          'bin',
          'npm-cli.js',
        );
        if (!settled && fs.existsSync(npmCliFallbackPath)) {
          const retry = run(process.execPath, [npmCliFallbackPath, ...args]);
          retry.on('error', (e2) => finish(new Error(`npm install failed to start: ${e2.message}`)));
          retry.on('exit', (code) => {
            if (code === 0) {
              finish();
              return;
            }
            const tailLine = tail();
            finish(new Error(`npm install exited with code ${code ?? 'null'}${tailLine ? `: ${tailLine}` : ''}`));
          });
          return;
        }
        finish(new Error(`npm install failed to start: ${err.message}`));
      });
      primary.on('exit', (code) => {
        if (code === 0) {
          finish();
          return;
        }
        const tailLine = tail();
        finish(new Error(`npm install exited with code ${code ?? 'null'}${tailLine ? `: ${tailLine}` : ''}`));
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Start / probe / crash backoff
  // ---------------------------------------------------------------------------

  /** No-op fast-fail when the node is not installed; otherwise launches and probes readiness. */
  public async start(): Promise<boolean> {
    if (!fs.existsSync(this.entrypoint)) {
      this.logger?.warn(`Managed DKG node is not installed at ${this.entrypoint}; start is a no-op`);
      return false;
    }
    if (this.launchInFlight) {
      return this.launchInFlight;
    }
    if (this.child) {
      if (this.state === 'error' && (await this.probeOnce())) {
        this.markRunning();
        return true;
      }
      this.logger?.info('Managed DKG node is already running');
      return this.state === 'running';
    }
    this.restartIndex = 0;
    const ok = await this.launchAndProbe();
    if (ok) {
      await this.store.setSetting(ENABLED_SETTING, 'true');
      this.enabledCached = true;
    }
    return ok;
  }

  private clearLateReadyTimer(): void {
    if (this.lateReadyTimer) {
      clearInterval(this.lateReadyTimer);
      this.lateReadyTimer = undefined;
    }
  }

  private async probeOnce(): Promise<boolean> {
    const url = this.resolveApiUrl();
    try {
      return this.probeFn ? await this.probeFn(url) : await this.defaultProbe(url);
    } catch {
      return false;
    }
  }

  private markRunning(): void {
    this.clearLateReadyTimer();
    this.state = 'running';
    this.phase = undefined;
    this.progressPct = undefined;
    this.resolvedApiUrl = this.resolveApiUrl();
    this.lastError = undefined;
    this.touch();
    this.logger?.info(`Managed DKG node is running (pid ${this.pid})`);
    this.onReady?.();
  }

  private startLateReadyWatcher(child: ChildProcess): void {
    this.clearLateReadyTimer();
    this.lateReadyTimer = setInterval(() => {
      if (this.intentionalStop || this.child !== child || child.exitCode !== null) {
        this.clearLateReadyTimer();
        return;
      }
      void this.probeOnce()
        .then((ok) => {
          if (ok && !this.intentionalStop && this.child === child && child.exitCode === null) {
            this.markRunning();
          }
        })
        .catch(() => {});
    }, 2_000);
    this.lateReadyTimer.unref?.();
  }

  private launchAndProbe(): Promise<boolean> {
    if (this.launchInFlight) return this.launchInFlight;
    this.launchInFlight = this.doLaunchAndProbe().finally(() => {
      this.launchInFlight = undefined;
    });
    return this.launchInFlight;
  }

  private async adoptExistingNodeIfAvailable(): Promise<boolean> {
    if (!this.checkExternalNode) return false;
    let existing: { available: boolean; url?: string; version?: string };
    try {
      existing = await this.checkExternalNode();
    } catch {
      return false;
    }
    if (!existing?.available) return false;
    this.clearLateReadyTimer();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    this.state = 'running';
    this.phase = undefined;
    this.progressPct = undefined;
    this.pid = undefined;
    this.resolvedApiUrl = existing.url ?? this.resolveApiUrl();
    if (existing.version) this.version = existing.version;
    this.lastError = undefined;
    this.touch();
    this.logger?.info(`Reusing existing local DKG node at ${this.resolvedApiUrl}`);
    this.onReady?.();
    return true;
  }

  private async doLaunchAndProbe(): Promise<boolean> {
    this.clearLateReadyTimer();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    this.intentionalStop = false;
    if (await this.adoptExistingNodeIfAvailable()) {
      return true;
    }
    this.state = 'starting';
    this.phase = 'starting';
    this.progressPct = undefined;
    this.touch();

    this.ensureNodeConfig();
    const child = this.spawnFn(process.execPath, [this.entrypoint, 'start', '--foreground'], {
      env: { ...this.prepareRuntimeShimEnv(this.nodeDir), DKG_HOME: this.nodeHomeDir },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    // Remember the child even after an unexpected exit clears `child`, so stop()/close() can
    // always land their kill() on the process this supervisor owns.
    this.lastChild = child;
    this.pid = child.pid;
    child.stdout?.on('data', (chunk) => this.appendLog(String(chunk)));
    child.stderr?.on('data', (chunk) => this.appendLog(String(chunk)));
    child.on('error', (err) => {
      this.appendLog(`[supervisor] spawn error: ${err.message}\n`);
      if (this.child === child) {
        this.child = undefined;
        this.pid = undefined;
      }
      this.state = 'error';
      this.lastError = `Failed to start the managed DKG node: ${err.message}`;
      this.touch();
    });
    child.on('exit', (code, signal) => this.onChildExit(child, code, signal));

    const ready = await this.waitForReady();
    if (ready) {
      this.markRunning();
      return true;
    }
    // stop()/close() won the race while the probe was pending: leave the state they set.
    if (this.intentionalStop) return false;
    if (this.child) {
      // Still alive but not ready within the probe window; keep watching in background.
      this.state = 'error';
      this.lastError = `Managed DKG node did not report ready within ${PROBE_TIMEOUT_MS}ms`;
      this.touch();
      this.startLateReadyWatcher(this.child);
    } else {
      this.state = 'error';
      this.lastError = this.lastError ?? 'Managed DKG node exited before becoming ready';
      this.touch();
    }
    return false;
  }

  private async waitForReady(): Promise<boolean> {
    const deadline = Date.now() + PROBE_TIMEOUT_MS;
    for (;;) {
      if (!this.child || this.intentionalStop) return false;
      if (Date.now() >= deadline) return false;
      const url = this.resolveApiUrl();
      let ok = false;
      try {
        ok = this.probeFn ? await this.probeFn(url) : await this.defaultProbe(url);
      } catch {
        ok = false;
      }
      if (ok) return true;
      await this.sleep(PROBE_INTERVAL_MS);
    }
  }

  private ensureNodeConfig(): void {
    fs.mkdirSync(this.nodeHomeDir, { recursive: true });
    const configJson = path.join(this.nodeHomeDir, 'config.json');
    const configYaml = path.join(this.nodeHomeDir, 'config.yaml');
    if (fs.existsSync(configJson) || fs.existsSync(configYaml)) return;
    try {
      fs.writeFileSync(
        configJson,
        `${JSON.stringify(
          { name: 'dkg-mini-local', apiPort: 9200, listenPort: 0, nodeRole: 'edge' },
          null,
          2,
        )}\n`,
      );
    } catch (err) {
      this.logger?.warn('managed DKG node config write failed', err);
    }
  }

  /** Base API URL: explicit option, else `api.port` in `nodeHomeDir`, else dynamic configured URL, else default. */
  private resolveApiUrl(): string {
    if (this.apiUrl) return this.apiUrl;
    try {
      const port = Number.parseInt(
        fs.readFileSync(path.join(this.nodeHomeDir, 'api.port'), 'utf8').trim(),
        10,
      );
      if (Number.isInteger(port) && port > 0 && port < 65536) return `http://127.0.0.1:${port}`;
    } catch {
      // no port file yet
    }
    const configured = this.resolveConfiguredApiUrl?.()?.trim();
    if (configured) return configured;
    return 'http://127.0.0.1:9200';
  }

  /** Default readiness probe: `GET <apiUrl>/api/status`, capturing the node version when present. */
  private async defaultProbe(url: string): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    timer.unref();
    let authorization: string | undefined;
    try {
      const raw = fs.readFileSync(path.join(this.nodeHomeDir, 'auth.token'), 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        authorization = `Bearer ${trimmed}`;
        break;
      }
    } catch {
      // no auth token file
    }
    try {
      const res = await fetch(`${url.replace(/\/+$/, '')}/api/status`, {
        signal: controller.signal,
        ...(authorization ? { headers: { Authorization: authorization } } : {}),
      });
      if (!res.ok) return false;
      const body = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      if (body && typeof body.version === 'string') this.version = body.version;
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private onChildExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    this.appendLog(`[supervisor] node process exited (code=${code ?? 'null'} signal=${signal ?? 'null'})\n`);
    if (this.child === child) {
      this.clearLateReadyTimer();
      this.child = undefined;
      this.pid = undefined;
    }
    if (this.intentionalStop) return;
    if (this.state !== 'running' && this.state !== 'starting') return;
    // Never throw out of a background tick handler.
    void this.scheduleRestart(code, signal).catch(() => {});
  }

  private async scheduleRestart(code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    const enabled = await this.getEnabled();
    if (!enabled) {
      this.state = 'stopped';
      this.touch();
      return;
    }
    const index = Math.min(this.restartIndex, this.backoffMs.length - 1);
    const waitMs = this.backoffMs[index] ?? DEFAULT_BACKOFF_MS[0];
    this.restartIndex = Math.min(this.restartIndex + 1, this.backoffMs.length - 1);
    this.state = 'error';
    this.lastError = `Managed DKG node exited unexpectedly (code=${code ?? 'null'} signal=${
      signal ?? 'null'
    }); auto-restarting in ${waitMs}ms`;
    this.touch();
    this.logger?.warn(this.lastError);

    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void (async () => {
        if (this.intentionalStop || this.child) return;
        if (!fs.existsSync(this.entrypoint)) return;
        try {
          await this.launchAndProbe();
        } catch (err) {
          this.logger?.error('managed DKG node auto-restart failed', err);
        }
      })();
    }, waitMs);
    this.restartTimer.unref();
  }

  // ---------------------------------------------------------------------------
  // Stop / repair / close / status
  // ---------------------------------------------------------------------------

  /** Kills the child cleanly (SIGKILL fallback), clears timers, opts the user out. */
  public async stop(): Promise<void> {
    this.killChild();
    await this.store.setSetting(ENABLED_SETTING, 'false');
    this.enabledCached = false;
    this.state = 'stopped';
    this.phase = undefined;
    this.progressPct = undefined;
    this.touch();
    this.logger?.info('Managed DKG node stopped and disabled');
  }

  /** Restarts the managed node when it is enabled (or force-enabled on manual repair) and installed; reports whether it reached running. */
  public async repair(options: { forceEnable?: boolean } = {}): Promise<boolean> {
    if (this.installInFlight || this.state === 'installing') {
      if (options.forceEnable) {
        await this.installInFlight?.catch(() => undefined);
        return this.state === 'running';
      }
      return false;
    }
    if (
      this.launchInFlight ||
      (this.state === 'starting' && this.child && this.child.exitCode === null)
    ) {
      if (options.forceEnable) {
        return (await this.launchInFlight?.catch(() => false)) ?? this.state === 'running';
      }
      return false;
    }
    let enabled = await this.getEnabled();
    if (!enabled) {
      if (options.forceEnable) {
        if (await this.adoptExistingNodeIfAvailable()) {
          await this.store.setSetting(ENABLED_SETTING, 'true');
          this.enabledCached = true;
          return true;
        }
        if (!fs.existsSync(this.entrypoint)) {
          return false;
        }
        await this.store.setSetting(ENABLED_SETTING, 'true');
        this.enabledCached = true;
        enabled = true;
      } else {
        return false;
      }
    }
    if (!this.child && (await this.adoptExistingNodeIfAvailable())) {
      return true;
    }
    if (!fs.existsSync(this.entrypoint)) {
      try {
        await this.installAndStart();
        return this.getStatus().state === 'running';
      } catch (err) {
        this.state = 'error';
        this.lastError = `Managed DKG node repair failed: ${(err as Error).message}`;
        this.touch();
        this.logger?.error(this.lastError);
        return false;
      }
    }
    if (this.child && this.child.exitCode === null && (await this.probeOnce())) {
      this.markRunning();
      return true;
    }
    this.killChild();
    try {
      return await this.launchAndProbe();
    } catch (err) {
      this.state = 'error';
      this.lastError = `Managed DKG node repair failed: ${(err as Error).message}`;
      this.touch();
      this.logger?.error(this.lastError);
      return false;
    }
  }

  /** Daemon shutdown: stops the child and clears timers WITHOUT changing the enabled setting. */
  public async close(): Promise<void> {
    this.killChild();
    this.state = 'stopped';
    this.touch();
  }

  /**
   * Kills whatever managed-node child the supervisor currently holds — including the most recent
   * one even if an unexpected exit already cleared `child` and armed a restart — and clears any
   * pending restart timer. Safe to call when nothing is running.
   */
  private killChild(): void {
    this.intentionalStop = true;
    this.clearLateReadyTimer();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const child = this.child ?? this.lastChild;
    this.child = undefined;
    this.lastChild = undefined;
    this.pid = undefined;
    if (!child) return;
    try {
      child.kill();
    } catch {
      // already dead
    }
    // Only arm the SIGKILL escalation for a process that is still alive after the polite kill.
    if (child.exitCode === null) {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already dead
        }
      }, KILL_GRACE_MS);
      killTimer.unref();
      child.once('exit', () => clearTimeout(killTimer));
    }
  }

  public getStatus(): ManagedDkgNodeStatus {
    const installed = fs.existsSync(this.entrypoint);
    return {
      state: this.state === 'not_installed' && installed ? 'stopped' : this.state,
      enabled: this.readEnabledSync(),
      installed,
      ...(this.phase ? { phase: this.phase } : {}),
      ...(typeof this.progressPct === 'number' ? { progressPct: this.progressPct } : {}),
      ...(this.pid ? { pid: this.pid } : {}),
      ...(this.resolvedApiUrl ? { apiUrl: this.resolvedApiUrl } : {}),
      ...(this.version ? { version: this.version } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      nodeDir: this.nodeDir,
      nodeHomeDir: this.nodeHomeDir,
      updatedAt: this.updatedAt,
    };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms) as NodeJS.Timeout & { unref?: () => void };
      timer.unref?.();
    });
  }
}
