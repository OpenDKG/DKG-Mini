// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultClientConditions, defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

// Dev only: the daemon requires a bearer token on every request (#6). The browser cannot read
// the daemon's per-install token, so the dev proxy reads it from the daemon's connection file
// (same lookup as the daemon's findConnection()) and adds it server-side. The daemon still
// checks Origin, which the proxy forwards unchanged, so other web pages cannot use this proxy.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoEnv = { ...loadEnv('development', repoRoot, 'DKG_MINI_'), ...process.env };

function appLocalDataConnectionFile(id = 'org.opendkg.sidekick'): string {
  const home = os.homedir();
  const base =
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : process.env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
  return path.join(base, id, 'connection.json');
}

function connectionFileCandidates(): string[] {
  const out: string[] = [];
  if (repoEnv.DKG_MINI_CONNECTION_FILE) out.push(path.resolve(repoEnv.DKG_MINI_CONNECTION_FILE));
  if (repoEnv.DKG_MINI_DATA_DIR) out.push(path.join(path.resolve(repoEnv.DKG_MINI_DATA_DIR), 'connection.json'));
  out.push(appLocalDataConnectionFile('org.opendkg.sidekick'));
  out.push(appLocalDataConnectionFile('org.origintrail.dkgmini'));
  out.push(path.join(os.homedir(), '.dkg-mini', 'connection.json'));
  return out;
}

/** A connection file left by a crash names a dead pid: never send its token anywhere. */
function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readDaemonConnection(expectedUrl?: string): { url: string; token: string } | null {
  for (const file of connectionFileCandidates()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { url?: unknown; token?: unknown; pid?: unknown };
      if (typeof parsed.url === 'string' && typeof parsed.token === 'string' && parsed.token && pidAlive(parsed.pid)) {
        const normalizedUrl = parsed.url.replace(/\/+$/, '');
        if (expectedUrl && normalizedUrl !== expectedUrl) {
          continue;
        }
        return { url: normalizedUrl, token: parsed.token };
      }
    } catch {
      // try next
    }
  }
  return null;
}

const daemonTarget = (
  repoEnv.DKG_MINI_DAEMON_URL || readDaemonConnection()?.url || 'http://127.0.0.1:43110'
).replace(/\/+$/, '');

type ProxyLike = {
  on(event: 'proxyReq' | 'proxyReqWs', cb: (proxyReq: { getHeader(n: string): unknown; setHeader(n: string, v: string): void }) => void): void;
};

function injectDaemonToken(proxy: ProxyLike): void {
  const add = (proxyReq: { getHeader(n: string): unknown; setHeader(n: string, v: string): void }) => {
    if (proxyReq.getHeader('authorization')) return;
    const connection = readDaemonConnection(daemonTarget);
    // Only send the token to the daemon that wrote it.
    if (connection && connection.url === daemonTarget) {
      proxyReq.setHeader('authorization', `Bearer ${connection.token}`);
    }
  };
  proxy.on('proxyReq', add);
  proxy.on('proxyReqWs', add);
}

export default defineConfig({
  // Use @dkg-mini/shared from source, so dev and build work on a clean checkout.
  resolve: { conditions: ['@dkg-mini/source', ...defaultClientConditions] },
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: null,
      manifest: false,
      includeAssets: ['pocketbot-icon.svg', 'manifest.webmanifest'],
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,webmanifest}'],
        navigateFallback: '/index.html',
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  build: {
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/motion') || id.includes('node_modules\\motion')) {
            return 'vendor-motion';
          }
          if (id.includes('node_modules/lucide-react') || id.includes('node_modules\\lucide-react')) {
            return 'vendor-icons';
          }
          if (
            id.includes('node_modules/react-dom') ||
            id.includes('node_modules\\react-dom') ||
            id.includes('node_modules/react/') ||
            id.includes('node_modules\\react\\')
          ) {
            return 'vendor-react';
          }
          return undefined;
        },
      },
    },
  },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: daemonTarget,
        changeOrigin: true,
        configure: (proxy) => injectDaemonToken(proxy as unknown as ProxyLike),
      },
      '/ws': {
        target: daemonTarget.replace(/^http/, 'ws'),
        ws: true,
        changeOrigin: true,
        configure: (proxy) => injectDaemonToken(proxy as unknown as ProxyLike),
      },
    },
  },
});
