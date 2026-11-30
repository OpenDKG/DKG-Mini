// SPDX-License-Identifier: GPL-3.0-or-later
import type { UnifiedMessageEnvelope } from '@dkg-mini/shared';
import type { DkgBridge } from './client.js';
import type { DkgQuad } from './rdf.js';

export interface PolledP2pMessage {
  id?: number;
  fromPeerId: string;
  text: string;
  timestamp?: string;
}

export interface IDkgTransportAdapter {
  getLocalPeerId(): Promise<string | undefined>;
  connectPeer(peerIdOrMultiaddr: string): Promise<void>;
  sendP2pEnvelope(
    toPeerId: string,
    envelope: UnifiedMessageEnvelope,
    opts?: { contextGraphId?: string },
  ): Promise<{ accepted: boolean; remoteId?: string }>;
  pollP2pEnvelopes(opts?: {
    peer?: string;
    since?: number;
    sinceId?: number;
    limit?: number;
    direction?: 'in' | 'out';
    order?: 'asc' | 'desc';
  }): Promise<PolledP2pMessage[]>;
  createPrivateContextGraph(
    contextGraphId: string,
    name: string,
    description: string,
    allowedPeers?: string[],
  ): Promise<{ contextGraphId: string }>;
  subscribeContextGraph(contextGraphId: string): Promise<void>;
  addContextGraphPeer(contextGraphId: string, peerId: string): Promise<void>;
  removeContextGraphPeer(contextGraphId: string, peerId: string): Promise<void>;
  publishSwmQuads(
    contextGraphId: string,
    assetName: string,
    quads: DkgQuad[],
  ): Promise<{ assetUri: string; swmShared: boolean }>;
  readSwmAssetQuads(contextGraphId: string, assetName: string): Promise<DkgQuad[]>;
  /** Explicit opt-in only (zero-gas default never invokes this). */
  anchorSwmAssetToVm(
    contextGraphId: string,
    assetName: string,
  ): Promise<{ ual?: string; jobId?: string }>;
}

/**
 * Isolated adapter around `@origintrail-official/dkg` V10 HTTP API routes:
 * - P2P Universal Messenger: POST /api/chat, GET /api/messages, POST /api/connect
 * - Shared Working Memory & Context Graphs: /api/context-graph/*, /api/knowledge-assets, /api/query
 * - Verifiable Memory (explicit opt-in only): POST /api/knowledge-assets/:name/vm/publish-async
 */
export class HttpDkgTransportAdapter implements IDkgTransportAdapter {
  constructor(private readonly bridge: DkgBridge) {}

