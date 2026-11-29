// SPDX-License-Identifier: GPL-3.0-or-later
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorIdentity, WorkspaceItem } from '@dkg-mini/shared';
import { IdentityDrawer } from '../components/workspace/IdentityDrawer';
import { MagicInput } from '../components/workspace/MagicInput';
import { ReminderWorkspace } from '../components/workspace/ReminderWorkspace';
import { COMPOSER_TEXT_DRAFT, clearTextDraftIfEquals } from '../lib/drafts';
import { DEFAULT_UI_CUSTOMIZATION } from '../lib/theme';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockSpeechInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((e: Event & { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
}

const origSpeech = (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
const origWebkitSpeech = (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;

interface View {
  container: HTMLElement;
  unmount: () => void;
}

let view: View | null = null;

function render(ui: ReactElement): View {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(ui);
  });
  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

afterEach(() => {
  view?.unmount();
  view = null;
  clearTextDraftIfEquals(COMPOSER_TEXT_DRAFT, 'dictated note');
  window.localStorage.removeItem(COMPOSER_TEXT_DRAFT);
  (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = origSpeech;
  (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = origWebkitSpeech;
});

const selfActor: ActorIdentity = {
  actorId: 'dkgm_u_self_voice',
  kind: 'human',
  handle: '@self',
  displayName: 'Self',
  capabilities: ['chat'],
  trustLevel: 'self',
  autoAcceptHandoffs: false,
  createdAt: new Date().toISOString(),
};

describe('#63 SpeechRecognition instance guard & abort on send', () => {
  it('aborts on send so delayed recognition results do not refill cleared composer, and ignores stale onend', async () => {
    const instances: MockSpeechInstance[] = [];
    class FakeSpeechRecognition implements MockSpeechInstance {
      continuous = false;
      interimResults = false;
      lang = '';
      onresult: MockSpeechInstance['onresult'] = null;
      onerror: MockSpeechInstance['onerror'] = null;
      onend: MockSpeechInstance['onend'] = null;
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();
      constructor() {
        instances.push(this);
      }
    }

    (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = FakeSpeechRecognition;
    const onVoiceActiveChange = vi.fn();
    const onSubmit = vi.fn(async () => {
      window.localStorage.removeItem(COMPOSER_TEXT_DRAFT);
    });

    view = render(
      <MagicInput
        activeMode="note"
        selfIdentity={selfActor}
        localAgents={[]}
        contacts={[]}
        selectedRecipient={{ handle: '@self', kind: 'self' }}
        visibility="private"
        submitting={false}
        customization={DEFAULT_UI_CUSTOMIZATION}
        attachedFiles={[]}
        dropShelfOpen={false}
        onToggleDropShelf={() => {}}
        onDetachFile={() => {}}
        onToggleVoiceTts={() => {}}
        onVoiceActiveChange={onVoiceActiveChange}
        onExecuteMicroCommand={async () => {}}
        onChangeRecipient={() => {}}
        onChangeVisibility={() => {}}
        onTypingChange={() => {}}
        onSubmit={onSubmit}
      />,
    );

    const startBtn = view.container.querySelector('button[title^="Voice Mode"]') as HTMLButtonElement;
    expect(startBtn).toBeTruthy();

    act(() => {
      startBtn.click();
    });
    expect(instances).toHaveLength(1);
    const rec1 = instances[0]!;
    expect(rec1.start).toHaveBeenCalledTimes(1);

    // Quick stop & restart creates rec2; firing stale rec1.onend must NOT deactivate rec2.
    const stopBtn1 = view.container.querySelector('button[title="Stop Voice Dictation"]') as HTMLButtonElement;
    expect(stopBtn1).toBeTruthy();
    const staleEnd = rec1.onend;
    act(() => {
      stopBtn1.click();
    });
    act(() => {
      (view!.container.querySelector('button[title^="Voice Mode"]') as HTMLButtonElement).click();
    });
    expect(instances).toHaveLength(2);
    const rec2 = instances[1]!;

    act(() => {
      staleEnd?.();
    });
    expect(view.container.querySelector('button[title="Stop Voice Dictation"]')).toBeTruthy();

    // Deliver dictation on active rec2, then press Send (which uses execute command path via '/help' or onSubmit).
    const delayedOnResult = rec2.onresult;
    act(() => {
      delayedOnResult?.({ results: [[{ transcript: '/captures' }]] });
    });
    const sendBtn = view.container.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    expect(rec2.abort).toHaveBeenCalledTimes(1);

    // Late final result delivered after Send must leave composer empty.
    act(() => {
      delayedOnResult?.({ results: [[{ transcript: 'stale dictated text' }]] });
    });
    const textarea = view.container.querySelector('textarea[data-composer="true"]') as HTMLTextAreaElement;
    expect(textarea.value).toBe('');
  });
});

describe('#221 unreadable reminder dueAt warning & inline time fix', () => {
  it('flags unreadable dueAt without deleting stored text and saves updated ISO time', async () => {
    const onUpdateDueAt = vi.fn<(itemId: string, dueAtIso: string) => Promise<void>>(async () => {});
    const brokenReminder: WorkspaceItem = {
      id: 'rem_unreadable_1',
      mode: 'reminder',
      title: 'Pay electricity bill',
      body: 'Account 12345',
      dueAt: 'tomorrow 5pm',
      status: 'active',
      visibility: 'private',
      senderId: selfActor.actorId,
      senderHandle: selfActor.handle,
      senderKind: 'human',
      recipients: [],
      checklist: [],
      attachments: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    view = render(
      <ReminderWorkspace
        items={[brokenReminder]}
        selfIdentity={selfActor}
        contacts={[]}
        localAgents={[]}
        onCreateReminder={async () => {}}
        onUpdateDueAt={onUpdateDueAt}
        onToggleDone={async () => {}}
        onDelete={async () => {}}
      />,
    );

    expect(document.body.textContent).toContain('Time not understood');
    expect(document.body.textContent).toContain('Pay electricity bill');
    expect(document.body.textContent).not.toContain('Invalid Date');

    const setTimeBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Set time'),
    ) as HTMLButtonElement;
    expect(setTimeBtn).toBeTruthy();

    act(() => {
      setTimeBtn.click();
    });

    const input = document.body.querySelector('input[aria-label="Set reminder time"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    const saveBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement;
    expect(saveBtn).toBeTruthy();

    await act(async () => {
      saveBtn.click();
    });

    expect(onUpdateDueAt).toHaveBeenCalledTimes(1);
    expect(onUpdateDueAt.mock.calls[0]?.[0]).toBe('rem_unreadable_1');
    expect(onUpdateDueAt.mock.calls[0]?.[1]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('#117 honest local placeholder contact wording', () => {
  it('labels email-added contacts as Local Placeholder without claiming an invite email is sent', () => {
    const placeholderContact: ActorIdentity = {
      actorId: 'dkgm_u_placeholder_1',
      kind: 'human',
      handle: '@friend',
      displayName: 'Friend',
      email: 'friend@example.com',
      capabilities: [],
      trustLevel: 'known',
      autoAcceptHandoffs: false,
      createdAt: new Date().toISOString(),
    };

    view = render(
      <IdentityDrawer
        open
        activeMode="message"
        daemonOnline={false}
        customization={DEFAULT_UI_CUSTOMIZATION}
        selfIdentity={selfActor}
        authSession={null}
        localAgents={[]}
        contacts={[placeholderContact]}
        onClose={() => {}}
        onAuthSessionChanged={() => {}}
        onUpdateSelf={async () => {}}
        onOtpVerified={() => {}}
        onRegisterAgent={async () => {}}
        onDeleteAgent={async () => {}}
        onAddContact={async () => {}}
        onImportInviteCard={async () => {}}
        onDeleteContact={async () => {}}
        onRouteToRecipient={() => {}}
      />,
    );

    const text = document.body.textContent ?? '';
    expect(text).toContain('Local Placeholder');
    expect(text).toContain('no invite email is sent');
    expect(text).toContain('Add Local Placeholder');
    expect(text).not.toContain('Add Friend by Email');
    expect(text).toContain('Placeholder');
  });
});
