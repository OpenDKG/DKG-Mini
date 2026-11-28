// SPDX-License-Identifier: GPL-3.0-or-later
// N "machines": N daemon processes, N data dirs, each with one human and one registered agent.
import crypto from 'node:crypto';
import { startFakeOpenCode, type FakeOpenCode } from '../fakes/opencode.js';
import { startTransport, type Transport } from '../transport/index.js';
import { Daemon, type WsTap } from './daemon.js';
import { MODE, sleep } from './env.js';

export const MACHINE_NAMES = ['alice', 'bob', 'carol', 'dave', 'eve', 'frank', 'grace', 'heidi'] as const;
export const AGENT_NAMES = ['planner', 'coder', 'reviewer', 'qa', 'ops', 'docs', 'build', 'infra'] as const;

/** How long a delivery may take before it counts as not delivered. */
export const DELIVERY_MS = Number(process.env.E2E_DELIVERY_TIMEOUT_MS || (MODE === 'dkg' ? 20_000 : 5_000));

export interface Actor {
  actorId: string;
  handle: string;
  displayName: string;
  kind: 'human' | 'agent';
  card: string;
}

export interface Machine {
  name: string;
  daemon: Daemon;
  human: Actor;
  agent: Actor;
  feed: WsTap;
  /** This machine's fake AI agent; its prompts show which machine really executed a handoff. */
  ai: FakeOpenCode;
}

export const ref = (a: Actor) => ({ kind: a.kind, actorId: a.actorId, handle: a.handle });
export const uid = (label: string) => `${label} ${crypto.randomBytes(4).toString('hex')}`;

export class Cluster {
  private constructor(
    readonly transport: Transport,
    readonly machines: Map<string, Machine>,
    readonly passphrase: string,
  ) {}

  static async start(size = Number(process.env.E2E_MACHINES || 5), options: { cards?: boolean; names?: string[] } = {}): Promise<Cluster> {
    const transport = await startTransport();
    const passphrase = `e2e-team-${crypto.randomBytes(18).toString('hex')}`;
    const names = options.names ?? MACHINE_NAMES.slice(0, size);
    const machines = new Map<string, Machine>();
    const cluster = new Cluster(transport, machines, passphrase);
    try {
      const booted = await Promise.all(names.map((name, index) => cluster.boot(name, index)));
      for (const m of booted) machines.set(m.name, m);
      if (options.cards !== false) await cluster.exchangeCards();
    } catch (err) {
      await cluster.close();
      throw err;
    }
    return cluster;
  }

  private async boot(name: string, index: number): Promise<Machine> {
    const ai = await startFakeOpenCode(`E2E-AGENT-RESULT from ${name} ${crypto.randomBytes(4).toString('hex')}`);
    const endpoint = this.transport.endpoint(index);
    const daemon = await Daemon.start({
      name,
      env: {
        DKG_API_URL: endpoint.url,
        ...(endpoint.token ? { DKG_AUTH_TOKEN: endpoint.token } : {}),
        DKG_CONTEXT_GRAPH_ID: this.transport.contextGraphId,
        TEAM_SWM_PASSPHRASE: this.passphrase,
        OPENCODE_URL: ai.url,
      },
    });
    const self = await daemon.ok('PUT', '/api/identity/self', { handle: `@${name}`, displayName: name });
    const agentName = AGENT_NAMES[MACHINE_NAMES.indexOf(name as (typeof MACHINE_NAMES)[number])] ?? 'agent';
    const agent = await daemon.ok('POST', '/api/identity/agents', {
      handle: `@${name}/${agentName}`,
      displayName: `${name} ${agentName}`,
      agentRuntime: 'opencode',
    });
    return {
      name,
      daemon,
      ai,
      feed: await daemon.ws(),
      human: { ...self.self, kind: 'human', card: self.inviteCard },
      agent: { ...agent.agent, kind: 'agent', card: agent.inviteCard },
    };
  }

  get(name: string): Machine {
    const m = this.machines.get(name);
    if (!m) throw new Error(`No machine ${name}`);
    return m;
  }

  get all(): Machine[] {
    return [...this.machines.values()];
  }

  async exchangeCards(): Promise<number> {
    let imported = 0;
    for (const on of this.all) {
      for (const other of this.all) {
        if (on === other) continue;
        for (const actor of [other.human, other.agent]) {
          await on.daemon.ok('POST', '/api/contacts/import-card', { uri: actor.card });
          imported += 1;
        }
      }
    }
    return imported;
  }

  async restart(name: string): Promise<Machine> {
    const m = this.get(name);
    await m.daemon.restart();
    m.feed = await m.daemon.ws();
    return m;
  }

  /** Ask daemons to flush and poll now instead of waiting for their 10 s timer. */
  async sync(...names: string[]): Promise<void> {
    const targets = names.length ? names.map((n) => this.get(n)) : this.all;
    await Promise.all(targets.filter((m) => m.daemon.alive).map((m) => m.daemon.api('POST', '/api/dkg/sync', {})));
  }

  async items(name: string): Promise<any[]> {
    return (await this.get(name).daemon.ok('GET', '/api/items?limit=500')).items;
  }

  async item(name: string, id: string): Promise<any | undefined> {
    return (await this.items(name)).find((i) => i.id === id);
  }

  async inbox(name: string, actor: Actor): Promise<any[]> {
    return (await this.get(name).daemon.ok('GET', `/api/inbox/${encodeURIComponent(actor.actorId)}`)).items;
  }

  async runs(name: string, itemId: string): Promise<any[]> {
    return (await this.get(name).daemon.ok('GET', `/api/handoffs?itemId=${encodeURIComponent(itemId)}`)).runs;
  }

  /** Polls (and forces sync) until the item on `name` satisfies `match`. Returns the last item seen. */
  async waitItem(name: string, id: string, match: (item: any) => boolean = () => true, timeoutMs = DELIVERY_MS): Promise<any | undefined> {
    const sender = this.all.map((m) => m.name).filter((n) => n !== name);
    const deadline = Date.now() + timeoutMs;
    let item: any;
    for (;;) {
      await this.sync(...sender); // flush any queued outbound first
      await this.sync(name);
      item = await this.item(name, id);
      if ((item && match(item)) || Date.now() > deadline) return item;
      await sleep(200);
    }
  }

  /** Two full flush-and-poll rounds: enough for anything that is going to arrive. */
  async settle(): Promise<void> {
    for (let round = 0; round < 2; round++) {
      await this.sync();
      await sleep(MODE === 'dkg' ? 2_000 : 250);
    }
    await this.sync();
  }

  async holders(itemId: string): Promise<string[]> {
    const out: string[] = [];
    for (const m of this.all) if (m.daemon.alive && (await this.item(m.name, itemId))) out.push(m.name);
    return out.sort();
  }

  /** POST /api/items shared with the team; must be accepted by the sender's daemon. */
  async send(from: string, body: Record<string, unknown> & { title: string }): Promise<any> {
    return (await this.get(from).daemon.ok('POST', '/api/items', { mode: 'message', body: body.title, visibility: 'team_swm', ...body })).item;
  }

  async close(): Promise<void> {
    for (const m of this.all) {
      await m.daemon.dispose();
      await m.ai.close();
    }
    await this.transport.close();
  }
}
