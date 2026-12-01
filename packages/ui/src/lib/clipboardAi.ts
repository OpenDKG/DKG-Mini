// SPDX-License-Identifier: GPL-3.0-or-later
import type { AiAssistRequest, AiAssistResponse } from '@dkg-mini/shared';

export type ClipboardAiAction = 'summarize' | 'translate';

export interface ClipboardAiState {
  action: ClipboardAiAction;
  source: string;
  status: 'working' | 'ready' | 'error';
  text?: string;
  provider?: string;
  message?: string;
  saveError?: string;
}

export const NO_AI_MESSAGE = (action: ClipboardAiAction): string =>
  `No AI provider answered, so nothing was ${action === 'summarize' ? 'summarized' : 'translated'}. ` +
  'Choose a provider in Settings, then try again.';

export function clipboardAiRequest(action: ClipboardAiAction, source: string): AiAssistRequest {
  return {
    mode: 'note',
    action: action === 'translate' ? 'translate' : 'custom',
    prompt:
      action === 'translate'
        ? 'Translate the existing text into English.'
        : 'Summarize the existing text in a few short sentences. Reply with the summary only.',
    currentBody: source.slice(0, 8000),
    tone: 'concise',
    ...(action === 'translate' ? { targetLanguage: 'English' } : {}),
  };
}

/**
 * Runs the AI assist call. The daemon falls back to a built-in text tidier when no
 * provider answers; that is neither a summary nor a translation, so it is not shown.
 */
export async function runClipboardAi(
  action: ClipboardAiAction,
  source: string,
  assist: (request: AiAssistRequest) => Promise<AiAssistResponse>,
): Promise<ClipboardAiState> {
  try {
    const result = await assist(clipboardAiRequest(action, source));
    if (result.providerUsed === 'heuristic') {
      return { action, source, status: 'error', message: NO_AI_MESSAGE(action) };
    }
    return { action, source, status: 'ready', text: result.text, provider: result.providerUsed };
  } catch (err) {
    const unreachable = err instanceof TypeError;
    return {
      action,
      source,
      status: 'error',
      message: unreachable
        ? "Can't reach DKG Sidekick's background service. Nothing was created."
        : `${err instanceof Error ? err.message : 'The AI request failed'}. Nothing was created.`,
    };
  }
}
