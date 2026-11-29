// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { DkgBridge } from '../dkg/client.js';

describe('managed DKG node auth token precedence over global DKG_HOME', () => {
  it('prefers <dataDir>/dkg-node-home/auth.token over a stale global DKG_HOME token', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dkg-managed-'));
    const otherHome = mkdtempSync(join(tmpdir(), 'dkg-other-'));
    const prevDkgHome = process.env.DKG_HOME;
    try {
      const managedHome = join(dataDir, 'dkg-node-home');
      mkdirSync(managedHome, { recursive: true });
      writeFileSync(join(managedHome, 'api.port'), '9200\n', 'utf8');
      writeFileSync(join(managedHome, 'auth.token'), 'managed-secret-token-xyz\n', 'utf8');

      writeFileSync(join(otherHome, 'api.port'), '9200\n', 'utf8');
      writeFileSync(join(otherHome, 'auth.token'), 'stale-global-token-wrong\n', 'utf8');
      process.env.DKG_HOME = otherHome;

      const store = new DaemonStore(dataDir);
      store.setSetting('managedDkgNodeEnabled', 'true');
      const config = {
        ...loadConfig({ DKG_MINI_DATA_DIR: dataDir }),
        dataDir,
        dkgApiUrl: 'http://127.0.0.1:9200',
        dkgAuthToken: '',
      };

      const seenAuth: Array<string | null> = [];
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const hdrs = new Headers(init?.headers);
        if (url.endsWith('/api/info')) {
          seenAuth.push(hdrs.get('authorization'));
          if (hdrs.get('authorization') === 'Bearer managed-secret-token-xyz') {
            return new Response(
              JSON.stringify({ peerId: '12D3KooWManagedPeer', version: '10.1.3' }),
              { status: 200 },
            );
          }
          return new Response('Unauthorized', { status: 401 });
        }
        if (url.endsWith('/api/status')) {
          return new Response(
            JSON.stringify({ peerId: '12D3KooWManagedPeer', version: '10.1.3' }),
            { status: 200 },
          );
        }
        return new Response('Not found', { status: 404 });
      }) as unknown as typeof fetch;

      const bridge = new DkgBridge({
        store,
        config,
        broadcast: () => {},
        fetchFn,
      });
      try {
        const status = await bridge.checkStatus({ force: true });
        expect(seenAuth).toEqual(['Bearer managed-secret-token-xyz']);
        expect(status.connected).toBe(true);
        expect(bridge.getNodeAuthForUrl('http://127.0.0.1:9200')).toBe('managed-secret-token-xyz');
        expect(status.lastError ?? '').not.toMatch(/401|Unauthorized/i);
      } finally {
        bridge.stopPolling();
        store.close();
      }
    } finally {
      if (prevDkgHome === undefined) delete process.env.DKG_HOME;
      else process.env.DKG_HOME = prevDkgHome;
      try {
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // ignore transient Windows SQLite WAL handle delay in temp cleanup
      }
      rmSync(otherHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('auto-purges legacy "Unreadable queue entry" dead letters so DKG reaches state running', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dkg-dead-purge-'));
    try {
      const managedHome = join(dataDir, 'dkg-node-home');
      mkdirSync(managedHome, { recursive: true });
      writeFileSync(join(managedHome, 'api.port'), '9200\n', 'utf8');
      writeFileSync(join(managedHome, 'auth.token'), 'managed-secret-token-xyz\n', 'utf8');

      const store = new DaemonStore(dataDir);
      store.setSetting('managedDkgNodeEnabled', 'true');
      const legacy = store.enqueueSync('swm_publish', {
        name: 'swm_item_legacy',
        contextGraphId: 'dkg-mini-team',
        visibility: 'swm',
        content: { encrypted: { v: 1 } },
      });
      store.deadLetterSyncQueueEntry(legacy.id, 'Unreadable queue entry');
      expect(store.countDeadSyncQueue()).toBe(1);

      const config = {
        ...loadConfig({ DKG_MINI_DATA_DIR: dataDir }),
        dataDir,
        dkgApiUrl: 'http://127.0.0.1:9200',
        dkgAuthToken: '',
      };

      const fetchFn = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/api/info')) {
          return new Response(
            JSON.stringify({ peerId: '12D3KooWManagedPeer', version: '10.1.3' }),
            { status: 200 },
          );
        }
        if (url.includes('/api/context-graph/exists')) {
          return new Response(JSON.stringify({ exists: true }), { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      }) as unknown as typeof fetch;

      const bridge = new DkgBridge({
        store,
        config,
        broadcast: () => {},
        fetchFn,
      });
      try {
        expect(store.countDeadSyncQueue()).toBe(0);
        const status = await bridge.checkStatus({ force: true });
        expect(status.deadLetterCount).toBe(0);
        expect(status.healthState).toBe('running');
      } finally {
        bridge.stopPolling();
        store.close();
      }
    } finally {
      try {
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // ignore transient Windows SQLite WAL handle delay in temp cleanup
      }
    }
  });
});
