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
