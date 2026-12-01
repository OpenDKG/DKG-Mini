// SPDX-License-Identifier: GPL-3.0-or-later
import { MotionGlobalConfig } from 'motion/react';

// Node 25+ defines configurable `localStorage` / `sessionStorage` getters on globalThis that
// return `undefined` unless `--localstorage-file` is passed, which prevents Vitest's happy-dom
// environment from exposing happy-dom's Storage instances on `window`. Install a spec-compatible
// in-memory Storage shim when the host leaves them unavailable.
function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(String(key)) ? (store.get(String(key)) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(String(key));
    },
    setItem(key: string, value: string) {
      store.set(String(key), String(value));
    },
  };
}

function ensureWebStorage(name: 'localStorage' | 'sessionStorage'): void {
  if (typeof window === 'undefined') return;
  let existing: unknown;
  try {
    existing = window[name];
  } catch {
    existing = undefined;
  }
  if (
    existing &&
    typeof (existing as Storage).getItem === 'function' &&
    typeof (existing as Storage).setItem === 'function' &&
    typeof (existing as Storage).removeItem === 'function' &&
    typeof (existing as Storage).clear === 'function'
  ) {
    return;
  }
  Object.defineProperty(window, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: createMemoryStorage(),
  });
}

ensureWebStorage('localStorage');
ensureWebStorage('sessionStorage');

// The test DOM has no real animation engine: let motion jump straight to final values.
MotionGlobalConfig.skipAnimations = true;
