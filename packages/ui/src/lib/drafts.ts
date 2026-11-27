import { useCallback, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

/**
 * Persistent draft store: survives Tablet/Pill unmounts, tab switches and
 * reloads. Memory cache is updated synchronously on every set; localStorage is
 * the reload-safe mirror. Secrets (passwords) live ONLY in sessionSecretCache.
 */
const STORAGE_PREFIX = 'dkg-mini:draft:';
const memoryDraftCache = new Map<string, unknown>();
const sessionSecretCache = new Map<string, string>();

function readStored<T>(key: string, fallback: () => T): T {
  if (memoryDraftCache.has(key)) return memoryDraftCache.get(key) as T;
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + key);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as T;
      memoryDraftCache.set(key, parsed);
      return parsed;
    }
  } catch {
    /* ignore corrupt or unavailable storage */
  }
  return fallback();
}

function writeStored(key: string, value: unknown, initial: unknown): void {
  let same = false;
  try {
    same = JSON.stringify(value) === JSON.stringify(initial);
  } catch {
    same = false;
  }
  try {
    if (same) {
      memoryDraftCache.delete(key);
      window.localStorage.removeItem(STORAGE_PREFIX + key);
    } else {
      memoryDraftCache.set(key, value);
      window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
    }
  } catch {
    /* quota or private mode: memory cache still holds it */
  }
}

export function usePersistedDraft<T>(
  key: string,
  initialValue: T | (() => T),
): [T, Dispatch<SetStateAction<T>>, () => void] {
  const resolveInitial = (): T =>
    typeof initialValue === 'function' ? (initialValue as () => T)() : initialValue;
  const initialRef = useRef<T | undefined>(undefined);
  const initialSet = useRef(false);
  if (!initialSet.current) {
    initialRef.current = resolveInitial();
    initialSet.current = true;
  }
  const [value, setValueState] = useState<T>(() => readStored<T>(key, () => initialRef.current as T));
  const valueRef = useRef<T>(value);
  valueRef.current = value;

  const setValue = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      const resolved =
        typeof next === 'function' ? (next as (prev: T) => T)(valueRef.current) : next;
      valueRef.current = resolved;
      writeStored(key, resolved, initialRef.current);
      setValueState(resolved);
    },
    [key],
  );

  const clearDraft = useCallback(() => {
    valueRef.current = initialRef.current as T;
    memoryDraftCache.delete(key);
    try {
      window.localStorage.removeItem(STORAGE_PREFIX + key);
    } catch {
      /* ignore */
    }
    setValueState(initialRef.current as T);
  }, [key]);

  return [value, setValue, clearDraft];
}

/** Session-only secret draft. NEVER written to localStorage. */
export function useSessionSecretDraft(
  key: string,
  initialValue = '',
): [string, Dispatch<SetStateAction<string>>, () => void] {
  const [value, setValueState] = useState<string>(() => sessionSecretCache.get(key) ?? initialValue);
  const valueRef = useRef(value);
  valueRef.current = value;

  const setValue = useCallback<Dispatch<SetStateAction<string>>>(
    (next) => {
      const resolved = typeof next === 'function' ? next(valueRef.current) : next;
      valueRef.current = resolved;
      if (resolved === initialValue) sessionSecretCache.delete(key);
      else sessionSecretCache.set(key, resolved);
      setValueState(resolved);
    },
    [key, initialValue],
  );

  const clearDraft = useCallback(() => {
    sessionSecretCache.delete(key);
    valueRef.current = initialValue;
    setValueState(initialValue);
  }, [key, initialValue]);

  return [value, setValue, clearDraft];
}
