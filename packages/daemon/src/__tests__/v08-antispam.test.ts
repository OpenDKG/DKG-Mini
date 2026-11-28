import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonWsEvent, WorkspaceItem } from '@dkg-mini/shared';
import { SwmWirePacketSchema, encryptSwmPayload } from '@dkg-mini/shared/crypto';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { DkgBridge } from '../dkg/client.js';
import { SwmAntiSpamGuard } from '../security/antispam.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

const tempDirs: string[] = [];
const appsToClose: DaemonApp[] = [];
const storesToClose: DaemonStore[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v08-antispam-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (appsToClose.length > 0) {
    await appsToClose.pop()!.close();
  }
  while (storesToClose.length > 0) {
    storesToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startTestApp(): Promise<{ app: DaemonApp; baseUrl: string }> {
  const dir = createTempDir();
  const config = loadConfig({
    DKG_MINI_DATA_DIR: dir,
    DAEMON_HOST: '127.0.0.1',
    DAEMON_PORT: '0',
    TEAM_SWM_PASSPHRASE: 'v08-antispam-test-passphrase',
  });
  const app = createDaemonApp({
    config,
    dataDir: dir,
    startSchedulers: false,
    fetchFn: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });
  appsToClose.push(app);
  const addr = await app.listen();
  return { app, baseUrl: `http://${addr.host}:${addr.port}` };
}

describe('v0.8 SwmAntiSpamGuard & Rate Limiting', () => {
  it('enforces unit-level outbound/inbound sliding windows and duplicate cooldowns with window expiry', () => {
    const guard = new SwmAntiSpamGuard();
    const t0 = 1_700_000_000_000;

    // Duplicate outbound cooldown (30s)
    expect(
      guard.checkOutbound({
        mode: 'message',
        title: 'Hello',
        body: 'Same body',
        targetKeys: ['@alice'],
        isTeamBroadcast: false,
        nowMs: t0,
      }),
    ).toEqual({ allowed: true });

    const dup = guard.checkOutbound({
      mode: 'message',
      title: '  hello ',
      body: ' SAME BODY ',
      targetKeys: ['@alice'],
      isTeamBroadcast: false,
      nowMs: t0 + 5_000,
    });
    expect(dup.allowed).toBe(false);
    expect(dup.code).toBe('ANTISPAM_DUPLICATE');
    expect(dup.retryAfterSec).toBe(25);

    // Allowed again after 30s cooldown
    expect(
      guard.checkOutbound({
        mode: 'message',
        title: 'Hello',
        body: 'Same body',
        targetKeys: ['@alice'],
        isTeamBroadcast: false,
        nowMs: t0 + 30_000,
      }),
    ).toEqual({ allowed: true });

    // Direct target limit (6/min)
    for (let i = 0; i < 6; i += 1) {
      const res = guard.checkOutbound({
        mode: 'message',
        title: `Direct ${i}`,
        body: `Body ${i}`,
        targetKeys: ['@bob'],
        isTeamBroadcast: false,
        nowMs: t0 + i * 1_000,
      });
      expect(res.allowed).toBe(true);
    }
    const seventh = guard.checkOutbound({
      mode: 'message',
      title: 'Direct 6',
      body: 'Body 6',
      targetKeys: ['@bob'],
      isTeamBroadcast: false,
      nowMs: t0 + 10_000,
    });
    expect(seventh.allowed).toBe(false);
    expect(seventh.code).toBe('ANTISPAM_TARGET_LIMIT');
    expect(seventh.retryAfterSec).toBe(50);

    // Allowed after 60s window expires
    expect(
      guard.checkOutbound({
        mode: 'message',
        title: 'Direct 6',
        body: 'Body 6',
        targetKeys: ['@bob'],
        isTeamBroadcast: false,
        nowMs: t0 + 60_000,
      }),
    ).toEqual({ allowed: true });
  });

  it('returns 429 with retryAfterSec on immediate identical send for both POST /api/items and PATCH /api/items/:id share', async () => {
    const { baseUrl } = await startTestApp();

    // 1. POST /api/items duplicate cooldown
    const postPayload = {
      mode: 'message',
      title: 'Sync Standup',
      body: 'Meet at 10:00 UTC',
      recipient: { kind: 'human', handle: '@alice' },
      visibility: 'team_swm',
    };
    const firstPost = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(postPayload),
    });
    expect(firstPost.status).toBe(201);

    const dupPost = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(postPayload),
    });
    expect(dupPost.status).toBe(429);
    const dupPostBody = (await dupPost.json()) as {
      error: string;
      retryAfterSec: number;
      code: string;
    };
    expect(dupPostBody.code).toBe('ANTISPAM_DUPLICATE');
    expect(dupPostBody.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(dupPostBody.error).toContain('duplicate send blocked');

    // 2. PATCH /api/items/:id share duplicate cooldown
    const privateCreate = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'note',
        title: 'Draft Architecture Note',
        body: 'Initial private draft',
        visibility: 'private',
      }),
    });
    expect(privateCreate.status).toBe(201);
    const { item: createdPrivate } = (await privateCreate.json()) as { item: WorkspaceItem };

    const sharePatch = {
      visibility: 'team_swm',
      recipient: { kind: 'human', handle: '@bob' },
    };
    const firstPatch = await fetch(`${baseUrl}/api/items/${createdPrivate.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sharePatch),
    });
    expect(firstPatch.status).toBe(200);

    const dupPatch = await fetch(`${baseUrl}/api/items/${createdPrivate.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sharePatch),
    });
    expect(dupPatch.status).toBe(429);
    const dupPatchBody = (await dupPatch.json()) as {
      error: string;
      retryAfterSec: number;
      code: string;
    };
    expect(dupPatchBody.code).toBe('ANTISPAM_DUPLICATE');
    expect(dupPatchBody.retryAfterSec).toBeGreaterThanOrEqual(1);
  });

  it('allows 3 distinct outbound @team broadcasts and blocks the 4th with 429', async () => {
    const { baseUrl } = await startTestApp();

    for (let i = 1; i <= 3; i += 1) {
      const res = await fetch(`${baseUrl}/api/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'message',
          title: `Team Broadcast #${i}`,
          body: `Announcement payload #${i}`,
          recipient: { kind: 'team', handle: '@team' },
          visibility: 'team_swm',
        }),
      });
      expect(res.status).toBe(201);
    }

    const fourthRes = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'message',
        title: 'Team Broadcast #4',
        body: 'Announcement payload #4',
        recipient: { kind: 'team', handle: '@team' },
        visibility: 'team_swm',
      }),
    });
    expect(fourthRes.status).toBe(429);
    const fourthBody = (await fourthRes.json()) as {
      error: string;
      retryAfterSec: number;
      code: string;
    };
    expect(fourthBody.code).toBe('ANTISPAM_TEAM_LIMIT');
    expect(fourthBody.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(fourthBody.error).toContain('team broadcast limit');
  });

  it('does NOT throttle normal Plan checklist toggles via PATCH /api/items/:id', async () => {
    const { baseUrl } = await startTestApp();

    const createRes = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'plan',
        title: 'Release Checklist',
        body: 'Shared launch steps',
        recipient: { kind: 'team', handle: '@team' },
        visibility: 'team_swm',
        checklist: [
          { id: 'step-1', text: 'Run tests', done: false },
          { id: 'step-2', text: 'Tag build', done: false },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { item } = (await createRes.json()) as { item: WorkspaceItem };

    for (let i = 0; i < 12; i += 1) {
      const done = i % 2 === 0;
      const patchRes = await fetch(`${baseUrl}/api/items/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          checklist: [
            { id: 'step-1', text: 'Run tests', done },
            { id: 'step-2', text: 'Tag build', done: !done },
          ],
        }),
      });
      expect(patchRes.status).toBe(200);
    }
  });

  it('drops inbound SWM rate-limit and duplicate floods in pollSwm() and records security_events', async () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    storesToClose.push(store);

    const passphrase = 'v08-inbound-antispam-passphrase';
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      TEAM_SWM_PASSPHRASE: passphrase,
    });
    const remoteSender = store.addContact({
      kind: 'human',
      handle: '@flooder',
      displayName: 'Remote Sender',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: false,
    });

    const makePacket = (idx: number, title: string, body: string, itemId = `item_in_${idx}`) => {
      const item: WorkspaceItem = {
        id: itemId,
        mode: 'message',
        title,
        body,
        senderId: remoteSender.actorId,
        senderHandle: remoteSender.handle,
        senderKind: 'human',
        recipient: { kind: 'team', handle: '@team' },
        status: 'active',
        visibility: 'team_swm',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      return SwmWirePacketSchema.parse({
        packetId: `swm_flood_${idx}_${Math.random().toString(16).slice(2, 10)}`,
        mode: 'message',
        subGraph: 'chat',
        senderId: remoteSender.actorId,
        senderHandle: remoteSender.handle,
        senderKind: 'human',
        recipientKind: 'team',
        recipientHandle: '@team',
        timestamp: item.updatedAt,
        encrypted: encryptSwmPayload(JSON.stringify(item), passphrase),
      });
    };

    // 11 distinct packets + 1 duplicate packet from the same sender
    const packets = [
      ...Array.from({ length: 11 }, (_, i) =>
        makePacket(i, `Message #${i}`, `Distinct body #${i}`),
      ),
      makePacket(99, 'Message #0', 'Distinct body #0'),
    ];

    const events: DaemonWsEvent[] = [];
    const bridge = new DkgBridge({
      store,
      config,
      broadcast: (e) => events.push(e),
      antiSpam: new SwmAntiSpamGuard(),
      fetchFn: async (input) => {
        if (String(input).endsWith('/api/query')) {
          return new Response(JSON.stringify({ results: packets }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const pulled = await bridge.pollSwm();
    expect(pulled).toBe(10);

    // Dropped packets are marked seen so subsequent polls do not re-trigger
    expect(await bridge.pollSwm()).toBe(0);

    const securityEvents = store.listSecurityEvents(20);
    expect(securityEvents.length).toBe(2);
    for (const ev of securityEvents) {
      expect(ev.source).toBe('swm_inbound');
      expect(ev.action).toBe('block');
      expect(ev.severity).toBe('medium');
      expect(ev.riskScore).toBe(65);
      expect(ev.engineUsed).toBe('local');
      expect(ev.actorHandle).toBe(remoteSender.handle);
    }
    expect(events.filter((e) => e.type === 'security_event')).toHaveLength(2);
  });
});
