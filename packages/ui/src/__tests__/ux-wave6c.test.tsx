// SPDX-License-Identifier: GPL-3.0-or-later
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorIdentity, UiCustomization } from '@dkg-mini/shared';
import { IdentityDrawer } from '../components/workspace/IdentityDrawer';
import { NoteWorkspace } from '../components/workspace/NoteWorkspace';
import { SettingsModal } from '../components/workspace/SettingsModal';
import { StickyWorkspace } from '../components/workspace/StickyWorkspace';
import { DEFAULT_UI_CUSTOMIZATION } from '../lib/theme';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface View {
  container: HTMLElement;
  unmount: () => void;
}

let view: View | null = null;
const origFetch = globalThis.fetch;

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
  vi.useRealTimers();
  globalThis.fetch = origFetch;
  view?.unmount();
  view = null;
  window.localStorage.clear();
});

const selfActor: ActorIdentity = {
  actorId: 'dkgm_u_self_ux',
  kind: 'human',
  handle: '@self',
  displayName: 'Self',
  capabilities: ['note'],
  trustLevel: 'self',
  autoAcceptHandoffs: false,
  createdAt: new Date().toISOString(),
};

describe('Wave 6C UX & Settings (#150, #163, #169, #174, #179)', () => {
  it('#174 opens blank editable sticky on swatch click instead of saving filler text', async () => {
    const onQuickCreate = vi.fn(async () => {});
    const onCreateAiSticky = vi.fn(async () => {});

    view = render(
      <StickyWorkspace
        items={[]}
        selfIdentity={selfActor}
        contacts={[]}
        localAgents={[]}
        onUpdateSticky={async () => {}}
        onQuickCreate={onQuickCreate}
        onCreateAiSticky={onCreateAiSticky}
        onDelete={async () => {}}
      />,
    );

    const swatchBtn = view.container.querySelector('button[data-compact-dot="true"]') as HTMLButtonElement;
    expect(swatchBtn).toBeTruthy();

    act(() => {
      swatchBtn.click();
    });

    expect(onQuickCreate).not.toHaveBeenCalled();
    const textarea = view.container.querySelector('textarea[aria-label="New sticky note"]') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(textarea.value).toBe('');

    act(() => {
      const cancelBtn = Array.from(view!.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Cancel',
      ) as HTMLButtonElement;
      cancelBtn.click();
    });
    expect(onCreateAiSticky).not.toHaveBeenCalled();
    expect(view.container.querySelector('textarea[aria-label="New sticky note"]')).toBeNull();
  });

  it('#179 applies custom mode accent overrides inside workspace components', () => {
    const pinkCustom: UiCustomization = {
      ...DEFAULT_UI_CUSTOMIZATION,
      customModeAccents: { note: '#ec4899' },
    };

    view = render(
      <NoteWorkspace
        items={[]}
        selfIdentity={selfActor}
        contacts={[]}
        localAgents={[]}
        customization={pinkCustom}
        onAnchorVm={async () => {}}
        onDelete={async () => {}}
      />,
    );

    const html = view.container.innerHTML;
    expect(html.toLowerCase()).toMatch(/236,\s*72,\s*153|#ec4899/);
  });

  it('#169 & #163 renders section tabs and rejects invalid or unreachable daemon URLs before saving', async () => {
    vi.useFakeTimers();
    const onReconnectDaemon = vi.fn();
    const fetchMock = vi.fn(async () => new Response('down', { status: 503 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    view = render(
      <SettingsModal
        open
        initialSection="connections"
        activeMode="note"
        dockSide="right"
        dkgStatus={null}
        daemonOnline={false}
        canInstallPwa={false}
        customization={DEFAULT_UI_CUSTOMIZATION}
        localAgents={[]}
        contacts={[]}
        teams={[]}
        onTeamsAndContactsChanged={() => {}}
        onUpdateCustomization={() => {}}
        onClearHistory={async () => 0}
        onClose={() => {}}
        onChangeDockSide={() => {}}
        onSyncDkg={async () => {}}
        onReconnectDaemon={onReconnectDaemon}
        onInstallPwa={async () => {}}
      />,
    );

    act(() => {
      vi.advanceTimersByTime(320);
    });
    vi.useRealTimers();

    const tabs = Array.from(view.container.querySelectorAll('[role="tab"]')).map((el) => el.textContent?.trim());
    expect(tabs).toEqual(['General', 'People', 'AI', 'Connections', 'Security', 'Advanced']);

    const urlInput = view.container.querySelector('input[type="url"]') as HTMLInputElement;
    expect(urlInput).toBeTruthy();

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(urlInput, 'not a url');
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const saveBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save & Reconnect'),
    ) as HTMLButtonElement;
    expect(saveBtn).toBeTruthy();

    await act(async () => {
      saveBtn.click();
    });

    expect(onReconnectDaemon).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain('valid http:// or https:// URL');

    // Valid syntax but failing health check must also keep previous connection and show alert.
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(urlInput, 'http://127.0.0.1:49999');
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => {
      saveBtn.click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onReconnectDaemon).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain('previous connection kept');

    // HTTP 200 HTML SPA fallback must also be rejected cleanly as non-JSON.
    fetchMock.mockResolvedValueOnce(
      new Response('<!doctype html><html><body>SPA</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );
    await act(async () => {
      saveBtn.click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onReconnectDaemon).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain('did not return JSON health status');
  });

  it('#150 requires confirmation before removing a contact', async () => {
    const onDeleteContact = vi.fn(async () => {});
    const friend: ActorIdentity = {
      actorId: 'dkgm_u_friend_confirm',
      kind: 'human',
      handle: '@friend',
      displayName: 'Friend',
      capabilities: ['chat'],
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
        contacts={[friend]}
        onClose={() => {}}
        onAuthSessionChanged={() => {}}
        onUpdateSelf={async () => {}}
        onOtpVerified={() => {}}
        onRegisterAgent={async () => {}}
        onDeleteAgent={async () => {}}
        onAddContact={async () => {}}
        onImportInviteCard={async () => {}}
        onDeleteContact={onDeleteContact}
        onRouteToRecipient={() => {}}
      />,
    );

    const trashBtn = document.body.querySelector('button[aria-label="Remove contact @friend"]') as HTMLButtonElement;
    expect(trashBtn).toBeTruthy();

    act(() => {
      trashBtn.click();
    });
    expect(onDeleteContact).not.toHaveBeenCalled();

    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Remove',
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn.click();
    });
    expect(onDeleteContact).toHaveBeenCalledWith('dkgm_u_friend_confirm');
  });
});
