// SPDX-License-Identifier: GPL-3.0-or-later
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceItem } from '@dkg-mini/shared';
import { CommandPalette } from '../components/workspace/CommandPalette';
import { DEFAULT_UI_CUSTOMIZATION } from '../lib/theme';
import { mount } from './helpers';

const item = (id: string, title: string, mode: WorkspaceItem['mode'] = 'plan'): WorkspaceItem => ({
  id,
  mode,
  title,
  body: '',
  senderId: 'dkgm_u_test',
  senderHandle: '@tester',
  senderKind: 'human',
  status: 'active',
  visibility: 'private',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

let view: ReturnType<typeof mount> | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
});

function open(items: WorkspaceItem[]) {
  const spies = {
    onClose: vi.fn(),
    onSelectMode: vi.fn(),
    onSelectItem: vi.fn(),
    onSelectRecipient: vi.fn(),
    onToggleFocusDnd: vi.fn(),
    onOpenCaptures: vi.fn(),
    onToggleMute: vi.fn(),
    onSyncDkg: vi.fn(async () => {}),
    onOpenSettings: vi.fn(),
    onOpenIdentity: vi.fn(),
  };
  view = mount(
    <CommandPalette
      open
      activeMode="note"
      customization={DEFAULT_UI_CUSTOMIZATION}
      muted={false}
      items={items}
      contacts={[]}
      localAgents={[]}
      {...spies}
    />,
  );
  const input = view.container.querySelector('input') as HTMLInputElement;
  const type = (text: string) =>
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const press = (key: string) =>
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
  const options = () => Array.from(view!.container.querySelectorAll<HTMLElement>('[role="option"]'));
  const active = () => options().filter((o) => o.getAttribute('aria-selected') === 'true');
  return { spies, input, type, press, options, active };
}

describe('command palette keyboard', () => {
  it('highlights the first result and points the input at it', () => {
    const p = open([item('a', 'Ship sample beta')]);
    p.type('sample');
    expect(p.active()).toHaveLength(1);
    expect(p.active()[0]).toBe(p.options()[0]);
    expect(p.input.getAttribute('aria-activedescendant')).toBe(p.options()[0].id);
  });

  it('moves with ArrowDown and ArrowUp and wraps at both ends', () => {
    const p = open([item('a', 'Alpha sample'), item('b', 'Beta sample')]);
    p.type('sample');
    const count = p.options().length;
    expect(count).toBeGreaterThan(2);
    p.press('ArrowDown');
    expect(p.active()[0]).toBe(p.options()[1]);
    p.press('ArrowUp');
    p.press('ArrowUp');
    expect(p.active()[0]).toBe(p.options()[count - 1]);
    p.press('ArrowDown');
    expect(p.active()[0]).toBe(p.options()[0]);
  });

  it('opens the highlighted item on Enter, not just its mode', () => {
    const items = [item('a', 'Alpha sample'), item('b', 'Beta sample', 'note')];
    const p = open(items);
    p.type('sample');
    p.press('ArrowDown');
    p.press('Enter');
    expect(p.spies.onSelectItem).toHaveBeenCalledWith(items[1]);
    expect(p.spies.onSelectMode).not.toHaveBeenCalled();
    expect(p.spies.onClose).toHaveBeenCalledTimes(1);
  });

  it('opens the item when its result is clicked', () => {
    const items = [item('a', 'Alpha sample'), item('b', 'Ship sample beta')];
    const p = open(items);
    p.type('ship');
    act(() => p.options().find((o) => o.textContent!.includes('Ship sample beta'))!.click());
    expect(p.spies.onSelectItem).toHaveBeenCalledWith(items[1]);
  });

  it('says there are no matches, and Enter then runs nothing', () => {
    const p = open([item('a', 'Alpha sample')]);
    p.type('zzzznomatch');
    expect(view!.container.textContent).toContain('No matches for “zzzznomatch”');
    expect(p.active()).toHaveLength(0);
    p.press('Enter');
    for (const spy of Object.values(p.spies)) expect(spy).not.toHaveBeenCalled();
    // Quick actions stay reachable by asking for them.
    p.press('ArrowDown');
    expect(p.active()).toHaveLength(1);
  });

  it('says how many more items match beyond the eight shown', () => {
    const p = open(Array.from({ length: 11 }, (_, i) => item(`i${i}`, `Sample ${i}`)));
    p.type('sample ');
    p.type('sample');
    expect(view!.container.textContent).toContain('+3 more');
  });
});
