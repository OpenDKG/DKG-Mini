#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Installed-app smoke test for CI runners (Windows NSIS, Ubuntu .deb under Xvfb, macOS .app).
// Installs the built artifact, launches it with no config, and checks: daemon healthy, main window,
// the UI connected to the daemon, a note round-trip, 60 s idle (RSS/CPU of shell, webview, daemon),
// crash restart, single instance, quit with no orphans, uninstall leftovers, and that user data
// survives uninstall + reinstall. Prints a Markdown table to $GITHUB_STEP_SUMMARY.
// Usage: node scripts/smoke-installed.mjs [bundleDir] [idleSeconds]

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const bundleDir = path.resolve(process.argv[2] ?? 'src-tauri/target/release/bundle');
const IDLE_S = Number(process.argv[3] ?? 60);
const platform = process.platform;
const isWin = platform === 'win32';
const isMac = platform === 'darwin';
const IDENTIFIER = 'org.origintrail.dkgmini';
const PRODUCT_NAMES = ['DKG Sidekick', 'DKG Mini'];
const SIDECAR = isWin ? 'dkg-mini-daemon.exe' : 'dkg-mini-daemon';
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-smoke-'));

const checks = [];
const metrics = {};
const notes = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`[smoke] ${m}`);

function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

function ps(script) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
}

async function until(fn, timeoutMs, stepMs = 100) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      // retry
    }
    await sleep(stepMs);
  }
  return null;
}

function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out.push(p);
    if (e.isDirectory()) out.push(...walk(p));
  }
  return out;
}

const fileSize = (p) => fs.statSync(p).size;
const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1);
const find = (dir, re) => walk(dir).filter((p) => re.test(path.basename(p)));

function dataDir() {
  if (isWin) return path.join(process.env.LOCALAPPDATA, IDENTIFIER);
  if (isMac) return path.join(os.homedir(), 'Library', 'Application Support', IDENTIFIER);
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), IDENTIFIER);
}

// ---------------------------------------------------------------- install / uninstall

function installers() {
  if (isWin) {
    const nsis = find(path.join(bundleDir, 'nsis'), /-setup\.exe$/)[0];
    const msi = find(path.join(bundleDir, 'msi'), /\.msi$/)[0];
    return { primary: nsis, sizes: { 'NSIS .exe': nsis, MSI: msi } };
  }
  if (isMac) {
    const app = find(path.join(bundleDir, 'macos'), /\.app$/)[0];
    const dmg = find(path.join(bundleDir, 'dmg'), /\.dmg$/)[0];
    return { primary: app, sizes: { DMG: dmg } };
  }
  const deb = find(path.join(bundleDir, 'deb'), /\.deb$/)[0];
  const rpm = find(path.join(bundleDir, 'rpm'), /\.rpm$/)[0];
  const appimage = find(path.join(bundleDir, 'appimage'), /\.AppImage$/)[0];
  return { primary: deb, sizes: { '.deb': deb, '.rpm': rpm, AppImage: appimage } };
}

