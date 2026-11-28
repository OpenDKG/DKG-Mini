// SPDX-License-Identifier: GPL-3.0-or-later

/** How the bridge should react to a failed node request. */
export type DkgFailureKind =
  /** Network error, timeout, 5xx, 408, 429: retry with backoff. */
  | 'transient'
  /** The node refused our credentials (401/403): retry later, surface as degraded. */
  | 'unauthorized'
  /** The team context graph is missing on the node: re-run the ensure step, then retry. */
  | 'context_graph'
  /** The node rejected this request itself (other 4xx): retrying the same payload cannot help. */
  | 'permanent'
  /** Our own policy refused to send (e.g. plaintext HTTP to a non-local host). */
  | 'refused';

export class DkgRequestError extends Error {
  public readonly kind: DkgFailureKind;
  public readonly status?: number;
  public readonly code?: string;

  constructor(message: string, kind: DkgFailureKind, status?: number, code?: string) {
    super(message);
    this.name = 'DkgRequestError';
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

/** Classifies an HTTP error response from the node. */
export function classifyHttpFailure(status: number, body: { code?: unknown; retryable?: unknown }): DkgFailureKind {
  const code = typeof body.code === 'string' ? body.code : undefined;
  if (code === 'CONTEXT_GRAPH_NOT_FOUND') return 'context_graph';
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 408 || status === 429) return 'transient';
  if (status >= 500) return body.retryable === false ? 'permanent' : 'transient';
  return 'permanent';
}

export function asDkgError(err: unknown): DkgRequestError {
  if (err instanceof DkgRequestError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const aborted = err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(message));
  return new DkgRequestError(
    aborted ? 'DKG node did not answer in time (timeout)' : `DKG node unreachable: ${message}`,
    'transient',
  );
}

/** Bounded exponential backoff for queued writes: 15 s, 30 s, … capped at 10 minutes. */
export function syncRetryDelayMs(attempts: number): number {
  const base = 15_000 * 2 ** Math.max(0, attempts - 1);
  return Math.min(base, 10 * 60_000);
}
