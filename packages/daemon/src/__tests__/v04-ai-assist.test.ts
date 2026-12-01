// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AiAssistResponse, DaemonWsEvent } from '@dkg-mini/shared';
import { runAiAssist, runAiAssistHeuristic } from '../ai/assist.js';
import { loadConfig } from '../config.js';
import type { DaemonApp } from '../server.js';
import { createDaemonApp, fetch } from './helpers/authed-daemon.js';

const tempDirs: string[] = [];
const appsToClose: DaemonApp[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-v04-assist-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (appsToClose.length > 0) {
    const app = appsToClose.pop()!;
    await app.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startTestApp(opts: {
  aiProvider?: 'auto' | 'heuristic' | 'openrouter' | 'gemini';
  fetchFn?: typeof fetch;
} = {}) {
  const dir = createTempDir();
  const config = loadConfig({
    DKG_MINI_DATA_DIR: dir,
    DAEMON_HOST: '127.0.0.1',
    DAEMON_PORT: '0',
    AI_PROVIDER: opts.aiProvider ?? 'heuristic',
  });
  const app = createDaemonApp({
    config,
    dataDir: dir,
    fetchFn: opts.fetchFn,
    startSchedulers: false,
  });
  appsToClose.push(app);
  const addr = await app.listen();
  const baseUrl = `http://${addr.host}:${addr.port}`;
  return { app, dir, baseUrl };
}

describe('v0.4 AI Writing & Structuring Assist (/api/ai/assist & encrypted settings)', () => {
  it('drafts a real email and replies using context via POST /api/ai/assist', async () => {
    const { app, baseUrl } = await startTestApp({ aiProvider: 'heuristic' });
    const moods: string[] = [];
    const origBroadcast = app.wsHub.broadcast.bind(app.wsHub);
    app.wsHub.broadcast = (event: DaemonWsEvent) => {
      if (event.type === 'bot_mood') moods.push(event.mood);
      origBroadcast(event);
    };

    const draftRes = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'message',
        action: 'draft',
        tone: 'professional',
        prompt: 'Send the Q4 budget review and ask for approval by Friday',
      }),
    });
    expect(draftRes.status).toBe(200);
    const draftJson = (await draftRes.json()) as { result: AiAssistResponse };
    expect(draftJson.result.providerUsed).toBe('heuristic');
    expect(draftJson.result.subject).toBeTruthy();
    expect(draftJson.result.title).toBe(draftJson.result.subject);
    expect(draftJson.result.text).toContain('Dear Team,');
    expect(draftJson.result.text).toContain('Best regards,');
    expect(moods).toEqual(['thinking', 'happy']);

    const replyRes = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'message',
        action: 'reply',
        tone: 'friendly',
        prompt: 'Confirm we will share the updated sheet tomorrow morning',
        context:
          'From: Ana Petrovic <ana@example.com>\nSubject: Q4 Budget Sheet\n\nHi, could you send the updated numbers?',
      }),
    });
    expect(replyRes.status).toBe(200);
    const replyJson = (await replyRes.json()) as { result: AiAssistResponse };
    expect(replyJson.result.subject).toBe('Re: Q4 Budget Sheet');
    expect(replyJson.result.title).toBe('Re: Q4 Budget Sheet');
    expect(replyJson.result.text).toContain('Hi Ana,');
    expect(replyJson.result.text).toContain('Warm regards,');
  });

  it('creates sticky with concise title, short text, and keyword stickyColor', async () => {
    const { baseUrl } = await startTestApp({ aiProvider: 'heuristic' });

    const urgentRes = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'sticky',
        action: 'sticky',
        prompt: 'URGENT: Rotate staging TLS certificate before Friday release window',
      }),
    });
    expect(urgentRes.status).toBe(200);
    const urgentJson = (await urgentRes.json()) as { result: AiAssistResponse };
    expect(urgentJson.result.stickyColor).toBe('rose');
    expect(urgentJson.result.title!.length).toBeLessThanOrEqual(48);
    expect(urgentJson.result.text.split('\n').length).toBeLessThanOrEqual(3);

    const ideaRes = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'sticky',
        action: 'sticky',
        prompt: 'Idea: add instant workspace search across notes',
      }),
    });
    expect(ideaRes.status).toBe(200);
    const ideaJson = (await ideaRes.json()) as { result: AiAssistResponse };
    expect(ideaJson.result.stickyColor).toBe('sun');
  });

  it('generates structured plan checklist steps from prompt or bullets', async () => {
    const { baseUrl } = await startTestApp({ aiProvider: 'heuristic' });

    const goalRes = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'plan',
        action: 'checklist',
        prompt: 'Launch DKG Mini v0.4 desktop release',
      }),
    });
    expect(goalRes.status).toBe(200);
    const goalJson = (await goalRes.json()) as { result: AiAssistResponse };
    expect(goalJson.result.title).toBeTruthy();
    expect(goalJson.result.checklist).toBeDefined();
    expect(goalJson.result.checklist!.length).toBeGreaterThanOrEqual(3);
    expect(goalJson.result.checklist!.length).toBeLessThanOrEqual(6);
    expect(goalJson.result.checklist!.every((step) => step.done === false && step.id.length > 0)).toBe(true);

    const bulletRes = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'plan',
        action: 'checklist',
        prompt: 'Prepare demo; Verify daemon tests; Package desktop installer',
      }),
    });
    expect(bulletRes.status).toBe(200);
    const bulletJson = (await bulletRes.json()) as { result: AiAssistResponse };
    expect(bulletJson.result.checklist).toHaveLength(3);
    expect(bulletJson.result.checklist![0].text).toContain('Prepare demo');
  });

  it('extracts English dueAt timestamps for reminders and cleans title', async () => {
    const fixedNow = new Date('2026-11-26T10:00:00.000Z');
    const enResult = runAiAssistHeuristic(
      {
        mode: 'reminder',
        action: 'reminder',
        prompt: 'Remind me in 5m to join standup call',
        tone: 'concise',
      },
      fixedNow,
    );
    expect(enResult.dueAt).toBe('2026-11-26T10:05:00.000Z');
    expect(enResult.title).toBe('Join standup call');

    const enTomorrow = runAiAssistHeuristic(
      {
        mode: 'reminder',
        action: 'reminder',
        prompt: 'Remind me tomorrow at 10:30: Check release build',
        tone: 'concise',
      },
      fixedNow,
    );
    expect(enTomorrow.dueAt).toBeDefined();
    expect(enTomorrow.title).toBe('Check release build');

    const { baseUrl } = await startTestApp({ aiProvider: 'heuristic' });
    const httpRes = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'reminder',
        action: 'reminder',
        prompt: 'Remind me in 15 min to send the weekly report',
      }),
    });
    expect(httpRes.status).toBe(200);
    const httpJson = (await httpRes.json()) as { result: AiAssistResponse };
    expect(httpJson.result.dueAt).toBeTruthy();
    expect(Number.isFinite(Date.parse(httpJson.result.dueAt!))).toBe(true);
  });

  it('generates sandbox-safe handoff specs without destructive commands', async () => {
    const { baseUrl } = await startTestApp({ aiProvider: 'heuristic' });

    const res = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'handoff',
        action: 'handoff',
        prompt: 'Audit auth middleware and add unit tests (never run rm -rf)',
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: AiAssistResponse };
    expect(json.result.title).toBeTruthy();
    expect(json.result.text).toContain('Objective:');
    expect(json.result.text).toContain('Steps:');
    expect(json.result.text).toContain('Verification:');
    expect(json.result.text).toContain('Guardrails:');
    expect(json.result.text).not.toMatch(/\brm\s+-rf\b/i);
  });

  it('encrypts aiProviderApiKey at rest in settings, never leaks it in GET /api/settings, and uses it with OpenRouter/Gemini fetchFn', async () => {
    const testOpenRouterKey = ['sk', 'or', 'v1', 'mockedtestkey999'].join('-');
    const testGeminiKey = ['AI', 'za', 'Mocked', 'Gemini', 'Key999'].join('');
    const seenAuthHeaders: string[] = [];
    const seenUrls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.Authorization) {
        seenAuthHeaders.push(headers.Authorization);
      }

      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    subject: 'Partner Sync Follow-up',
                    title: 'Partner Sync Follow-up',
                    text: 'Hi team,\n\nThanks for joining today. Here are our next milestones.\n\nBest regards,',
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        title: 'Release Checklist',
                        text: 'Structured plan generated by Gemini.',
                        checklist: [
                          { id: 'step_1', text: 'Run daemon build', done: false },
                          { id: 'step_2', text: 'Run UI typecheck', done: false },
                          { id: 'step_3', text: 'Verify smoke test', done: false },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }

      return new Response('Not found', { status: 404 });
    };

    const { app, baseUrl } = await startTestApp({ aiProvider: 'auto', fetchFn: mockFetch });

    // Save OpenRouter key via PUT /api/settings
    const putRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aiProvider: 'openrouter',
        aiProviderApiKey: testOpenRouterKey,
      }),
    });
    expect(putRes.status).toBe(200);
    const putRaw = await putRes.text();
    expect(putRaw).not.toContain(testOpenRouterKey);
    const putJson = JSON.parse(putRaw) as { settings: { hasAiApiKey: boolean; aiProvider: string } };
    expect(putJson.settings.hasAiApiKey).toBe(true);
    expect(putJson.settings.aiProvider).toBe('openrouter');

    // Verify encrypted at rest in SQLite
    const encStored = app.store.getSetting('aiProviderApiKeyEnc');
    expect(encStored).toBeDefined();
    expect(encStored!.startsWith('v1:')).toBe(true);
    expect(encStored).not.toContain(testOpenRouterKey);

    // Verify GET /api/settings exposes hasAiApiKey without leaking raw key
    const getRes = await fetch(`${baseUrl}/api/settings`);
    expect(getRes.status).toBe(200);
    const getRaw = await getRes.text();
    expect(getRaw).not.toContain(testOpenRouterKey);
    const getJson = JSON.parse(getRaw) as { settings: { hasAiApiKey: boolean } };
    expect(getJson.settings.hasAiApiKey).toBe(true);

    // Call /api/ai/assist -> hits OpenRouter with decrypted key
    const orAssistRes = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'message',
        action: 'draft',
        prompt: 'Follow up on partner sync',
      }),
    });
    expect(orAssistRes.status).toBe(200);
    const orAssistJson = (await orAssistRes.json()) as { result: AiAssistResponse };
    expect(orAssistJson.result.providerUsed).toBe('openrouter');
    expect(orAssistJson.result.subject).toBe('Partner Sync Follow-up');
    expect(seenAuthHeaders).toContain(`Bearer ${testOpenRouterKey}`);

    // Switch to auto + Gemini key -> infers Gemini automatically
    const putGeminiRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aiProvider: 'auto',
        aiProviderApiKey: testGeminiKey,
      }),
    });
    expect(putGeminiRes.status).toBe(200);

    const gemAssistRes = await fetch(`${baseUrl}/api/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'plan',
        action: 'checklist',
        prompt: 'Release checklist',
      }),
    });
    expect(gemAssistRes.status).toBe(200);
    const gemAssistJson = (await gemAssistRes.json()) as { result: AiAssistResponse };
    expect(gemAssistJson.result.providerUsed).toBe('gemini');
    expect(gemAssistJson.result.checklist).toHaveLength(3);
    expect(seenUrls.some((u) => u.includes(`key=${encodeURIComponent(testGeminiKey)}`))).toBe(true);

    // Clearing aiProviderApiKey with "" removes aiProviderApiKeyEnc and flips hasAiApiKey to false
    const clearRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aiProviderApiKey: '',
      }),
    });
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as { settings: { hasAiApiKey: boolean } };
    expect(clearJson.settings.hasAiApiKey).toBe(false);
    expect(app.store.getSetting('aiProviderApiKeyEnc')).toBeUndefined();
  });

  it('populates checklist steps when an AI provider returns plain text for plan/checklist', async () => {
    const config = loadConfig({
      AI_PROVIDER: 'opencode',
      OPENCODE_URL: 'http://127.0.0.1:4096',
    });

    let replyText = '- Freeze branch\n- Verify installers\n- Publish release';
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/session')) {
        return new Response(JSON.stringify({ id: 'ses_1' }), { status: 200 });
      }
      if (url.endsWith('/session/ses_1/message')) {
        return new Response(
          JSON.stringify({ parts: [{ type: 'text', text: replyText }] }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const bulletReply = await runAiAssist(
      {
        mode: 'plan',
        action: 'checklist',
        prompt: 'Ship release',
        tone: 'concise',
      },
      { config, fetchFn: mockFetch },
    );
    expect(bulletReply.providerUsed).toBe('opencode');
    expect(bulletReply.checklist?.map((s) => s.text)).toEqual([
      'Freeze branch',
      'Verify installers',
      'Publish release',
    ]);

    replyText = 'Looks good, ready to ship.';
    const proseReply = await runAiAssist(
      {
        mode: 'plan',
        action: 'checklist',
        prompt: 'Ship on Friday. Test installers.',
        tone: 'concise',
      },
      { config, fetchFn: mockFetch },
    );
    expect(proseReply.providerUsed).toBe('opencode');
    expect(proseReply.checklist).toBeDefined();
    expect(proseReply.checklist!.length).toBeGreaterThan(1);
  });
});
