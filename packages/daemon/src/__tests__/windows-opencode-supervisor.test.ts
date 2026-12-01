// SPDX-License-Identifier: GPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  discoverLocalOpenCodeBinary,
  resolveOpenCodeSpawnTarget,
  unwrapWindowsCmdWrapper,
} from '../ai/opencode-discovery.js';
import {
  DkgNodeSupervisor,
  buildWindowsCmdInvocation,
  quoteWindowsCmdArg,
} from '../dkg/node-supervisor.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'dkg-win-oc-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Windows OpenCode wrapper unwrapping and spawn safety', () => {
  it('unwraps npm .cmd wrappers pointing to a native .exe with shell:false', () => {
    const dir = createTempDir();
    const binDir = path.join(dir, 'node_modules', '@opencode', 'cli', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const exePath = path.join(binDir, 'opencode.exe');
    fs.writeFileSync(exePath, 'MZ', 'utf8');

    const cmdPath = path.join(dir, 'opencode.cmd');
    fs.writeFileSync(
      cmdPath,
      '@SETLOCAL\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*\r\n',
      'utf8',
    );

    const unwrapped = unwrapWindowsCmdWrapper(cmdPath);
    expect(unwrapped).toEqual({ command: exePath, prefixArgs: [] });

    const target = resolveOpenCodeSpawnTarget(
      cmdPath,
      ['run', '--format', 'json', 'hello & echo pwned > out'],
      { platform: 'win32' },
    );
    expect(target.command).toBe(exePath);
    expect(target.args).toEqual(['run', '--format', 'json', 'hello & echo pwned > out']);
    expect(target.options.shell).toBe(false);
  });

  it('unwraps npm .cmd wrappers pointing to a Node .js entrypoint and preserves metacharacters without shell:true', () => {
    const dir = createTempDir('dkg win opencode ');
    const binDir = path.join(dir, 'node_modules', 'opencode-ai', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const jsPath = path.join(binDir, 'opencode.js');
    fs.writeFileSync(
      jsPath,
      'console.log(JSON.stringify(process.argv.slice(2)));\n',
      'utf8',
    );

    const cmdPath = path.join(dir, 'opencode.cmd');
    fs.writeFileSync(
      cmdPath,
      '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\opencode-ai\\bin\\opencode.js" %*\r\n',
      'utf8',
    );

    const target = resolveOpenCodeSpawnTarget(
      cmdPath,
      ['run', '--format', 'json', 'prompt & echo BAD | dir > leaked.txt %USERNAME%'],
      { platform: 'win32', nodePath: process.execPath },
    );
    expect(target.command).toBe(process.execPath);
    expect(target.args).toEqual([
      jsPath,
      'run',
      '--format',
      'json',
      'prompt & echo BAD | dir > leaked.txt %USERNAME%',
    ]);
    expect(target.options.shell).toBe(false);

    const runRes = spawnSync(target.command, target.args, {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
      ...target.options,
    });
    expect(runRes.status).toBe(0);
    expect(JSON.parse(runRes.stdout.trim())).toEqual([
      'run',
      '--format',
      'json',
      'prompt & echo BAD | dir > leaked.txt %USERNAME%',
    ]);
    expect(fs.existsSync(path.join(dir, 'leaked.txt'))).toBe(false);
  });

  it('falls back for opaque custom .cmd shims to cmd.exe /d /s /c with windowsVerbatimArguments:true and shell:false', () => {
    const dir = createTempDir('opaque cmd dir ');
    const jsPath = path.join(dir, 'custom.cjs');
    fs.writeFileSync(jsPath, 'console.log(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
    const cmdPath = path.join(dir, 'fake-opencode.cmd');
    fs.writeFileSync(cmdPath, `@"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');

    const target = resolveOpenCodeSpawnTarget(cmdPath, ['run', 'hello world & safe'], {
      platform: 'win32',
    });
    expect(target.options.shell).toBe(false);
    expect(target.options.windowsVerbatimArguments).toBe(true);
    expect(target.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);

    if (process.platform === 'win32') {
      const runRes = spawnSync(target.command, target.args, {
        cwd: dir,
        encoding: 'utf8',
        windowsHide: true,
        ...target.options,
      });
      expect(runRes.status).toBe(0);
      expect(JSON.parse(runRes.stdout.trim())).toEqual(['run', 'hello world & safe']);
    }
  });

  it('ignores extensionless POSIX shims on Windows and unwraps npm .cmd -> .exe during discovery', async () => {
    if (process.platform !== 'win32') return;
    const dir = createTempDir();
    const pathDir = path.join(dir, 'path-bin');
    const appData = path.join(dir, 'roaming');
    const npmDir = path.join(appData, 'npm');
    const nativeExeDir = path.join(npmDir, 'node_modules', '@opencode', 'cli', 'bin');
    fs.mkdirSync(pathDir, { recursive: true });
    fs.mkdirSync(nativeExeDir, { recursive: true });

    // Extensionless POSIX shim on PATH + .cmd shim in APPDATA\npm
    fs.writeFileSync(path.join(pathDir, 'opencode'), '#!/bin/sh\necho shim\n', 'utf8');
    const nativeExe = path.join(nativeExeDir, 'opencode.exe');
    fs.writeFileSync(nativeExe, 'MZ', 'utf8');
    const npmCmd = path.join(npmDir, 'opencode.cmd');
    fs.writeFileSync(
      npmCmd,
      '@SETLOCAL\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*\r\n',
      'utf8',
    );

    const found = await discoverLocalOpenCodeBinary({
      env: {
        PATH: pathDir,
        Path: pathDir,
        LOCALAPPDATA: path.join(dir, 'local-missing'),
        APPDATA: appData,
      },
      homeDir: path.join(dir, 'home-missing'),
      allowProcessScan: false,
    });
    expect(found).toBe(nativeExe);

    await expect(discoverLocalOpenCodeBinary({ env: { OPENCODE_BIN: 'none' } })).resolves.toBeUndefined();
  });
});

describe('DkgNodeSupervisor dynamic API URL resolution and Windows spaced-path quoting', () => {
  it('prefers nodeHomeDir/api.port and consults resolveConfiguredApiUrl dynamically when api.port is absent', async () => {
    const dir = createTempDir();
    let configuredUrl: string | undefined = 'http://127.0.0.1:9200';
    const settings = new Map<string, string>([['managedDkgNodeEnabled', 'true']]);
    const entrypointPath = path.join(dir, 'dkg-node', 'node_modules', '@origintrail-official', 'dkg', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(entrypointPath), { recursive: true });
    fs.writeFileSync(entrypointPath, 'setTimeout(() => {}, 1000);\n', 'utf8');

    const probedUrls: string[] = [];
    const probeFn = vi.fn(async (url: string) => {
      probedUrls.push(url);
      return probedUrls.length >= 3;
    });

    const fakeChild = {
      pid: 4242,
      exitCode: null,
      stdout: null,
      stderr: null,
      on: vi.fn(),
      once: vi.fn(),
      kill: vi.fn(),
    } as any;

    const sup = new DkgNodeSupervisor({
      dataDir: dir,
      entrypointPath,
      store: {
        getSetting: (k) => settings.get(k),
        setSetting: (k, v) => {
          settings.set(k, v);
        },
      },
      resolveConfiguredApiUrl: () => configuredUrl,
      spawnFn: vi.fn(() => fakeChild) as any,
      probeFn,
    });

    // Update configured URL after construction (simulating settings change before api.port exists),
    // then materialize api.port to confirm it overrides even default-like settings URLs.
    setTimeout(() => {
      configuredUrl = 'http://127.0.0.1:9333';
    }, 50);
    setTimeout(() => {
      fs.mkdirSync(sup.nodeHomeDir, { recursive: true });
      fs.writeFileSync(path.join(sup.nodeHomeDir, 'api.port'), '9444\n', 'utf8');
    }, 550);

    const started = await sup.start();
    expect(started).toBe(true);
    expect(probedUrls[0]).toBe('http://127.0.0.1:9200');
    expect(probedUrls).toContain('http://127.0.0.1:9333');
    expect(sup.getStatus().apiUrl).toBe('http://127.0.0.1:9444');
    await sup.close();
  });

  it('quotes Windows cmd.exe arguments safely so spaced nodeDir --prefix paths stay intact', () => {
    expect(quoteWindowsCmdArg('C:\\Program Files\\dkg space dir\\')).toBe(
      '"C:\\Program Files\\dkg space dir\\\\"',
    );
    const inv = buildWindowsCmdInvocation('npm.cmd', [
      '--prefix',
      'C:\\Users\\test\\dkg space dir\\dkg-node',
      'install',
    ]);
    expect(inv.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(inv.options.windowsVerbatimArguments).toBe(true);
    expect(inv.options.shell).toBe(false);

    if (process.platform === 'win32') {
      const dir = createTempDir('dkg space dir ');
      const echoJs = path.join(dir, 'echo.cjs');
      fs.writeFileSync(echoJs, 'console.log(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
      const shimCmd = path.join(dir, 'fake-npm.cmd');
      fs.writeFileSync(shimCmd, `@"${process.execPath}" "${echoJs}" %*\r\n`, 'utf8');

      const spacedNodeDir = path.join(dir, 'dkg space dir', 'dkg-node');
      const win = buildWindowsCmdInvocation(shimCmd, ['--prefix', spacedNodeDir, 'install']);
      const res = spawnSync(win.command, win.args, {
        encoding: 'utf8',
        windowsHide: true,
        ...win.options,
      });
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout.trim())).toEqual(['--prefix', spacedNodeDir, 'install']);
    }
  });
});
