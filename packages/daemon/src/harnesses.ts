// SPDX-License-Identifier: GPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverLocalOpenCodeBinary,
  discoverLocalOpenCodeUrl,
  hasRunningOpenCodeProcess,
} from './ai/opencode-discovery.js';

export type HarnessId =
  | 'claude-code'
  | 'opencode'
  | 'openchamber'
  | 'openbot'
  | 'cursor'
  | 'windsurf'
  | 'codex'
  | 'antigravity'
  | 'gemini-cli'
  | 'vscode-copilot'
  | 'ollama';

export type HarnessTosPolicy = 'official-mcp-auto' | 'manual-snippet' | 'local-api-only';

export interface HarnessStatus {
  id: HarnessId;
  name: string;
  detected: boolean;
  running: boolean;
  connected: boolean;
  canAutoConnect: boolean;
  tosPolicy: HarnessTosPolicy;
  tosNote: string;
  detectionSource: string[];
  configPath: string;
  mcpSupported: boolean;
  mcpTransport: 'http' | 'stdio' | 'none';
  mcpSnippet: string;
  notes: string;
}

export interface HarnessMutationResult {
  ok: boolean;
  harnessId: HarnessId;
  connected: boolean;
  configPath: string;
  message: string;
}

export type ApiKeyProviderId =
  | 'openrouter'
  | 'anthropic'
  | 'gemini'
  | 'openai'
  | 'deepseek'
  | 'ollama';

export interface ApiKeyProviderInfo {
  id: ApiKeyProviderId;
  name: string;
  envVar: string;
  configured: boolean;
  requiresApiKey: boolean;
  docsUrl: string;
}

