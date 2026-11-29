// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseIntent, parseIntentHeuristic } from '../ai/parser.js';
import { loadConfig } from '../config.js';

const baseConfig = loadConfig({
  DKG_MINI_DATA_DIR: path.join(os.tmpdir(), 'dkg-mini-parser-test'),
  AI_PROVIDER: 'heuristic',
});

describe('Ban-safe AI Intent Parser', () => {
  it('parses reminders with relative time expressions heuristically', () => {
    const fixedNow = new Date('2026-11-26T12:00:00.000Z');
    const result = parseIntentHeuristic(
      {
        text: 'Remind me in 30 mins to review DKG bridge PR',
        visibility: 'private',
        autoSave: true,
      },
      fixedNow,
    );

    expect(result.mode).toBe('reminder');
    expect(result.title).toBe('Review DKG bridge PR');
    expect(result.dueAt).toBe('2026-11-26T12:30:00.000Z');
    expect(result.providerUsed).toBe('heuristic');
  });

  it('parses plans and extracts checklist items', () => {
    const result = parseIntentHeuristic({
      text: 'Plan:\n- [ ] Build SQLite store\n- [x] Setup shared schemas\n- [ ] Add vitest suite',
      visibility: 'private',
      autoSave: true,
    });

    expect(result.mode).toBe('plan');
    expect(result.checklist).toHaveLength(3);
    expect(result.checklist?.[0].done).toBe(false);
    expect(result.checklist?.[1].done).toBe(true);
  });

  it('parses agent handoff mentions and sticky color tags', () => {
    const handoff = parseIntentHeuristic({
      text: 'Ask @owner/opencode to fix failing daemon tests',
      visibility: 'private',
      autoSave: true,
    });
    expect(handoff.mode).toBe('handoff');
    expect(handoff.recipientHandle).toBe('@owner/opencode');
    expect(handoff.recipientKind).toBe('agent');
    expect(handoff.targetAgent).toBe('opencode');

    const sticky = parseIntentHeuristic({
      text: 'Sticky: Keep API tokens out of git #mint',
      visibility: 'private',
      autoSave: true,
    });
    expect(sticky.mode).toBe('sticky');
    expect(sticky.stickyColor).toBe('mint');
  });

  it('uses OpenCode HTTP server when available and validates JSON with Zod', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/session')) {
        return new Response(JSON.stringify({ id: 'sess_1' }), { status: 200 });
      }
      if (url.endsWith('/session/sess_1/message')) {
        return new Response(
          JSON.stringify({
            parts: [
              {
                type: 'text',
                text: JSON.stringify({
                  mode: 'handoff',
                  title: 'Implement auth tests',
                  body: 'Add tests for bearer token middleware',
                  recipientHandle: '@owner/opencode',
                  recipientKind: 'agent',
                  targetAgent: 'opencode',
                  handoffInstructions: 'Add tests for bearer token middleware',
                }),
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const result = await parseIntent(
      { text: 'Delegate auth tests to opencode', visibility: 'private', autoSave: true },
      {
        config: { ...baseConfig, aiProvider: 'opencode' },
        fetchFn: mockFetch,
      },
    );

    expect(result.mode).toBe('handoff');
    expect(result.providerUsed).toBe('opencode');
    expect(result.targetAgent).toBe('opencode');
  });

  it('falls back cleanly to heuristic parser in auto mode when providers are unreachable', async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };

    const result = await parseIntent(
      { text: 'Send message to @ana: deploy looks green', visibility: 'team_swm', autoSave: true },
      {
        config: { ...baseConfig, aiProvider: 'auto' },
        fetchFn: failingFetch,
      },
    );

    expect(result.mode).toBe('message');
    expect(result.recipientHandle).toBe('@ana');
    expect(result.providerUsed).toBe('heuristic');
  });
});

describe('#143 one-line checklists', () => {
  const parse = (text: string, preferredMode?: 'plan' | 'note') =>
    parseIntentHeuristic({
      text,
      ...(preferredMode ? { preferredMode } : {}),
      visibility: 'private',
      autoSave: false,
    });
  const steps = (result: ReturnType<typeof parse>) => result.checklist?.map((s) => s.text);

  it("reads the plan composer's own placeholder example, typed as shown", () => {
    // Keep in step with `placeholderByMode.plan` in packages/ui MagicInput.tsx.
    const result = parse('Draft a checklist: 1. Audit endpoints 2. Run tests…', 'plan');

    expect(result.mode).toBe('plan');
    expect(steps(result)).toEqual(['Audit endpoints', 'Run tests']);
    expect(result.title).toBe('Draft a checklist');
    expect(result.body).toBe('Draft a checklist: 1. Audit endpoints 2. Run tests…');
  });

  it('matches the placeholder that the composer really shows', () => {
    const composer = fs.readFileSync(
      new URL('../../../ui/src/components/workspace/MagicInput.tsx', import.meta.url),
      'utf8',
    );
    const placeholder = /\n    plan: '([^']+)',/.exec(composer)?.[1];
    expect(placeholder).toBeTruthy();
    expect(steps(parse(placeholder!, 'plan'))?.length).toBeGreaterThanOrEqual(2);
  });

  it.each<[string, string, string[]]>([
    ['Draft a checklist: 1. Audit endpoints 2. Run tests', 'Draft a checklist', ['Audit endpoints', 'Run tests']],
    ['Release: tag the build; write notes, then publish; tell the team', 'Release', ['tag the build', 'write notes, then publish', 'tell the team']],
    ['checklist: 1. Alpha 2. Beta 3. Gamma', 'Checklist', ['Alpha', 'Beta', 'Gamma']],
    ['1. Upgrade to 2.0 2. Deploy', 'Checklist', ['Upgrade to 2.0', 'Deploy']],
    ['1) pack 2) ship', 'Checklist', ['pack', 'ship']],
    ['buy milk; call Ana; pay rent', 'Checklist', ['buy milk', 'call Ana', 'pay rent']],
    ['plan: design, build, test', 'Plan', ['design', 'build', 'test']],
    ['/plan Trip: passport; tickets', 'Trip', ['passport', 'tickets']],
  ])('in plan mode reads %j', (text, title, expected) => {
    const result = parse(text, 'plan');
    expect(result.mode).toBe('plan');
    expect(steps(result)).toEqual(expected);
    expect(result.title).toBe(title);
  });

  it.each([
    'Meeting: we agreed; ship Friday',
    'We moved from version 1. to 2. last week',
    'Standup at 10:00; bring coffee',
    'Read chapters 1. Intro and 3. Methods',
  ])('leaves the ordinary note %j as a note without steps', (text) => {
    const result = parse(text, 'note');
    expect(result.mode).toBe('note');
    expect(result.checklist).toBeUndefined();
    expect(result.title).toBe(text);
  });

  it('does not invent steps from a single sentence in plan mode', () => {
    expect(parse('Think about the roadmap', 'plan').checklist).toBeUndefined();
    expect(parse('Ship version 2. It is late', 'plan').checklist).toBeUndefined();
  });

  it('still reads multi-line lists with their check marks', () => {
    const result = parse('Launch\n1. Write copy\n2. Publish', 'plan');
    expect(steps(result)).toEqual(['Write copy', 'Publish']);
    expect(result.title).toBe('Launch');
  });
});

describe('#173 reminder title cleanup', () => {
  it('strips trigger and time phrases from reminder titles', () => {
    const fixedNow = new Date('2026-11-26T12:00:00.000Z');
    const r1 = parseIntentHeuristic(
      { text: 'remind me in 1m to stretch', visibility: 'private', autoSave: false },
      fixedNow,
    );
    expect(r1.mode).toBe('reminder');
    expect(r1.title).toBe('Stretch');

    const r2 = parseIntentHeuristic(
      { text: 'Remind me tomorrow at 9am to call Ana', visibility: 'private', autoSave: false },
      fixedNow,
    );
    expect(r2.title).toBe('Call Ana');

    const r3 = parseIntentHeuristic(
      { text: 'Podseti me za 10 min da posaljem izvestaj', visibility: 'private', autoSave: false },
      fixedNow,
    );
    expect(r3.title).toBe('Posaljem izvestaj');

    const r4 = parseIntentHeuristic(
      { text: 'remind me in 5m', visibility: 'private', autoSave: false },
      fixedNow,
    );
    expect(r4.title).toBe('remind me in 5m');
  });
});
