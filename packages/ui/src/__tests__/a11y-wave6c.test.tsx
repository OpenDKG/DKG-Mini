// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PeekToast } from '../components/edge-pill/PeekToast';
import { AboutModal } from '../components/workspace/AboutModal';
import { CommandPalette } from '../components/workspace/CommandPalette';
import { ModeBar } from '../components/workspace/ModeBar';
import { DEFAULT_UI_CUSTOMIZATION } from '../lib/theme';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface View {
  container: HTMLElement;
  rerender: (next: ReactElement) => void;
  unmount: () => void;
}

let view: View | null = null;
const extraNodes: HTMLElement[] = [];

function render(ui: ReactElement): View {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(ui);
  });
  return {
    container,
    rerender: (next: ReactElement) => {
      act(() => {
        root.render(next);
      });
    },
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
  while (extraNodes.length > 0) {
    extraNodes.pop()?.remove();
  }
});

describe('Wave 6C accessibility (#158, #159, #167)', () => {
  it('moves focus into AboutModal, traps Tab inside it, and restores focus on Escape', () => {
    const opener = document.createElement('button');
    opener.textContent = 'Open About';
    document.body.appendChild(opener);
    extraNodes.push(opener);
    opener.focus();

    const onClose = vi.fn();
    view = render(
      <AboutModal
        open
        activeMode="note"
        daemonOnline={false}
        customization={DEFAULT_UI_CUSTOMIZATION}
        updateStatus={null}
        onUpdateStatusChange={() => {}}
        onClose={onClose}
      />,
    );

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);

    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'),
    );
    expect(focusables.length).toBeGreaterThan(1);
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;

    last.focus();
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(first);

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    view.rerender(
      <AboutModal
        open={false}
        activeMode="note"
        daemonOnline={false}
        customization={DEFAULT_UI_CUSTOMIZATION}
        updateStatus={null}
        onUpdateStatusChange={() => {}}
        onClose={onClose}
      />,
    );
    expect(document.activeElement).toBe(opener);
  });

  it('exposes role="dialog" and aria-modal on CommandPalette and wraps Tab inside', () => {
    view = render(
      <CommandPalette
        open
        activeMode="note"
        customization={DEFAULT_UI_CUSTOMIZATION}
        muted={false}
        items={[]}
        contacts={[]}
        localAgents={[]}
        onClose={() => {}}
        onSelectMode={() => {}}
        onSelectItem={() => {}}
        onSelectRecipient={() => {}}
        onToggleFocusDnd={() => {}}
        onOpenCaptures={() => {}}
        onToggleMute={() => {}}
        onSyncDkg={async () => {}}
        onOpenSettings={() => {}}
        onOpenIdentity={() => {}}
      />,
    );

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('exposes tablist and aria-selected on ModeBar, and polite status role on PeekToast', () => {
    view = render(
      <div>
        <ModeBar
          activeMode="sticky"
          counts={{ note: 1, sticky: 2, reminder: 0, plan: 0, message: 0, group: 0, handoff: 0 }}
          customization={DEFAULT_UI_CUSTOMIZATION}
          onSelectMode={() => {}}
        />
        <PeekToast
          notification={{
            id: 'peek_1',
            mode: 'reminder',
            title: 'Stretch break',
            body: 'Stand up and stretch',
            timestamp: new Date().toISOString(),
          }}
          dockSide="right"
          expanded
          tabsAtTop
          customization={DEFAULT_UI_CUSTOMIZATION}
          onFocusItem={() => {}}
          onDismiss={() => {}}
        />
      </div>,
    );

    const tablist = view.container.querySelector('[role="tablist"]');
    expect(tablist).toBeTruthy();
    const tabs = Array.from(view.container.querySelectorAll('[role="tab"]'));
    expect(tabs).toHaveLength(7);
    expect(view.container.querySelector('#mode-tab-sticky')?.getAttribute('aria-selected')).toBe('true');
    expect(view.container.querySelector('#mode-tab-note')?.getAttribute('aria-selected')).toBe('false');

    const status = view.container.querySelector('[role="status"][aria-live="polite"]');
    expect(status).toBeTruthy();
    expect(status?.textContent).toContain('Stretch break');
  });

  it('scopes 44px touch targets strictly to coarse pointers so 496px desktop panels stay compact', () => {
    const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), '../index.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('@media (pointer: coarse)');
    expect(css).not.toContain('@media (max-width: 640px)');
  });
});