  private async jsonOrEmpty(res: Response): Promise<Record<string, unknown>> {
    try {
      const text = await res.text();
      if (!text.trim()) return {};
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  public async getLocalPeerId(): Promise<string | undefined> {
    const cached = this.bridge.getCachedStatus().peerId;
    if (cached) return cached;
    try {
      const res = await this.bridge.callNodeApi('/api/status', { method: 'GET' }, 2_500);
      if (!res.ok) return undefined;
      const body = await this.jsonOrEmpty(res);
      return typeof body.peerId === 'string' && body.peerId ? body.peerId : undefined;
    } catch {
      return undefined;
    }
  }

  public async connectPeer(peerIdOrMultiaddr: string): Promise<void> {
    const trimmed = peerIdOrMultiaddr.trim();
    if (!trimmed) return;
    const body = trimmed.startsWith('/') ? { multiaddr: trimmed } : { peerId: trimmed };
    const res = await this.bridge.callNodeApi(
      '/api/connect',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      10_000,
    );
    if (!res.ok) {
      const data = await this.jsonOrEmpty(res);
      throw new Error(String(data.error ?? `DKG /api/connect failed (HTTP ${res.status})`));
    }
  }

  public async sendP2pEnvelope(
    toPeerId: string,
    envelope: UnifiedMessageEnvelope,
    opts?: { contextGraphId?: string },
  ): Promise<{ accepted: boolean; remoteId?: string }> {
    const res = await this.bridge.callNodeApi(
      '/api/chat',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: toPeerId,
          text: JSON.stringify(envelope),
          ...(opts?.contextGraphId ? { contextGraphId: opts.contextGraphId } : {}),
        }),
      },
      10_000,
    );
    const body = await this.jsonOrEmpty(res);
    if (!res.ok) {
      throw new Error(String(body.error ?? `DKG /api/chat failed (HTTP ${res.status})`));
    }
    return {
      accepted: true,
      ...(typeof body.id === 'string' || typeof body.id === 'number'
        ? { remoteId: String(body.id) }
        : {}),
    };
  }

  public async pollP2pEnvelopes(
    opts: {
      peer?: string;
      since?: number;
      sinceId?: number;
      limit?: number;
      direction?: 'in' | 'out';
      order?: 'asc' | 'desc';
    } = {},
  ): Promise<PolledP2pMessage[]> {
    const params = new URLSearchParams();
    if (opts.peer) params.set('peer', opts.peer);
    if (opts.since !== undefined) params.set('since', String(opts.since));
    if (opts.sinceId !== undefined) params.set('sinceId', String(opts.sinceId));
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts.direction) params.set('direction', opts.direction);
    if (opts.order) params.set('order', opts.order);
    const qs = params.toString();
    const res = await this.bridge.callNodeApi(
      `/api/messages${qs ? `?${qs}` : ''}`,
      { method: 'GET' },
      10_000,
    );
    if (!res.ok) return [];
    const body = await this.jsonOrEmpty(res);
    const list = Array.isArray(body.messages)
      ? body.messages
      : Array.isArray(body.items)
        ? body.items
        : [];
    const out: PolledP2pMessage[] = [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const text = typeof item.text === 'string' ? item.text : '';
      const fromPeerId = String(item.from ?? item.peerId ?? item.senderPeerId ?? '');
      if (!text || !fromPeerId) continue;
      out.push({
        ...(typeof item.id === 'number' ? { id: item.id } : {}),
        fromPeerId,
        text,
        ...(typeof item.timestamp === 'string'
          ? { timestamp: item.timestamp }
          : typeof item.createdAt === 'string'
            ? { timestamp: item.createdAt }
            : {}),
      });
    }
    return out;
  }

  public async createPrivateContextGraph(
    contextGraphId: string,
    name: string,
    description: string,
    allowedPeers?: string[],
  ): Promise<{ contextGraphId: string }> {
    const res = await this.bridge.callNodeApi(
      '/api/context-graph/create',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: contextGraphId,
          name,
          description,
          private: true,
          ...(allowedPeers && allowedPeers.length > 0 ? { allowedPeers } : {}),
        }),
      },
      15_000,
    );
    const body = await this.jsonOrEmpty(res);
    if (!res.ok && res.status !== 409) {
      throw new Error(
        String(body.error ?? `DKG /api/context-graph/create failed (HTTP ${res.status})`),
      );
    }
    return { contextGraphId: String(body.id ?? body.contextGraphId ?? contextGraphId) };
  }

  public async subscribeContextGraph(contextGraphId: string): Promise<void> {
    const res = await this.bridge.callNodeApi(
      '/api/context-graph/subscribe',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contextGraphId,
          includeWorkspace: true,
          syncMode: 'always-on',
        }),
      },
      10_000,
    );
    if (!res.ok) {
      const body = await this.jsonOrEmpty(res);
      throw new Error(
        String(body.error ?? `DKG /api/context-graph/subscribe failed (HTTP ${res.status})`),
      );
    }
  }

  public async addContextGraphPeer(contextGraphId: string, peerId: string): Promise<void> {
    const res = await this.bridge.callNodeApi(
      '/api/context-graph/invite',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contextGraphId, peerId }),
      },
      10_000,
    );
    if (!res.ok) {
      const body = await this.jsonOrEmpty(res);
      throw new Error(
        String(body.error ?? `DKG /api/context-graph/invite failed (HTTP ${res.status})`),
      );
    }
  }

  public async removeContextGraphPeer(contextGraphId: string, peerId: string): Promise<void> {
    const res = await this.bridge.callNodeApi(
      `/api/context-graph/${encodeURIComponent(contextGraphId)}/remove-participant`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentAddress: peerId }),
      },
      10_000,
    );
    if (!res.ok) {
      const body = await this.jsonOrEmpty(res);
      throw new Error(
        String(
          body.error ??
            `DKG /api/context-graph/${contextGraphId}/remove-participant failed (HTTP ${res.status})`,
        ),
      );
    }
  }

  public async publishSwmQuads(
    contextGraphId: string,
    assetName: string,
    quads: DkgQuad[],
  ): Promise<{ assetUri: string; swmShared: boolean }> {
    const res = await this.bridge.callNodeApi(
      '/api/knowledge-assets',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: assetName,
          contextGraphId,
          quads,
          alsoShareSwm: true,
        }),
      },
      15_000,
    );
    const body = await this.jsonOrEmpty(res);
    if (!res.ok) {
      throw new Error(String(body.error ?? `DKG SWM publish failed (HTTP ${res.status})`));
    }
    return {
      assetUri: `swm://${encodeURIComponent(contextGraphId)}/${encodeURIComponent(assetName)}`,
      swmShared: body.swmShared === true,
    };
  }

  public async readSwmAssetQuads(contextGraphId: string, assetName: string): Promise<DkgQuad[]> {
    const qs = new URLSearchParams({ contextGraphId }).toString();
    const res = await this.bridge.callNodeApi(
      `/api/knowledge-assets/${encodeURIComponent(assetName)}/wm/quads?${qs}`,
      { method: 'GET' },
      10_000,
    );
    if (!res.ok) return [];
    const body = await this.jsonOrEmpty(res);
    const quads = body.quads;
    return Array.isArray(quads) ? (quads as DkgQuad[]) : [];
  }

  public async anchorSwmAssetToVm(
    contextGraphId: string,
    assetName: string,
  ): Promise<{ ual?: string; jobId?: string }> {
    const res = await this.bridge.callNodeApi(
      `/api/knowledge-assets/${encodeURIComponent(assetName)}/vm/publish-async`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contextGraphId }),
      },
      15_000,
    );
    const body = await this.jsonOrEmpty(res);
    if (!res.ok) {
      throw new Error(String(body.error ?? `DKG VM publish failed (HTTP ${res.status})`));
    }
    return {
      ...(typeof body.ual === 'string' ? { ual: body.ual } : {}),
      ...(typeof body.jobId === 'string' ? { jobId: body.jobId } : {}),
    };
  }
}