function install(artifact) {
  if (isWin) {
    run(artifact, ['/S'], { timeout: 180_000 });
    const roots = [
      // Install dir follows tauri.conf.json productName ('DKG Sidekick' since the rebrand; 'DKG Mini' before).
      ...PRODUCT_NAMES.flatMap((name) => [
        path.join(process.env.LOCALAPPDATA, name),
        path.join(process.env.LOCALAPPDATA, 'Programs', name),
        path.join(process.env.ProgramFiles ?? 'C:\\Program Files', name),
      ]),
    ];
    const dir = roots.find((d) => fs.existsSync(d));
    if (!dir) throw new Error(`install dir not found in ${roots.join(', ')}`);
    const exe = fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.exe') && !/^uninstall/i.test(f) && f !== SIDECAR)
      .map((f) => path.join(dir, f))[0];
    return { dir, exe, files: walk(dir) };
  }
  if (isMac) {
    const dest = path.join(os.homedir(), 'Applications');
    fs.mkdirSync(dest, { recursive: true });
    const app = path.join(dest, path.basename(artifact));
    fs.rmSync(app, { recursive: true, force: true });
    run('cp', ['-R', artifact, dest]);
    const bin = run('plutil', ['-extract', 'CFBundleExecutable', 'raw', path.join(app, 'Contents', 'Info.plist')]).trim();
    return { dir: app, exe: path.join(app, 'Contents', 'MacOS', bin), files: walk(app) };
  }
  const pkg = run('dpkg-deb', ['-f', artifact, 'Package']).trim();
  run('sudo', ['apt-get', 'install', '-y', '--no-install-recommends', artifact], { timeout: 300_000 });
  const files = run('dpkg', ['-L', pkg]).split('\n').filter(Boolean);
  const exe = files.find((f) => f.startsWith('/usr/bin/') && path.basename(f) !== SIDECAR);
  return { dir: path.dirname(exe), exe, files, pkg };
}

async function uninstall(inst) {
  if (isWin) {
    // The NSIS uninstaller re-launches itself from %TEMP% and returns at once; wait for it.
    run(path.join(inst.dir, 'uninstall.exe'), ['/S'], { timeout: 180_000 });
    return until(() => !fs.existsSync(inst.exe), 120_000, 500);
  } else if (isMac) {
    fs.rmSync(inst.dir, { recursive: true, force: true });
  } else {
    run('sudo', ['apt-get', 'remove', '-y', inst.pkg], { timeout: 300_000 });
  }
}

// ---------------------------------------------------------------- processes

/** pid -> { ppid, name, rssBytes, cpuSeconds } for every process we can see. */
function processTable() {
  const table = new Map();
  if (isWin) {
    const json = ps(
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,UserModeTime,KernelModeTime | ConvertTo-Json -Compress',
    );
    for (const p of JSON.parse(json)) {
      table.set(p.ProcessId, {
        ppid: p.ParentProcessId,
        name: p.Name,
        rssBytes: Number(p.WorkingSetSize),
        cpuSeconds: (Number(p.UserModeTime) + Number(p.KernelModeTime)) / 1e7,
      });
    }
    return table;
  }
  const out = run('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,comm=']);
  const tck = 100; // Linux USER_HZ
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    let cpuSeconds = parseCpuTime(m[4]);
    if (!isMac) {
      try {
        const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim().split(/\s+/);
        cpuSeconds = (Number(f[11]) + Number(f[12])) / tck;
      } catch {
        // gone
      }
    }
    table.set(pid, { ppid: Number(m[2]), name: path.basename(m[5]), rssBytes: Number(m[3]) * 1024, cpuSeconds });
  }
  return table;
}

function parseCpuTime(t) {
  // [[dd-]hh:]mm:ss[.cc]
  let days = 0;
  if (t.includes('-')) [days, t] = [Number(t.split('-')[0]), t.split('-')[1]];
  const parts = t.split(':').map(Number);
  let s = 0;
  for (const p of parts) s = s * 60 + p;
  return days * 86400 + s;
}

function descendants(table, root) {
  const out = new Set();
  const stack = [root];
  while (stack.length) {
    const p = stack.pop();
    for (const [pid, info] of table) {
      if (info.ppid === p && !out.has(pid)) {
        out.add(pid);
        stack.push(pid);
      }
    }
  }
  return out;
}

function roles(table, shellPid, daemonPid) {
  const daemonKids = descendants(table, daemonPid);
  const webview = new Set();
  for (const pid of descendants(table, shellPid)) {
    if (pid !== daemonPid && !daemonKids.has(pid)) webview.add(pid);
  }
  if (isMac) {
    // WebKit runs as XPC services owned by launchd, not as our children.
    for (const [pid, info] of table) if (/^com\.apple\.WebKit\./.test(info.name)) webview.add(pid);
  }
  return { shell: [shellPid], webview: [...webview], daemon: [daemonPid, ...daemonKids] };
}

