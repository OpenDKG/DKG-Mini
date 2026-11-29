// SPDX-License-Identifier: GPL-3.0-or-later
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorIdentity, HandoffRun, WorkspaceItem } from '@dkg-mini/shared';
import { HandoffWorkspace } from '../components/workspace/HandoffWorkspace';
import { resetAiAssistStoreForTests } from '../lib/aiAssistStore';
import { daemonApi } from '../lib/api';

const writeClipboardMock = vi.fn(async (_text: string) => true);

vi.mock('../lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/tauri')>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    writeTauriClipboardText: (...args: Parameters<typeof actual.writeTauriClipboardText>) =>
      writeClipboardMock(...args),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface View {
  container: HTMLElement;
  unmount: () => void;
}

const views: View[] = [];

function render(ui: ReactElement): View {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(ui);
  });
  const view: View = {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
  views.push(view);
  return view;
}

afterEach(() => {
  while (views.length) {
    views.pop()!.unmount();
  }
  vi.restoreAllMocks();
  writeClipboardMock.mockClear();
  resetAiAssistStoreForTests();
  window.localStorage.clear();
});

const selfIdentity: ActorIdentity = {
  actorId: 'dkgm_h_self',
  kind: 'human',
  handle: '@51-50',
  displayName: '51-50',
  trustLevel: 'self',
  capabilities: [],
  autoAcceptHandoffs: true,
  createdAt: '2026-11-30T00:00:00.000Z',
};

const localAgent: ActorIdentity = {
  actorId: 'dkgm_a_oc',
  kind: 'agent',
  handle: '@51-50/opencode',
  displayName: 'OpenCode',
  trustLevel: 'self',
  capabilities: ['code'],
  autoAcceptHandoffs: true,
  createdAt: '2026-11-30T00:00:00.000Z',
};

function makeHandoffItem(): WorkspaceItem {
  const now = '2026-11-30T00:00:00.000Z';
  return {
    id: 'item_h_1',
    mode: 'handoff',
    title: 'Fix runtime',
    body: 'Check OpenCode v2 integration',
    senderId: selfIdentity.actorId,
    senderHandle: selfIdentity.handle,
    senderKind: 'human',
    handoff: {
      taskId: 'task_1',
      sourceActorId: selfIdentity.actorId,
      sourceHandle: selfIdentity.handle,
      targetHandle: '@51-50/opencode',
      targetActorId: localAgent.actorId,
      targetAgentRuntime: 'opencode',
      instructions: 'Check OpenCode v2 integration',
      contextNotes: [],
      maxSteps: 10,
      stepTimeoutMs: 60_000,
      requireApproval: true,
    },
    status: 'failed',
    visibility: 'private',
    swmSynced: false,
    createdAt: now,
    updatedAt: now,
  };
}

function makeFailedRun(): HandoffRun {
  const now = '2026-11-30T00:00:05.000Z';
  return {
    runId: 'run_1',
    itemId: 'item_h_1',
    taskId: 'task_1',
    targetHandle: '@51-50/opencode',
    executor: 'opencode',
    status: 'failed',
    stepsUsed: 1,
    maxSteps: 10,
    lastError: 'No agent runtime is reachable: sample copyable error detail',
    startedAt: now,
    updatedAt: now,
    finishedAt: now,
  };
}

function makeProps(overrides: Partial<Parameters<typeof HandoffWorkspace>[0]> = {}) {
  return {
    items: [makeHandoffItem()],
    runs: [makeFailedRun()],
    logsByRun: {},
    selfIdentity,
    localAgents: [localAgent],
    contacts: [],
    teams: [],
    daemonOnline: true,
    onCreateHandoff: vi.fn(async () => {}),
    onRunHandoff: vi.fn(async () => {}),
    onApproveRun: vi.fn(async () => {}),
    onRejectRun: vi.fn(async () => {}),
    onReorderItems: vi.fn(async () => {}),
    onDeleteItem: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('Handoff text selection & background AI thinking across tablet/pill collapse', () => {
  it('keeps handoff cards non-draggable until pressing the grip handle and copies error text', async () => {
    const view = render(<HandoffWorkspace {...makeProps()} />);

    const card = view.container.querySelector('[draggable]') as HTMLElement | null;
    expect(card).toBeTruthy();
    expect(card?.getAttribute('draggable')).toBe('false');

    const errorBannerText = Array.from(view.container.querySelectorAll('div.select-text')).find(
      (el) => el.textContent?.includes('No agent runtime is reachable: sample copyable error detail'),
    );
    expect(errorBannerText).toBeTruthy();

    const copyBtn = view.container.querySelector('button[aria-label="Copy error message"]') as HTMLButtonElement | null;
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      copyBtn?.click();
      await Promise.resolve();
    });
    expect(writeClipboardMock).toHaveBeenCalledWith(
      'No agent runtime is reachable: sample copyable error detail',
    );

    const grip = view.container.querySelector('span[title="Drag to reorder handoffs"]') as HTMLElement | null;
    expect(grip).toBeTruthy();
    act(() => {
      grip?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(card?.getAttribute('draggable')).toBe('true');

    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(card?.getAttribute('draggable')).toBe('false');
  });

  it('continues AI Write Handoff Spec while unmounted in pill mode and populates draft on remount', async () => {
    let resolveAssist!: (val: { title: string; text: string; providerUsed: 'opencode' }) => void;
    vi.spyOn(daemonApi, 'aiAssist').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAssist = resolve;
        }),
    );

    const view1 = render(<HandoffWorkspace {...makeProps({ items: [], runs: [] })} />);

    const textarea1 = view1.container.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea1).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(textarea1, 'Initial draft goal');
      textarea1?.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const triggerBtn = Array.from(view1.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('AI Write Handoff Spec'),
    );
    expect(triggerBtn).toBeTruthy();
    act(() => {
      triggerBtn?.click();
    });

    const genBtn = Array.from(view1.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Generate'),
    );
    expect(genBtn).toBeTruthy();
    act(() => {
      genBtn?.click();
    });

    // Unmount while AI request is in-flight (simulates collapsing to pill/tablet mode)
    view1.unmount();

    // Remount briefly mid-flight: spinner / Thinking... state is still visible
    const viewMid = render(<HandoffWorkspace {...makeProps({ items: [], runs: [] })} />);
    expect(viewMid.container.textContent).toContain('Thinking');
    viewMid.unmount();

    // Resolve while unmounted in pill mode
    await act(async () => {
      resolveAssist({
        title: 'Handoff Spec',
        text: 'Completed background handoff specification.',
        providerUsed: 'opencode',
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Re-expand workspace: generated text is already applied to instructions
    const view2 = render(<HandoffWorkspace {...makeProps({ items: [], runs: [] })} />);
    const textarea2 = view2.container.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea2?.value).toBe('Completed background handoff specification.');
    expect(view2.container.textContent).toContain('opencode');
  });
});
