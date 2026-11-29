#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findConnection, type ConnectionFileContents } from '../device-auth.js';

export type StdioFraming = 'lsp' | 'ndjson';

export interface ParsedStdioFrame {
  framing: StdioFraming;
  payload: string;
}

export interface StdioDrainResult {
  messages: ParsedStdioFrame[];
  remainder: Buffer;
}

export interface StdioBridgeOptions {
  daemonUrl?: string;
  bearerToken?: string;
  /** Connection file contents; defaults to the first file found by findConnection(). */
  connection?: ConnectionFileContents | null;
  fetchFn?: typeof fetch;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

/**
 * Parses both `Content-Length` framed (LSP/MCP) messages and newline-delimited
 * JSON-RPC messages from a rolling byte buffer.
 */
export function extractFramedMessages(buffer: Buffer): StdioDrainResult {
  const messages: ParsedStdioFrame[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    // Skip leading CR/LF/whitespace between frames.
    while (
      offset < buffer.length &&
      (buffer[offset] === 0x0d ||
        buffer[offset] === 0x0a ||
        buffer[offset] === 0x20 ||
        buffer[offset] === 0x09)
    ) {
      offset += 1;
    }
    if (offset >= buffer.length) break;

    const slice = buffer.subarray(offset);
    const startsLikeHeader = /^content-length\s*:/i.test(
      slice.subarray(0, Math.min(slice.length, 32)).toString('utf8'),
    );

    if (startsLikeHeader) {
      const crlfcrlf = slice.indexOf('\r\n\r\n');
      const lflf = slice.indexOf('\n\n');
      let headerEnd = -1;
      let sepLen = 0;

      if (crlfcrlf !== -1 && (lflf === -1 || crlfcrlf < lflf)) {
        headerEnd = crlfcrlf;
        sepLen = 4;
      } else if (lflf !== -1) {
        headerEnd = lflf;
        sepLen = 2;
      }

      if (headerEnd === -1) {
        break;
      }

      const headerBlock = slice.subarray(0, headerEnd).toString('utf8');
      const match = /content-length\s*:\s*(\d+)/i.exec(headerBlock);
      if (!match) {
        // Malformed header: drop up to separator and continue scanning.
        offset += headerEnd + sepLen;
        continue;
      }

      const contentLength = Number.parseInt(match[1], 10);
      const bodyStart = headerEnd + sepLen;
      const bodyEnd = bodyStart + contentLength;
      if (!Number.isFinite(contentLength) || contentLength < 0) {
        offset += bodyStart;
        continue;
      }
      if (slice.length < bodyEnd) {
        break;
      }

      const payload = slice.subarray(bodyStart, bodyEnd).toString('utf8').trim();
      if (payload) {
        messages.push({ framing: 'lsp', payload });
      }
      offset += bodyEnd;
      continue;
    }

    const newlineIdx = slice.indexOf(0x0a);
    if (newlineIdx === -1) {
      break;
    }

    const line = slice.subarray(0, newlineIdx).toString('utf8').trim();
    if (line) {
      messages.push({ framing: 'ndjson', payload: line });
    }
    offset += newlineIdx + 1;
  }

  return {
    messages,
    remainder: offset >= buffer.length ? Buffer.alloc(0) : Buffer.from(buffer.subarray(offset)),
  };
}

export function formatFramedMessage(jsonText: string, framing: StdioFraming): string {
  if (framing === 'lsp') {
    const byteLen = Buffer.byteLength(jsonText, 'utf8');
    return `Content-Length: ${byteLen}\r\n\r\n${jsonText}`;
  }
  return `${jsonText}\n`;
}

export async function forwardJsonRpcOverHttp(
  payload: string,
  options: {
    daemonUrl: string;
    bearerToken?: string;
    fetchFn?: typeof fetch;
  },
): Promise<string | null> {
  const fetchImpl = options.fetchFn ?? fetch;
  const endpoint = `${options.daemonUrl.replace(/\/+$/, '')}/mcp`;

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: invalid JSON on stdin' },
    });
  }

  const reqId =
    typeof parsed === 'object' && parsed !== null && 'id' in parsed
      ? (parsed as { id?: unknown }).id
      : undefined;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (options.bearerToken?.trim()) {
    headers.Authorization = `Bearer ${options.bearerToken.trim()}`;
  }

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(parsed),
    });

    if (!response.ok) {
      if (reqId === undefined) {
        return null;
      }
      return JSON.stringify({
        jsonrpc: '2.0',
        id: reqId,
        error: {
          code: response.status === 401 ? -32001 : -32000,
          message: `DKG-Mini daemon rejected the request (HTTP ${response.status})`,
        },
      });
    }

    if (response.status === 204) {
      return null;
    }

    const text = (await response.text()).trim();
    if (!text || text === 'null') {
      return null;
    }
    return text;
  } catch (err) {
    if (reqId === undefined) {
      return null;
    }
    return JSON.stringify({
      jsonrpc: '2.0',
      id: reqId,
      error: {
        code: -32603,
        message: `DKG-Mini daemon unreachable at ${endpoint}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      },
    });
  }
}

/** Same daemon: identical origin, or both loopback names (127.0.0.1 / localhost / ::1) on one port. */
function isSameLocalDaemon(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.origin === ub.origin) return true;
    const loop = (h: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(h.toLowerCase());
    return ua.protocol === ub.protocol && ua.port === ub.port && loop(ua.hostname) && loop(ub.hostname);
  } catch {
    return false;
  }
}

export function startStdioBridge(options: StdioBridgeOptions = {}): { stop: () => void } {
  // Zero setup: find the local daemon and its per-install token in its connection file (#6).
  // The file's token is only ever sent to the URL from the same file.
  const connection = options.connection === undefined ? findConnection() : options.connection;
  const explicitUrl = options.daemonUrl ?? process.env.DKG_MINI_DAEMON_URL;
  const daemonUrl = explicitUrl ?? connection?.url ?? 'http://127.0.0.1:43110';
  const sameDaemon = connection !== null && isSameLocalDaemon(daemonUrl, connection.url);
  const bearerToken =
    options.bearerToken ??
    process.env.DKG_MINI_BEARER_TOKEN ??
    process.env.DEVICE_BEARER_TOKEN ??
    (sameDaemon ? connection.token : undefined);
  const fetchFn = options.fetchFn ?? fetch;
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  let buffer: Buffer = Buffer.alloc(0);
  let queue: Promise<void> = Promise.resolve();

  const processFrame = async (frame: ParsedStdioFrame): Promise<void> => {
    const responseText = await forwardJsonRpcOverHttp(frame.payload, {
      daemonUrl,
      bearerToken,
      fetchFn,
    });
    if (responseText !== null) {
      stdout.write(formatFramedMessage(responseText, frame.framing));
    }
  };

  const onData = (chunk: Buffer | string) => {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buffer = Buffer.concat([buffer, chunkBuf]);
    const drained = extractFramedMessages(buffer);
    buffer = drained.remainder;

    for (const frame of drained.messages) {
      queue = queue.then(() => processFrame(frame)).catch((err) => {
        stderr.write(
          `[dkg-mini-mcp] stdio bridge error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
    }
  };

  const onError = (err: unknown) => {
    stderr.write(
      `[dkg-mini-mcp] stdin error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  };

  stdin.on('data', onData);
  stdin.on('error', onError);

  return {
    stop: () => {
      stdin.off('data', onData);
      stdin.off('error', onError);
    },
  };
}

function isCliEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    const invoked = fs.realpathSync(path.resolve(process.argv[1]));
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return invoked === self;
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isCliEntrypoint()) {
  startStdioBridge();
}
