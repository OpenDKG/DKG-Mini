// SPDX-License-Identifier: GPL-3.0-or-later
import { classifySaveError, type PendingSave, type SaveFailedError, type SavedLate } from './drafts';

const SERVICE = "DKG Sidekick's background service";

const MODE_PLACE: Record<PendingSave['mode'], string> = {
  note: 'Notes',
  sticky: 'Stickies',
  reminder: 'Reminders',
  plan: 'Plans',
  message: 'Chat',
  group: 'Groups',
  handoff: 'Handoff',
};

const withStop = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);

/** For forms, which keep what was entered when this is thrown at them. */
export function describeSaveFailure(err: SaveFailedError): string {
  if (err.problem.kind === 'unreachable') {
    return err.outcomeUnknown
      ? `Not confirmed as saved: ${SERVICE} stopped answering. What you entered is still here, and trying again will not create a second copy.`
      : `Not saved: ${SERVICE} can't be reached. What you entered is still here.`;
  }
  return `Not saved: ${withStop(err.problem.message)} What you entered is still here.`;
}

/** For buttons: what did not happen, and why. */
export function describeActionFailure(what: string, err: unknown): string {
  const problem = classifySaveError(err);
  return problem.kind === 'unreachable'
    ? `${what}: ${SERVICE} can't be reached.`
    : `${what}: ${withStop(problem.message)}`;
}

export interface ComposerNotice {
  tone: 'saving' | 'warning' | 'success' | 'hint';
  text: string;
  actions: Array<{ label: string; onClick: () => void }>;
}

interface ComposerNoticeInput {
  waiting: PendingSave | undefined;
  saving: boolean;
  daemonOnline: boolean;
  durable: boolean;
  savedLate: SavedLate | null;
  hint: string | null;
  onRetry: () => void;
  onCancel: () => void;
  onDismissSaved: () => void;
}

/** What the composer says about its text. "Saved" appears only after a confirmed save. */
export function composerNotice(input: ComposerNoticeInput): ComposerNotice | null {
  const { waiting, saving, daemonOnline, durable, savedLate, hint } = input;
  if (waiting) {
    if (saving) {
      return {
        tone: 'saving',
        text: 'Saving… your text stays here until it is saved.',
        actions: [],
      };
    }
    const keep = durable
      ? ''
      : ' Keep this window open: your browser could not store the draft.';
    const retry = { label: 'Retry now', onClick: input.onRetry };
    const cancel = { label: "Don't save automatically", onClick: input.onCancel };
    const problem = waiting.problem;
    if (problem?.kind === 'rejected') {
      return {
        tone: 'warning',
        text: `Not saved: ${withStop(problem.message)} Your text stays here.${keep}`,
        actions: [{ label: 'Retry', onClick: input.onRetry }],
      };
    }
    if (problem?.kind === 'failed') {
      return {
        tone: 'warning',
        text: `Not saved: ${SERVICE} reported an error: ${withStop(problem.message)} Your text stays here.${keep}`,
        actions: [retry, cancel],
      };
    }
    const why =
      problem || !daemonOnline ? `${SERVICE} can't be reached` : 'the save has not been confirmed';
    return {
      tone: 'warning',
      text: `Not saved yet: ${why}. Your text stays here and will be saved when the service is back.${keep}`,
      actions: [retry, cancel],
    };
  }
  if (hint) return { tone: 'hint', text: hint, actions: [] };
  if (savedLate) {
    return {
      tone: 'success',
      text: `Saved now: “${savedLate.title}” is in ${MODE_PLACE[savedLate.mode]}. It had been waiting because it could not be saved.${
        savedLate.mode === 'handoff' ? ' It has not been started; press Run on its card.' : ''
      }`,
      actions: [{ label: 'OK', onClick: input.onDismissSaved }],
    };
  }
  return null;
}
