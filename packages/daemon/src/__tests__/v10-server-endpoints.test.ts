// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthSessionStateSchema,
  DkgWikiStatusSchema,
  UpdateStatusSchema,
  type DaemonWsEvent,
} from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { createDaemonApp, type DaemonApp } from '../server.js';
import {
  createDaemonApp as createAuthedDaemonApp,
  fetch as authedFetch,
  WebSocket as AuthedWebSocket,
} from './helpers/authed-daemon.js';

const tempDirs: string[] = [];
const activeApps: DaemonApp[] = [];

function createTempDir(prefix = 'dkg-mini-v10-http-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeApps.length > 0) {
    await activeApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function parseMcpToolJson(rpcBody: Record<string, unknown>): Record<string, unknown> {
  const result = rpcBody.result as {
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  expect(result?.isError).not.toBe(true);
  return JSON.parse(result?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
}

describe('v1.0 daemon HTTP & WS server endpoints', () => {
  it('serves POST /mcp JSON-RPC 2.0 (with bearer auth), GET /api/mcp/info, and GET /api/harnesses', async () => {
    const dir = createTempDir();
    const token = 'v10-mcp-bearer-token';
    const config = loadConfig({
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
      DKG_MINI_DATA_DIR: dir,
      DEVICE_BEARER_TOKEN: token,
      AI_PROVIDER: 'heuristic',
    });

    const app = createDaemonApp({
      config,
      dataDir: dir,
      startSchedulers: false,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes('4096/global/health')) {
          return new Response(JSON.stringify({ healthy: true }), { status: 200 });
        }
        if (url.includes('11434/api/tags')) {
          return new Response(JSON.stringify({ models: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    activeApps.push(app);

    const claude = app.store.registerLocalAgent({
      handle: 'claude-code',
      displayName: 'Claude Code',
      agentRuntime: 'claude-code',
      capabilities: ['code', 'review'],
      autoAcceptHandoffs: true,
    });
    const opencode = app.store.findActorByHandleOrId('@owner/opencode')!;
    expect(opencode).toBeDefined();

    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // Unauthenticated POST /mcp returns 401
    const unauthMcp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(unauthMcp.status).toBe(401);

    // Unauthenticated health is a liveness probe only (#6); with the token it exposes the version
    const anonHealth = (await (await fetch(`${baseUrl}/api/health`)).json()) as Record<string, unknown>;
    expect(anonHealth).toEqual({ ok: true, service: '@dkg-mini/daemon', authRequired: true });
    const healthRes = await fetch(`${baseUrl}/api/health`, { headers });
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; version: string };
    expect(health.ok).toBe(true);
    expect(health.version).toMatch(/^\d+\.\d+\.\d+/);

    // MCP initialize
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      jsonrpc: string;
      id: number;
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(initJson.jsonrpc).toBe('2.0');
    expect(initJson.result.protocolVersion).toBe('2025-03-26');
    expect(initJson.result.serverInfo.name).toBe('dkg-mini-mcp');

    // Notification returns 204 No Content
    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(204);

    // tools/list
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listJson.result.tools.map((t) => t.name)).toEqual([
      'dkg_list_agents',
      'dkg_send_agent_message',
      'dkg_read_inbox',
      'dkg_ack_message',
      'dkg_dispatch_handoff',
      'dkg_create_note_or_plan',
      'dkg_get_status',
    ]);

    // Roundtrip: dkg_send_agent_message -> dkg_read_inbox -> dkg_ack_message
    const sendRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'dkg_send_agent_message',
          arguments: {
            fromAgent: claude.handle,
            toAgent: opencode.handle,
            title: 'HTTP MCP Sync',
            message: 'Verify HTTP JSON-RPC roundtrip',
            threadId: 'thread_http_1',
          },
        },
      }),
    });
    expect(sendRes.status).toBe(200);
    const sendData = parseMcpToolJson((await sendRes.json()) as Record<string, unknown>);
    expect(sendData.fromHandle).toBe(claude.handle);
    expect(sendData.toHandle).toBe(opencode.handle);
    const itemId = String(sendData.itemId);

    const inboxRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'dkg_read_inbox',
          arguments: { agent: opencode.handle },
        },
      }),
    });
    expect(inboxRes.status).toBe(200);
    const inboxData = parseMcpToolJson((await inboxRes.json()) as Record<string, unknown>);
    expect(inboxData.count).toBe(1);
    expect((inboxData.items as Array<{ id: string }>)[0].id).toBe(itemId);

    const ackRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'dkg_ack_message',
          arguments: {
            itemId,
            actor: opencode.handle,
            status: 'done',
            message: 'Completed over HTTP',
            output: 'All green',
          },
        },
      }),
    });
    expect(ackRes.status).toBe(200);
    const ackData = parseMcpToolJson((await ackRes.json()) as Record<string, unknown>);
    expect(ackData.status).toBe('done');
    expect(ackData.itemId).toBe(itemId);

    // GET /api/mcp/info
    const infoRes = await fetch(`${baseUrl}/api/mcp/info`, { headers });
    expect(infoRes.status).toBe(200);
    const infoJson = (await infoRes.json()) as {
      httpUrl: string;
      stdioCommand: string;
      tools: unknown[];
      resources: unknown[];
    };
    expect(infoJson.httpUrl).toBe(`${baseUrl}/mcp`);
    expect(infoJson.stdioCommand).toBe('dkg-mini-mcp');
    expect(infoJson.tools).toHaveLength(7);
    expect(infoJson.resources).toHaveLength(3);

    // GET /api/harnesses
    const harnessesRes = await fetch(`${baseUrl}/api/harnesses`, { headers });
    expect(harnessesRes.status).toBe(200);
    const harnessesJson = (await harnessesRes.json()) as {
      mcpHttpUrl: string;
      mcpStdioCommand: string;
      harnesses: Array<{ id: string; running: boolean }>;
      apiKeyProviders: Array<{ id: string }>;
    };
    expect(harnessesJson.mcpHttpUrl).toBe(`${baseUrl}/mcp`);
    expect(harnessesJson.mcpStdioCommand).toBe('dkg-mini-mcp');
    expect(harnessesJson.harnesses).toHaveLength(11);
    expect(harnessesJson.harnesses.find((h) => h.id === 'opencode')?.running).toBe(true);
    expect(harnessesJson.harnesses.find((h) => h.id === 'ollama')?.running).toBe(true);
    expect(harnessesJson.apiKeyProviders.length).toBeGreaterThanOrEqual(6);
  });

  it('serves /api/auth/* session, register (409 on conflict), OTP login, switch, logout, and WS events', async () => {
    const dir = createTempDir();
    const sentCodes: string[] = [];

    const config = loadConfig({
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
      DKG_MINI_DATA_DIR: dir,
      AI_PROVIDER: 'heuristic',
      DKG_AUTH_SERVICE_URL: 'https://auth.opendkg.org',
    });

    const app = createAuthedDaemonApp({
      config,
      dataDir: dir,
      startSchedulers: false,
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/v1/otp/request')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            email: string;
            desiredHandle?: string;
          };
          const code = '482913';
          sentCodes.push(code);
          return new Response(
            JSON.stringify({
              challengeId: 'ch_v10_http_1',
              email: body.email,
              desiredHandle: body.desiredHandle ?? '@bob',
              mode: 'register',
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              delivery: 'opendkg_auth',
              message: `6-digit verification code sent to ${body.email}.`,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/v1/otp/verify')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            challengeId: string;
            code: string;
          };
          if (body.code !== '482913') {
            return new Response(JSON.stringify({ error: 'Invalid code' }), { status: 400 });
          }
          return new Response(
            JSON.stringify({
              verified: true,
              isNewAccount: true,
              account: {
                actorId: 'dkgm_u_bobv10http0001',
                handle: '@bob',
                displayName: 'Bob Builder',
                email: 'bob@example.com',
                emailVerified: true,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      },
    });
    activeApps.push(app);

    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const headers = { 'Content-Type': 'application/json' };

    const wsEvents: DaemonWsEvent[] = [];
    const ws = new AuthedWebSocket(`ws://${addr.host}:${addr.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (err) => reject(err), { once: true });
    });
    ws.addEventListener('message', (msg) => {
      wsEvents.push(JSON.parse(String(msg.data)) as DaemonWsEvent);
    });

    try {
      // Initial session has migrated @owner
      const initSessionRes = await authedFetch(`${baseUrl}/api/auth/session`);
      expect(initSessionRes.status).toBe(200);
      const initSession = AuthSessionStateSchema.parse(await initSessionRes.json());
      expect(initSession.authenticated).toBe(true);
      expect(initSession.activeUser?.handle).toBe('@owner');

      // Register @alice -> 201
      const regRes = await authedFetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          handle: '@alice',
          displayName: 'Alice Vance',
          email: 'alice@example.com',
        }),
      });
      expect(regRes.status).toBe(201);
      const regJson = (await regRes.json()) as {
        session: { authenticated: boolean; activeUser?: { handle: string } };
        self: { handle: string };
        inviteCard: string;
      };
      expect(regJson.session.authenticated).toBe(true);
      expect(regJson.session.activeUser?.handle).toBe('@alice');
      expect(regJson.self.handle).toBe('@alice');
      expect(regJson.inviteCard).toContain('dkgmini://actor/');

      // Duplicate @handle (case-insensitive) -> 409 HANDLE_TAKEN
      const dupHandleRes = await authedFetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          handle: '@ALICE',
          displayName: 'Duplicate Alice',
          email: 'other@example.com',
        }),
      });
      expect(dupHandleRes.status).toBe(409);
      const dupHandleJson = (await dupHandleRes.json()) as { error: string; code: string };
      expect(dupHandleJson.code).toBe('HANDLE_TAKEN');

      // Duplicate email (case-insensitive) -> 409 EMAIL_TAKEN
      const dupEmailRes = await authedFetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          handle: '@alice2',
          displayName: 'Alice Two',
          email: 'ALICE@example.com',
        }),
      });
      expect(dupEmailRes.status).toBe(409);
      const dupEmailJson = (await dupEmailRes.json()) as { error: string; code: string };
      expect(dupEmailJson.code).toBe('EMAIL_TAKEN');

      // Logout -> authenticated: false
      const logoutRes = await authedFetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      expect(logoutRes.status).toBe(200);
      const logoutSession = AuthSessionStateSchema.parse(
        ((await logoutRes.json()) as { session: unknown }).session,
      );
      expect(logoutSession.authenticated).toBe(false);
      expect(logoutSession.activeUser).toBeUndefined();

      const afterLogoutRes = await authedFetch(`${baseUrl}/api/auth/session`);
      const afterLogout = AuthSessionStateSchema.parse(await afterLogoutRes.json());
      expect(afterLogout.authenticated).toBe(false);
      expect(afterLogout.savedAccounts.map((a) => a.handle)).toContain('@alice');

      // Switch back to @alice
      const switchRes = await authedFetch(`${baseUrl}/api/auth/switch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ userIdOrHandle: '@alice' }),
      });
      expect(switchRes.status).toBe(200);
      const switchJson = (await switchRes.json()) as {
        session: { authenticated: boolean; activeUser?: { handle: string } };
        self: { handle: string };
        inviteCard: string;
      };
      expect(switchJson.session.authenticated).toBe(true);
      expect(switchJson.session.activeUser?.handle).toBe('@alice');
      expect(switchJson.self.handle).toBe('@alice');

      // Test email OTP login flow over HTTP via OpenDKG Auth service
      const reqOtpRes = await authedFetch(`${baseUrl}/api/auth/login/request-otp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email: 'bob@example.com',
          preferredHandle: '@bob',
          displayName: 'Bob Builder',
        }),
      });
      expect(reqOtpRes.status).toBe(200);
      const reqOtpJson = (await reqOtpRes.json()) as { challengeId: string; delivery: string };
      expect(reqOtpJson.delivery).toBe('opendkg_auth');
      const otpCode = sentCodes[0];

      const verifyOtpRes = await authedFetch(`${baseUrl}/api/auth/login/verify-otp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          challengeId: reqOtpJson.challengeId,
          code: otpCode,
        }),
      });
      expect(verifyOtpRes.status).toBe(200);
      const verifyOtpJson = (await verifyOtpRes.json()) as {
        verified: boolean;
        session: { activeUser?: { handle: string } };
        self: { handle: string };
        inviteCard: string;
      };
      expect(verifyOtpJson.verified).toBe(true);
      expect(verifyOtpJson.session.activeUser?.handle).toBe('@bob');
      expect(verifyOtpJson.self.handle).toBe('@bob');
      expect(verifyOtpJson.inviteCard).toContain('dkgmini://actor/');

      await new Promise((r) => setTimeout(r, 50));
      expect(
        wsEvents.some(
          (e) =>
            e.type === 'auth_session_changed' &&
            e.authenticated === true &&
            e.handle === '@alice',
        ),
      ).toBe(true);
      expect(
        wsEvents.some((e) => e.type === 'auth_session_changed' && e.authenticated === false),
      ).toBe(true);
      expect(
        wsEvents.some(
          (e) =>
            e.type === 'auth_session_changed' && e.authenticated === true && e.handle === '@bob',
        ),
      ).toBe(true);
    } finally {
      ws.close();
    }
  });

  it('serves /api/updates/status, /api/updates/check, /api/updates/dismiss, and /api/updates/settings', async () => {
    const dir = createTempDir();
    const config = loadConfig({
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
      DKG_MINI_DATA_DIR: dir,
    });

    const app = createAuthedDaemonApp({
      config,
      dataDir: dir,
      startSchedulers: false,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes('api.github.com/repos/OpenDKG/DKG-Sidekick/releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v9.9.0',
              prerelease: false,
              draft: false,
              html_url: 'https://github.com/OpenDKG/DKG-Sidekick/releases/tag/v9.9.0',
              published_at: '2026-11-27T18:00:00Z',
              body: '- Added MCP JSON-RPC endpoint\n- Added DKG-Wiki promotion',
            }),
            { status: 200, headers: { etag: '"etag-v990"' } },
          );
        }
        return new Response('{}', { status: 404 });
      },
    });
    activeApps.push(app);

    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const headers = { 'Content-Type': 'application/json' };

    const initRes = await authedFetch(`${baseUrl}/api/updates/status`);
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as Record<string, unknown>;
    expect(UpdateStatusSchema.parse(initBody).updateAvailable).toBe(false);
    expect(initBody.enabled).toBe(true);
    expect(initBody.isDismissed).toBe(false);
    expect(initBody.notes).toEqual([]);

    const checkRes = await authedFetch(`${baseUrl}/api/updates/check`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(checkRes.status).toBe(200);
    const checkBody = (await checkRes.json()) as Record<string, unknown>;
    const parsedCheck = UpdateStatusSchema.parse(checkBody);
    expect(parsedCheck.updateAvailable).toBe(true);
    expect(parsedCheck.latestVersion).toBe('9.9.0');
    expect(parsedCheck.summaryText).toContain('Added MCP JSON-RPC endpoint');
    expect(parsedCheck.releaseNotesText).toContain('Added DKG-Wiki promotion');
    expect(parsedCheck.lastCheckSucceeded).toBe(true);
    expect(checkBody.notes).toEqual([
      'Added MCP JSON-RPC endpoint',
      'Added DKG-Wiki promotion',
    ]);
    expect(checkBody.summary).toContain('Added MCP JSON-RPC endpoint');

    const dismissRes = await authedFetch(`${baseUrl}/api/updates/dismiss`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ version: '9.9.0' }),
    });
    expect(dismissRes.status).toBe(200);
    const dismissBody = (await dismissRes.json()) as Record<string, unknown>;
    expect(dismissBody.isDismissed).toBe(true);
    expect(dismissBody.dismissedVersion).toBe('9.9.0');

    const settingsRes = await authedFetch(`${baseUrl}/api/updates/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ checkForUpdates: false }),
    });
    expect(settingsRes.status).toBe(200);
    const settingsBody = (await settingsRes.json()) as Record<string, unknown>;
    expect(settingsBody.enabled).toBe(false);
    expect(settingsBody.checkForUpdates).toBe(false);
  });

  it('serves /api/wiki/status, /api/wiki/settings, and /api/wiki/promote with { items } discovery', async () => {
    const dir = createTempDir();
    const postedNodes: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    const config = loadConfig({
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
      DKG_MINI_DATA_DIR: dir,
    });

    const app = createAuthedDaemonApp({
      config,
      dataDir: dir,
      startSchedulers: false,
      fetchFn: async (input, init) => {
        const url = String(input);
        const auth =
          init?.headers && !Array.isArray(init.headers)
            ? (init.headers as Record<string, string>).Authorization
            : undefined;

        if (url.endsWith('/healthz')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith('/api/v1/workspaces')) {
          return new Response(
            JSON.stringify({ items: [{ id: 'ws_items_1', name: 'OpenDKG' }] }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/workspaces/ws_items_1/projects')) {
          return new Response(
            JSON.stringify({ items: [{ id: 'proj_items_1', name: 'Knowledge Base' }] }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/v1/nodes') && init?.method === 'POST') {
          const parsedBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
          postedNodes.push({ auth, body: parsedBody });
          return new Response(
            JSON.stringify({ node: { id: 'node_wiki_1', key: parsedBody.key } }),
            { status: 201 },
          );
        }
        return new Response('Not found', { status: 404 });
      },
    });
    activeApps.push(app);

    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;
    const headers = { 'Content-Type': 'application/json' };

    const statusRes = await authedFetch(`${baseUrl}/api/wiki/status`);
    expect(statusRes.status).toBe(200);
    const wikiStatus = DkgWikiStatusSchema.parse(await statusRes.json());
    expect(wikiStatus.reachable).toBe(true);
    expect(wikiStatus.hasToken).toBe(false);

    const patchRes = await authedFetch(`${baseUrl}/api/wiki/settings`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        url: 'http://127.0.0.1:3929',
        token: ['mock', 'wiki', 'token'].join('-'),
      }),
    });
    expect(patchRes.status).toBe(200);
    const updatedWiki = DkgWikiStatusSchema.parse(await patchRes.json());
    expect(updatedWiki.hasToken).toBe(true);

    // Promote an existing stored item by itemId
    const item = app.store.createItem({
      mode: 'note',
      title: 'Architecture Decision',
      body: 'Use { items } shape from DKG-Wiki',
      visibility: 'private',
    });
    const promoteItemRes = await authedFetch(`${baseUrl}/api/wiki/promote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ itemId: item.id }),
    });
    expect(promoteItemRes.status).toBe(200);
    const promoteItemJson = (await promoteItemRes.json()) as {
      ok: boolean;
      workspaceId: string;
      projectId: string;
      node: { id: string };
    };
    expect(promoteItemJson.ok).toBe(true);
    expect(promoteItemJson.workspaceId).toBe('ws_items_1');
    expect(promoteItemJson.projectId).toBe('proj_items_1');
    expect(promoteItemJson.node.id).toBe('node_wiki_1');

    // Promote ad-hoc { title, body, mode }
    const promoteAdHocRes = await authedFetch(`${baseUrl}/api/wiki/promote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'Quick Wiki Plan',
        body: 'Ship v1.0',
        mode: 'plan',
      }),
    });
    expect(promoteAdHocRes.status).toBe(200);
    const promoteAdHocJson = (await promoteAdHocRes.json()) as { ok: boolean };
    expect(promoteAdHocJson.ok).toBe(true);
    expect(postedNodes).toHaveLength(2);
    expect(postedNodes[0].auth).toBe('Bearer mock-wiki-token');
    expect(postedNodes[1].body.type).toBe('task');

    // Missing itemId returns 404
    const missingRes = await authedFetch(`${baseUrl}/api/wiki/promote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ itemId: 'nonexistent_item_999' }),
    });
    expect(missingRes.status).toBe(404);
  });
});
