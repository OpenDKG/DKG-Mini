// SPDX-License-Identifier: GPL-3.0-or-later
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionNotice } from '../components/workspace/ConnectionNotice';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
});

describe('ConnectionNotice', () => {
  it('distinguishes HTTP 401/403 authentication failure from an unreachable daemon', () => {
    const onRetry = vi.fn();
    view = render(<ConnectionNotice state="unauthorized" retrying={false} onRetry={onRetry} />);

    const unauthorized = view.container.querySelector('[data-testid="connection-unauthorized"]');
    expect(unauthorized).not.toBeNull();
    expect(view.container.querySelector('[data-testid="connection-unreachable"]')).toBeNull();
    expect(unauthorized?.textContent).toMatch(/rejected authentication/i);
    expect(unauthorized?.textContent).toMatch(/HTTP 401/);

    const retryBtn = unauthorized?.querySelector('button');
    expect(retryBtn).not.toBeNull();
    act(() => {
      retryBtn?.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders the unreachable banner when the daemon cannot be reached', () => {
    view = render(<ConnectionNotice state="unreachable" retrying={false} onRetry={vi.fn()} />);

    const unreachable = view.container.querySelector('[data-testid="connection-unreachable"]');
    expect(unreachable).not.toBeNull();
    expect(view.container.querySelector('[data-testid="connection-unauthorized"]')).toBeNull();
    expect(unreachable?.textContent).toMatch(/Can't reach DKG Sidekick's background service/);
  });
});
