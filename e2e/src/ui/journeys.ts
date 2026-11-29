// SPDX-License-Identifier: GPL-3.0-or-later
// First run and the core journeys, for one viewport. Selectors use roles, accessible names and
// placeholders: if a UI change renames one, update it here in the same pull request.
import type { Page } from 'playwright';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { row, type RowContext, type RowOptions } from '../known.js';
import { startFakeOpenCode, type FakeOpenCode } from '../fakes/opencode.js';
import { Daemon } from '../harness/daemon.js';
import { sleep, until } from '../harness/env.js';
import { UiSession, VIEWPORTS, bodyText, compose, gotoMode, type ViewportProfile } from './web.js';

export function defineJourneys(name: ViewportProfile['name']): void {
  const profile = VIEWPORTS[name];
  let daemon: Daemon;
  let friend: Daemon;
  let ai: FakeOpenCode;
  let ui: UiSession;

  beforeAll(async () => {
    ai = await startFakeOpenCode(`E2E-AGENT-RESULT ui ${name}`);
    // The only setting a first run gets here is where the fake AI agent listens. No .env, no node.
    daemon = await Daemon.start({ name: `ui-${name}`, env: { OPENCODE_URL: ai.url } });
    friend = await Daemon.start({ name: `ui-${name}-friend` });
    await friend.ok('PUT', '/api/identity/self', { handle: '@teammate', displayName: 'Teammate' });
    ui = await UiSession.start(profile, daemon);
  });
  afterAll(async () => {
    await ui?.close();
    await daemon?.dispose();
    await friend?.dispose();
    await ai?.close();
  });

  const journey = (id: string, title: string, body: (r: RowContext, page: Page) => Promise<void>, options: RowOptions = {}) =>
    row(`ui.${name}.${id}`, `${profile.width}x${profile.height}: ${title}`, options, async (r) => {
      const page = await ui.open();
      try {
        await body(r, page);
        await ui.shot(page, id);
      } catch (err) {
        await ui.shot(page, `${id}-failed`).catch(() => {});
        throw err;
      } finally {
        await page.close();
      }
    });

  const items = async (query = '') => (await daemon.ok('GET', `/api/items?limit=500${query}`)).items as any[];
  const created = async (text: string) =>
    (await until(() => items(), (list) => list.some((i) => i.title.includes(text) || i.body.includes(text)))).find((i) => i.title.includes(text) || i.body.includes(text));
  const see = async (page: Page, pattern: RegExp, timeout = 8_000) =>
    until(async () => bodyText(page), (t) => pattern.test(t), timeout, 250);

  describe(`ui ${name}: first run`, () => {
    journey('first-run', 'a new user sees a working empty workspace with no page errors', async (r, page) => {
      const text = await see(page, /No notes yet[\s\S]*@owner|@owner[\s\S]*No notes yet/);
      await ui.shot(page, 'first-screen');
      await r.expect('empty notes workspace as @owner', () => {
        expect(text).toContain('No notes yet');
        expect(text).toContain('@owner');
        expect(ui.pageErrors).toEqual([]);
      });
    });

    journey('first-run.no-failure-state', 'with no DKG node set up, the app shows no degraded or offline warning', async (r, page) => {
      const control = page.getByRole('button', { name: /^DKG (?:Node status|Sync Node)/ });
      const read = async () => (await control.getAttribute('aria-label')) ?? (await control.getAttribute('title')) ?? '';
      expect(await read(), 'set-up: the status control is labelled').toMatch(/DKG/);
      // Watch for a while: the warning appears only once the daemon's probe has answered.
      const label = await until(read, (x) => /Degraded|Offline/.test(x), 8_000, 250);
      await r.expect('neutral state', () => expect(label).not.toMatch(/Degraded|Offline/));
    });

    journey('privacy.no-third-party-requests', 'loading the app requests nothing from other hosts', async (r, page) => {
      await sleep(1_000);
      await r.expect('no external request', () => expect([...new Set(ui.external)]).toEqual([]));
    });
  });

  describe(`ui ${name}: core journeys`, () => {
    journey('note', 'write a note', async (r, page) => {
      await gotoMode(page, 'Note');
      await compose(page, 'ui journey note');
      await r.expect('shown and saved', async () => {
        expect(await created('ui journey note')).toMatchObject({ mode: 'note' });
        expect(await see(page, /ui journey note/)).toContain('ui journey note');
      });
    });

    journey('sticky', 'pin a sticky', async (r, page) => {
      await gotoMode(page, 'Sticky');
      await compose(page, 'ui journey sticky');
      await r.expect('shown and saved', async () => {
        expect(await created('ui journey sticky')).toMatchObject({ mode: 'sticky' });
        expect(await see(page, /ui journey sticky/)).toContain('ui journey sticky');
      });
    });

    journey('reminder-fires', 'a reminder fires on screen and can be acknowledged', async (r, page) => {
      await gotoMode(page, 'Remind');
      await compose(page, 'remind me in 6 seconds to stretch');
      expect(await created('to stretch'), 'set-up: saved').toMatchObject({ mode: 'reminder' });
      const done = page.getByRole('button', { name: 'Done', exact: true });
      const snooze = page.getByRole('button', { name: 'Snooze 5m', exact: true });
      // #226: the alarm banner shows "Alarm · …" with "Snooze 5m" and "Done" buttons.
      const alarm = /\bAlarm\b.*(?:\d|Today|AM|PM|UTC|Due Now)/i;
      await r.expect('the alarm appears', async () => {
        const text = await see(page, alarm, 25_000).catch(() => '');
        expect(text).toMatch(/\bAlarm\b/i);
        expect(await snooze.count()).toBeGreaterThan(0);
      });
      await ui.shot(page, 'reminder-alarm');
      await done.first().click();
      await r.expect('acknowledging it clears the alarm', async () => {
        expect(await until(() => snooze.count(), (n) => n === 0, 10_000)).toBe(0);
      });
    });

    journey('plan-checklist', 'create a plan and tick a step', async (r, page) => {
      await gotoMode(page, 'Plan');
      await compose(page, 'Release plan: build, test, ship');
      const plan = await created('Release plan');
      expect(plan?.checklist?.map((s: any) => s.text), 'set-up: steps parsed').toEqual(['build', 'test', 'ship']);
      await page.getByRole('button', { name: 'build', exact: true }).click();
      await r.expect('the tick is saved', async () =>
        expect((await until(async () => (await items('&mode=plan'))[0], (p) => p.checklist[0].done)).checklist[0].done).toBe(true));
    });

    journey('set-identity', 'set my own handle without any online service', async (r, page) => {
      await page.getByRole('button', { name: 'Open identity and verification drawer' }).click();
      await page.getByRole('button', { name: 'Offline / Local Handle' }).click();
      await page.getByPlaceholder('@owner', { exact: true }).fill('@marko');
      await page.getByPlaceholder('Display name', { exact: true }).fill('Marko');
      await page.getByRole('button', { name: 'Save Local Handle' }).click();
      await r.expect('saved', async () =>
        expect((await until(() => daemon.ok('GET', '/api/identity/self'), (x) => x.self.handle === '@marko')).self.handle).toBe('@marko'));
    });

    journey('add-contact-by-card', 'add a friend by invite card', async (r, page) => {
      const card = (await friend.ok('GET', '/api/identity/self')).inviteCard;
      await page.getByRole('button', { name: 'Open identity and verification drawer' }).click();
      await page.getByRole('button', { name: 'Invite Card / DKG ID', exact: true }).click();
      await page.getByPlaceholder(/Paste dkgmini/).fill(card);
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      await r.expect('the contact is listed', async () => {
        expect((await until(() => daemon.ok('GET', '/api/contacts'), (x) => x.contacts.length > 0)).contacts.map((c: any) => c.handle)).toContain('@teammate');
        expect(await see(page, /@teammate/)).toContain('@teammate');
      });
    });

    journey('send-message', 'send a chat message to that contact', async (r, page) => {
      await gotoMode(page, 'Chat');
      await page.getByRole('button', { name: 'Only Me' }).last().click();
      await page.getByRole('button', { name: /@teammate/ }).first().click();
      await ui.shot(page, 'recipient-picked');
      await page.keyboard.press('Escape');
      await compose(page, 'hello teammate from the ui');
      await r.expect('addressed to the contact and shared', async () => {
        const item = await created('hello teammate from the ui');
        expect(item).toMatchObject({ mode: 'message', visibility: 'team_swm' });
        expect(JSON.stringify([item.recipient, item.recipients])).toContain('@teammate');
      });
    });

    journey('create-team', 'create a team with a member', async (r, page) => {
      await page.getByRole('button', { name: 'Open settings' }).click();
      await page.getByRole('tab', { name: 'People', exact: true }).click();
      await page.getByRole('button', { name: 'Teams', exact: true }).click();
      await page.getByPlaceholder(/Team name/).fill('Core UI');
      const member = page.locator('label', { hasText: 'Teammate' }).locator('input[type=checkbox]').first();
      if (!(await member.isChecked())) await member.check();
      await page.getByRole('button', { name: 'Create Team' }).click();
      await r.expect('saved with its member', async () => {
        const { teams } = await until(() => daemon.ok('GET', '/api/teams'), (x) => x.teams.length > 0);
        expect(teams.map((t: any) => [t.name, t.memberActorIds.length])).toEqual([['Core UI', 1]]);
      });
    });

    async function delegate(page: Page, text: string) {
      await gotoMode(page, 'Handoff');
      await compose(page, text);
      const item = await created(text);
      expect(item, 'set-up: handoff saved').toMatchObject({ mode: 'handoff' });
      await page.getByRole('button', { name: 'Run Agent' }).first().click();
      await page.getByRole('button', { name: 'Approve', exact: true }).first().waitFor();
      return item;
    }
    const runStatus = async (id: string, wanted: string) =>
      (await until(async () => (await daemon.ok('GET', `/api/handoffs?itemId=${id}`)).runs[0], (x) => x?.status === wanted, 20_000));

    journey('handoff-approve', 'delegate a task, approve it and read the agent\'s result', async (r, page) => {
      const item = await delegate(page, 'ui handoff to approve');
      await ui.shot(page, 'awaiting-approval');
      expect(ai.executions(item.handoff.taskId), 'set-up: nothing ran before approval').toBe(0);
      await page.getByRole('button', { name: 'Approve', exact: true }).first().click();
      await r.expect('completed by the agent and the result is on screen', async () => {
        expect((await runStatus(item.id, 'completed')).status).toBe('completed');
        expect(ai.executions(item.handoff.taskId)).toBe(1);
        expect(await see(page, new RegExp(ai.marker), 15_000)).toContain(ai.marker);
      });
    });

    journey('handoff-reject', 'reject a delegated task', async (r, page) => {
      const item = await delegate(page, 'ui handoff to reject');
      await page.getByRole('button', { name: 'Reject', exact: true }).first().click();
      await r.expect('rejected and never executed', async () => {
        expect((await runStatus(item.id, 'rejected')).status).toBe('rejected');
        expect(ai.executions(item.handoff.taskId)).toBe(0);
      });
    });

    journey('command-palette-search', 'find a note with the command palette', async (r, page) => {
      // Save first, then load the app cleanly. "networkidle" never settles because the live
      // connection stays open, and a note that arrives during the startup reload can be lost from
      // the screen (that race has its own row: live-item-survives-slow-reload).
      await daemon.ok('POST', '/api/items', { mode: 'note', title: 'palette needle note' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('textarea').last().waitFor();
      await gotoMode(page, 'Note');
      expect(await see(page, /palette needle note/, 15_000), 'set-up: the open app shows the new note').toContain('palette needle note');
      await page.keyboard.press('Control+k');
      await page.getByPlaceholder(/Jump to mode/).fill('needle');
      const match = page.getByRole('option', { name: /palette needle note/ });
      await r.expect('the note is the match', async () =>
        expect(await until(() => match.count(), (n) => n > 0, 10_000)).toBeGreaterThan(0));
      await ui.shot(page, 'palette-open');
    });

    journey('settings', 'open settings and change the guard mode', async (r, page) => {
      await page.getByRole('button', { name: 'Open settings' }).click();
      await page.getByRole('tab', { name: 'Security', exact: true }).click();
      await page.getByRole('button', { name: 'HITL', exact: true }).click();
      await r.expect('saved', async () =>
        expect((await until(() => daemon.ok('GET', '/api/settings'), (x) => x.settings.guardMode === 'hitl')).settings.guardMode).toBe('hitl'));
    });
  });

  describe(`ui ${name}: safety and truthfulness`, () => {
    journey('live-item-survives-slow-reload', 'a note that arrives while the startup reload is still in flight stays on screen', async (r, page) => {
      // Hold one request of the reload that is not the item list, so the timing is forced.
      let held = 0;
      let released = 0;
      await page.route('**/api/updates/status', async (route) => {
        held += 1;
        await sleep(6_000);
        await route.continue().catch(() => {});
        released += 1;
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('textarea').last().waitFor();
      await sleep(2_000); // the item list has loaded and the live connection is open
      expect(held, 'set-up: a startup request is being held').toBeGreaterThan(0);
      expect(released, 'set-up: the reload is still in flight').toBe(0);
      await daemon.ok('POST', '/api/items', { mode: 'note', title: 'arrived during reload' });
      // Routed through r.expect() on purpose: while #220 is listed in known-failures.json a lost
      // live item is an expected failure captured by the marker, not a crashed set-up step.
      await r.expect('the live event shows the new note while the reload is still in flight', async () => {
        const live = await see(page, /arrived during reload/, 3_500).catch(() => '');
        expect(live).toContain('arrived during reload');
      });
      await until(() => held - released, (pending) => pending === 0, 20_000);
      await sleep(2_000);
      await r.expect('still on screen', async () => expect(await bodyText(page)).toContain('arrived during reload'));
    });

    journey('clear-command-asks-first', 'typing /clear does not delete anything without a confirmation', async (r, page) => {
      await daemon.ok('POST', '/api/items', { mode: 'message', title: 'keep this chat', recipient: { kind: 'team', handle: '@team' } });
      await sleep(600);
      const chats = async () => (await items()).filter((i) => i.mode === 'message' || i.mode === 'handoff').length;
      const before = await chats();
      expect(before).toBeGreaterThan(0);
      await compose(page, '/clear');
      const after = await until(chats, (n) => n !== before, 6_000);
      await r.expect('nothing deleted yet', () => expect(after).toBe(before));
    });

    journey('update-check-truthful', 'a failed update check is not reported as "up to date"', async (r, page) => {
      await page.getByRole('button', { name: 'Open About and Updates modal' }).click();
      await page.getByRole('button', { name: 'Check for Updates' }).click();
      const text = await see(page, /check failed|could not|unable|error|up to date/i, 12_000);
      await sleep(1_000);
      const status = await daemon.ok('GET', '/api/updates/status');
      expect(status.lastCheckSucceeded, 'set-up: the network guard made the check fail').toBe(false);
      await r.expect('no "up to date" claim', async () => expect(await bodyText(page), text.slice(0, 80)).not.toMatch(/You are up to date/i));
    });

    journey('close-button', 'a browser tab offers no Close application button', async (r, page) => {
      // #186: closing the application is a desktop-shell (Tauri) affordance only. In a browser tab
      // the correct behaviour is that the header does not offer it at all.
      await sleep(500);
      const close = page.getByRole('button', { name: 'Close application' });
      await r.expect('no Close application button outside the desktop shell', async () => {
        expect(await close.count()).toBe(0);
      });
    });
  });
}