export interface DetectHarnessesOptions {
  baseUrl?: string;
  /**
   * Token to put in HTTP MCP snippets (#6: /mcp needs a bearer token). Only the desktop app's
   * own session passes the real install token; otherwise a placeholder is shown.
   */
  bearerToken?: string;
  fetchFn?: typeof fetch;
  commandExistsFn?: (cmd: string) => boolean;
  dirExistsFn?: (dirPath: string) => boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface DetectHarnessesResult {
  checkedAt: string;
  mcpHttpUrl: string;
  mcpStdioCommand: string;
  harnesses: HarnessStatus[];
  apiKeyProviders: ApiKeyProviderInfo[];
}

function defaultCommandExists(cmd: string): boolean {
  try {
    const locator = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(locator, [cmd], {
      timeout: 350,
      stdio: 'ignore',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function defaultDirExists(dirPath: string): boolean {
  try {
    return fs.existsSync(dirPath);
  } catch {
    return false;
  }
}

async function probeHttpService(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs = 350,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      signal: controller.signal,
    });
    return res.ok || res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

interface HarnessConfigSpec {
  topKey: string;
  tosPolicy: HarnessTosPolicy;
  tosNote: string;
  canAutoConnect: boolean;
}

function harnessPolicySpec(id: HarnessId): HarnessConfigSpec {
  switch (id) {
    case 'opencode':
      return {
        topKey: 'mcp',
        tosPolicy: 'official-mcp-auto',
        tosNote: 'ToS-safe: writes official user MCP config (~/.config/opencode/opencode.json).',
        canAutoConnect: true,
      };
    case 'openchamber':
      return {
        topKey: 'mcp',
        tosPolicy: 'official-mcp-auto',
        tosNote: 'ToS-safe: writes official OpenChamber / OpenCode MCP config (~/.config/opencode/opencode.json).',
        canAutoConnect: true,
      };
    case 'openbot':
      return {
        topKey: 'mcpServers',
        tosPolicy: 'official-mcp-auto',
        tosNote: 'ToS-safe: writes official OpenBot MCP config (~/.openbot/mcp.json) for orchestrated local agents.',
        canAutoConnect: true,
      };
    case 'claude-code':
      return {
        topKey: 'mcpServers',
        tosPolicy: 'official-mcp-auto',
        tosNote: 'ToS-safe: registers standard user MCP server entry (~/.claude.json).',
        canAutoConnect: true,
      };
    case 'cursor':
    case 'windsurf':
    case 'antigravity':
    case 'gemini-cli':
      return {
        topKey: 'mcpServers',
        tosPolicy: 'official-mcp-auto',
        tosNote: 'ToS-safe: updates official user MCP config JSON only (no private APIs or auth hacks).',
        canAutoConnect: true,
      };
    case 'codex':
    case 'vscode-copilot':
      return {
        topKey: id === 'vscode-copilot' ? 'servers' : 'mcp_servers',
        tosPolicy: 'manual-snippet',
        tosNote:
          id === 'codex'
            ? 'Copy TOML snippet into ~/.codex/config.toml (manual paste preserves TOML comments).'
            : 'Copy JSON snippet into your project .vscode/mcp.json.',
        canAutoConnect: false,
      };
    case 'ollama':
    default:
      return {
        topKey: '',
        tosPolicy: 'local-api-only',
        tosNote: 'Local LLM HTTP endpoint — pair via an MCP harness or AI settings.',
        canAutoConnect: false,
      };
  }
}

function isHarnessConnectedInConfig(configPath: string, topKey: string): boolean {
  if (!topKey || !configPath || !path.isAbsolute(configPath)) return false;
  try {
    if (!fs.existsSync(configPath)) return false;
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const section = parsed[topKey];
    if (!section || typeof section !== 'object' || Array.isArray(section)) return false;
    return Object.prototype.hasOwnProperty.call(section, 'dkg-mini');
  } catch {
    return false;
  }
}

function atomicWriteJsonWithBackup(filePath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(filePath)) {
    try {
      fs.copyFileSync(filePath, `${filePath}.dkg-mini.bak`);
    } catch {
      // non-fatal backup failure
    }
  }
  const tmp = `${filePath}.${process.pid}.dkg-mini-tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export async function detectHarnesses(
  options: DetectHarnessesOptions = {},
): Promise<DetectHarnessesResult> {
  const cleanBaseUrl = (options.baseUrl ?? 'http://127.0.0.1:43110').replace(/\/+$/, '');
  const mcpHttpUrl = `${cleanBaseUrl}/mcp`;
  const mcpHttpHeaders = {
    Authorization: `Bearer ${options.bearerToken ?? '<DKG Mini token: see <data dir>/device-token>'}`,
  };
  const mcpStdioCommand = 'dkg-mini-mcp';
  const fetchFn = options.fetchFn ?? fetch;
  const commandExists = options.commandExistsFn ?? defaultCommandExists;
  const dirExists = options.dirExistsFn ?? defaultDirExists;
  const home = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;

  const opencodeBase = (env.OPENCODE_URL?.trim() || 'http://127.0.0.1:4096').replace(/\/+$/, '');
  const ollamaBase = (env.OLLAMA_HOST?.trim() || 'http://127.0.0.1:11434').replace(/\/+$/, '');

  const [initialOpencodeRunning, ollamaRunning] = await Promise.all([
    probeHttpService(`${opencodeBase}/global/health`, fetchFn, 380),
    probeHttpService(`${ollamaBase}/api/tags`, fetchFn, 380),
  ]);
  let opencodeRunning = initialOpencodeRunning;
  let effectiveOpencodeBase = opencodeBase;
  let discoveredOpencodeBinary: string | undefined;
  if (!options.fetchFn && !options.commandExistsFn) {
    if (!opencodeRunning) {
      const discovered = await discoverLocalOpenCodeUrl(opencodeBase, {
        fetchFn,
        allowProcessScan: true,
      });
      if (discovered !== opencodeBase) {
        opencodeRunning = true;
        effectiveOpencodeBase = discovered;
      } else if (await hasRunningOpenCodeProcess()) {
        opencodeRunning = true;
      }
    }
    discoveredOpencodeBinary = await discoverLocalOpenCodeBinary({
      homeDir: home,
      env,
      allowProcessScan: true,
    });
  }

  const checkHarness = (params: {
    id: HarnessId;
    name: string;
    commands: string[];
    dirs: string[];
    running?: boolean;
    httpSource?: string;
    extraSources?: string[];
    configPath: string;
    mcpSupported: boolean;
    mcpTransport: 'http' | 'stdio' | 'none';
    mcpSnippet: string;
    notes: string;
  }): HarnessStatus => {
    const sources: string[] = [];
    for (const cmd of params.commands) {
      if (commandExists(cmd)) {
        sources.push(`cli:${cmd}`);
      }
    }
    for (const extra of params.extraSources ?? []) {
      if (extra && !sources.includes(extra)) {
        sources.push(extra);
      }
    }
    for (const dir of params.dirs) {
      if (dirExists(dir)) {
        sources.push(`dir:${dir}`);
      }
    }
    if (params.running && params.httpSource) {
      sources.push(`http:${params.httpSource}`);
    }
    const spec = harnessPolicySpec(params.id);
    const connected = spec.canAutoConnect
      ? isHarnessConnectedInConfig(params.configPath, spec.topKey)
      : false;
    return {
      id: params.id,
      name: params.name,
      detected: sources.length > 0,
      running: Boolean(params.running),
      connected,
      canAutoConnect: spec.canAutoConnect,
      tosPolicy: spec.tosPolicy,
      tosNote: spec.tosNote,
      detectionSource: sources,
      configPath: params.configPath,
      mcpSupported: params.mcpSupported,
      mcpTransport: params.mcpTransport,
      mcpSnippet: params.mcpSnippet,
      notes: params.notes,
    };
  };

  const harnesses: HarnessStatus[] = [
    checkHarness({
      id: 'claude-code',
      name: 'Claude Code',
      commands: ['claude'],
      dirs: [path.join(home, '.claude')],
      configPath: path.join(home, '.claude.json'),
      mcpSupported: true,
      mcpTransport: 'stdio',
      mcpSnippet: JSON.stringify(
        {
          mcpServers: {
            'dkg-mini': {
              command: mcpStdioCommand,
              env: {
                DKG_MINI_DAEMON_URL: cleanBaseUrl,
              },
            },
          },
        },
        null,
        2,
      ),
      notes: 'Uses local stdio bridge (`dkg-mini-mcp`) or streamable HTTP MCP.',
    }),
    checkHarness({
      id: 'opencode',
      name: 'OpenCode',
      commands: ['opencode'],
      dirs: [path.join(home, '.config', 'opencode'), path.join(home, '.opencode')],
      running: opencodeRunning,
      httpSource: effectiveOpencodeBase,
      extraSources:
        discoveredOpencodeBinary ? [`cli:${path.basename(discoveredOpencodeBinary)}`] : undefined,
      configPath: path.join(home, '.config', 'opencode', 'opencode.json'),
      mcpSupported: true,
      mcpTransport: 'http',
      mcpSnippet: JSON.stringify(
        {
          mcp: {
            'dkg-mini': {
              type: 'remote',
              url: mcpHttpUrl,
              headers: mcpHttpHeaders,
              enabled: true,
            },
          },
        },
        null,
        2,
      ),
      notes: 'Connects directly to DKG-Mini local JSON-RPC MCP endpoint.',
    }),
    checkHarness({
      id: 'cursor',
      name: 'Cursor',
      commands: ['cursor'],
      dirs: [path.join(home, '.cursor')],
      configPath: path.join(home, '.cursor', 'mcp.json'),
      mcpSupported: true,
      mcpTransport: 'http',
      mcpSnippet: JSON.stringify(
        {
          mcpServers: {
            'dkg-mini': {
              url: mcpHttpUrl,
              headers: mcpHttpHeaders,
            },
          },
        },
        null,
        2,
      ),
      notes: 'Add to ~/.cursor/mcp.json to coordinate with other local agents.',
    }),
    checkHarness({
      id: 'windsurf',
      name: 'Windsurf',
      commands: ['windsurf'],
      dirs: [path.join(home, '.codeium', 'windsurf'), path.join(home, '.windsurf')],
      configPath: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
      mcpSupported: true,
      mcpTransport: 'http',
      mcpSnippet: JSON.stringify(
        {
          mcpServers: {
            'dkg-mini': {
              serverUrl: mcpHttpUrl,
              headers: mcpHttpHeaders,
            },
          },
        },
        null,
        2,
      ),
      notes: 'Add to Windsurf mcp_config.json for cross-IDE agent handoffs.',
    }),
    checkHarness({
      id: 'codex',
      name: 'Codex CLI',
      commands: ['codex'],
      dirs: [path.join(home, '.codex')],
      configPath: path.join(home, '.codex', 'config.toml'),
      mcpSupported: true,
      mcpTransport: 'stdio',
      mcpSnippet: [
        '[mcp_servers.dkg-mini]',
        `command = "${mcpStdioCommand}"`,
        'args = []',
        '',
        '[mcp_servers.dkg-mini.env]',
        `DKG_MINI_DAEMON_URL = "${cleanBaseUrl}"`,
      ].join('\n'),
      notes: 'Paste TOML block into ~/.codex/config.toml.',
    }),
    checkHarness({
      id: 'antigravity',
      name: 'Antigravity',
      commands: ['agy', 'antigravity'],
      dirs: [path.join(home, '.gemini', 'antigravity'), path.join(home, '.antigravity')],
      configPath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      mcpSupported: true,
      mcpTransport: 'stdio',
      mcpSnippet: JSON.stringify(
        {
          mcpServers: {
            'dkg-mini': {
              command: mcpStdioCommand,
              env: {
                DKG_MINI_DAEMON_URL: cleanBaseUrl,
              },
            },
          },
        },
        null,
        2,
      ),
      notes: 'Connects Antigravity agents to DKG-Mini inbox and handoff tools.',
    }),
    checkHarness({
      id: 'gemini-cli',
      name: 'Gemini CLI',
      commands: ['gemini'],
      dirs: [path.join(home, '.gemini')],
      configPath: path.join(home, '.gemini', 'settings.json'),
      mcpSupported: true,
      mcpTransport: 'http',
      mcpSnippet: JSON.stringify(
        {
          mcpServers: {
            'dkg-mini': {
              httpUrl: mcpHttpUrl,
              headers: mcpHttpHeaders,
            },
          },
        },
        null,
        2,
      ),
      notes: 'Add to ~/.gemini/settings.json under mcpServers.',
    }),
    checkHarness({
      id: 'vscode-copilot',
      name: 'VS Code Copilot',
      commands: ['code'],
      dirs: [path.join(home, '.vscode')],
      configPath: path.join('.vscode', 'mcp.json'),
      mcpSupported: true,
      mcpTransport: 'http',
      mcpSnippet: JSON.stringify(
        {
          servers: {
            'dkg-mini': {
              type: 'http',
              url: mcpHttpUrl,
              headers: mcpHttpHeaders,
            },
          },
        },
        null,
        2,
      ),
      notes: 'Place in workspace .vscode/mcp.json for VS Code Copilot MCP.',
    }),
    checkHarness({
      id: 'openchamber',
      name: 'OpenChamber',
      commands: ['openchamber'],
      dirs: [path.join(home, '.config', 'openchamber'), path.join(home, '.openchamber')],
      running: opencodeRunning,
      httpSource: opencodeRunning ? effectiveOpencodeBase : undefined,
      configPath: path.join(home, '.config', 'opencode', 'opencode.json'),
      mcpSupported: true,
      mcpTransport: 'http',
      mcpSnippet: JSON.stringify(
        {
          mcp: {
            'dkg-mini': {
              type: 'remote',
              url: mcpHttpUrl,
              headers: mcpHttpHeaders,
              enabled: true,
            },
          },
        },
        null,
        2,
      ),
      notes: 'OpenChamber IDE shares ~/.config/opencode/opencode.json; 1-click connect exposes unified OpenDKG + DKG-Wiki MCP tools.',
    }),
    checkHarness({
      id: 'openbot',
      name: 'OpenBot (Nightly Labs)',
      commands: ['openbot'],
      dirs: [path.join(home, '.openbot'), path.join(home, '.config', 'openbot')],
      configPath: path.join(home, '.openbot', 'mcp.json'),
      mcpSupported: true,
      mcpTransport: 'http',
      mcpSnippet: JSON.stringify(
        {
          mcpServers: {
            'dkg-mini': {
              url: mcpHttpUrl,
              headers: mcpHttpHeaders,
            },
          },
        },
        null,
        2,
      ),
      notes: 'Registers unified OpenDKG MCP in ~/.openbot/mcp.json so OpenBot-orchestrated CLI/ACP agents share team memory and guardrails.',
    }),
    checkHarness({
      id: 'ollama',
      name: 'Ollama (Local LLM)',
      commands: ['ollama'],
      dirs: [path.join(home, '.ollama')],
      running: ollamaRunning,
      httpSource: ollamaBase,
      configPath: path.join(home, '.ollama'),
      mcpSupported: false,
      mcpTransport: 'none',
      mcpSnippet: JSON.stringify(
        {
          ollamaHost: ollamaBase,
          mcpBridgeCommand: mcpStdioCommand,
          mcpHttpUrl,
        },
        null,
        2,
      ),
      notes: 'Local offline LLM runtime; pair with an MCP-capable harness or DKG-Mini AI parser.',
    }),
  ];

  const apiKeyProviders: ApiKeyProviderInfo[] = [
    {
      id: 'openrouter',
      name: 'OpenRouter',
      envVar: 'OPENROUTER_API_KEY',
      configured: Boolean(env.OPENROUTER_API_KEY?.trim()),
      requiresApiKey: true,
      docsUrl: 'https://openrouter.ai/keys',
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      envVar: 'ANTHROPIC_API_KEY',
      configured: Boolean(env.ANTHROPIC_API_KEY?.trim()),
      requiresApiKey: true,
      docsUrl: 'https://console.anthropic.com/',
    },
    {
      id: 'gemini',
      name: 'Google Gemini',
      envVar: 'GEMINI_API_KEY',
      configured: Boolean(env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()),
      requiresApiKey: true,
      docsUrl: 'https://aistudio.google.com/apikey',
    },
    {
      id: 'openai',
      name: 'OpenAI',
      envVar: 'OPENAI_API_KEY',
      configured: Boolean(env.OPENAI_API_KEY?.trim()),
      requiresApiKey: true,
      docsUrl: 'https://platform.openai.com/api-keys',
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      envVar: 'DEEPSEEK_API_KEY',
      configured: Boolean(env.DEEPSEEK_API_KEY?.trim()),
      requiresApiKey: true,
      docsUrl: 'https://platform.deepseek.com/',
    },
    {
      id: 'ollama',
      name: 'Ollama (Local)',
      envVar: 'OLLAMA_HOST',
      configured: ollamaRunning || Boolean(env.OLLAMA_HOST?.trim()),
      requiresApiKey: false,
      docsUrl: 'https://ollama.com/',
    },
  ];

  return {
    checkedAt: new Date().toISOString(),
    mcpHttpUrl,
    mcpStdioCommand,
    harnesses,
    apiKeyProviders,
  };
}

function readExistingJsonObject(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Existing config at ${filePath} is not valid JSON (${err instanceof Error ? err.message : String(err)}). Fix syntax or copy the snippet manually.`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Existing config at ${filePath} is not a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Seamlessly registers DKG Mini's ToS-safe official MCP entry into a supported JSON harness config,
 * preserving sibling MCP servers and keeping a `.dkg-mini.bak` backup.
 */
export async function connectHarness(
  harnessId: HarnessId,
  options: DetectHarnessesOptions = {},
): Promise<HarnessMutationResult> {
  const report = await detectHarnesses(options);
  const target = report.harnesses.find((h) => h.id === harnessId);
  if (!target) {
    throw new Error(`Unknown harness: ${harnessId}`);
  }
  const spec = harnessPolicySpec(target.id);
  if (!spec.canAutoConnect || !spec.topKey || !path.isAbsolute(target.configPath)) {
    throw new Error(`${target.name} uses manual configuration: ${spec.tosNote}`);
  }

  let snippetParsed: Record<string, unknown>;
  try {
    snippetParsed = JSON.parse(target.mcpSnippet) as Record<string, unknown>;
  } catch {
    throw new Error(`Unable to parse generated MCP snippet for ${target.name}.`);
  }
  const snippetSection = snippetParsed[spec.topKey] as Record<string, unknown> | undefined;
  const entry = snippetSection?.['dkg-mini'];
  if (!entry) {
    throw new Error(`Missing dkg-mini entry for ${target.name}.`);
  }

  const doc = readExistingJsonObject(target.configPath);
  const existingSection = doc[spec.topKey];
  if (existingSection !== undefined && (typeof existingSection !== 'object' || existingSection === null || Array.isArray(existingSection))) {
    throw new Error(`Unexpected "${spec.topKey}" structure in ${target.configPath}.`);
  }

  const nextSection: Record<string, unknown> = {
    ...((existingSection as Record<string, unknown> | undefined) ?? {}),
    'dkg-mini': entry,
  };
  const nextDoc: Record<string, unknown> = {
    ...doc,
    [spec.topKey]: nextSection,
  };

  atomicWriteJsonWithBackup(target.configPath, nextDoc);
  return {
    ok: true,
    harnessId: target.id,
    connected: true,
    configPath: target.configPath,
    message: `Connected ${target.name} via official MCP config (${target.configPath}). Restart or reload ${target.name} if it does not hot-reload MCP.`,
  };
}

/**
 * Cleanly removes only the `dkg-mini` MCP entry from a supported JSON harness config,
 * leaving all other servers and settings intact.
 */
export async function disconnectHarness(
  harnessId: HarnessId,
  options: DetectHarnessesOptions = {},
): Promise<HarnessMutationResult> {
  const report = await detectHarnesses(options);
  const target = report.harnesses.find((h) => h.id === harnessId);
  if (!target) {
    throw new Error(`Unknown harness: ${harnessId}`);
  }
  const spec = harnessPolicySpec(target.id);
  if (!spec.canAutoConnect || !spec.topKey || !path.isAbsolute(target.configPath)) {
    throw new Error(`${target.name} uses manual configuration: ${spec.tosNote}`);
  }

  if (!fs.existsSync(target.configPath)) {
    return {
      ok: true,
      harnessId: target.id,
      connected: false,
      configPath: target.configPath,
      message: `${target.name} is already disconnected.`,
    };
  }

  const doc = readExistingJsonObject(target.configPath);
  const section = doc[spec.topKey];
  if (section && typeof section === 'object' && !Array.isArray(section)) {
    const rest = { ...(section as Record<string, unknown>) };
    delete rest['dkg-mini'];
    doc[spec.topKey] = rest;
    atomicWriteJsonWithBackup(target.configPath, doc);
  }

  return {
    ok: true,
    harnessId: target.id,
    connected: false,
    configPath: target.configPath,
    message: `Disconnected DKG Mini from ${target.name} (${target.configPath}).`,
  };
}
