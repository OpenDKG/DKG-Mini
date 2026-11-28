// SPDX-License-Identifier: GPL-3.0-or-later
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_MODES, type UiCustomization, type WorkspaceMode } from '@dkg-mini/shared';
import type { CapturePillMode } from '../components/capture/CaptureControls';
import { EdgePill } from '../components/edge-pill/EdgePill';
import { CommandPalette } from '../components/workspace/CommandPalette';
import { ModeBar } from '../components/workspace/ModeBar';
import { DEFAULT_UI_CUSTOMIZATION, resolveModeTheme } from '../lib/theme';

// EdgePill pokes the Tauri window on mount / capture-mode changes. Keep the
// native bridge inert so the tests stay deterministic in jsdom.
vi.mock('../lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/tauri')>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    setTauriPillSize: vi.fn(async () => {}),
    snapTauriAfterDrag: vi.fn(async () => null),
    startTauriWindowDrag: vi.fn(async () => {}),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface View {
  container: HTMLElement;
  rerender: (ui: ReactElement) => void;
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

/** React delegates onMouseEnter/onMouseLeave from over/out, so fire those. */
function fireMouse(el: Element, type: 'mouseover' | 'mouseout', related: Element) {
  act(() => {
    el.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget: related }),
    );
  });
}

const hover = (el: Element) => fireMouse(el, 'mouseover', document.body);
const leave = (el: Element) => fireMouse(el, 'mouseout', document.body);

function setInputValue(input: HTMLInputElement, text: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

afterEach(() => {
  view?.unmount();
  view = null;
  vi.useRealTimers();
});

describe('ModeBar hex tabs (#180)', () => {
  it('keeps the hex clip-path off the outer button so the count badge is never clipped', () => {
    const customization: UiCustomization = { ...DEFAULT_UI_CUSTOMIZATION, iconShape: 'hex' };
    const counts = Object.fromEntries(
      WORKSPACE_MODES.map((m) => [m, m === 'note' ? 3 : 0]),
    ) as Record<WorkspaceMode, number>;

    view = render(
      <ModeBar
        activeMode="note"
        counts={counts}
        customization={customization}
        onSelectMode={vi.fn()}
      />,
    );

    const nav = view.container.querySelector('nav[aria-label="Workspace modes"]');
    expect(nav).toBeTruthy();

    const buttons = Array.from(nav!.querySelectorAll('button'));
    expect(buttons).toHaveLength(WORKSPACE_MODES.length);

    // No tab button may carry the polygon clip-path: it would cut off the badge.
    for (const button of buttons) {
      expect(button.style.clipPath).toBe('');
    }

    const noteTheme = resolveModeTheme('note', customization);
    const activeButton = buttons.find((button) => {
      const title = button.getAttribute('title') ?? '';
      return title.startsWith(noteTheme.label) && (button.textContent ?? '').includes('3');
    });
    expect(activeButton).toBeTruthy();
    expect(activeButton!.style.clipPath).toBe('');

    // The count badge is rendered, unclipped.
    const badge = Array.from(activeButton!.querySelectorAll('span')).find(
      (span) => span.textContent === '3',
    );
    expect(badge).toBeTruthy();
    expect(badge!.style.clipPath).toBe('');

    // ...while the inner active highlight keeps the hex silhouette.
    const shaped = Array.from(activeButton!.querySelectorAll<HTMLElement>('*')).filter(
      (el) => el.style.clipPath !== '',
    );
    expect(shaped.length).toBeGreaterThan(0);
  });
});

describe('CommandPalette quick-action search', () => {
  it('finds quick actions by name instead of claiming there are no matches', () => {
    const onToggleFocusDnd = vi.fn();
    const onClose = vi.fn();

    view = render(
      <CommandPalette
        open
        activeMode="note"
        customization={DEFAULT_UI_CUSTOMIZATION}
        muted={false}
        items={[]}
        contacts={[]}
        localAgents={[]}
        onClose={onClose}
        onSelectMode={vi.fn()}
        onSelectItem={vi.fn()}
        onSelectRecipient={vi.fn()}
        onToggleFocusDnd={onToggleFocusDnd}
        onOpenCaptures={vi.fn()}
        onToggleMute={vi.fn()}
        onSyncDkg={vi.fn(async () => {})}
        onOpenSettings={vi.fn()}
        onOpenIdentity={vi.fn()}
      />,
    );

    const input = view.container.querySelector('input') as HTMLInputElement;
    expect(input).toBeTruthy();

    setInputValue(input, 'Focus');

    // Matching quick actions must not be reported as a dead end.
    expect(view.container.textContent).not.toContain('No matches');
    expect(view.container.querySelector('[role="status"]')).toBeNull();

    const focusButton = Array.from(view.container.querySelectorAll('button')).find((button) =>
      /Focus \/ DND Mode|Disable Focus DND/.test(button.textContent ?? ''),
    );
    expect(focusButton).toBeTruthy();

    act(() => {
      focusButton!.click();
    });
    expect(onToggleFocusDnd).toHaveBeenCalledTimes(1);
  });
});

describe('EdgePill screenshot pill exit', () => {
  const customization: UiCustomization = {
    ...DEFAULT_UI_CUSTOMIZATION,
    hoverExpandEnabled: true,
    hoverExpandDelayMs: 20,
  };

  const renderPill = (
    capturePillMode: CapturePillMode,
    spies: { onExitCapturePill: () => void; onExpand: (viaHover?: boolean) => void; onDragExpand: () => void },
  ) => (
    <EdgePill
      mood="idle"
      mode="note"
      displayMode="pill"
      dockSide="right"
      unreadCount={0}
      dkgConnected
      hasRunningHandoff={false}
      customization={customization}
      capturePillMode={capturePillMode}
      onCaptureFull={vi.fn()}
      onCaptureArea={vi.fn()}
      onExitCapturePill={spies.onExitCapturePill}
      onExpand={spies.onExpand}
      onDragExpand={spies.onDragExpand}
    />
  );

  it('exits back to the regular pill and skips the hover auto-expand right after', () => {
    vi.useFakeTimers();

    const spies = {
      onExitCapturePill: vi.fn(),
      onExpand: vi.fn(),
      onDragExpand: vi.fn(),
    };

    const v = render(renderPill('screenshot', spies));
    view = v;

    const exitButton = v.container.querySelector('button[aria-label="Exit Screenshot Pill"]');
    expect(exitButton).toBeTruthy();

    act(() => {
      (exitButton as HTMLButtonElement).click();
    });
    expect(spies.onExitCapturePill).toHaveBeenCalledTimes(1);

    // Parent reacts to onExitCapturePill by returning to the idle capture mode.
    v.rerender(renderPill('idle', spies));

    const pill = v.container.querySelector('button[aria-label="Open Pocket Bot sidecar"]');
    expect(pill).toBeTruthy();

    // Immediately hovering must NOT re-expand under the cursor (450 ms guard).
    hover(pill!);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(spies.onExpand).not.toHaveBeenCalled();

    // Once the suppression window has elapsed, hover-to-expand works again.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    leave(pill!);
    hover(pill!);
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(spies.onExpand).toHaveBeenCalledWith(true);
  });
});
