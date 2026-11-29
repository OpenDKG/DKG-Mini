// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DaemonWsEvent } from '@dkg-mini/shared';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** The server only reads close/ping/pong from clients, so client frames stay small (#24). */
export const WS_MAX_CLIENT_FRAME_BYTES = 64 * 1024;
/** A client whose unsent data exceeds this is too slow and is dropped instead of buffered forever. */
export const WS_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
export const WS_MAX_CLIENTS = 64;
/** Heartbeat (#130): ping every client this often; one that has not answered by the next tick is dead. */
export const WS_PING_INTERVAL_MS = 30_000;

export interface WsHubOptions {
  /** Ping interval; a client silent for a whole interval after a ping is dropped. */
  pingIntervalMs?: number;
}

interface WsClient {
  socket: Duplex;
  buffer: Buffer;
  closed: boolean;
  /** No frame (pong or anything else) since the last ping. */
  awaitingPong: boolean;
  /** Who authenticated this connection (for closing a revoked device's sockets). */
  tag?: string;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Half-close after a close handshake, but never wait on the peer: a peer that does not close
 * its side would otherwise keep the socket (and its descriptor) forever (#130).
 */
function endThenDestroy(socket: Duplex, graceMs = 1000): void {
  socket.end();
  const timer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, graceMs);
  timer.unref();
  socket.once('close', () => clearTimeout(timer));
}

/**
 * Minimal zero-dependency RFC 6455 WebSocket broadcaster built directly on node:http upgrades.
 */
export class WsHub {
  private readonly clients = new Set<WsClient>();
  private readonly pingIntervalMs: number;
  /** One timer for all clients, running only while there are clients (no idle wake-ups). */
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(options: WsHubOptions = {}) {
    this.pingIntervalMs = options.pingIntervalMs ?? WS_PING_INTERVAL_MS;
  }

  public get clientCount(): number {
    return this.clients.size;
  }

