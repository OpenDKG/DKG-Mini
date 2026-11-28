// SPDX-License-Identifier: GPL-3.0-or-later
// @vitest-environment happy-dom
//
// RecoveryBackupGate host-window gating (#219 follow-up).
//
// The gate renders a `fixed inset-0 z-[1000]` portal. Painted over a collapsed 76x128 pill /
// 44x44 micro window that reads as a gray square, so the gate must:
//   * report its open state to the parent (the parent suppresses hover-collapse while open);
//   * ask the parent to expand instead of mounting its portal while the window is collapsed.

import * as React from 'react';
import { createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { daemonApi } from '../lib/api';
import { RecoveryBackupGate } from '../components/workspace/RecoveryBackupGate';

vi.mock('../lib/api', () => ({
  daemonApi: {
    getRecoveryStatus: vi.fn(),
    revealLegacyRecoveryPhrase: vi.fn(),
    confirmRecoveryBackup: vi.fn(),
  },
}));

const GATE_SELECTOR = '[data-testid="recovery-backup-gate"]';

const getRecoveryStatusMock = daemonApi.getRecoveryStatus as unknown as Mock;

// The gate is expected to open the legacy-backup intro while a stored phrase awaits backup.
const PENDING_LEGACY_STATUS = {
  actorId: 'a1',
  shownOnlyAtCreation: true,
  legacyCopyOnDevice: true,
  backupPending: true,
  challenge: { indices: [1, 5, 9] },
  message: 'Legacy phrase stored',
};

// Nothing to do: the phrase was never stored on the device and no backup is pending.
const CLEAN_STATUS = {
  actorId: 'a1',
  shownOnlyAtCreation: true,
  legacyCopyOnDevice: false,
  backupPending: false,
  challenge: null,
  message: 'ok',
};

// ---------------------------------------------------------------------------------------------
// Rendering harness.
//
// The repo may or may not ship @testing-library/react, so render through react-dom/client and
// use React's own `act` when available (React 18.3+/19). The fallback still flushes a macrotask
// so promise-driven state updates land in the DOM.
// ---------------------------------------------------------------------------------------------

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ActFn = (callback: () => void | Promise<void>) => Promise<void>;

const reactAct = (React as unknown as { act?: ActFn }).act;

const act: ActFn =
  typeof reactAct === 'function'
    ? reactAct
    : async (callback) => {
        await callback();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      };

type GateProps = Record<string, unknown>;
const GateComponent = RecoveryBackupGate as unknown as (props: GateProps) => ReactElement;

let root: Root | null = null;

async function renderGate(props: GateProps): Promise<void> {
  if (!root) {
    const container = document.createElement('div');
    container.setAttribute('data-test-root', 'gate');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const current = root;
  await act(async () => {
    current.render(createElement(GateComponent, props));
  });
}

/** Let pending promises (recovery-status fetch) settle and React commit. */
async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

function gatePortal(): Element | null {
  return document.querySelector(GATE_SELECTOR);
}

beforeEach(() => {
  vi.clearAllMocks();
  getRecoveryStatusMock.mockReset();
  document.body.innerHTML = '';
});

afterEach(async () => {
  const current = root;
  root = null;
  if (current) {
    try {
      await act(async () => {
        current.unmount();
      });
    } catch {
      // Ignore unmount races in the fallback (non-act) path.
    }
  }
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('RecoveryBackupGate host-window gating', () => {
  it('does not mount its portal while collapsed and asks the host to expand', async () => {
    getRecoveryStatusMock.mockResolvedValue(PENDING_LEGACY_STATUS);
    const onOpenChange = vi.fn();
    const onRequestExpand = vi.fn();

    await renderGate({
      daemonOnline: true,
      actorId: 'a1',
      expanded: false,
      onOpenChange,
      onRequestExpand,
    });
    await flush();

    expect(gatePortal()).toBeNull();
    expect(onRequestExpand).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it('mounts its portal in document.body once the host window expands', async () => {
    getRecoveryStatusMock.mockResolvedValue(PENDING_LEGACY_STATUS);
    const onOpenChange = vi.fn();
    const onRequestExpand = vi.fn();

    await renderGate({
      daemonOnline: true,
      actorId: 'a1',
      expanded: false,
      onOpenChange,
      onRequestExpand,
    });
    await flush();
    expect(gatePortal()).toBeNull();

    await renderGate({
      daemonOnline: true,
      actorId: 'a1',
      expanded: true,
      onOpenChange,
      onRequestExpand,
    });
    await flush();

    expect(gatePortal()).not.toBeNull();
  });

  it('renders nothing and does not request expansion when no backup is pending', async () => {
    getRecoveryStatusMock.mockResolvedValue(CLEAN_STATUS);
    const onOpenChange = vi.fn();
    const onRequestExpand = vi.fn();

    await renderGate({
      daemonOnline: true,
      actorId: 'a1',
      expanded: true,
      onOpenChange,
      onRequestExpand,
    });
    await flush();

    expect(gatePortal()).toBeNull();
    expect(onRequestExpand).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    const calls = onOpenChange.mock.calls;
    expect(calls[calls.length - 1]?.[0]).toBe(false);
    expect(onOpenChange).not.toHaveBeenCalledWith(true);
  });
});