function alive(pid) {
  if (isWin) {
    try {
      return ps(`if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'y' }`).trim() === 'y';
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function hardKill(pid) {
  if (isWin) run('taskkill', ['/F', '/PID', String(pid)]);
  else process.kill(pid, 'SIGKILL');
}

function requestQuit(pid) {
  if (isWin) {
    // WM_CLOSE to the app's windows (no /F): closing the last window exits the app.
    try {
      run('taskkill', ['/PID', String(pid)]);
    } catch (err) {
      notes.push(`taskkill without /F failed: ${err.message.split('\n')[0]}`);
    }
  } else {
    process.kill(pid, 'SIGTERM');
  }
}

function sidecarPids(table = processTable()) {
  return [...table].filter(([, i]) => i.name.toLowerCase().startsWith('dkg-mini-daemon')).map(([pid]) => pid);
}

// ---------------------------------------------------------------- app probes

function runState() {
  const p = path.join(dataDir(), 'daemon.json');
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}

function token(pid) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(dataDir(), 'connection.json'), 'utf8'));
    return c.pid === pid ? c.token ?? '' : '';
  } catch {
    return '';
  }
}

async function api(port, pid, method, url, body) {
  const t = token(pid);
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not json
  }
  return { status: res.status, json, text };
}

async function healthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    const j = await res.json();
    return res.ok && j.ok === true && j.service === '@dkg-mini/daemon' ? j : null;
  } catch {
    return null;
  }
}

function windows(pid) {
  if (isWin) {
    const script = `
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class DkgWin {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static string Of(uint pid) {
    var r = new List<string>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); r.Add(sb.ToString()); }
      return true; }, IntPtr.Zero);
    return String.Join("|", r);
  }
}
"@
[DkgWin]::Of(${pid})`;
    return ps(script).trim().split('|').filter(Boolean);
  }
  if (isMac) {
    const swift = path.join(workDir, 'windows.swift');
    if (!fs.existsSync(swift)) fs.writeFileSync(
      swift,
      `import CoreGraphics
let pid = Int(CommandLine.arguments[1])!
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
for w in list where (w[kCGWindowOwnerPID as String] as? Int) == pid {
  let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
  print("window \\(w[kCGWindowNumber as String] ?? "?") \\(b["Width"] ?? "?")x\\(b["Height"] ?? "?")")
}
`,
    );
    const bin = path.join(workDir, 'windows-bin');
    if (!fs.existsSync(bin)) run('swiftc', ['-O', swift, '-o', bin], { timeout: 300_000 });
    return run(bin, [String(pid)]).trim().split('\n').filter(Boolean);
  }
  const ids = (args) => {
    try {
      return run('xdotool', ['search', ...args], { env: { ...process.env, ...startDisplayOnce() } })
        .trim()
        .split('\n')
        .filter(Boolean);
    } catch (err) {
      if (err.status !== 1 || String(err.stderr ?? '').trim()) {
        notes.push(`xdotool ${args.join(' ')}: ${String(err.stderr ?? err.message).trim()}`);
      }
      return []; // xdotool exits 1 when nothing matches
    }
  };
  const byPid = ids(['--onlyvisible', '--pid', String(pid)]);
  if (byPid.length) return byPid.map((id) => `x11 window ${id}`);
  return PRODUCT_NAMES.flatMap((name) => ids(['--onlyvisible', '--name', name])).map((id) => `x11 window ${id} (by title)`);
}

