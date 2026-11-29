// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type {
  CreateItemRequest,
  ParseIntentRequest,
  ParseIntentResult,
  RecipientRef,
  StagedAttachment,
  Visibility,
  WorkspaceItem,
  WorkspaceMode,
} from '@dkg-mini/shared';

/**
 * Persistent draft store: survives Tablet/Pill unmounts, tab switches and
 * reloads. Memory cache is updated synchronously on every set; localStorage is
 * the reload-safe mirror. Secrets (passwords) live ONLY in sessionSecretCache.
 *
 * It also holds the pending saves (see "Pending saves" below): everything the
 * user asked to save that the daemon has not confirmed yet.
 */
const STORAGE_PREFIX = 'dkg-mini:draft:';
const memoryDraftCache = new Map<string, unknown>();
const sessionSecretCache = new Map<string, string>();
const draftListeners = new Map<string, Set<() => void>>();

function notifyDraft(key: string): void {
  for (const listener of Array.from(draftListeners.get(key) ?? [])) listener();
}

/** Called after every change of one draft, including changes made outside React. */
export function subscribeDraft(key: string, listener: () => void): () => void {
  const set = draftListeners.get(key) ?? new Set<() => void>();
  set.add(listener);
  draftListeners.set(key, set);
  return () => {
    set.delete(listener);
  };
}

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
  notifyDraft(key);
}

/** Current value of a text draft, whether or not its component is mounted. */
export function readTextDraft(key: string): string {
  const value = readStored<unknown>(key, () => '');
  return typeof value === 'string' ? value : '';
}

export function writeTextDraft(key: string, value: string): void {
  writeStored(key, value, '');
}

/**
 * Empties a text draft only if it still holds `expected` (ignoring outer blanks), so a
 * late save confirmation never erases something the user typed afterwards.
 */
export function clearTextDraftIfEquals(key: string, expected: string): boolean {
  if (readTextDraft(key).trim() !== expected.trim()) return false;
  writeTextDraft(key, '');
  return true;
}

/** Drops one entry of a draft that is keyed by item id, once that item is gone. */
export function removeDraftEntry(key: string, id: string): void {
  const entries = readStored<Record<string, unknown>>(key, () => ({}));
  if (!(id in entries)) return;
  const { [id]: _gone, ...rest } = entries;
  writeStored(key, rest, {});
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

  useEffect(() => {
    const sync = () => {
      const next = readStored<T>(key, () => initialRef.current as T);
      valueRef.current = next;
      setValueState(next);
    };
    const unsubscribe = subscribeDraft(key, sync);
    sync();
    return unsubscribe;
  }, [key]);

  const setValue = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      const resolved =
        typeof next === 'function' ? (next as (prev: T) => T)(valueRef.current) : next;
      valueRef.current = resolved;
      setValueState(resolved);
      writeStored(key, resolved, initialRef.current);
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
    notifyDraft(key);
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

// ---------------------------------------------------------------------------
// Pending saves (#99, #137)
//
// A save is written here BEFORE anything is sent and removed only when the daemon
// has confirmed the item. A retry after a request whose outcome is unknown (lost
// reply, reload, daemon killed) first looks for the item in the daemon, so one
// thing the user typed is not saved twice. The daemon has no idempotency key, so
// "already there" means: same content, and not among the items that matched
// before the first attempt.
// ---------------------------------------------------------------------------

/** Draft key of the composer's text. */
export const COMPOSER_TEXT_DRAFT = 'magic-input:text';

const PENDING_KEY = 'pending-saves';
const SAVED_LATE_KEY = 'saved-late';
const MAX_FORM_RECORDS = 20;
export const PARSE_TIMEOUT_MS = 90_000;
export const SAVE_TIMEOUT_MS = 20_000;

export type SaveProblemKind =
  /** No answer from the daemon. Retried automatically when it is back. */
  | 'unreachable'
  /** The daemon answered with a server error. Retried when it reconnects, or by hand. */
  | 'failed'
  /** The daemon refused this content (validation, guard, limit). Only retried by hand. */
  | 'rejected';

export interface SaveProblem {
  kind: SaveProblemKind;
  message: string;
}

export interface SaveTarget {
  recipient: RecipientRef;
  recipients: RecipientRef[];
  visibility: Visibility;
}

export interface PendingSave {
  id: string;
  /** `composer`: text the composer still shows. `form`: any other create action. */
  source: 'composer' | 'form';
  mode: WorkspaceMode;
  queuedAt: string;
  /** Composer only: the exact text, and where the user chose to send it. */
  text?: string;
  target?: SaveTarget;
  attachments?: StagedAttachment[];
  /** What will be created. Composer saves get it from the daemon's parser. */
  request?: CreateItemRequest;
  /** Set just before the first create request: ids of identical items that already existed. */
  matchIdsBefore?: string[];
  problem?: SaveProblem;
}

export interface SavedLate {
  itemId: string;
  mode: WorkspaceMode;
  title: string;
  savedAt: string;
}

export interface SaveApi {
  parseIntent(request: ParseIntentRequest): Promise<{ parsed: ParseIntentResult }>;
  createItem(request: CreateItemRequest): Promise<WorkspaceItem>;
  getItems(params: { mode: WorkspaceMode; q?: string }): Promise<WorkspaceItem[]>;
}

export class SaveFailedError extends Error {
  constructor(
    public readonly problem: SaveProblem,
    /** True when a create request was sent and its outcome is not known. */
    public readonly outcomeUnknown: boolean,
  ) {
    super(problem.message);
    this.name = 'SaveFailedError';
  }
}

const EMPTY_PENDING: PendingSave[] = [];
/** Set only while the browser refuses to store the list; it then lives in memory. */
let memoryPending: PendingSave[] | null = null;
let pendingSnapshot: { raw: string; list: PendingSave[] } = { raw: '', list: EMPTY_PENDING };

/** Reads storage every time, so another window's changes are never overwritten blindly. */
export function readPendingSaves(): PendingSave[] {
  if (memoryPending) return memoryPending;
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + PENDING_KEY) ?? '';
    if (raw !== pendingSnapshot.raw) {
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      pendingSnapshot = { raw, list: Array.isArray(parsed) ? (parsed as PendingSave[]) : [] };
    }
    return pendingSnapshot.list;
  } catch {
    return EMPTY_PENDING;
  }
}

