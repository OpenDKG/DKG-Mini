// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { AiAssistRequest } from '@dkg-mini/shared';
import { AiProviderRequiredError, runAiAssist } from '../ai/assist.js';
import { loadConfig } from '../config.js';

// Issue #114: with no AI provider, Translate must not return the input unchanged as a result.

const translateRequest: AiAssistRequest = {
  mode: 'note',
  action: 'translate',
  prompt: 'Dobro jutro, sastanak je u petak',
  tone: 'concise',
  targetLanguage: 'English',
};

const summarizeRequest: AiAssistRequest = {
  mode: 'note',
  action: 'improve',
  prompt: 'The release is on Friday. Tests are green.',
  tone: 'concise',
};

// Every provider call fails, as with no local runner and no key.
const unreachableFetch = (async () => {
  throw new TypeError('fetch failed');
}) as unknown as typeof fetch;

describe('AI assist translate without a provider (#114)', () => {
  it('rejects translate when the provider is set to heuristic', async () => {
    const config = loadConfig({ AI_PROVIDER: 'heuristic' });
    await expect(
      runAiAssist(translateRequest, { config, fetchFn: unreachableFetch }),
    ).rejects.toBeInstanceOf(AiProviderRequiredError);
  });

  it('rejects translate in auto mode when no provider answers', async () => {
    const config = loadConfig({ AI_PROVIDER: 'auto' });
    const err = await runAiAssist(translateRequest, { config, fetchFn: unreachableFetch }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AiProviderRequiredError);
    expect((err as AiProviderRequiredError).code).toBe('AI_PROVIDER_REQUIRED');
    expect((err as AiProviderRequiredError).status).toBe(503);
    expect((err as Error).message).toBe(
      'Translate needs an AI provider. Choose one in Settings, then try again.',
    );
  });

  it('still returns an offline result for other actions with no provider', async () => {
    const config = loadConfig({ AI_PROVIDER: 'heuristic' });
    const result = await runAiAssist(summarizeRequest, { config, fetchFn: unreachableFetch });
    expect(result.providerUsed).toBe('heuristic');
    expect(result.text.length).toBeGreaterThan(0);
  });
});
