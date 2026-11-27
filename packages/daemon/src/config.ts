import os from 'node:os';
import path from 'node:path';

export type AiProviderKind =
  | 'auto'
  | 'opencode'
  | 'openrouter'
  | 'anthropic'
  | 'gemini'
  | 'ollama'
  | 'heuristic';

export interface DaemonConfig {
  host: string;
  port: number;
  dataDir: string;
  deviceBearerToken: string;
  aiProvider: AiProviderKind;
  opencodeUrl: string;
  aiProviderApiKey: string;
  ollamaHost: string;
  ollamaModel: string;
  dkgApiUrl: string;
  dkgAuthToken: string;
  dkgContextGraphId: string;
  teamSwmPassphrase: string;
  reminderPollMs: number;
  dkgPollMs: number;
  googleOAuthClientId: string;
  googleOAuthClientSecret: string;
  microsoftOAuthClientId: string;
  microsoftOAuthClientSecret: string;
  oauthRedirectBaseUrl: string;
}

const VALID_PROVIDERS = new Set<AiProviderKind>([
  'auto',
  'opencode',
  'openrouter',
  'anthropic',
  'gemini',
  'ollama',
  'heuristic',
]);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const rawProvider = (env.AI_PROVIDER ?? 'auto').trim().toLowerCase() as AiProviderKind;
  const aiProvider: AiProviderKind = VALID_PROVIDERS.has(rawProvider) ? rawProvider : 'auto';
  const rawPort = Number.parseInt(env.DAEMON_PORT ?? '43110', 10);
  const port = Number.isFinite(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 43110;
  const configuredDataDir = env.DKG_MINI_DATA_DIR?.trim();
  const dataDir = configuredDataDir
    ? path.resolve(configuredDataDir)
    : path.join(os.homedir(), '.dkg-mini');

  return {
    host: env.DAEMON_HOST?.trim() || '127.0.0.1',
    port,
    dataDir,
    deviceBearerToken: env.DEVICE_BEARER_TOKEN?.trim() || '',
    aiProvider,
    opencodeUrl: (env.OPENCODE_URL?.trim() || 'http://127.0.0.1:4096').replace(/\/+$/, ''),
    aiProviderApiKey: env.AI_PROVIDER_API_KEY?.trim() || '',
    ollamaHost: (env.OLLAMA_HOST?.trim() || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
    ollamaModel: env.OLLAMA_MODEL?.trim() || 'llama3.2',
    dkgApiUrl: (env.DKG_API_URL?.trim() || 'http://127.0.0.1:9200').replace(/\/+$/, ''),
    dkgAuthToken: env.DKG_AUTH_TOKEN?.trim() || '',
    dkgContextGraphId: env.DKG_CONTEXT_GRAPH_ID?.trim() || 'dkg-mini-team',
    teamSwmPassphrase: env.TEAM_SWM_PASSPHRASE?.trim() || 'dkg-mini-dev-passphrase-2026',
    reminderPollMs: 3_000,
    dkgPollMs: 10_000,
    googleOAuthClientId: env.GOOGLE_OAUTH_CLIENT_ID?.trim() || '',
    googleOAuthClientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || '',
    microsoftOAuthClientId: env.MICROSOFT_OAUTH_CLIENT_ID?.trim() || '',
    microsoftOAuthClientSecret: env.MICROSOFT_OAUTH_CLIENT_SECRET?.trim() || '',
    oauthRedirectBaseUrl: (env.OAUTH_REDIRECT_BASE_URL?.trim() || '').replace(/\/+$/, ''),
  };
}
