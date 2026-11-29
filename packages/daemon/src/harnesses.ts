// SPDX-License-Identifier: GPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type HarnessId =
  | 'claude-code'
  | 'opencode'
  | 'cursor'
  | 'windsurf'
  | 'codex'
  | 'antigravity'
  | 'gemini-cli'
  | 'vscode-copilot'
  | 'ollama';

export interface HarnessStatus {
  id: HarnessId;
  name: string;
  detected: boolean;
  running: boolean;
  detectionSource: string[];
  configPath: string;
  mcpSupported: boolean;
  mcpTransport: 'http' | 'stdio' | 'none';
  mcpSnippet: string;
  notes: string;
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

  const [opencodeRunning, ollamaRunning] = await Promise.all([
    probeHttpService(`${opencodeBase}/global/health`, fetchFn, 380),
    probeHttpService(`${ollamaBase}/api/tags`, fetchFn, 380),
  ]);

  const checkHarness = (params: {
    id: HarnessId;
    name: string;
    commands: string[];
    dirs: string[];
    running?: boolean;
    httpSource?: string;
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
    for (const dir of params.dirs) {
      if (dirExists(dir)) {
        sources.push(`dir:${dir}`);
      }
    }
    if (params.running && params.httpSource) {
      sources.push(`http:${params.httpSource}`);
    }
    return {
      id: params.id,
      name: params.name,
      detected: sources.length > 0,
      running: Boolean(params.running),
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
      httpSource: opencodeBase,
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
