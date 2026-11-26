import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DaemonWsEvent } from '@dkg-mini/shared';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface WsClient {
  socket: Duplex;
  buffer: Buffer;
  closed: boolean;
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
 * Minimal zero-dependency RFC 6455 WebSocket broadcaster built directly on node:http upgrades.
 */
export class WsHub {
  private readonly clients = new Set<WsClient>();

  public get clientCount(): number {
    return this.clients.size;
  }

  public handleUpgrade(req: IncomingMessage, socket: Duplex): boolean {
    const keyHeader = req.headers['sec-websocket-key'];
    const key = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader;
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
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

    const client: WsClient = { socket, buffer: Buffer.alloc(0), closed: false };
    this.clients.add(client);

    const cleanup = () => {
      if (!client.closed) {
        client.closed = true;
        this.clients.delete(client);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      this.onData(client, chunk);
    });
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('end', cleanup);
    return true;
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
      try {
        client.socket.write(frame);
      } catch {
        client.closed = true;
        this.clients.delete(client);
      }
    }
  }

  public closeAll(): void {
    const closeFrame = encodeWsFrame(0x8, Buffer.alloc(0));
    for (const client of this.clients) {
      try {
        if (!client.socket.destroyed) {
          client.socket.write(closeFrame);
          client.socket.end();
        }
      } catch {
        // Ignore teardown errors
      }
      client.closed = true;
    }
    this.clients.clear();
  }

  private onData(client: WsClient, chunk: Buffer): void {
    client.buffer = Buffer.concat([client.buffer, chunk]);
    while (client.buffer.length >= 2) {
      const byte0 = client.buffer[0];
      const byte1 = client.buffer[1];
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (client.buffer.length < 4) return;
        payloadLen = client.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.buffer.length < 10) return;
        const bigLen = client.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(10 * 1024 * 1024)) {
          client.socket.destroy();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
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
          client.socket.end();
        } catch {
          // ignore
        }
        client.closed = true;
        this.clients.delete(client);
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
