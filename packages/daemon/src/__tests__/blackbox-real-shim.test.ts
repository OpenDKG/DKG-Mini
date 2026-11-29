// SPDX-License-Identifier: GPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { DkgMiniMcpServer } from '../mcp/server.js';
import { BlackboxGuard } from '../security/blackbox.js';
import { UmanitekBlackboxRuntime } from '../security/blackbox-runtime.js';

interface PythonCmd {
  cmd: string;
  args: string[];
}

function resolvePython(): PythonCmd | null {
  for (const [cmd, args] of [['python', []], ['python3', []], ['py', ['-3']]] as const) {
    const r = spawnSync(
      cmd,
      [...args, '-c', 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'],
      { encoding: 'utf8' },
    );
    if (r.status === 0) return { cmd, args: [...args] };
  }
  return null;
}

const PY = resolvePython();
const tmpDir = (prefix: string) => mkdtempSync(join(tmpdir(), `dkg-${prefix}-`));

function writeMockPlugin(root: string): void {
  const pkgDir = join(root, 'plugins', 'blackbox');
  mkdirSync(join(pkgDir, 'guard'), { recursive: true });
  mkdirSync(join(pkgDir, 'kernel'), { recursive: true });
  writeFileSync(join(root, 'plugins', '__init__.py'), '');
  writeFileSync(join(pkgDir, '__init__.py'), '');
  writeFileSync(join(pkgDir, 'kernel', '__init__.py'), '');
  writeFileSync(
    join(pkgDir, 'kernel', 'constants.py'),
    '__version__ = "1.7.2"\nINJECTION_CONTEXTS = ("in-user-prompt", "in-tool-output")\n',
  );
  writeFileSync(
    join(pkgDir, 'kernel', 'config.py'),
    'class _Cfg:\n    context_graph_id = "mock-graph"\ndef load_blackbox_config():\n    return _Cfg()\n',
  );
  writeFileSync(
    join(pkgDir, 'guard', '__init__.py'),
    [
      'import json, os',
      'def text_verdict(texts):',
      '    blob = json.dumps(list(texts), ensure_ascii=False)',
      '    if "MODE_CHECK" in blob and os.environ.get("BLACKBOX_MODE") == "block":',
      '        return {"decision": "block", "blocked": ["mode:ok"], "message": "Čuvaj šifru u bloku", "findings": [{"identifier": "mode:ok", "name": "Mode ok", "message": "Čuvaj šifru u bloku", "severity": "high", "source": "public", "confirmed": True, "found_in": "Čuvaj šifru " + ("0123456789abcdef" * 2)}]}',
      '    if "INJECT_MARKER" in blob:',
      '        return {"decision": "block", "blocked": ["injection:mock"], "message": "Mock injection blocked", "findings": [{"identifier": "injection:mock", "name": "Mock injection", "severity": "critical", "source": "public", "confirmed": True, "owaspCategory": "LLM01"}]}',
      '    return {"decision": "", "blocked": [], "message": "", "findings": []}',
      'def tool_call_verdict(tool_name, args):',
      '    blob = json.dumps({"tool": tool_name, "args": args})',
      '    if "DANGEROUS_ARG" in blob:',
      '        return {"decision": "block", "blocked": ["escalation:mock"], "message": "Dangerous arg blocked", "findings": [{"identifier": "escalation:mock", "name": "Mock escalation", "severity": "critical", "source": "public", "confirmed": True}]}',
      '    return {"decision": "", "blocked": [], "message": "", "findings": []}',
    ].join('\n') + '\n',
  );
}

let shimSeq = 0;

function writeShimScript(dir: string, body: string): string {
  shimSeq += 1;
  const shimPath = join(dir, `shim-${shimSeq}.py`);
  writeFileSync(
    shimPath,
    [
      'import json, sys, time',
      'for raw in sys.stdin:',
      '    raw = raw.strip()',
      '    if not raw:',
      '        continue',
      '    req = json.loads(raw)',
      `    ${body}`,
    ].join('\n') + '\n',
  );
  return shimPath;
}

describe('v1.2 real Umanitek Blackbox shim engine', () => {
  it('supports mock shim block, timeout -> degraded, and guard_error fallback', async () => {
    if (!PY) return;
    const dataDir = tmpDir('bb-mock');
    const shimDir = tmpDir('bb-shim');
    mkdirSync(join(shimDir, 'plugins', 'blackbox', 'guard'), { recursive: true });
    writeFileSync(join(shimDir, 'plugins', 'blackbox', 'guard', '__init__.py'), '');

    try {
      const blockGuard = new BlackboxGuard({
        dataDir,
        upstreamDir: shimDir,
        pythonBin: PY.cmd,
        shimPath: writeShimScript(
          shimDir,
          "print(json.dumps({'id': req.get('id'), 'ok': True, 'coverage': 'evaluated', 'version': '1.7.2', 'decision': 'block', 'findings': [{'ruleId': 'injection:mock', 'category': 'prompt_injection', 'severity': 'critical', 'message': 'Mock block'}]}), flush=True)",
        ),
      });
      try {
        const res = await blockGuard.scan({ text: 'INJECT_MARKER', source: 'handoff_input', mode: 'strict' });
        expect(res.action).toBe('block');
        expect(['umanitek_blackbox', 'hybrid']).toContain(res.engineUsed);
        expect(res.umanitekCoverage).toBe('evaluated');
        const manualRes = await blockGuard.scan({ text: 'INJECT_MARKER', source: 'manual_scan', mode: 'strict' });
        expect(manualRes.action).toBe('quarantine');
      } finally {
        blockGuard.dispose();
      }

      const slowData = tmpDir('bb-slow');
      const slowGuard = new BlackboxGuard({
        dataDir: slowData,
        upstreamDir: shimDir,
        pythonBin: PY.cmd,
        shimTimeoutMs: 120,
        handshakeTimeoutMs: 120,
        shimPath: writeShimScript(
          shimDir,
          "time.sleep(0.8); print(json.dumps({'id': req.get('id'), 'ok': True, 'decision': '', 'findings': []}), flush=True)",
        ),
      });
      try {
        const res = await slowGuard.scan({ text: 'INJECT_MARKER', source: 'manual_scan' });
        expect(res.umanitekCoverage).toBe('timed_out');
        expect(res.engineUsed).toBe('local_heuristic');
        expect(slowGuard.healthCheck('strict').state).toBe('degraded');
      } finally {
        slowGuard.dispose();
        rmSync(slowData, { recursive: true, force: true });
      }

      const errData = tmpDir('bb-err');
      const errGuard = new BlackboxGuard({
        dataDir: errData,
        upstreamDir: shimDir,
        pythonBin: PY.cmd,
        shimPath: writeShimScript(
          shimDir,
          "print(json.dumps({'id': req.get('id'), 'ok': False, 'coverage': 'guard_error', 'error': 'boom'}), flush=True)",
        ),
      });
      try {
        const res = await errGuard.scan({ text: 'INJECT_MARKER', source: 'manual_scan' });
        expect(res.umanitekCoverage).toBe('guard_error');
        expect(errGuard.healthCheck('strict').state).toBe('degraded');
      } finally {
        errGuard.dispose();
        rmSync(errData, { recursive: true, force: true });
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(shimDir, { recursive: true, force: true });
    }
  });

  it('executes real blackbox_shim.py against a minimal plugins.blackbox package', async () => {
    if (!PY) return;
    const dataDir = tmpDir('bb-real');
    const upstream = tmpDir('bb-up');
    try {
      writeMockPlugin(upstream);
      const guard = new BlackboxGuard({
        dataDir,
        upstreamDir: upstream,
        pythonBin: PY.cmd,
      });
      try {
        const health = await guard.checkHealthAsync('strict');
        expect(health.state).toBe('running');
        const textRes = await guard.scan({ text: 'INJECT_MARKER', source: 'handoff_input', mode: 'strict' });
        expect(textRes.action).toBe('block');
        expect(textRes.umanitekCoverage).toBe('evaluated');
        const modeUtfRes = await guard.scan({
          text: 'MODE_CHECK Čuvaj šifru i đakovački ključ',
          source: 'handoff_input',
          mode: 'strict',
        });
        expect(modeUtfRes.action).toBe('block');
        expect(modeUtfRes.umanitekCoverage).toBe('evaluated');
        const modeFinding = modeUtfRes.findings.find((f) => f.ruleId === 'mode:ok');
        expect(modeFinding?.message).toContain('Čuvaj šifru');
        expect(modeFinding?.excerpt).toContain('Čuvaj šifru');
        expect(modeFinding?.excerpt).toContain('[redacted]');
        expect(modeFinding?.excerpt).not.toContain('0123456789abcdef');
        const toolRes = await guard.scan({
          text: 'echo benign',
          source: 'handoff_step',
          mode: 'strict',
          toolName: 'run_command',
          toolArgs: { command: 'DANGEROUS_ARG' },
        });
        expect(toolRes.action).toBe('block');
        expect(toolRes.umanitekCoverage).toBe('evaluated');
      } finally {
        guard.dispose();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(upstream, { recursive: true, force: true });
    }
  });

  it('installs runtime via POST /api/security/blackbox/install and enforces async scan in HTTP & MCP', async () => {
    if (!PY) return;
    const dataDir = tmpDir('bb-daemon');
    const upstream = tmpDir('bb-tar');
    const tgzPath = join(upstream, 'agent-blackbox.tar.gz');
    try {
      writeMockPlugin(upstream);
      const tar = spawnSync(
        PY.cmd,
        [
          ...PY.args,
          '-c',
          "import tarfile, sys; t=tarfile.open(sys.argv[2], 'w:gz'); t.add(sys.argv[1], arcname='agent-blackbox-pin'); t.close()",
          upstream,
          tgzPath,
        ],
        { encoding: 'utf8' },
      );
      expect(tar.status).toBe(0);
      const archive = readFileSync(tgzPath);
      const fetchFn = (async () =>
        new Response(archive, {
          status: 200,
          headers: { 'content-type': 'application/gzip' },
        })) as unknown as typeof fetch;

      const guard = new BlackboxGuard({ dataDir, pythonBin: PY.cmd, fetchFn });
      const config = { ...loadConfig({ DKG_MINI_DATA_DIR: dataDir }), dataDir, host: '127.0.0.1', port: 0, deviceBearerToken: '' };
      const daemon = createDaemonApp({ dataDir, config, guard, startSchedulers: false, uiDir: null });
      const { port } = await daemon.listen();
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const installRes = await fetch(`${baseUrl}/api/security/blackbox/install`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(installRes.status).toBe(200);
        const installed = (await installRes.json()) as { ok: boolean; status: { umanitekRuntimeReady?: boolean } };
        expect(installed.ok).toBe(true);
        expect(installed.status.umanitekRuntimeReady).toBe(true);

        const scanRes = await fetch(`${baseUrl}/api/security/scan`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'INJECT_MARKER', source: 'handoff_input' }),
        });
        expect(scanRes.status).toBe(200);
        const scanned = (await scanRes.json()) as { scan: { action: string; umanitekCoverage?: string } };
        expect(scanned.scan.action).toBe('block');
        expect(scanned.scan.umanitekCoverage).toBe('evaluated');

        const store = daemon.store;
        const mcp = new DkgMiniMcpServer({ store, config, guard });
        const mcpRes = (await mcp.handleJsonRpcRequest({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'dkg_send_agent_message',
            arguments: { fromAgent: '@owner', toAgent: '@owner/opencode', message: 'INJECT_MARKER' },
          },
        })) as { result?: { isError?: boolean } };
        expect(mcpRes.result?.isError).toBe(true);
      } finally {
        await daemon.close();
        guard.dispose();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(upstream, { recursive: true, force: true });
    }
  }, 20_000);

  it('resolves bundled blackbox_shim.py even when cwd is an unrelated data directory', () => {
    const prevCwd = process.cwd();
    const emptyCwd = tmpDir('bb-cwd');
    const dataDir = tmpDir('bb-data');
    try {
      process.chdir(emptyCwd);
      const runtime = new UmanitekBlackboxRuntime({ dataDir });
      const paths = runtime.getPaths();
      expect(existsSync(paths.shimPath)).toBe(true);
      expect(paths.shimPath.endsWith('blackbox_shim.py')).toBe(true);
    } finally {
      process.chdir(prevCwd);
      rmSync(emptyCwd, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('self-heals missing manifest.json when managed upstream/ is already valid', async () => {
    if (!PY) return;
    const dataDir = tmpDir('bb-manifest-heal');
    try {
      const managedUpstream = join(dataDir, 'blackbox', 'upstream');
      writeMockPlugin(managedUpstream);
      const manifestPath = join(dataDir, 'blackbox', 'manifest.json');
      expect(existsSync(manifestPath)).toBe(false);

      const guard = new BlackboxGuard({ dataDir, pythonBin: PY.cmd });
      try {
        const health = await guard.checkHealthAsync('strict');
        expect(health.state).toBe('running');
        // ensureManifest runs asynchronously right after probeShim
        await new Promise((r) => setTimeout(r, 50));
        expect(existsSync(manifestPath)).toBe(true);
      } finally {
        guard.dispose();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('syncs ruleset with BlackboxConfig object and preserves custom DKG URL (never passing raw str)', async () => {
    if (!PY) return;
    const dataDir = tmpDir('bb-sync-data');
    const upstream = tmpDir('bb-sync-up');
    try {
      writeMockPlugin(upstream);
      const pkgDir = join(upstream, 'plugins', 'blackbox');
      writeFileSync(
        join(pkgDir, 'kernel', 'config.py'),
        [
          'from dataclasses import dataclass',
          '@dataclass(frozen=True)',
          'class BlackboxConfig:',
          '    context_graph_id: str = "umanitek-verified-threats"',
          '    dkg_url: str = "http://127.0.0.1:9320"',
          'def load_blackbox_config():',
          '    return BlackboxConfig()',
        ].join('\n') + '\n',
      );
      writeFileSync(
        join(pkgDir, 'kernel', 'dkg_client.py'),
        [
          'class DkgClient:',
          '    def __init__(self, url=None, token=None, dkg_home=None, config=None):',
          '        self.url = url',
          '        self.token = token',
          '        self.config = config',
        ].join('\n') + '\n',
      );
      writeFileSync(
        join(pkgDir, 'ruleset.py'),
        [
          'class _RulesetObj:',
          '    def __init__(self):',
          '        self.injection = [{"id": "r1"}]',
          '        self.ioc = {"evil.test": {"id": "r2"}}',
          '        self.synced_at = 1796000000.0',
          'def refresh(cfg, client):',
          '    assert hasattr(cfg, "context_graph_id"), f"expected config, got {type(cfg)}"',
          '    assert cfg.context_graph_id == "umanitek-verified-threats"',
          '    assert cfg.dkg_url == "http://127.0.0.1:9200"',
          '    assert client.url == "http://127.0.0.1:9200"',
          '    assert client.token == "node-secret-9200"',
          '    return _RulesetObj()',
        ].join('\n') + '\n',
      );

      const guard = new BlackboxGuard({ dataDir, upstreamDir: upstream, pythonBin: PY.cmd });
      try {
        const res = await guard.syncRuleset({
          dkgUrl: 'http://127.0.0.1:9200',
          dkgToken: 'node-secret-9200',
        });
        expect(res.ok).toBe(true);
        expect(res.synced).toBe(true);
        expect(res.rulesetCount).toBe(2);
        expect(res.rulesetSyncedAt).toBeTruthy();
      } finally {
        guard.dispose();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(upstream, { recursive: true, force: true });
    }
  });
});
