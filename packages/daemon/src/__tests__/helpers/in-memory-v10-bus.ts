// SPDX-License-Identifier: GPL-3.0-or-later
import type { UnifiedMessageEnvelope } from '@dkg-mini/shared';
import type { DkgQuad } from '../../dkg/rdf.js';
import type { IDkgTransportAdapter, PolledP2pMessage } from '../../dkg/transport-adapter.js';

interface VirtualContextGraph {
  id: string;
  name: string;
  description: string;
  allowedPeers: Set<string>;
  subscribedPeers: Set<string>;
  assets: Map<string, DkgQuad[]>;
}

/**
 * Test-only in-memory simulation of an OriginTrail DKG V10 P2P + SWM Context Graph network.
 * Enforces graph ACLs on reads/writes and counts any explicit on-chain VM anchor invocations.
 */
export class InMemoryV10Bus {
  private readonly mailboxes = new Map<string, PolledP2pMessage[]>();
  private readonly graphs = new Map<string, VirtualContextGraph>();
  private readonly connectedPeers = new Map<string, Set<string>>();
  private nextMessageSeq = 1;
  public offlinePeers = new Set<string>();
  public p2pCalls: Array<{ fromPeerId: string; toPeerId: string; type: string }> = [];
  public vmAnchorCalls = 0;
  public vmAnchoredAssets: Array<{ contextGraphId: string; assetName: string }> = [];

  public createAdapter(peerId: string): IDkgTransportAdapter {
    return {
      getLocalPeerId: async () => peerId,

      connectPeer: async (peerIdOrMultiaddr: string) => {
        const set = this.connectedPeers.get(peerId) ?? new Set<string>();
        set.add(peerIdOrMultiaddr);
        this.connectedPeers.set(peerId, set);
      },

      sendP2pEnvelope: async (toPeerId: string, envelope: UnifiedMessageEnvelope) => {
        if (this.offlinePeers.has(peerId) || this.offlinePeers.has(toPeerId)) {
          throw new Error(`Peer ${toPeerId} is offline`);
        }
        this.p2pCalls.push({ fromPeerId: peerId, toPeerId, type: envelope.type });
        const queue = this.mailboxes.get(toPeerId) ?? [];
        queue.push({
          id: this.nextMessageSeq++,
          fromPeerId: peerId,
          text: JSON.stringify(envelope),
          timestamp: envelope.timestamp,
        });
        this.mailboxes.set(toPeerId, queue);
        return { accepted: true, remoteId: String(this.nextMessageSeq - 1) };
      },

      pollP2pEnvelopes: async (opts = {}) => {
        if (this.offlinePeers.has(peerId)) return [];
        const list = this.mailboxes.get(peerId) ?? [];
        return list.filter((m) => (opts.sinceId !== undefined ? (m.id ?? 0) > opts.sinceId : true));
      },

      createPrivateContextGraph: async (
        contextGraphId: string,
        name: string,
        description: string,
        allowedPeers: string[] = [],
      ) => {
        const existing = this.graphs.get(contextGraphId);
        if (!existing) {
          this.graphs.set(contextGraphId, {
            id: contextGraphId,
            name,
            description,
            allowedPeers: new Set([peerId, ...allowedPeers]),
            subscribedPeers: new Set([peerId]),
            assets: new Map(),
          });
        } else {
          existing.allowedPeers.add(peerId);
          for (const p of allowedPeers) existing.allowedPeers.add(p);
        }
        return { contextGraphId };
      },

      subscribeContextGraph: async (contextGraphId: string) => {
        const graph = this.graphs.get(contextGraphId);
        if (!graph) throw new Error(`Context graph ${contextGraphId} not found`);
        if (!graph.allowedPeers.has(peerId)) {
          throw new Error(`403 ACL_DENIED: ${peerId} is not allowed in ${contextGraphId}`);
        }
        graph.subscribedPeers.add(peerId);
      },

      addContextGraphPeer: async (contextGraphId: string, targetPeerId: string) => {
        const graph = this.graphs.get(contextGraphId);
        if (!graph) throw new Error(`Context graph ${contextGraphId} not found`);
        graph.allowedPeers.add(targetPeerId);
      },

      removeContextGraphPeer: async (contextGraphId: string, targetPeerId: string) => {
        const graph = this.graphs.get(contextGraphId);
        if (!graph) return;
        graph.allowedPeers.delete(targetPeerId);
        graph.subscribedPeers.delete(targetPeerId);
      },

      publishSwmQuads: async (contextGraphId: string, assetName: string, quads: DkgQuad[]) => {
        let graph = this.graphs.get(contextGraphId);
        if (!graph) {
          graph = {
            id: contextGraphId,
            name: contextGraphId,
            description: '',
            allowedPeers: new Set([peerId]),
            subscribedPeers: new Set([peerId]),
            assets: new Map(),
          };
          this.graphs.set(contextGraphId, graph);
        }
        if (!graph.allowedPeers.has(peerId)) {
          throw new Error(`403 ACL_DENIED: ${peerId} cannot publish to ${contextGraphId}`);
        }
        graph.assets.set(assetName, quads);
        return {
          assetUri: `swm://${encodeURIComponent(contextGraphId)}/${encodeURIComponent(assetName)}`,
          swmShared: true,
        };
      },

      readSwmAssetQuads: async (contextGraphId: string, assetName: string) => {
        const graph = this.graphs.get(contextGraphId);
        if (!graph) return [];
        if (!graph.allowedPeers.has(peerId)) {
          throw new Error(`403 ACL_DENIED: ${peerId} cannot read from ${contextGraphId}`);
        }
        return graph.assets.get(assetName) ?? [];
      },

      anchorSwmAssetToVm: async (contextGraphId: string, assetName: string) => {
        this.vmAnchorCalls += 1;
        this.vmAnchoredAssets.push({ contextGraphId, assetName });
        return { ual: `did:dkg:otp:20430/0xabc/${this.vmAnchorCalls}` };
      },
    };
  }

  public getGraphAssets(contextGraphId: string): Map<string, DkgQuad[]> | undefined {
    return this.graphs.get(contextGraphId)?.assets;
  }

  public isPeerAllowedInGraph(contextGraphId: string, peerId: string): boolean {
    return this.graphs.get(contextGraphId)?.allowedPeers.has(peerId) ?? false;
  }
}
