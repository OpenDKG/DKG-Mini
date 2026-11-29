// SPDX-License-Identifier: GPL-3.0-or-later
import {
  DEFAULT_TEAM_SWM_PASSPHRASE,
  EXAMPLE_TEAM_SWM_PASSPHRASE,
  loadConfig,
  loadDotEnvFiles,
} from './config.js';
import { connectionFilePathFor, removeConnectionFile, writeConnectionFile } from './device-auth.js';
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

// Last line of defence (#14): one failed background task must not kill the daemon.
process.on('unhandledRejection', (reason) => {
  console.error(
    '[dkg-mini/daemon] unhandled rejection:',
    reason instanceof Error ? reason.stack ?? reason.message : reason,
  );
});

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

  // Hand the per-install token to the app's own clients (desktop shell, Vite dev proxy, MCP
  // stdio bridge) through a 0600 file, written only after listen() succeeded. Never logged.
  // Written immediately after listen() (before any other startup logging) to minimize the
  // window where the desktop shell is listening but cannot yet read the connection token.
  const connectionFile = connectionFilePathFor(config.dataDir);
  const clientHost =
    addr.host === '0.0.0.0' || addr.host === '::' ? '127.0.0.1' : addr.host.includes(':') ? `[${addr.host}]` : addr.host;
  writeConnectionFile(connectionFile, {
    url: `http://${clientHost}:${addr.port}`,
    token: app.authToken,
    pid: process.pid,
  });

  console.log(
    `[dkg-mini/daemon] listening on http://${addr.host}:${addr.port} (ws://${addr.host}:${addr.port}/ws)`,
  );
  console.log(`[dkg-mini/daemon] sqlite data dir: ${config.dataDir}`);
  console.log(`[dkg-mini/daemon] connection file: ${connectionFile}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[dkg-mini/daemon] shutting down...');
    removeConnectionFile(connectionFile);
    await app.close();
    process.exit(0);
  };

  // The desktop shell stops the daemon with SIGTERM (its own preload turns a closed stdin
  // pipe into SIGTERM), so these two handlers are the whole shutdown contract.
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