  public handleUpgrade(req: IncomingMessage, socket: Duplex, tag?: string): boolean {
    const keyHeader = req.headers['sec-websocket-key'];
    const key = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader;
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return false;
    }
    if (this.clients.size >= WS_MAX_CLIENTS) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return false;
    }

    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'),
    );

    const client: WsClient = { socket, buffer: Buffer.alloc(0), closed: false, awaitingPong: false, tag };
    this.clients.add(client);
    this.ensureHeartbeat();

    const onData = (chunk: Buffer) => {
      client.awaitingPong = false; // any frame proves the peer is alive
      this.onData(client, chunk);
    };
    const cleanup = () => {
      if (!client.closed) {
        client.closed = true;
        this.clients.delete(client);
      }
      // #130: a peer that half-closes (FIN without a close frame) or errors must not leave
      // its socket open; this also keeps server.close() from waiting.
      if (!socket.destroyed) socket.destroy();
      socket.off('data', onData);
      socket.off('end', cleanup);
      socket.off('error', cleanup);
      this.stopHeartbeatIfIdle();
    };

    socket.on('data', onData);
    socket.once('close', cleanup);
    socket.on('error', cleanup);
    socket.on('end', cleanup);
    return true;
  }

  private ensureHeartbeat(): void {
    if (this.heartbeat || this.pingIntervalMs <= 0) return;
    this.heartbeat = setInterval(() => this.tick(), this.pingIntervalMs);
    this.heartbeat.unref();
  }

  private stopHeartbeatIfIdle(): void {
    if (this.clients.size === 0 && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  /** #130: drop peers that vanished without FIN (no pong for a whole interval); ping the rest. */
  private tick(): void {
    const ping = encodeWsFrame(0x9, Buffer.alloc(0));
    for (const client of this.clients) {
      if (client.closed || client.socket.destroyed) {
        this.clients.delete(client);
        continue;
      }
      if (client.awaitingPong) {
        this.drop(client, 1001);
        continue;
      }
      // A client that stopped reading is dropped here too, even with nothing to broadcast.
      if (client.socket.writableLength > WS_MAX_BUFFERED_BYTES) {
        this.drop(client);
        continue;
      }
      client.awaitingPong = true;
      try {
        client.socket.write(ping);
      } catch {
        this.drop(client, 1011);
      }
    }
    this.stopHeartbeatIfIdle();
  }

  public broadcast(event: DaemonWsEvent): void {
    if (this.clients.size === 0) return;
    const payload = Buffer.from(JSON.stringify(event), 'utf8');
    const frame = encodeWsFrame(0x1, payload);
    for (const client of this.clients) {
      if (client.closed || client.socket.destroyed) {
        this.clients.delete(client);
        continue;
      }
      if (client.socket.writableLength > WS_MAX_BUFFERED_BYTES) {
        this.drop(client);
        continue;
      }
      try {
        client.socket.write(frame);
      } catch {
        client.closed = true;
        this.clients.delete(client);
      }
    }
  }

  /** Close every connection that was authenticated as `tag` (e.g. a revoked device). */
  public closeTagged(tag: string): number {
    let n = 0;
    for (const client of this.clients) {
      if (client.tag === tag) {
        this.drop(client, 1008);
        n++;
      }
    }
    return n;
  }

  private drop(client: WsClient, code = 1008): void {
    client.closed = true;
    this.clients.delete(client);
    try {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      client.socket.write(encodeWsFrame(0x8, payload));
    } catch {
      // ignore
    }
    client.socket.destroy();
    this.stopHeartbeatIfIdle();
  }

  public closeAll(): void {
    const closeFrame = encodeWsFrame(0x8, Buffer.alloc(0));
    for (const client of this.clients) {
      try {
        if (!client.socket.destroyed) {
          client.socket.write(closeFrame);
          endThenDestroy(client.socket);
        }
      } catch {
        // Ignore teardown errors
      }
      client.closed = true;
    }
    this.clients.clear();
    this.stopHeartbeatIfIdle();
  }

  private onData(client: WsClient, chunk: Buffer): void {
    if (client.closed) return;
    // Bounded: at most one maximal frame plus its header is ever buffered, so the
    // concatenation cost stays linear in the frame size.
    if (client.buffer.length + chunk.length > WS_MAX_CLIENT_FRAME_BYTES + 14) {
      this.drop(client, 1009);
      return;
    }
    client.buffer = client.buffer.length === 0 ? chunk : Buffer.concat([client.buffer, chunk]);
    while (client.buffer.length >= 2) {
      const byte0 = client.buffer[0];
      const byte1 = client.buffer[1];
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      // RFC 6455 section 5.1: a server MUST close the connection on an unmasked client frame.
      if (!masked) {
        this.drop(client, 1002);
        return;
      }

      if (payloadLen === 126) {
        if (client.buffer.length < 4) return;
        payloadLen = client.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        // 64-bit lengths are always above the client frame limit.
        this.drop(client, 1009);
        return;
      }
      if (payloadLen > WS_MAX_CLIENT_FRAME_BYTES) {
        this.drop(client, 1009);
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (client.buffer.length < offset + maskLen + payloadLen) return;

      const mask = masked ? client.buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const rawPayload = Buffer.from(client.buffer.subarray(offset, offset + payloadLen));
      client.buffer = client.buffer.subarray(offset + payloadLen);

      if (mask) {
        for (let i = 0; i < rawPayload.length; i++) {
          rawPayload[i] ^= mask[i % 4];
        }
      }

      if (opcode === 0x8) {
        // Close frame
        try {
          client.socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
          endThenDestroy(client.socket);
        } catch {
          // ignore
        }
        client.closed = true;
        this.clients.delete(client);
        this.stopHeartbeatIfIdle();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        try {
          client.socket.write(encodeWsFrame(0xA, rawPayload));
        } catch {
          // ignore
        }
      }
    }
  }
}
