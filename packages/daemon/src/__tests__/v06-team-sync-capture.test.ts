import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SwmWirePacket } from '@dkg-mini/shared/crypto';
import type { WorkspaceItem } from '@dkg-mini/shared';
import { loadConfig } from '../config.js';
import { DaemonStore } from '../db.js';
import { DkgBridge } from '../dkg/client.js';
import { createDaemonApp, type DaemonApp } from '../server.js';

const tempDirs: string[] = [];
const storesToClose: DaemonStore[] = [];
const appsToClose: DaemonApp[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v06-'));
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

describe('v0.6 Team SWM Plan Sync, Multi-Recipient Routing & Capture Save', () => {
  it('publishes checklist completion over SWM on PATCH /api/items/:id and syncs crossed-out steps back to creator', async () => {
    const dirA = createTempDir();
    const dirB = createTempDir();
    const sharedPassphrase = 'team-swm-v06-sync-passphrase';
    const dkgPackets: SwmWirePacket[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true, peerId: 'peer_v06' }), { status: 200 });
      }
      if (url.endsWith('/api/knowledge-assets') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { visibility?: string; content?: SwmWirePacket };
        if (body.visibility === 'swm' && body.content) {
          dkgPackets.push(body.content);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/query') && init?.method === 'POST') {
        return new Response(JSON.stringify({ results: dkgPackets }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const configA = loadConfig({
      DKG_MINI_DATA_DIR: dirA,
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
      TEAM_SWM_PASSPHRASE: sharedPassphrase,
      DKG_API_URL: 'http://127.0.0.1:9200',
    });
    const appA = createDaemonApp({ config: configA, dataDir: dirA, fetchFn: mockFetch, startSchedulers: false });
    appsToClose.push(appA);
    appA.store.updateSelfIdentity({ handle: '@alice', displayName: 'Alice' });
    const addrA = await appA.listen();

    const storeB = new DaemonStore(dirB);
    storesToClose.push(storeB);
    storeB.updateSelfIdentity({ handle: '@bob', displayName: 'Bob' });
    const configB = loadConfig({
      DKG_MINI_DATA_DIR: dirB,
      TEAM_SWM_PASSPHRASE: sharedPassphrase,
      DKG_API_URL: 'http://127.0.0.1:9200',
    });
    const dkgB = new DkgBridge({ store: storeB, config: configB, broadcast: () => {}, fetchFn: mockFetch });

    // 1. Alice creates a shared Team SWM Plan with 2 steps
    const createRes = await fetch(`http://${addrA.host}:${addrA.port}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'plan',
        title: 'Release Checklist v0.6',
        body: 'Coordinate release verification across Alice and Bob.',
        visibility: 'team_swm',
        recipients: [{ kind: 'human', handle: '@bob', displayName: 'Bob' }],
        checklist: [
          { id: 's1', text: 'Run daemon test suite', done: false },
          { id: 's2', text: 'Verify desktop binary build', done: false },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { item: createdPlan } = (await createRes.json()) as { item: WorkspaceItem };
    await appA.dkg.flushSyncQueue();
    await new Promise((r) => setTimeout(r, 40));

    // 2. Bob polls SWM and receives the Plan
    const bobPulled = await dkgB.pollSwm();
    expect(bobPulled).toBeGreaterThanOrEqual(1);
    const bobPlan = storeB.getItemById(createdPlan.id);
    expect(bobPlan?.checklist).toHaveLength(2);
    expect(bobPlan?.checklist?.[0].done).toBe(false);

    // 3. Bob marks step 1 done and re-publishes via DKG SWM (like PATCH /api/items/:id)
    const updatedBobPlan = storeB.updateItem(createdPlan.id, {
      checklist: [
        { id: 's1', text: 'Run daemon test suite', done: true, completedBy: '@bob', completedAt: new Date().toISOString() },
        { id: 's2', text: 'Verify desktop binary build', done: false },
      ],
    })!;
    await dkgB.publishItem(updatedBobPlan);

    // 4. Alice polls SWM and receives Bob's crossed-out step without dropping it as self-origin!
    const alicePulled = await appA.dkg.pollSwm();
    expect(alicePulled).toBeGreaterThanOrEqual(1);
    const aliceSyncedPlan = appA.store.getItemById(createdPlan.id)!;
    expect(aliceSyncedPlan.checklist?.[0].done).toBe(true);
    expect(aliceSyncedPlan.checklist?.[0].completedBy).toBe('@bob');

    // 5. Alice marks step 2 done via HTTP PATCH -> automatically triggers SWM publish
    const patchRes = await fetch(`http://${addrA.host}:${addrA.port}/api/items/${createdPlan.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        checklist: [
          ...aliceSyncedPlan.checklist!.slice(0, 1),
          { id: 's2', text: 'Verify desktop binary build', done: true, completedBy: '@alice', completedAt: new Date().toISOString() },
        ],
      }),
    });
    expect(patchRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    const bobFinalPulled = await dkgB.pollSwm();
    expect(bobFinalPulled).toBeGreaterThanOrEqual(1);
    const bobFinalPlan = storeB.getItemById(createdPlan.id)!;
    expect(bobFinalPlan.checklist?.every((s) => s.done)).toBe(true);
  });

  it('delivers multi-recipient SWM items only to selected team members (excluding unselected peers)', async () => {
    const dirSender = createTempDir();
    const dirSelected = createTempDir();
    const dirUnselected = createTempDir();
    const sharedPassphrase = 'team-swm-multiselect-pass';
    const dkgPackets: SwmWirePacket[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/knowledge-assets') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { visibility?: string; content?: SwmWirePacket };
        if (body.visibility === 'swm' && body.content) {
          dkgPackets.push(body.content);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/query') && init?.method === 'POST') {
        return new Response(JSON.stringify({ results: dkgPackets }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const storeSender = new DaemonStore(dirSender);
    const storeBob = new DaemonStore(dirSelected);
    const storeCharlie = new DaemonStore(dirUnselected);
    storesToClose.push(storeSender, storeBob, storeCharlie);

    storeSender.updateSelfIdentity({ handle: '@alice', displayName: 'Alice' });
    storeBob.updateSelfIdentity({ handle: '@bob', displayName: 'Bob' });
    storeCharlie.updateSelfIdentity({ handle: '@charlie', displayName: 'Charlie' });

    const cfgSender = loadConfig({ DKG_MINI_DATA_DIR: dirSender, TEAM_SWM_PASSPHRASE: sharedPassphrase, DKG_API_URL: 'http://127.0.0.1:9200' });
    const cfgBob = loadConfig({ DKG_MINI_DATA_DIR: dirSelected, TEAM_SWM_PASSPHRASE: sharedPassphrase, DKG_API_URL: 'http://127.0.0.1:9200' });
    const cfgCharlie = loadConfig({ DKG_MINI_DATA_DIR: dirUnselected, TEAM_SWM_PASSPHRASE: sharedPassphrase, DKG_API_URL: 'http://127.0.0.1:9200' });

    const dkgSender = new DkgBridge({ store: storeSender, config: cfgSender, broadcast: () => {}, fetchFn: mockFetch });
    const dkgBob = new DkgBridge({ store: storeBob, config: cfgBob, broadcast: () => {}, fetchFn: mockFetch });
    const dkgCharlie = new DkgBridge({ store: storeCharlie, config: cfgCharlie, broadcast: () => {}, fetchFn: mockFetch });

    // Alice shares a Reminder ONLY with @bob and @dave (NOT @charlie)
    const item = storeSender.createItem({
      mode: 'reminder',
      title: 'Deploy API Gateway',
      body: 'Only selected reviewers',
      dueAt: new Date(Date.now() + 300_000).toISOString(),
      visibility: 'team_swm',
      recipient: { kind: 'human', handle: '@bob', displayName: 'Bob' },
      recipients: [
        { kind: 'human', handle: '@bob', displayName: 'Bob' },
        { kind: 'human', handle: '@dave', displayName: 'Dave' },
      ],
    });
    await dkgSender.publishItem(item);

    const bobCount = await dkgBob.pollSwm();
    const charlieCount = await dkgCharlie.pollSwm();
    expect(bobCount).toBe(1);
    expect(charlieCount).toBe(0);
    expect(storeBob.getItemById(item.id)?.title).toBe('Deploy API Gateway');
    expect(storeCharlie.getItemById(item.id)).toBeUndefined();
  });

  it('saves PNG screenshots and WebM recordings to Captures/ and optionally stages to DropShelf via POST /api/tools/save-capture', async () => {
    const dir = createTempDir();
    const config = loadConfig({
      DKG_MINI_DATA_DIR: dir,
      DAEMON_HOST: '127.0.0.1',
      DAEMON_PORT: '0',
    });
    const app = createDaemonApp({ config, dataDir: dir, startSchedulers: false });
    appsToClose.push(app);
    const addr = await app.listen();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    const pngRes = await fetch(`${baseUrl}/api/tools/save-capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'area-shot-test',
        kind: 'screenshot',
        mimeType: 'image/png',
        base64Data: `data:image/png;base64,${tinyPngBase64}`,
        stageToDropShelf: true,
      }),
    });
    expect(pngRes.status).toBe(201);
    const pngJson = (await pngRes.json()) as {
      fileName: string;
      sizeBytes: number;
      attachment?: { id: string; name: string };
    };
    expect(pngJson.fileName).toBe('area-shot-test.png');
    expect(pngJson).not.toHaveProperty('path');
    expect(fs.existsSync(path.join(dir, 'Captures', pngJson.fileName))).toBe(true);
    expect(pngJson.attachment?.name).toBe('area-shot-test.png');

    const stagingRes = await fetch(`${baseUrl}/api/staging`);
    const stagingJson = (await stagingRes.json()) as { attachments: Array<{ id: string }> };
    expect(stagingJson.attachments).toHaveLength(1);

    // WebM recording save verification
    const tinyWebmBase64 = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]).toString('base64');
    const recRes = await fetch(`${baseUrl}/api/tools/save-capture`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'screen-rec-test',
        kind: 'recording',
        mimeType: 'video/webm',
        base64Data: tinyWebmBase64,
        stageToDropShelf: true,
      }),
    });
    expect(recRes.status).toBe(201);
    const recJson = (await recRes.json()) as { fileName: string; sizeBytes: number };
    expect(recJson.fileName).toBe('screen-rec-test.webm');
    expect(recJson.sizeBytes).toBe(8);
    expect(fs.existsSync(path.join(dir, 'Captures', recJson.fileName))).toBe(true);
  });
});
