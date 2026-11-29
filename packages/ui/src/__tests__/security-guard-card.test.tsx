// SPDX-License-Identifier: GPL-3.0-or-later
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SecurityGuardCard } from '../components/workspace/SecurityGuardCard';

const {
  mockGetSecurityStatus,
  mockGetSecurityEvents,
  mockUpdateSettings,
  mockScanWithBlackbox,
  mockClearSecurityEvents,
  mockInstallBlackboxRuntime,
  mockSyncBlackboxRuleset,
} = vi.hoisted(() => ({
  mockGetSecurityStatus: vi.fn(),
  mockGetSecurityEvents: vi.fn(),
  mockUpdateSettings: vi.fn(),
  mockScanWithBlackbox: vi.fn(),
  mockClearSecurityEvents: vi.fn(),
  mockInstallBlackboxRuntime: vi.fn(),
  mockSyncBlackboxRuleset: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  daemonApi: {
    getSecurityStatus: mockGetSecurityStatus,
    getSecurityEvents: mockGetSecurityEvents,
    updateSettings: mockUpdateSettings,
    scanWithBlackbox: mockScanWithBlackbox,
    clearSecurityEvents: mockClearSecurityEvents,
    installBlackboxRuntime: mockInstallBlackboxRuntime,
    syncBlackboxRuleset: mockSyncBlackboxRuleset,
  },
  installBlackboxRuntime: mockInstallBlackboxRuntime,
  syncBlackboxRuleset: mockSyncBlackboxRuleset,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Mounted {
  container: HTMLElement;
  unmount: () => void;
}

let mounted: Mounted | null = null;

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function renderCard(ui: ReactElement): Mounted {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(ui);
  });
  mounted = {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
  return mounted;
}

function findButton(container: HTMLElement, pattern: RegExp): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find((b) =>
    pattern.test(b.textContent ?? ''),
  );
  if (!match) throw new Error(`Button not found matching ${pattern}`);
  return match;
}

function baseStatus(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'strict',
    umanitekCliAvailable: false,
    totalEvents: 0,
    blockedCount: 0,
    quarantinedCount: 0,
    flaggedCount: 0,
    ...overrides,
  };
}

function baseScanResult(overrides: Record<string, unknown> = {}) {
  return {
    action: 'allow',
    riskScore: 0,
    findings: [],
    engineUsed: 'local_heuristic',
    safe: true,
    checkedAt: new Date().toISOString(),
    mode: 'strict',
    ...overrides,
  };
}

afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSecurityEvents.mockResolvedValue([]);
  mockUpdateSettings.mockResolvedValue({});
  mockClearSecurityEvents.mockResolvedValue({});
});

describe('SecurityGuardCard — Umanitek Blackbox runtime status', () => {
  it('shows "Local Rules Only" + Install button and never "Blackbox running" when not installed', async () => {
    mockGetSecurityStatus.mockResolvedValue(
      baseStatus({ umanitekRuntimeInstalled: false, umanitekRuntimeReady: false }),
    );

    const view = renderCard(<SecurityGuardCard daemonOnline />);
    await flushUi();

    expect(view.container.textContent).toMatch(/local rules only/i);
    expect(findButton(view.container, /install umanitek blackbox/i)).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/blackbox running/i);
  });

  it('calls installBlackboxRuntime and surfaces the error when Python is missing', async () => {
    mockGetSecurityStatus.mockResolvedValue(
      baseStatus({ umanitekRuntimeInstalled: false, umanitekRuntimeReady: false }),
    );
    mockInstallBlackboxRuntime.mockResolvedValue({
      ok: false,
      error: 'Python 3.10+ not found on PATH. Install Python 3.10+ and retry.',
    });

    const view = renderCard(<SecurityGuardCard daemonOnline onRepair={vi.fn()} />);
    await flushUi();

    const installBtn = findButton(view.container, /install umanitek blackbox/i);
    act(() => {
      installBtn.click();
    });
    await flushUi();

    expect(mockInstallBlackboxRuntime).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toMatch(/Python 3\.10\+ not found on PATH/i);
  });

  it('shows "Umanitek v1.7.2" badge + Sync Threat Graph button when ready', async () => {
    mockGetSecurityStatus.mockResolvedValue(
      baseStatus({
        umanitekCliAvailable: true,
        umanitekRuntimeInstalled: true,
        umanitekRuntimeReady: true,
        umanitekVersion: '1.7.2',
      }),
    );
    mockSyncBlackboxRuleset.mockResolvedValue({
      ok: true,
      synced: true,
      rulesetCount: 42,
    });

    const view = renderCard(<SecurityGuardCard daemonOnline />);
    await flushUi();

    expect(view.container.textContent).toMatch(/umanitek v1\.7\.2/i);
    const syncBtn = findButton(view.container, /sync threat graph/i);
    act(() => {
      syncBtn.click();
    });
    await flushUi();

    expect(mockSyncBlackboxRuleset).toHaveBeenCalledTimes(1);
  });

  it('shows "Umanitek Degraded" badge when installed but not ready', async () => {
    mockGetSecurityStatus.mockResolvedValue(
      baseStatus({ umanitekRuntimeInstalled: true, umanitekRuntimeReady: false }),
    );

    const view = renderCard(<SecurityGuardCard daemonOnline />);
    await flushUi();

    expect(view.container.textContent).toMatch(/umanitek degraded/i);
    expect(view.container.textContent).not.toMatch(/blackbox running/i);
  });

  it('renders degradedReason when a scan falls back from Umanitek', async () => {
    mockGetSecurityStatus.mockResolvedValue(
      baseStatus({ umanitekRuntimeInstalled: false, umanitekRuntimeReady: false }),
    );
    mockScanWithBlackbox.mockResolvedValue(
      baseScanResult({
        action: 'flag',
        riskScore: 15,
        findings: [],
        engineUsed: 'local_heuristic',
        umanitekCoverage: 'timed_out',
        degradedReason: 'Umanitek shim timed out — local rules applied',
      }),
    );

    const view = renderCard(<SecurityGuardCard daemonOnline />);
    await flushUi();

    const input = view.container.querySelector('input[type="text"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      nativeValueSetter?.call(input, 'sample suspicious input');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const scanBtn = findButton(view.container, /^scan$/i);
    act(() => {
      scanBtn.click();
    });
    await flushUi();

    expect(view.container.textContent).toMatch(/Umanitek shim timed out/i);
  });
});
