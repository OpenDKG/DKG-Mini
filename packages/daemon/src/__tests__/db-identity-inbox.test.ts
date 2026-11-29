// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeInviteCard, generateActorId, type DaemonWsEvent } from '@dkg-mini/shared';
import { DaemonStore } from '../db.js';
import { ReminderScheduler } from '../scheduler.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-db-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DaemonStore SQLite + Identity + Inbox', () => {
  it('initializes WAL mode, foreign keys, and default @owner + @owner/opencode identities', () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const journal = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      const fk = store.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      expect(journal.journal_mode.toLowerCase()).toBe('wal');
      expect(fk.foreign_keys).toBe(1);

      const self = store.getSelfIdentity();
      expect(self.actorId.startsWith('dkgm_u_')).toBe(true);
      expect(self.handle).toBe('@owner');
      expect(self.trustLevel).toBe('self');

      const agents = store.listLocalAgents();
      expect(agents).toHaveLength(1);
      expect(agents[0].actorId.startsWith('dkgm_a_')).toBe(true);
      expect(agents[0].handle).toBe('@owner/opencode');
      expect(agents[0].ownerActorId).toBe(self.actorId);
    } finally {
      store.close();
    }
  });

  it('manages self updates, local agents, contacts, and dkgmini:// invite cards', () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const updatedSelf = store.updateSelfIdentity({
        handle: '@marko',
        displayName: 'Marko',
      });
      expect(updatedSelf.handle).toBe('@marko');

      const agent = store.registerLocalAgent({
        handle: '@marko/reviewer',
        displayName: 'Reviewer Agent',
        agentRuntime: 'antigravity',
        capabilities: ['review', 'audit'],
        autoAcceptHandoffs: true,
      });
      expect(agent.handle).toBe('@marko/reviewer');
      expect(store.listLocalAgents()).toHaveLength(2);

      const remoteActor = {
        actorId: generateActorId('human'),
        kind: 'human' as const,
        handle: '@ana',
        displayName: 'Ana',
        capabilities: ['design'],
        trustLevel: 'known' as const,
        autoAcceptHandoffs: false,
        createdAt: new Date().toISOString(),
      };
      const cardUri = encodeInviteCard(remoteActor);
      const imported = store.importContactCard(cardUri, {
        trustLevel: 'trusted',
        autoAcceptHandoffs: true,
      });
      expect(imported.actorId).toBe(remoteActor.actorId);
      expect(imported.handle).toBe('@ana');
      expect(imported.trustLevel).toBe('trusted');
      expect(imported.autoAcceptHandoffs).toBe(true);

      expect(store.listContacts()).toHaveLength(1);
      expect(store.deleteLocalAgent(agent.actorId)).toBe(true);
      expect(store.deleteContact(imported.actorId)).toBe(true);
      expect(store.listContacts()).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it('routes inbox messages & handoffs by handle or actorId and records acks', () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const opencodeAgent = store.listLocalAgents()[0];
      const ana = store.addContact({
        kind: 'human',
        handle: '@ana',
        displayName: 'Ana',
        capabilities: ['chat'],
        trustLevel: 'trusted',
        autoAcceptHandoffs: false,
      });

      const msgItem = store.createItem({
        mode: 'message',
        title: 'Sync at 3pm',
        body: 'Hey @ana let us sync on DKG bridge',
        recipient: { kind: 'human', handle: '@ana' },
        visibility: 'team_swm',
      });

      const handoffItem = store.createItem({
        mode: 'handoff',
        title: 'Add unit tests',
        body: 'Write vitest tests for parser',
        recipient: { kind: 'agent', actorId: opencodeAgent.actorId, handle: opencodeAgent.handle },
        targetAgent: 'opencode',
        visibility: 'private',
      });

      const anaInbox = store.getInboxForActor('@ana');
      expect(anaInbox.actor?.actorId).toBe(ana.actorId);
      expect(anaInbox.items.map((i) => i.id)).toEqual([msgItem.id]);

      const agentInboxById = store.getInboxForActor(opencodeAgent.actorId, { mode: 'handoff' });
      expect(agentInboxById.items.map((i) => i.id)).toEqual([handoffItem.id]);

      const acked = store.ackInboxItem(handoffItem.id, {
        actorId: opencodeAgent.actorId,
        status: 'done',
        message: 'Tests added',
        output: '12 passed',
      });
      expect(acked?.item.status).toBe('done');
      expect(acked?.ack.output).toBe('12 passed');

      const filteredDone = store.getInboxForActor(opencodeAgent.handle, { status: 'done' });
      expect(filteredDone.items).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('triggers ReminderScheduler alert once per due reminder until dueAt is updated', () => {
    const dir = createTempDir();
    const store = new DaemonStore(dir);
    try {
      const events: DaemonWsEvent[] = [];
      const scheduler = new ReminderScheduler({
        store,
        broadcast: (ev) => events.push(ev),
      });

      const pastDue = new Date(Date.now() - 60_000).toISOString();
      const futureDue = new Date(Date.now() + 600_000).toISOString();

      const dueReminder = store.createItem({
        mode: 'reminder',
        title: 'Review PR #42',
        body: 'Check auth tests',
        dueAt: pastDue,
        visibility: 'private',
      });
      store.createItem({
        mode: 'reminder',
        title: 'Future reminder',
        body: 'Not due yet',
        dueAt: futureDue,
        visibility: 'private',
      });

      const firedFirst = scheduler.checkDueReminders();
      expect(firedFirst.map((i) => i.id)).toEqual([dueReminder.id]);
      expect(events.some((e) => e.type === 'reminder_alert' && e.item.id === dueReminder.id)).toBe(
        true,
      );
      expect(events.some((e) => e.type === 'bot_mood' && e.mood === 'alert')).toBe(true);

      // Second check should not re-fire already notified reminder
      expect(scheduler.checkDueReminders()).toHaveLength(0);

      // Updating dueAt re-arms reminder
      store.updateItem(dueReminder.id, { dueAt: new Date(Date.now() - 10_000).toISOString() });
      expect(scheduler.checkDueReminders()).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
