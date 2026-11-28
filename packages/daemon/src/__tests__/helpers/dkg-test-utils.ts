// SPDX-License-Identifier: GPL-3.0-or-later
// Shared helpers for tests that run DkgBridge against the contract-faithful fake DKG node.
import {
  SwmWirePacketSchema,
  computeKeyId,
  decryptSwmPacketV2,
  deriveTeamKeyScrypt,
  encryptSwmPacketV2,
  generateSwmSalt,
  generateSwmSigningKeypair,
  type SwmKeypair,
  type SwmPlaintextPayloadV2,
  type SwmWirePacket,
} from '@dkg-mini/shared/crypto';
import type { WorkspaceItem } from '@dkg-mini/shared';
import { loadConfig, type DaemonConfig } from '../../config.js';
import { SWM_PREDICATES, buildSwmPacketQuads, mapModeToSubGraph, parseRdfLiteral, type DkgBridge } from '../../dkg/client.js';
import { FakeDkgNetwork, type FakeDkgNode, type FakeQuad } from './fake-dkg-node.js';

export const TEST_TEAM_PASSPHRASE = 'secret-team-passphrase-2026';

export function decryptPacketForTest(packet: SwmWirePacket, passphrase: string): SwmPlaintextPayloadV2 {
  if (!packet.kdfSalt) throw new Error('Packet has no kdfSalt for passphrase derivation');
  const key = deriveTeamKeyScrypt(passphrase, Buffer.from(packet.kdfSalt, 'base64url'));
  return decryptSwmPacketV2(packet, key);
}

export function makeSignedItemPacketV2(input: {
  item: WorkspaceItem;
  passphrase: string;
  signingKey?: SwmKeypair;
  seq?: number;
  packetId?: string;
}): SwmWirePacket {
  const salt = generateSwmSalt();
  const key = deriveTeamKeyScrypt(input.passphrase, salt);
  const kid = computeKeyId(key);
  const signingKey = input.signingKey ?? generateSwmSigningKeypair();
  const allRecipients = [
    ...(input.item.recipient ? [input.item.recipient] : []),
    ...(input.item.recipients ?? []),
  ];
  const primary = allRecipients[0];
  return encryptSwmPacketV2({
    payload: {
      kind: 'item',
      mode: input.item.mode,
      subGraph: mapModeToSubGraph(input.item.mode),
      senderHandle: input.item.senderHandle,
      senderKind: input.item.senderKind,
      recipientId: primary?.actorId,
      recipientHandle: primary?.handle,
      recipientKind: primary?.kind,
      isBroadcast: allRecipients.length === 0 || primary?.kind === 'team',
      item: input.item,
    },
    key,
    kid,
    kdfSalt: salt.toString('base64url'),
    senderId: input.item.senderId,
    senderSigningKey: signingKey,
    seq: input.seq ?? 1,
    timestamp: input.item.updatedAt,
    packetId: input.packetId,
  });
}

export function nodeConfig(
  dataDir: string,
  node: FakeDkgNode,
  extra: Record<string, string> = {},
): DaemonConfig {
  return loadConfig({
    DKG_MINI_DATA_DIR: dataDir,
    TEAM_SWM_PASSPHRASE: TEST_TEAM_PASSPHRASE,
    DKG_API_URL: node.url,
    DKG_AUTH_TOKEN: node.token,
    DKG_CONTEXT_GRAPH_ID: 'dkg-mini-test-team',
    ...extra,
  });
}

/** Places a packet in a fake node's SWM exactly as DKG Mini's own publisher would write it. */
export function injectSwmPacket(node: FakeDkgNode, contextGraphId: string, packet: SwmWirePacket, sentAt?: string): void {
  const assetName = `dkgmini-${packet.packetId}`;
  node.receiveSwm(contextGraphId, {
    assetName,
    quads: buildSwmPacketQuads({
      assetName,
      packetId: packet.packetId,
      envelope: Buffer.from(JSON.stringify(packet), 'utf8').toString('base64url'),
      sentAt: sentAt ?? new Date().toISOString(),
    }),
    receivedAt: Date.now(),
  });
}

export function decodePacket(quads: FakeQuad[]): SwmWirePacket {
  const env = quads.find((q) => q.predicate === SWM_PREDICATES.envelope);
  if (!env) throw new Error('no envelope quad');
  const literal = parseRdfLiteral(env.object);
  if (!literal) throw new Error('envelope is not a literal');
  return SwmWirePacketSchema.parse(JSON.parse(Buffer.from(literal, 'base64url').toString('utf8')));
}

