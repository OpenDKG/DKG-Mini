// SPDX-License-Identifier: GPL-3.0-or-later
// Raw WebSocket client (like the Stage 1 ws-sniff.mjs) for tests that forge Origin/Host.

import net from 'node:net';

export interface RawWsSession {
  statusLine: string;
  events: Array<{ type: string; [k: string]: unknown }>;
  close: () => void;
}

export function rawWsConnect(options: {
  port: number;
  path?: string;
  headers?: Record<string, string>;
}): Promise<RawWsSession> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${options.port}`,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version': '13',
      ...options.headers,
    };
    const lines = [`GET ${options.path ?? '/ws'} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
    const s = net.connect(options.port, '127.0.0.1', () => s.write(`${lines.join('\r\n')}\r\n\r\n`));
    let buf = Buffer.alloc(0);
    let statusLine = '';
    const events: RawWsSession['events'] = [];
    const session: RawWsSession = { statusLine: '', events, close: () => s.destroy() };
    s.on('data', (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (!statusLine) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        statusLine = buf.subarray(0, buf.indexOf('\r\n')).toString();
        session.statusLine = statusLine;
        buf = buf.subarray(i + 4);
        resolve(session);
      }
      while (buf.length >= 2) {
        let len = buf[1]! & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const msg = buf.subarray(off, off + len).toString();
        buf = buf.subarray(off + len);
        try {
          events.push(JSON.parse(msg));
        } catch {
          // non-JSON frame
        }
      }
    });
    s.on('error', (e) => (statusLine ? undefined : reject(e)));
    s.on('close', () => {
      if (!statusLine) resolve({ statusLine: '(closed)', events, close: () => {} });
    });
  });
}
