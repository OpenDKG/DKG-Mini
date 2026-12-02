// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runAiAssist } from '../ai/assist.js';
import { OpenCodeExecution } from '../ai/opencode-driver.js';
import {
  discoverLocalOpenCodeUrl,
  parseOpenCodeCliJsonOutput,
  parseOpenCodeServePorts,
} from '../ai/opencode-discovery.js';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { DkgBridge } from '../dkg/client.js';
import { encryptSwmPacketV2, deriveTeamKeyScrypt, generateSwmSalt, computeKeyId } from '@dkg-mini/shared/crypto';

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

  it('records delete tombstone on deleteItem() so SWM sync never resurrects deleted plans', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dkg-tombstone-'));
    try {
      const store = new DaemonStore(dataDir);
      const created = store.createItem({
        mode: 'plan',
        title: 'Temporary Plan',
        body: 'Should stay deleted',
        visibility: 'team_swm',
      });
      const deleted = store.deleteItem(created.id);
      expect(deleted).toBe(true);
      expect(store.getItemById(created.id)).toBeUndefined();
      expect(store.isItemDeleted(created.id)).toBe(true);

      const salt = generateSwmSalt();
      const key = deriveTeamKeyScrypt('test-passphrase-1234', salt);
      const kid = computeKeyId(key);
      const peerKeys = store.getActorSwmSigningKey('temp_remote_signer');
      const peer = store.addContact({
        kind: 'human',
        handle: '@remote',
        displayName: 'Remote',
        trustLevel: 'trusted',
        swmPublicKey: peerKeys.publicKeyB64,
        capabilities: [],
        autoAcceptHandoffs: false,
      });

      const remoteItem = {
        ...created,
        senderId: peer.actorId,
        senderHandle: peer.handle,
        senderKind: peer.kind,
        visibility: 'team_swm' as const,
        swmSynced: true,
      };
      const packet = encryptSwmPacketV2({
        payload: {
          kind: 'item',
          mode: 'plan',
          subGraph: 'tasks',
          senderHandle: peer.handle,
          senderKind: 'human',
          isBroadcast: true,
          item: remoteItem,
        },
        key,
        kid,
        kdfSalt: salt.toString('base64url'),
        senderId: peer.actorId,
        senderSigningKey: peerKeys,
        seq: 1,
      });
      const envelope = Buffer.from(JSON.stringify(packet), 'utf8').toString('base64url');
      const config = {
        ...loadConfig({ DKG_MINI_DATA_DIR: dataDir }),
        dataDir,
        teamSwmPassphrase: 'test-passphrase-1234',
        dkgApiUrl: 'http://127.0.0.1:9200',
      };
      const fetchFn = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/api/query')) {
          return new Response(
            JSON.stringify({
              result: {
                bindings: [
                  { env: JSON.stringify(envelope), ts: JSON.stringify(new Date().toISOString()) },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response('Not found', { status: 404 });
      }) as unknown as typeof fetch;

      const bridge = new DkgBridge({ store, config, broadcast: () => {}, fetchFn });
      try {
        const imported = await bridge.pollSwm();
        expect(imported).toBe(0);
        expect(store.getItemById(created.id)).toBeUndefined();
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

  it('parses dynamic OpenCode serve ports and accepts plain-text summary replies from OpenCode', async () => {
    expect(
      parseOpenCodeServePorts([
        '"C:\\Apps\\opencode.exe" serve --stdio --hostname 127.0.0.1 --port 55553',
        'opencode serve --port=4097',
        'python script.py --port 9999',
      ]),
    ).toEqual([55553, 4097]);

    const config = {
      ...loadConfig({}),
      aiProvider: 'opencode' as const,
      opencodeUrl: 'http://127.0.0.1:55553',
    };
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/session')) {
        return new Response(JSON.stringify({ id: 'sess-1' }), { status: 200 });
      }
      if (url.endsWith('/session/sess-1/message')) {
        return new Response(
          JSON.stringify({ parts: [{ type: 'text', text: 'Concise plain-text summary.' }] }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const result = await runAiAssist(
      {
        mode: 'note',
        action: 'custom',
        prompt: 'Summarize',
        currentBody: 'Long input text',
        tone: 'concise',
      },
      { config, fetchFn },
    );
    expect(result.providerUsed).toBe('opencode');
    expect(result.text).toBe('Concise plain-text summary.');
  });

  it('parses OpenCode v2 CLI NDJSON events and throws on error-only stream', () => {
    const ndjson = [
      JSON.stringify({ type: 'step_start', sessionID: 'ses_1' }),
      JSON.stringify({
        type: 'text',
        sessionID: 'ses_1',
        part: { type: 'text', text: '{"title":"Summary","text":"Short overview."}' },
      }),
      JSON.stringify({ type: 'step_finish', sessionID: 'ses_1' }),
    ].join('\n');
    expect(parseOpenCodeCliJsonOutput(ndjson)).toBe(
      '{"title":"Summary","text":"Short overview."}',
    );

    const errNdjson = JSON.stringify({
      type: 'error',
      error: { message: 'UnexpectedStatus: 500' },
    });
    expect(() => parseOpenCodeCliJsonOutput(errNdjson)).toThrow(/UnexpectedStatus: 500/);
  });

  it('ignores 200 text/html SPA responses in discoverLocalOpenCodeUrl and falls back to opencodeCliRunner on HTTP 405', async () => {
    const htmlFetch = (async () =>
      new Response('<!doctype html><html><body>OpenCode</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })) as unknown as typeof fetch;

    const resolved = await discoverLocalOpenCodeUrl('http://127.0.0.1:55553', {
      fetchFn: htmlFetch,
      allowProcessScan: false,
    });
    expect(resolved).toBe('http://127.0.0.1:55553');

    const config = {
      ...loadConfig({}),
      aiProvider: 'opencode' as const,
      opencodeUrl: 'http://127.0.0.1:55553',
    };
    const v2Fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/session') && init?.method === 'GET') {
        return new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url.endsWith('/session') && init?.method === 'POST') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const jsonResult = await runAiAssist(
      {
        mode: 'note',
        action: 'custom',
        prompt: 'Summarize',
        currentBody: 'Detailed notes',
        tone: 'concise',
      },
      {
        config,
        fetchFn: v2Fetch,
        opencodeCliRunner: async () =>
          JSON.stringify({ title: 'Summary', text: 'CLI summary worked.' }),
      },
    );
    expect(jsonResult.providerUsed).toBe('opencode');
    expect(jsonResult.title).toBe('Summary');
    expect(jsonResult.text).toBe('CLI summary worked.');

    const plainResult = await runAiAssist(
      {
        mode: 'note',
        action: 'custom',
        prompt: 'Summarize',
        currentBody: 'Detailed notes',
        tone: 'concise',
      },
      {
        config,
        fetchFn: v2Fetch,
        opencodeCliRunner: async () => 'Plain CLI summary fallback.',
      },
    );
    expect(plainResult.providerUsed).toBe('opencode');
    expect(plainResult.text).toBe('Plain CLI summary fallback.');
  });

  it('anchorToVm proceeds to publish-async on HTTP 409 KA_WM_LIFECYCLE_REQUIRED and sendWm reopens locked WM assets', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dkg-wm-lifecycle-'));
    try {
      const store = new DaemonStore(dataDir);
      const item = store.createItem({
        mode: 'note',
        title: 'VM Anchor Lifecycle Note',
        body: 'Verify DKG V10 409 KA_WM_LIFECYCLE_REQUIRED handling',
        visibility: 'team_swm',
      });
      const itemVm = store.createItem({
        mode: 'note',
        title: 'Second Note For VM',
        body: 'Retry anchor after seal/share already ran',
        visibility: 'team_swm',
      });
      store.setSetting('dkgContextGraphId', 'dkg-mini-lifecycle-cg');

      const config = {
        ...loadConfig({ DKG_MINI_DATA_DIR: dataDir }),
        dataDir,
        dkgApiUrl: 'http://127.0.0.1:9200',
        dkgContextGraphId: 'dkg-mini-lifecycle-cg',
      };

      const seenCalls: string[] = [];
      let wmReopened = false;
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        seenCalls.push(`${method} ${new URL(url).pathname}`);

        if (url.endsWith('/api/info') || url.endsWith('/api/status')) {
          return new Response(
            JSON.stringify({ peerId: '12D3KooWLifecyclePeer', version: '10.1.3' }),
            { status: 200 },
          );
        }
        if (url.includes('/api/context-graph')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith('/api/knowledge-assets') && method === 'POST') {
          const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { name?: string };
          if (parsedBody.name?.startsWith('dkg-mini-vm-')) {
            return new Response(
              JSON.stringify({
                code: 'KA_WM_LIFECYCLE_REQUIRED',
                error: `Assertion "${parsedBody.name}" is not an active Working Memory draft; reopen it before mutating it`,
              }),
              { status: 409 },
            );
          }
          if (!wmReopened) {
            return new Response(
              JSON.stringify({
                code: 'KA_WM_LIFECYCLE_REQUIRED',
                error: `Assertion "${parsedBody.name}" is not an active Working Memory draft; reopen it before mutating it`,
              }),
              { status: 409 },
            );
          }
          return new Response(JSON.stringify({ ok: true, swmShared: true }), { status: 200 });
        }
        if (url.endsWith('/wm/discard') && method === 'POST') {
          return new Response(JSON.stringify({ code: 'KA_WM_LIFECYCLE_REQUIRED' }), { status: 409 });
        }
        if (url.endsWith('/wm/pull-from') && method === 'POST') {
          wmReopened = true;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith('/vm/publish-async') && method === 'POST') {
          return new Response(
            JSON.stringify({ jobId: 'job-409-recovered', kaUal: 'did:dkg:otp:20430/0xabc/1' }),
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
        nodeHomeDir: null,
      });
      try {
        expect(await bridge.publishToWm(item)).toBe(true);
        expect(seenCalls.some((c) => c.endsWith('/wm/discard'))).toBe(true);
        expect(seenCalls.some((c) => c.endsWith('/wm/pull-from'))).toBe(true);

        const { anchor } = await bridge.anchorToVm(itemVm.id);
        expect(anchor.state).toBe('pending');
        expect(anchor.jobId).toBe('job-409-recovered');
        expect(anchor.kaUal).toBe('did:dkg:otp:20430/0xabc/1');
        expect(seenCalls.some((c) => c.endsWith('/vm/publish-async'))).toBe(true);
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

  it('OpenCodeExecution falls back to cliRunner on HTTP 405 or connection failure and aborts cleanly', async () => {
    const cliCalls: Array<{ prompt: string; directory: string }> = [];
    const execOk = new OpenCodeExecution({
      baseUrl: 'http://127.0.0.1:55553',
      directory: 'D:\\Work\\Demo',
      prompt: 'Summarize recent commits',
      title: 'handoff test',
      rules: [],
      fetchFn: (async () => new Response('Method Not Allowed', { status: 405 })) as unknown as typeof fetch,
      cliRunner: async ({ prompt, directory }) => {
        cliCalls.push({ prompt, directory });
        return 'Completed via OpenCode v2 CLI';
      },
    });

    const stepResult = await execOk.step({
      step: 1,
      signal: new AbortController().signal,
    } as Parameters<OpenCodeExecution['step']>[0]);
    expect(stepResult).toEqual({
      done: true,
      output: 'Completed via OpenCode v2 CLI',
    });
    expect(cliCalls).toEqual([{ prompt: 'Summarize recent commits', directory: 'D:\\Work\\Demo' }]);

    let abortedObserved = false;
    const execAbort = new OpenCodeExecution({
      baseUrl: 'http://127.0.0.1:9',
      directory: 'D:\\Work\\Demo',
      prompt: 'Long running task',
      title: 'abort test',
      rules: [],
      fetchFn: (async () => {
        throw new TypeError('connect ECONNREFUSED');
      }) as unknown as typeof fetch,
      cliRunner: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            abortedObserved = true;
            reject(new Error('aborted'));
          });
        }),
    });

    const pending = execAbort.step({
      step: 1,
      signal: new AbortController().signal,
    } as Parameters<OpenCodeExecution['step']>[0]);
    await new Promise((r) => setTimeout(r, 20));
    await execAbort.abort('cancelled by user');
    await expect(pending).rejects.toThrow(/aborted/);
    expect(abortedObserved).toBe(true);
  });
});

describe('shared local DKG node token discovery (#237)', () => {
  it('falls back from dkg-node-home token (401) to a shared ecosystem node token once /api/status confirms a DKG node', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dkg-shared-fallback-'));
    const sharedHome = mkdtempSync(join(tmpdir(), 'dkg-axiom-home-'));
    try {
      const managedHome = join(dataDir, 'dkg-node-home');
      mkdirSync(managedHome, { recursive: true });
      writeFileSync(join(managedHome, 'config.json'), JSON.stringify({ apiPort: 9200 }), 'utf8');
      writeFileSync(join(managedHome, 'auth.token'), 'sidekick-managed-token\n', 'utf8');

      writeFileSync(join(sharedHome, 'config.json'), JSON.stringify({ apiPort: 9200 }), 'utf8');
      writeFileSync(join(sharedHome, 'auth.token'), '# header\naxiom-shared-token\n', 'utf8');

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
          const auth = hdrs.get('authorization');
          seenAuth.push(auth);
          if (auth === 'Bearer axiom-shared-token') {
            return new Response(
              JSON.stringify({ peerId: '12D3KooWAxiomSharedPeer', version: '10.1.2' }),
              { status: 200 },
            );
          }
          return new Response('Unauthorized', { status: 401 });
        }
        if (url.endsWith('/api/status')) {
          return new Response(
            JSON.stringify({ peerId: '12D3KooWAxiomSharedPeer', version: '10.1.2' }),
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
        sharedNodeHomes: [sharedHome],
      });
      try {
        const status = await bridge.checkStatus({ force: true });
        expect(seenAuth).toEqual(['Bearer sidekick-managed-token', 'Bearer axiom-shared-token']);
        expect(status.connected).toBe(true);
        expect(status.healthState).toBe('running');
        expect(status.peerId).toBe('12D3KooWAxiomSharedPeer');
        expect(bridge.getNodeAuthForUrl('http://127.0.0.1:9200')).toBe('axiom-shared-token');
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
      rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('refuses to try shared home tokens when /api/status returns no peerId (not a DKG node)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dkg-shared-nonnode-'));
    const sharedHome = mkdtempSync(join(tmpdir(), 'dkg-axiom-nonnode-'));
    try {
      const managedHome = join(dataDir, 'dkg-node-home');
      mkdirSync(managedHome, { recursive: true });
      writeFileSync(join(managedHome, 'config.json'), JSON.stringify({ apiPort: 9200 }), 'utf8');
      writeFileSync(join(managedHome, 'auth.token'), 'sidekick-managed-token\n', 'utf8');

      writeFileSync(join(sharedHome, 'config.json'), JSON.stringify({ apiPort: 9200 }), 'utf8');
      writeFileSync(join(sharedHome, 'auth.token'), 'axiom-shared-token\n', 'utf8');

      const store = new DaemonStore(dataDir);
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
          return new Response('Unauthorized', { status: 401 });
        }
        if (url.endsWith('/api/status')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      }) as unknown as typeof fetch;

      const bridge = new DkgBridge({
        store,
        config,
        broadcast: () => {},
        fetchFn,
        sharedNodeHomes: [sharedHome],
      });
      try {
        const status = await bridge.checkStatus({ force: true });
        expect(seenAuth).toEqual(['Bearer sidekick-managed-token']);
        expect(status.connected).toBe(false);
        expect(status.lastError).toMatch(/not a DKG node/i);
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
      rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('refuses to try shared home tokens when dkgNodePin is pinned to a different peerId', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dkg-shared-pin-'));
    const sharedHome = mkdtempSync(join(tmpdir(), 'dkg-axiom-pin-'));
    try {
      const managedHome = join(dataDir, 'dkg-node-home');
      mkdirSync(managedHome, { recursive: true });
      writeFileSync(join(managedHome, 'config.json'), JSON.stringify({ apiPort: 9200 }), 'utf8');
      writeFileSync(join(managedHome, 'auth.token'), 'sidekick-managed-token\n', 'utf8');

      writeFileSync(join(sharedHome, 'config.json'), JSON.stringify({ apiPort: 9200 }), 'utf8');
      writeFileSync(join(sharedHome, 'auth.token'), 'axiom-shared-token\n', 'utf8');

      const store = new DaemonStore(dataDir);
      store.setSetting(
        'dkgNodePin',
        JSON.stringify({ baseUrl: 'http://127.0.0.1:9200', peerId: '12D3KooWOriginalPinnedPeer' }),
      );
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
          return new Response('Unauthorized', { status: 401 });
        }
        if (url.endsWith('/api/status')) {
          return new Response(
            JSON.stringify({ peerId: '12D3KooWDifferentImpostorPeer', version: '10.1.2' }),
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
        sharedNodeHomes: [sharedHome],
      });
      try {
        const status = await bridge.checkStatus({ force: true });
        expect(seenAuth).toEqual(['Bearer sidekick-managed-token']);
        expect(status.connected).toBe(false);
        expect(status.lastError).toMatch(/DKG node identity changed/);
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
      rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('does not override an explicit DKG_AUTH_TOKEN configured for the URL', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dkg-shared-explicit-'));
    const sharedHome = mkdtempSync(join(tmpdir(), 'dkg-axiom-explicit-'));
    try {
      writeFileSync(join(sharedHome, 'config.json'), JSON.stringify({ apiPort: 9200 }), 'utf8');
      writeFileSync(join(sharedHome, 'auth.token'), 'axiom-shared-token\n', 'utf8');

      const store = new DaemonStore(dataDir);
      const config = {
        ...loadConfig({ DKG_MINI_DATA_DIR: dataDir }),
        dataDir,
        dkgApiUrl: 'http://127.0.0.1:9200',
        dkgAuthToken: 'explicit-wrong-token',
      };

      const seenAuth: Array<string | null> = [];
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const hdrs = new Headers(init?.headers);
        if (url.endsWith('/api/info')) {
          seenAuth.push(hdrs.get('authorization'));
          return new Response('Unauthorized', { status: 401 });
        }
        if (url.endsWith('/api/status')) {
          return new Response(
            JSON.stringify({ peerId: '12D3KooWAxiomSharedPeer', version: '10.1.2' }),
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
        sharedNodeHomes: [sharedHome],
      });
      try {
        const status = await bridge.checkStatus({ force: true });
        expect(seenAuth).toEqual(['Bearer explicit-wrong-token']);
        expect(status.connected).toBe(false);
        expect(status.healthState).toBe('degraded');
        expect(status.lastError).toMatch(/rejected the API token/);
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
      rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
