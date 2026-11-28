import {
  DEFAULT_TEAM_SWM_PASSPHRASE,
  EXAMPLE_TEAM_SWM_PASSPHRASE,
  loadConfig,
  loadDotEnvFiles,
} from './config.js';
import { createDaemonApp } from './server.js';

export * from './config.js';
export * from './db.js';
export * from './ws.js';
export * from './scheduler.js';
export * from './health-supervisor.js';
export * from './ai/assist.js';
export * from './ai/parser.js';
export * from './ai/runner.js';
export * from './dkg/client.js';
export * from './vault.js';
export * from './key-auth.js';
export * from './otp.js';
export * from './sandbox.js';
export * from './security/blackbox.js';
export * from './harnesses.js';
export * from './mcp/server.js';
export * from './updater.js';
export * from './wiki.js';
export * from './server.js';

async function main(): Promise<void> {
  const envFiles = loadDotEnvFiles();
  for (const file of envFiles.loaded) {
    console.log(`[dkg-mini/daemon] loaded environment file ${file}`);
  }
  if (envFiles.missingExplicit) {
    console.warn(`[dkg-mini/daemon] DKG_MINI_ENV_FILE not found: ${envFiles.missingExplicit}`);
  }
  const config = loadConfig();
  if (
    config.teamSwmPassphrase === DEFAULT_TEAM_SWM_PASSPHRASE ||
    config.teamSwmPassphrase === EXAMPLE_TEAM_SWM_PASSPHRASE
  ) {
    console.warn(
      '[dkg-mini/daemon] TEAM_SWM_PASSPHRASE is a built-in default; set your own in .env or Settings',
    );
  }
  const app = createDaemonApp({ config });
  const addr = await app.listen();

  console.log(
    `[dkg-mini/daemon] listening on http://${addr.host}:${addr.port} (ws://${addr.host}:${addr.port}/ws)`,
  );
  console.log(`[dkg-mini/daemon] sqlite data dir: ${config.dataDir}`);

  const shutdown = async () => {
    console.log('[dkg-mini/daemon] shutting down...');
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('index.js'));

if (isEntrypoint) {
  main().catch((err) => {
    console.error('[dkg-mini/daemon] fatal startup error:', err);
    process.exit(1);
  });
}
