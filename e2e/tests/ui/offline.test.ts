// SPDX-License-Identifier: GPL-3.0-or-later
// What the app does while the daemon cannot be reached (#99, #100). Whatever is typed must never be
// shown as saved and then lost.
import type { Page } from 'playwright';
import { describe, expect } from 'vitest';
import { row } from '../../src/known.js';
import { Daemon } from '../../src/harness/daemon.js';
import { sleep, until } from '../../src/harness/env.js';
import { UiSession, VIEWPORTS, bodyText, compose, gotoMode } from '../../src/ui/web.js';

/** Words that would tell the user the entry is not saved. */
const WARNING = /not saved|unsaved|daemon (is )?(offline|not running|unreachable)|can(no|')t reach|saved locally|will be sent|pending save/i;

async function withApp(name: string, run: (ui: UiSession, daemon: Daemon) => Promise<void>) {
  const daemon = await Daemon.start({ name });
  const ui = await UiSession.start(VIEWPORTS.sidecar, daemon);
  try {
    await run(ui, daemon);
  } finally {
    await ui.close();
    await daemon.dispose();
  }
}

/**
 * Types an entry while the daemon is down and reports what the user was shown. A UI that blocks the
 * composer is also correct, so a disabled or missing composer counts as "not shown as saved".
 */
async function typeWhileDown(page: Page, text: string) {
  const box = page.locator('textarea').last();
  if (!(await box.isEditable().catch(() => false))) return { shownAsSaved: false };
  await compose(page, text);
  await sleep(2_000);
  const screen = await bodyText(page);
  const stillInComposer = (await box.inputValue().catch(() => '')).includes(text);
  return { shownAsSaved: screen.includes(text) && !stillInComposer && !WARNING.test(screen) };
}

/**
 * Picks a non-self recipient in Chat (#210 blocks sending while it is still "Only Me"). The only
 * non-self choice that needs no contact set-up is the whole-team address, so send to the team.
 */
async function pickTeamRecipient(page: Page) {
  await page.getByRole('button', { name: 'Only Me' }).last().click();
  await page.getByRole('button', { name: /Whole Team|@team/i }).first().click();
  await page.keyboard.press('Escape');
}

async function survivedReload(ui: UiSession, daemon: Daemon, page: Page, text: string) {
  await sleep(6_000); // time for a reconnect-and-replay
  await page.reload({ waitUntil: 'networkidle' });
  await sleep(1_500);
  const stored = (await daemon.ok('GET', '/api/items?limit=500')).items.some((i: any) => `${i.title} ${i.body}`.includes(text));
  const visible = (await bodyText(page)).includes(text) || (await page.locator('textarea').last().inputValue()).includes(text);
  await ui.shot(page, 'after-reconnect');
  return stored || visible;
}

describe('ui offline', () => {
  row('ui.offline.daemon-never-started', 'with no daemon at all, an entry is never shown as saved and then lost', {}, async (r) => {
    await withApp('offline-never', async (ui, daemon) => {
      await daemon.stop();
      const page = await ui.context.newPage();
      await page.goto(ui.url, { waitUntil: 'domcontentloaded' });
      await sleep(3_000);
      await ui.shot(page, 'no-daemon-first-screen');
      const typed = 'first entry with no daemon';
      const { shownAsSaved } = await typeWhileDown(page, typed);
      await ui.shot(page, 'no-daemon-typed');
      await daemon.restart();
      const survived = await survivedReload(ui, daemon, page, typed);
      await r.expect('not (shown as saved and lost)', () => expect({ shownAsSaved, lost: !survived }).not.toEqual({ shownAsSaved: true, lost: true }));
    });
  });

  for (const mode of ['Note', 'Chat'] as const) {
    row(`ui.offline.daemon-lost-mid-session.${mode.toLowerCase()}`, `daemon disappears mid-session: a ${mode.toLowerCase()} typed then is never shown as saved and then lost`, {}, async (r) => {
      await withApp(`offline-mid-${mode.toLowerCase()}`, async (ui, daemon) => {
        const page = await ui.open();
        await gotoMode(page, mode);
        // #210 blocks sending in Chat while the recipient is still "Only Me"; pick a non-self
        // recipient so the online set-up entry is actually saved (`saved > 0`).
        if (mode === 'Chat') await pickTeamRecipient(page);
        await compose(page, `online ${mode} entry`);
        const saved = await until(async () => (await daemon.ok('GET', '/api/items')).items.length, (n) => n > 0);
        expect(saved, 'set-up: works while online').toBeGreaterThan(0);
        await daemon.stop();
        await sleep(4_000);
        const typed = `typed while down ${mode}`;
        const { shownAsSaved } = await typeWhileDown(page, typed);
        await ui.shot(page, `mid-session-${mode}-typed`);
        await daemon.restart();
        const survived = await survivedReload(ui, daemon, page, typed);
        expect((await daemon.ok('GET', '/api/items')).items.length, 'set-up: earlier data is intact').toBeGreaterThan(0);
        await r.expect('not (shown as saved and lost)', () => expect({ shownAsSaved, lost: !survived }).not.toEqual({ shownAsSaved: true, lost: true }));
      });
    });
  }

  row('ui.offline.vm-anchor-not-faked', 'with the daemon down, "Anchor VM" never reports success', {}, async (r) => {
    await withApp('offline-anchor', async (ui, daemon) => {
      await daemon.ok('POST', '/api/items', { mode: 'note', title: 'note to anchor' });
      const page = await ui.open();
      await gotoMode(page, 'Note');
      const anchor = page.getByRole('button', { name: /^(?:Anchor VM|Save on-chain)$/ }).first();
      if (!(await anchor.isVisible())) await page.getByRole('button', { name: 'Expand note' }).first().click();
      await anchor.waitFor();
      await daemon.stop();
      await sleep(4_000);
      if (await anchor.isEnabled().catch(() => false)) await anchor.click();
      await sleep(1_000);
      const screen = await bodyText(page);
      await ui.shot(page, 'offline-anchor');
      await r.expect('no success claim and no identifier', () => expect(screen).not.toMatch(/Anchored in Verifiable Memory|did:dkg:/));
    });
  });
});