/** False when the browser refused to store pending saves: they then last until the window closes. */
export function pendingSavesAreDurable(): boolean {
  return memoryPending === null;
}

function writePendingSaves(list: PendingSave[]): void {
  try {
    if (list.length === 0) window.localStorage.removeItem(STORAGE_PREFIX + PENDING_KEY);
    else window.localStorage.setItem(STORAGE_PREFIX + PENDING_KEY, JSON.stringify(list));
    memoryPending = null;
  } catch {
    memoryPending = list;
  }
  notifyDraft(PENDING_KEY);
}

export function findPendingSave(id: string): PendingSave | undefined {
  return readPendingSaves().find((r) => r.id === id);
}

export function composerPendingSave(list: PendingSave[] = readPendingSaves()): PendingSave | undefined {
  return list.find((r) => r.source === 'composer');
}

export function putPendingSave(record: PendingSave): void {
  const others = readPendingSaves().filter(
    // One composer, so one composer save.
    (r) => r.id !== record.id && !(record.source === 'composer' && r.source === 'composer'),
  );
  const forms = others.filter((r) => r.source === 'form').slice(-(MAX_FORM_RECORDS - 1));
  writePendingSaves([...others.filter((r) => r.source === 'composer'), ...forms, record]);
}

/** Changes a record that still exists. A discarded record stays discarded. */
function patchPendingSave(id: string, patch: Partial<PendingSave>): void {
  const list = readPendingSaves();
  if (!list.some((r) => r.id === id)) return;
  writePendingSaves(list.map((r) => (r.id === id ? { ...r, ...patch } : r)));
}

export function removePendingSave(id: string): void {
  const list = readPendingSaves();
  if (list.some((r) => r.id === id)) writePendingSaves(list.filter((r) => r.id !== id));
}

function subscribePendingSaves(listener: () => void): () => void {
  const unsubscribe = subscribeDraft(PENDING_KEY, listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_PREFIX + PENDING_KEY) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', onStorage);
  };
}

export function usePendingSaves(): PendingSave[] {
  return useSyncExternalStore(subscribePendingSaves, readPendingSaves, () => EMPTY_PENDING);
}

/** The "it was saved after all" notice. Kept across reloads until the user dismisses it. */
export function useSavedLateNotice(): [SavedLate | null, Dispatch<SetStateAction<SavedLate | null>>] {
  const [value, setValue] = usePersistedDraft<SavedLate | null>(SAVED_LATE_KEY, null);
  return [value, setValue];
}