/** Curator invites the joiner through the real invite → sign-join → request-join → approve flow. */
export async function joinTeam(curator: DkgBridge, joiner: DkgBridge, _curatorNode?: FakeDkgNode): Promise<void> {
  await curator.checkStatus();
  await joiner.checkStatus();
  if (!(await curator.ensureContextGraph())) throw new Error('curator graph not ready');
  const invite = await curator.createTeamInvite();
  await joiner.joinTeam(invite.inviteCode);
  const requests = (await curator.listJoinRequests()) as Array<{ agentAddress: string }>;
  for (const r of requests) await curator.approveJoinRequest(r.agentAddress);
  if (!(await joiner.ensureContextGraph())) throw new Error('joiner graph not ready after approval');
}

export interface StoredSwmPacketView {
  contextGraphId: string;
  packet: SwmWirePacket;
}

/**
 * A single fake DKG node over real HTTP that several daemons share (the "hub" topology of the
 * multi-machine tests). `swmPackets` decodes what the node actually holds in SWM.
 */
export interface FakeDkgHub {
  url: string;
  token: string;
  node: FakeDkgNode;
  swmPackets: {
    readonly length: number;
    some(fn: (entry: StoredSwmPacketView) => boolean): boolean;
    filter(fn: (entry: StoredSwmPacketView) => boolean): StoredSwmPacketView[];
    find(fn: (entry: StoredSwmPacketView) => boolean): StoredSwmPacketView | undefined;
    map<T>(fn: (entry: StoredSwmPacketView) => T): T[];
    all(): StoredSwmPacketView[];
    /** Injects a packet into the node's SWM as if a peer had shared it. */
    push(entry: StoredSwmPacketView): number;
  };
  close: () => Promise<void>;
}

export async function startFakeDkgHub(network = new FakeDkgNetwork()): Promise<FakeDkgHub> {
  const node = network.createNode();
  node.faults.publisherEnabled = true;
  await node.listen(0);
  const all = (): StoredSwmPacketView[] => {
    const out: StoredSwmPacketView[] = [];
    for (const [contextGraphId, records] of node.swm) {
      for (const record of records) {
        try {
          out.push({ contextGraphId, packet: decodePacket(record.quads) });
        } catch {
          // not a DKG Mini packet
        }
      }
    }
    return out;
  };
  return {
    url: node.url,
    token: node.token,
    node,
    swmPackets: {
      get length() {
        return all().length;
      },
      some: (fn) => all().some(fn),
      filter: (fn) => all().filter(fn),
      find: (fn) => all().find(fn),
      map: (fn) => all().map(fn),
      all,
      push: (entry) => {
        injectSwmPacket(node, entry.contextGraphId, entry.packet);
        return all().length;
      },
    },
    close: () => node.close(),
  };
}

export const TEST_CONTEXT_GRAPH_ID = 'dkg-mini-test-team';

/**
 * One in-process fake node shared by several bridges/daemons (no HTTP), with the team graph
 * already created. `env` goes into `loadConfig`; `packets()` decodes what the node holds in SWM.
 */
export function createFakeDkgHub(network = new FakeDkgNetwork()) {
  const node = network.createNode();
  node.contextGraphs.set(TEST_CONTEXT_GRAPH_ID, {
    id: TEST_CONTEXT_GRAPH_ID,
    curatorPeerId: node.peerId,
    members: new Set([node.peerId]),
    joinRequests: [],
  });
  return {
    node,
    url: node.url,
    token: node.token,
    fetch: node.fetch,
    env: { DKG_API_URL: node.url, DKG_AUTH_TOKEN: node.token, DKG_CONTEXT_GRAPH_ID: TEST_CONTEXT_GRAPH_ID },
    packets: (): SwmWirePacket[] =>
      (node.swm.get(TEST_CONTEXT_GRAPH_ID) ?? []).flatMap((r) => {
        try {
          return [decodePacket(r.quads)];
        } catch {
          return [];
        }
      }),
    inject: (packet: SwmWirePacket, sentAt?: string) => injectSwmPacket(node, TEST_CONTEXT_GRAPH_ID, packet, sentAt),
  };
}