/** Why the daemon is not healthy: its log, and a direct run of the sidecar for 8 s. */
function diagnoseDaemon(inst) {
  const logPath = path.join(dataDir(), 'logs', 'daemon.log');
  if (fs.existsSync(logPath)) notes.push(`daemon.log (tail):\n\n\`\`\`\n${fs.readFileSync(logPath, 'utf8').slice(-3000)}\n\`\`\``);
  else notes.push(`no daemon.log at ${logPath}`);
  const resources = isWin ? inst.dir : isMac ? path.join(inst.dir, 'Contents', 'Resources') : null;
  const script = resources
    ? path.join(resources, 'daemon', 'dist', 'index.js')
    : inst.files.find((f) => f.endsWith(path.join('daemon', 'dist', 'index.js')));
  const sidecar = path.join(path.dirname(inst.exe), SIDECAR);
  if (!script || !fs.existsSync(script)) return notes.push(`daemon script not found (looked for ${script})`);
  try {
    const out = execFileSync(sidecar, ['--disable-warning=ExperimentalWarning', script], {
      encoding: 'utf8',
      timeout: 8000,
      env: { ...process.env, DAEMON_PORT: '44199', DKG_MINI_DATA_DIR: path.join(workDir, 'diag-data') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    notes.push(`direct daemon run exited 0: ${out.slice(-1500)}`);
  } catch (err) {
    notes.push(`direct daemon run (\`${sidecar} ${script}\`): status ${err.status ?? err.signal}\n\n\`\`\`\n${String(err.stdout ?? '').slice(-1500)}${String(err.stderr ?? '').slice(-2500)}\n\`\`\``);
  }
}

/** pids (other than the daemon) holding an established TCP connection to the daemon port. */
function clientsOf(port, daemonPid) {
  let pids = [];
  if (isWin) {
    const out = ps(
      `Get-NetTCPConnection -State Established -RemotePort ${port} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`,
    );
    pids = out.split(/\s+/).filter(Boolean).map(Number);
  } else if (isMac) {
    try {
      const out = run('lsof', ['-nP', `-iTCP@127.0.0.1:${port}`, '-sTCP:ESTABLISHED', '-Fp']);
      pids = out.split('\n').filter((l) => l.startsWith('p')).map((l) => Number(l.slice(1)));
    } catch {
      pids = [];
    }
  } else {
    const out = run('ss', ['-Htnp', 'state', 'established', `( dport = :${port} )`]);
    pids = [...out.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
  }
  return [...new Set(pids)].filter((p) => p !== daemonPid);
}

// ---------------------------------------------------------------- launch

let xvfb = null;
let dbusPid = null;
function startDisplay() {
  if (isWin || isMac) return {};
  const display = ':99';
  xvfb = spawn('Xvfb', [display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  const socket = `/tmp/.X11-unix/X${display.slice(1)}`;
  const waitUntil = Date.now() + 5000;
  while (!fs.existsSync(socket) && Date.now() < waitUntil) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  // One session bus for every launch, as in a desktop session (single-instance uses D-Bus).
  const [address, pid] = run('dbus-daemon', ['--session', '--fork', '--print-address=1', '--print-pid=1'])
    .trim()
    .split('\n');
  dbusPid = Number(pid);
  return { DISPLAY: display, DBUS_SESSION_BUS_ADDRESS: address.trim() };
}

function launch(exe, label) {
  const env = { ...process.env, ...startDisplayOnce() };
  const logFile = path.join(workDir, `${label}.log`);
  const out = fs.openSync(logFile, 'a');
  const child = spawn(exe, [], { env, stdio: ['ignore', out, out], detached: false });
  return { child, logFile, startedAt: Date.now() };
}

let displayEnv = null;
function startDisplayOnce() {
  if (!displayEnv) {
    displayEnv = startDisplay();
    Object.assign(process.env, displayEnv);
  }
  return displayEnv;
}

async function appPid(launched) {
  return (await until(() => alive(launched.child.pid), 5000)) ? launched.child.pid : null;
}

/** Kills app instances an installer may have started on its own, so the test owns the first run. */
async function killStrays(exe) {
  const name = path.basename(exe).toLowerCase().slice(0, 15);
  const strays = [...processTable()].filter(([, i]) => i.name.toLowerCase().startsWith(name)).map(([pid]) => pid);
  for (const pid of strays) hardKill(pid);
  if (strays.length) notes.push(`installer started the app by itself (pids ${strays.join(', ')}); stopped it before the test`);
  await until(() => sidecarPids().length === 0, 10_000, 250);
  fs.rmSync(path.join(dataDir(), 'daemon.json'), { force: true });
}

async function waitDaemon(previousPid) {
  const st = await until(() => {
    const s = runState();
    return s && s.pid !== previousPid ? s : null;
  }, 30_000);
  if (!st) return null;
  const ok = await until(() => healthy(st.port), 30_000);
  return ok ? { ...st, health: ok } : null;
}

// ---------------------------------------------------------------- main

async function main() {
  const inst0 = installers();
  check('artifact built', inst0.primary && fs.existsSync(inst0.primary), inst0.primary ?? 'none');
  metrics.installers = Object.fromEntries(
    Object.entries(inst0.sizes)
      .filter(([, p]) => p && fs.existsSync(p))
      .map(([k, p]) => [k, `${mb(fileSize(p))} MB`]),
  );
  if (isMac && inst0.primary) {
    const bytes = walk(inst0.primary).filter((p) => fs.statSync(p).isFile()).reduce((a, p) => a + fileSize(p), 0);
    metrics.installers['.app (unpacked)'] = `${mb(bytes)} MB`;
  }

  fs.rmSync(dataDir(), { recursive: true, force: true });
  const inst = install(inst0.primary);
  const sidecar = path.join(path.dirname(inst.exe), SIDECAR);
  check('installed silently', inst.exe && fs.existsSync(inst.exe), inst.exe);
  check('daemon sidecar installed', fs.existsSync(sidecar), sidecar);
  metrics.installedFiles = inst.files.length;

  // ---- first launch, zero config
  await killStrays(inst.exe);
  const run1 = launch(inst.exe, 'first-run');
  const shell = await appPid(run1);
  check('app process started', shell, `pid ${shell}`);
  const d1 = await waitDaemon(null);
  const coldMs = d1 ? Date.now() - run1.startedAt : null;
  check('daemon healthy with no config', d1, d1 ? `port ${d1.port}, pid ${d1.pid}, ${coldMs} ms` : 'timeout');
  if (!d1) {
    diagnoseDaemon(inst);
    hardKill(shell);
    return;
  }
  metrics.coldStartToHealthyMs = coldMs;
  check('daemon is the bundled sidecar', processTable().get(d1.pid)?.name.toLowerCase().startsWith('dkg-mini-daemon'));
  check('data dir in OS app-data location', fs.existsSync(path.join(dataDir(), 'dkg-mini.sqlite')), dataDir());

  const wins = await until(() => {
    const w = windows(shell);
    return w.length ? w : null;
  }, 30_000, 500);
  check('main window visible', wins, wins ? wins.join(', ') : 'none');
  metrics.windowVisibleMs = wins ? Date.now() - run1.startedAt : null;

  const clients = await until(() => {
    const c = clientsOf(d1.port, d1.pid);
    return c.length ? c : null;
  }, 30_000, 500);
  const t = processTable();
  check(
    'UI connected to the daemon',
    clients,
    clients ? clients.map((p) => `${t.get(p)?.name ?? '?'}(${p})`).join(', ') : 'no established client connection',
  );

  const title = `smoke-${Date.now()}`;
  const created = await api(d1.port, d1.pid, 'POST', '/api/items', { mode: 'note', title, body: 'created by CI smoke' });
  check('note created via API', created.status === 201, `HTTP ${created.status}`);
  const listed = await api(d1.port, d1.pid, 'GET', `/api/items?mode=note&q=${encodeURIComponent(title)}`);
  const found = listed.json?.items?.some((i) => i.title === title);
  check('note read back', found, `HTTP ${listed.status}`);

  // ---- idle window
  log(`idle for ${IDLE_S} s`);
  const samples = [];
  const first = processTable();
  const r0 = roles(first, shell, d1.pid);
  for (let s = 0; s <= IDLE_S; s += 5) {
    const tab = processTable();
    const r = roles(tab, shell, d1.pid);
    samples.push(Object.fromEntries(Object.entries(r).map(([k, pids]) => [k, pids.reduce((a, p) => a + (tab.get(p)?.rssBytes ?? 0), 0)])));
    if (s < IDLE_S) await sleep(5000);
  }
  const last = processTable();
  const idle = {};
  for (const role of ['shell', 'webview', 'daemon']) {
    const pids = [...new Set([...r0[role], ...roles(last, shell, d1.pid)[role]])];
    const cpu = pids.reduce((a, p) => a + Math.max(0, (last.get(p)?.cpuSeconds ?? 0) - (first.get(p)?.cpuSeconds ?? 0)), 0);
    const rss = samples.map((x) => x[role]);
    idle[role] = {
      processes: pids.filter((p) => last.has(p)).length,
      rssAvgMb: mb(rss.reduce((a, b) => a + b, 0) / rss.length),
      rssMaxMb: mb(Math.max(...rss)),
      cpuPercent: ((cpu / IDLE_S) * 100).toFixed(2),
    };
  }
  metrics.idle = idle;
  check(`app survived ${IDLE_S} s`, alive(shell) && alive(d1.pid) && runState()?.pid === d1.pid, 'same shell and daemon pid');

  // ---- crash restart
  hardKill(d1.pid);
  const t0 = Date.now();
  const d2 = await waitDaemon(d1.pid);
  check('daemon restarted after a crash', d2, d2 ? `new pid ${d2.pid} in ${Date.now() - t0} ms` : 'not restarted');
  metrics.restartMs = d2 ? Date.now() - t0 : null;
  const daemonPid = d2?.pid ?? d1.pid;
  const keep = await api(d2?.port ?? d1.port, daemonPid, 'GET', `/api/items?mode=note&q=${encodeURIComponent(title)}`);
  check('note survives a daemon restart', keep.json?.items?.some((i) => i.title === title), `HTTP ${keep.status}`);

  // ---- single instance
  const second = launch(inst.exe, 'second-instance');
  const secondExited = await until(() => second.child.exitCode !== null || !alive(second.child.pid), 20_000, 250);
  await sleep(1000);
  const table = processTable();
  // The daemon also launches Node helpers with its own bundled executable.
  const helpers = descendants(table, daemonPid);
  const daemons = sidecarPids(table).filter((pid) => !helpers.has(pid));
  check(
    'second launch exits, one instance',
    secondExited && alive(shell) && daemons.length === 1 && daemons[0] === daemonPid,
    `expected daemon ${daemonPid}, found: ${daemons.join(', ')}`,
  );

  // ---- quit, no orphans
  const before = roles(processTable(), shell, daemonPid);
  requestQuit(shell);
  let shellGone = await until(() => !alive(shell), 15_000, 250);
  if (!shellGone) {
    notes.push('graceful quit did not end the shell in 15 s; killed it (crash path)');
    hardKill(shell);
    shellGone = await until(() => !alive(shell), 10_000, 250);
  }
  check('shell exited', shellGone);
  const orphansGone = await until(() => [...before.daemon, ...before.webview].every((p) => !alive(p)) && sidecarPids().length === 0, 15_000, 250);
  const left = [...before.daemon, ...before.webview].filter(alive);
  check('no orphan processes', orphansGone, left.length ? `alive: ${left.join(', ')}` : 'daemon and webview processes ended');
  check('database intact after quit', fs.existsSync(path.join(dataDir(), 'dkg-mini.sqlite')));

  // ---- uninstall, leftovers, reinstall keeps data
  await uninstall(inst);
  await sleep(2000);
  const leftovers = isWin ? walk(inst.dir) : isMac ? walk(inst.dir) : inst.files.filter((f) => fs.existsSync(f) && !fs.statSync(f).isDirectory());
  metrics.leftoversAfterUninstall = leftovers.map((p) => path.relative(isWin || isMac ? inst.dir : '/', p));
  metrics.dataDirAfterUninstall = fs.existsSync(dataDir()) ? fs.readdirSync(dataDir()) : [];
  check('uninstall removed program files', leftovers.length === 0, leftovers.slice(0, 5).join(', '));
  check('uninstall kept user data', metrics.dataDirAfterUninstall.includes('dkg-mini.sqlite'), dataDir());

  const inst2 = install(inst0.primary);
  await killStrays(inst2.exe);
  const run2 = launch(inst2.exe, 'reinstall');
  const shell2 = await appPid(run2);
  const d3 = await waitDaemon(null);
  const back = d3 ? await api(d3.port, d3.pid, 'GET', `/api/items?mode=note&q=${encodeURIComponent(title)}`) : null;
  check('note still there after reinstall', back?.json?.items?.some((i) => i.title === title), back ? `HTTP ${back.status}` : 'daemon not healthy');
  if (shell2) {
    requestQuit(shell2);
    if (!(await until(() => !alive(shell2), 15_000, 250))) hardKill(shell2);
  }
  await until(() => sidecarPids().length === 0, 10_000, 250);
  await uninstall(inst2);
}

function summary() {
  const os = isWin ? 'Windows' : isMac ? 'macOS' : 'Linux';
  const lines = [`## Installed-app smoke: ${os} (${process.arch})`, ''];
  lines.push('| Check | Result | Detail |', '|---|---|---|');
  for (const c of checks) lines.push(`| ${c.name} | ${c.ok ? '✅' : '❌'} | ${c.detail.replace(/\|/g, '\\|')} |`);
  lines.push('', '| Metric | Value |', '|---|---|');
  for (const [k, v] of Object.entries(metrics.installers ?? {})) lines.push(`| Installer ${k} | ${v} |`);
  if (metrics.coldStartToHealthyMs != null) lines.push(`| Cold start to daemon healthy | ${metrics.coldStartToHealthyMs} ms |`);
  if (metrics.windowVisibleMs != null) lines.push(`| Launch to main window visible | ${metrics.windowVisibleMs} ms |`);
  if (metrics.restartMs != null) lines.push(`| Daemon crash to healthy again | ${metrics.restartMs} ms |`);
  if (metrics.idle) {
    lines.push('', `Idle over ${IDLE_S} s (RSS sampled every 5 s; CPU = CPU time / wall time, one core = 100%):`, '');
    lines.push('| Process | Count | RSS avg | RSS max | CPU |', '|---|---|---|---|---|');
    for (const [role, m] of Object.entries(metrics.idle)) {
      lines.push(`| ${role} | ${m.processes} | ${m.rssAvgMb} MB | ${m.rssMaxMb} MB | ${m.cpuPercent}% |`);
    }
  }
  if (metrics.leftoversAfterUninstall) {
    lines.push('', `Left after uninstall: program files ${metrics.leftoversAfterUninstall.length ? metrics.leftoversAfterUninstall.join(', ') : 'none'}; data dir ${metrics.dataDirAfterUninstall.join(', ') || 'empty'} (kept by design).`);
  }
  for (const n of notes) lines.push('', `Note: ${n}`);
  return `${lines.join('\n')}\n`;
}

let failed = false;
try {
  await main();
} catch (err) {
  check('smoke script ran to the end', false, err?.stack?.split('\n').slice(0, 3).join(' ') ?? String(err));
} finally {
  xvfb?.kill();
  if (dbusPid) process.kill(dbusPid);
  const md = summary();
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  fs.writeFileSync(path.join(process.cwd(), 'smoke-result.json'), JSON.stringify({ checks, metrics, notes }, null, 2));
  for (const f of fs.readdirSync(workDir)) if (f.endsWith('.log')) console.log(`--- ${f}\n${fs.readFileSync(path.join(workDir, f), 'utf8').slice(-4000)}`);
  failed = checks.some((c) => !c.ok);
}
process.exit(failed ? 1 : 0);