function newId(): string {
  return `save_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function targetKey(target: SaveTarget | undefined): string {
  if (!target) return '';
  const handles = target.recipients.map((r) => r.handle.toLowerCase()).sort();
  return `${target.visibility}|${target.recipient.handle.toLowerCase()}|${handles.join(',')}`;
}

export interface ComposerInput {
  text: string;
  mode: WorkspaceMode;
  target: SaveTarget;
  attachments?: StagedAttachment[];
  /** Ids the composer has selected, which may be known before the files are listed again. */
  attachmentIds?: string[];
}

/** True when sending `input` means "retry what is already waiting", not "save something new". */
export function isSameComposerSave(record: PendingSave, input: ComposerInput): boolean {
  const wanted = [...(input.attachmentIds ?? input.attachments?.map((a) => a.id) ?? [])].sort();
  const queued = (record.attachments ?? []).map((a) => a.id).sort();
  return (
    record.source === 'composer' &&
    record.text === input.text.trim() &&
    record.mode === input.mode &&
    targetKey(record.target) === targetKey(input.target) &&
    wanted.join(',') === queued.join(',')
  );
}

export function queueComposerSave(input: ComposerInput, now = new Date()): PendingSave {
  const existing = composerPendingSave();
  if (existing && isSameComposerSave(existing, input)) return existing;
  const record: PendingSave = {
    id: newId(),
    source: 'composer',
    mode: input.mode,
    queuedAt: now.toISOString(),
    text: input.text.trim(),
    target: input.target,
    ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
  };
  putPendingSave(record);
  return record;
}

/** Content identity of a create request. Ignores values that differ on every attempt. */
function requestSignature(request: CreateItemRequest): string {
  return JSON.stringify([
    request.mode,
    request.title.trim(),
    (request.body ?? '').trim(),
    request.dueAt ? Date.parse(request.dueAt) : null,
    request.visibility,
    (request.recipients ?? (request.recipient ? [request.recipient] : []))
      .map((r) => r.handle.toLowerCase())
      .sort(),
  ]);
}

/** A form that failed and is submitted again unchanged gets its earlier record back. */
export function queueFormSave(request: CreateItemRequest, now = new Date()): PendingSave {
  const signature = requestSignature(request);
  const existing = readPendingSaves().find(
    (r) => r.source === 'form' && r.request && requestSignature(r.request) === signature,
  );
  if (existing) return existing;
  const record: PendingSave = {
    id: newId(),
    source: 'form',
    mode: request.mode,
    queuedAt: now.toISOString(),
    request,
  };
  putPendingSave(record);
  return record;
}

export function isSameContent(item: WorkspaceItem, request: CreateItemRequest): boolean {
  return (
    item.mode === request.mode &&
    item.title.trim() === request.title.trim() &&
    item.body.trim() === (request.body ?? '').trim() &&
    (item.dueAt ? Date.parse(item.dueAt) : null) === (request.dueAt ? Date.parse(request.dueAt) : null)
  );
}

const RELATIVE_TIME_RE =
  /\b(?:in|za)\s+\d+\s*(?:s|sec|secs|sek|sekundi|sekunde|seconds?|m|min|mins|minut|minuta|minutes?|h|hr|hrs|sat|sata|sati|hours?)\b/i;
const LATE_PARSE_MS = 30_000;

/**
 * The daemon reads "in 10 minutes" relative to when it parses. When parsing had to
 * wait, move the time back so it counts from when the user typed it.
 */
export function buildComposerRequest(
  parsed: ParseIntentResult,
  record: PendingSave,
  now: Date,
): CreateItemRequest {
  const target = record.target!;
  let dueAt = parsed.dueAt;
  const waitedMs = now.getTime() - Date.parse(record.queuedAt);
  if (dueAt && waitedMs > LATE_PARSE_MS && RELATIVE_TIME_RE.test(record.text ?? '')) {
    dueAt = new Date(Date.parse(dueAt) - waitedMs).toISOString();
  }
  return {
    mode: parsed.mode,
    title: parsed.title.slice(0, 200),
    body: parsed.body,
    ...(dueAt ? { dueAt } : {}),
    recipient: target.recipient,
    recipients: target.recipients,
    ...(parsed.targetAgent ? { targetAgent: parsed.targetAgent } : {}),
    ...(parsed.checklist ? { checklist: parsed.checklist } : {}),
    ...(parsed.mode === 'sticky'
      ? { sticky: { color: parsed.stickyColor ?? 'sun', pinned: false } }
      : {}),
    ...(record.attachments ? { attachments: record.attachments } : {}),
    visibility: target.visibility,
  };
}

export function classifySaveError(err: unknown): SaveProblem {
  const status = (err as { status?: unknown } | null)?.status;
  const message = err instanceof Error && err.message ? err.message : String(err);
  if (typeof status === 'number') {
    // A proxy in front of a stopped daemon answers with these.
    if (status === 502 || status === 503 || status === 504 || status === 408) {
      return { kind: 'unreachable', message };
    }
    if (status >= 400 && status < 500) return { kind: 'rejected', message };
    return { kind: 'failed', message };
  }
  // fetch() rejects with TypeError when no connection can be made or it drops.
  if (err instanceof TypeError || (err as Error | null)?.name === 'TimeoutError') {
    return { kind: 'unreachable', message };
  }
  return { kind: 'failed', message };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('The background service did not answer in time');
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err as Error);
      },
    );
  });
}

export type CommitResult =
  | { status: 'saved'; item: WorkspaceItem; record: PendingSave; foundExisting: boolean }
  /** Someone else already finished or discarded this save. */
  | { status: 'gone' };

const inFlight = new Map<string, Promise<CommitResult>>();

export function isSaveInFlight(id: string): boolean {
  return inFlight.has(id);
}

/** One writer per save, also across two windows of the same app. */
function withSaveLock<T>(id: string, run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return run();
  return locks.request(`dkg-mini-save:${id}`, run) as Promise<T>;
}

async function commitLocked(id: string, api: SaveApi, now: () => Date): Promise<CommitResult> {
  let record = findPendingSave(id);
  if (!record) return { status: 'gone' };
  let outcomeUnknown = Boolean(record.matchIdsBefore);
  try {
    let request = record.request;
    if (!request) {
      const target = record.target!;
      const { parsed } = await withTimeout(
        api.parseIntent({
          text: record.text!,
          preferredMode: record.mode,
          recipient: target.recipient,
          recipients: target.recipients,
          visibility: target.visibility,
          autoSave: false,
        }),
        PARSE_TIMEOUT_MS,
      );
      request = buildComposerRequest(parsed, record, now());
      record = { ...record, request };
      patchPendingSave(id, { request });
    }

    const wanted = request;
    const lookUp = async () => {
      const items = await withTimeout(
        api.getItems({ mode: wanted.mode, q: wanted.title.trim() }),
        SAVE_TIMEOUT_MS,
      );
      return items.filter((i) => isSameContent(i, wanted));
    };

    if (record.matchIdsBefore) {
      const before = new Set(record.matchIdsBefore);
      const found = (await lookUp()).find((i) => !before.has(i.id));
      if (found) {
        removePendingSave(id);
        return { status: 'saved', item: found, record, foundExisting: true };
      }
    } else {
      const matchIdsBefore = (await lookUp()).map((i) => i.id);
      record = { ...record, matchIdsBefore };
      patchPendingSave(id, { matchIdsBefore });
    }

    outcomeUnknown = true;
    const item = await withTimeout(api.createItem(wanted), SAVE_TIMEOUT_MS);
    removePendingSave(id);
    return { status: 'saved', item, record, foundExisting: false };
  } catch (err) {
    const problem = classifySaveError(err);
    if (problem.kind === 'rejected') {
      // The daemon said no, so nothing was created. A composer save is parsed again next time.
      outcomeUnknown = false;
      patchPendingSave(id, {
        problem,
        matchIdsBefore: undefined,
        ...(record.source === 'composer' ? { request: undefined } : {}),
      });
    } else {
      patchPendingSave(id, { problem });
    }
    throw new SaveFailedError(problem, outcomeUnknown);
  }
}

/**
 * Sends one pending save. Resolves only when the daemon has the item. Rejects with
 * SaveFailedError and keeps the record otherwise.
 */
export function commitPendingSave(
  id: string,
  api: SaveApi,
  now: () => Date = () => new Date(),
): Promise<CommitResult> {
  const running = inFlight.get(id);
  if (running) return running;
  const promise = withSaveLock(id, () => {
    patchPendingSave(id, { problem: undefined });
    return commitLocked(id, api, now);
  }).finally(() => {
    inFlight.delete(id);
  });
  inFlight.set(id, promise);
  return promise;
}

/** Test hook: forget everything held in memory, as a page reload does. Storage is kept. */
export function resetDraftMemoryForTests(): void {
  memoryDraftCache.clear();
  sessionSecretCache.clear();
  draftListeners.clear();
  inFlight.clear();
  memoryPending = null;
  pendingSnapshot = { raw: '', list: EMPTY_PENDING };
}
