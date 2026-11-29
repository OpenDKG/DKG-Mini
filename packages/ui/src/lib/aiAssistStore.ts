// SPDX-License-Identifier: GPL-3.0-or-later
import type { AiAssistRequest, AiAssistResponse } from '@dkg-mini/shared';

export interface AiAssistJobSnapshot {
  open?: boolean;
  prompt: string;
  loading: boolean;
  error: string | null;
  providerUsed: string | null;
  appliedFlash: boolean;
  pendingResult: AiAssistResponse | null;
}

type ApplyFn = (res: AiAssistResponse) => Promise<void> | void;
type InvokeFn = (req: AiAssistRequest, daemonOnline: boolean) => Promise<AiAssistResponse>;

const DEFAULT_SNAPSHOT: AiAssistJobSnapshot = {
  open: undefined,
  prompt: '',
  loading: false,
  error: null,
  providerUsed: null,
  appliedFlash: false,
  pendingResult: null,
};

const snapshots = new Map<string, AiAssistJobSnapshot>();
const listeners = new Map<string, Set<() => void>>();
const mountedApply = new Map<string, ApplyFn>();
const lastApply = new Map<string, ApplyFn>();
const flashTimers = new Map<string, ReturnType<typeof setTimeout>>();

function readOrDefault(key: string): AiAssistJobSnapshot {
  return snapshots.get(key) ?? DEFAULT_SNAPSHOT;
}

function emit(key: string): void {
  const subs = listeners.get(key);
  if (!subs) return;
  for (const listener of Array.from(subs)) {
    listener();
  }
}

function updateSnapshot(key: string, patch: Partial<AiAssistJobSnapshot>): AiAssistJobSnapshot {
  const next: AiAssistJobSnapshot = {
    ...readOrDefault(key),
    ...patch,
  };
  snapshots.set(key, next);
  emit(key);
  return next;
}

export function getAiAssistSnapshot(key: string): AiAssistJobSnapshot {
  return readOrDefault(key);
}

export function subscribeAiAssist(key: string, listener: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      listeners.delete(key);
    }
  };
}

export function setAiAssistOpen(key: string, open: boolean): void {
  updateSnapshot(key, { open });
}

export function setAiAssistPrompt(key: string, prompt: string): void {
  updateSnapshot(key, { prompt });
}

export function setAiAssistError(key: string, error: string | null): void {
  updateSnapshot(key, { error });
}

export function setAiAssistProvider(key: string, provider: string): void {
  updateSnapshot(key, { providerUsed: provider });
}

/**
 * Keeps both the currently mounted callback and the most recent callback for `key` so
 * background AI jobs finishing while collapsed to pill/tablet mode still update drafts cleanly.
 */
export function registerAiAssistApply(key: string, fn: ApplyFn): () => void {
  mountedApply.set(key, fn);
  lastApply.set(key, fn);

  const cur = readOrDefault(key);
  if (cur.pendingResult) {
    const pending = cur.pendingResult;
    updateSnapshot(key, { pendingResult: null });
    void Promise.resolve(fn(pending)).catch((err) => {
      updateSnapshot(key, {
        error: err instanceof Error ? err.message : 'AI assist failed',
      });
    });
  }

  return () => {
    if (mountedApply.get(key) === fn) {
      mountedApply.delete(key);
    }
  };
}

export async function startAiAssistJob(
  key: string,
  req: AiAssistRequest,
  daemonOnline: boolean,
  options: {
    clearPromptOnSuccess: boolean;
    invokeFn: InvokeFn;
  },
): Promise<void> {
  if (readOrDefault(key).loading) return;

  const existingTimer = flashTimers.get(key);
  if (existingTimer) {
    clearTimeout(existingTimer);
    flashTimers.delete(key);
  }

  updateSnapshot(key, {
    open: true,
    loading: true,
    error: null,
    appliedFlash: false,
    pendingResult: null,
  });

  try {
    const result = await options.invokeFn(req, daemonOnline);
    const applyFn = mountedApply.get(key) ?? lastApply.get(key);
    let pendingResult: AiAssistResponse | null = result;

    if (applyFn) {
      await applyFn(result);
      pendingResult = null;
    }

    updateSnapshot(key, {
      loading: false,
      providerUsed: result.providerUsed,
      appliedFlash: true,
      pendingResult,
      ...(options.clearPromptOnSuccess ? { prompt: '' } : {}),
    });

    const timer = setTimeout(() => {
      flashTimers.delete(key);
      if (snapshots.has(key)) {
        updateSnapshot(key, { appliedFlash: false });
      }
    }, 1500);
    flashTimers.set(key, timer);
  } catch (err) {
    updateSnapshot(key, {
      loading: false,
      error: err instanceof Error ? err.message : 'AI assist failed',
    });
  }
}

export function hasActiveAiAssistJobs(): boolean {
  for (const snap of snapshots.values()) {
    if (snap.loading) return true;
  }
  return false;
}

export function resetAiAssistStoreForTests(): void {
  for (const timer of flashTimers.values()) {
    clearTimeout(timer);
  }
  flashTimers.clear();
  snapshots.clear();
  mountedApply.clear();
  lastApply.clear();
  for (const key of Array.from(listeners.keys())) {
    emit(key);
  }
}
