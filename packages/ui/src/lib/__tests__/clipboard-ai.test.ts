// SPDX-License-Identifier: GPL-3.0-or-later
import type { AiAssistRequest, AiAssistResponse } from '@dkg-mini/shared';
import { describe, expect, it, vi } from 'vitest';
import { clipboardAiRequest, runClipboardAi } from '../clipboardAi';

describe('clipboard Summarize and Translate (#144)', () => {
  const reply = (providerUsed: string, text: string) =>
    vi.fn(async (_request: AiAssistRequest): Promise<AiAssistResponse> => ({ text, providerUsed }));

  it('asks the assist endpoint to summarize the clipboard text, and to translate into English', () => {
    expect(clipboardAiRequest('summarize', 'long text')).toMatchObject({ action: 'custom', currentBody: 'long text' });
    expect(clipboardAiRequest('summarize', 'long text').prompt).toMatch(/summarize/i);
    expect(clipboardAiRequest('translate', 'dobar dan')).toMatchObject({
      action: 'translate',
      targetLanguage: 'English',
      currentBody: 'dobar dan',
    });
  });

  it('returns a provider answer for review', async () => {
    expect(await runClipboardAi('summarize', 'long text', reply('ollama', 'short'))).toMatchObject({
      status: 'ready',
      text: 'short',
      provider: 'ollama',
    });
  });

  it.each(['summarize', 'translate'] as const)(
    'does not pass off the built-in fallback as a result (%s)',
    async (action) => {
      const state = await runClipboardAi(action, 'dobar dan', reply('heuristic', 'Dobar dan'));
      expect(state.status).toBe('error');
      expect(state.text).toBeUndefined();
      expect(state.message).toMatch(/No AI provider answered/);
    },
  );

  it('explains a failed or unreachable request', async () => {
    const down = await runClipboardAi('translate', 'x', async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(down.message).toMatch(/Can't reach.*Nothing was created/);
    const refused = await runClipboardAi('translate', 'x', async () => {
      throw new Error('Translate needs an AI provider');
    });
    expect(refused.message).toMatch(/needs an AI provider.*Nothing was created/);
  });
});
