// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Size limits for what a handoff run stores and broadcasts (review S3).
 *
 * An agent can return megabytes of text. Without limits one run wrote it to
 * `handoff_runs.output` and again to `agent_logs`, and broadcast it on every
 * WebSocket. The limits below keep the head and the tail of long text with a
 * marker that says how much was left out, and the full output is stored once:
 * in the run result. Log lines carry only a short preview.
 */

/** Largest run result (`handoff_runs.output`), final or per step. */
export const MAX_RUN_OUTPUT_BYTES = 64 * 1024;
/** Largest error text kept for a run (`lastError`, error log lines). */
export const MAX_RUN_ERROR_BYTES = 4 * 1024;
/** Largest single log line. */
export const MAX_LOG_LINE_BYTES = 4 * 1024;
/** Preview of a step's output in the log (the full text is in the run result). */
export const MAX_LOG_OUTPUT_PREVIEW_BYTES = 1024;
/** Log bytes stored per run; later lines are dropped after one notice. */
export const MAX_RUN_LOG_BYTES = 256 * 1024;

function decodeTrimmed(buf: Buffer): string {
  // A cut through a multi-byte character decodes to U+FFFD at the edge; drop it.
  return buf.toString('utf8').replace(/^�+|�+$/g, '');
}

/**
 * Returns `text` if it fits in `maxBytes` (UTF-8), else its head and tail with
 * `…[output truncated, N bytes omitted]…` between them. The result never
 * exceeds `maxBytes`.
 */
export function truncateMiddle(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const markerFor = (omitted: number) => `\n…[output truncated, ${omitted} bytes omitted]…\n`;
  const reserve = Buffer.byteLength(markerFor(buf.length));
  const keep = Math.max(0, maxBytes - reserve);
  const headBytes = Math.ceil(keep * 0.75);
  const tailBytes = keep - headBytes;
  const head = decodeTrimmed(buf.subarray(0, headBytes));
  const tail = tailBytes > 0 ? decodeTrimmed(buf.subarray(buf.length - tailBytes)) : '';
  const omitted = buf.length - Buffer.byteLength(head) - Buffer.byteLength(tail);
  return `${head}${markerFor(omitted)}${tail}`;
}

/** Head-only preview for a log line, with the number of bytes left out. */
export function previewForLog(text: string, maxBytes = MAX_LOG_OUTPUT_PREVIEW_BYTES): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const head = decodeTrimmed(buf.subarray(0, maxBytes));
  return `${head} …[${buf.length - Buffer.byteLength(head)} more bytes in the run result]`;
}
