import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import net from 'node:net';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_WS_PAYLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB (authenticated)
export const PRE_AUTH_MAX_WS_PAYLOAD_BYTES = 64 * 1024; // 64 KiB (pre-auth)
export const MAX_WS_FRAGMENTS = 1024;
const MAX_SOCKET_BACKPRESSURE_BYTES = 16 * 1024 * 1024; // 16 MiB
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function computeWebSocketAccept(key: string): string {
  return crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

function encodeFrame(opcode: number, payload: Buffer, mask: boolean): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 65536) headerLen += 8;
  else if (len >= 126) headerLen += 2;
  if (mask) headerLen += 4;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  const maskBit = mask ? 0x80 : 0x00;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len < 65536) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (mask) {
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = payload[i]! ^ maskKey[i & 3]!;
    }
  } else {
    payload.copy(frame, offset);
  }
  return frame;
}

/** Truncates a UTF-8 close reason to at most `maxBytes` bytes without splitting a codepoint. */
function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  const full = Buffer.from(text, 'utf8');
  if (full.length <= maxBytes) return full;
  let end = maxBytes;
  // Walk back past any UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (full[end]! & 0xc0) === 0x80) end -= 1;
  return full.subarray(0, end);
}

/** Valid wire close codes per RFC 6455 §7.4 (never transmit 1005/1006/1015 on the wire). */
function sanitizeWireCloseCode(code: number): number {
  if (!Number.isInteger(code) || code < 1000 || code >= 5000) return 1000;
  if (code === 1004 || code === 1005 || code === 1006 || code === 1015) return 1000;
  return code;
}

export interface WsConnectionOptions {
  maxPayloadBytes?: number;
}

/**
 * Minimal zero-dependency RFC 6455 WebSocket connection over a Node TCP socket.
 * Hardened against OOM/fragmentation DoS, unhandled error events, invalid UTF-8,
 * oversized pre-auth frames, and unbounded write backpressure.
 */
export class WsConnection extends EventEmitter {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private fragments: Buffer[] = [];
  private fragmentedOpcode: number | null = null;
  private fragmentedBytes = 0;
  private closed = false;
  private maxPayloadBytes: number;

  constructor(
    private readonly socket: net.Socket,
    private readonly role: 'server' | 'client',
    initialHead?: Buffer,
    options: WsConnectionOptions = {},
  ) {
    super();
    this.maxPayloadBytes = options.maxPayloadBytes ?? MAX_WS_PAYLOAD_BYTES;
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (error: Error) => {
      if (!this.closed) {
        if (this.listenerCount('error') > 0) this.emit('error', error);
        this.destroy(1006, 'socket error');
      }
    });
    // HTTP server sockets are half-open: a killed peer only sends FIN, and without this the connection would look alive.
    socket.on('end', () => this.destroy(1006, 'connection ended'));
    socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.resetBuffers();
        this.emit('close', 1006, 'connection closed');
      }
    });
    if (initialHead && initialHead.length > 0) {
      queueMicrotask(() => this.onData(initialHead));
    }
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  setMaxPayloadBytes(bytes: number): void {
    this.maxPayloadBytes = Math.min(Math.max(bytes, 1024), MAX_WS_PAYLOAD_BYTES);
  }

  private writeFrame(opcode: number, payload: Buffer): boolean {
    if (!this.isOpen) return false;
    if (this.socket.writableLength > MAX_SOCKET_BACKPRESSURE_BYTES) {
      this.destroy(1008, 'backpressure limit exceeded');
      return false;
    }
    try {
      this.socket.write(encodeFrame(opcode, payload, this.role === 'client'));
      return true;
    } catch {
      this.destroy(1006, 'write failed');
      return false;
    }
  }

  sendText(text: string): void {
    const payload = Buffer.from(text, 'utf8');
    this.writeFrame(0x1, payload);
  }

  sendJson(value: unknown): void {
    this.sendText(JSON.stringify(value));
  }

  ping(payload = Buffer.alloc(0)): void {
    this.writeFrame(0x9, payload.subarray(0, 125));
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.resetBuffers();
    const wireCode = sanitizeWireCloseCode(code);
    const reasonBuf = truncateUtf8Bytes(reason, 123);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(wireCode, 0);
    reasonBuf.copy(payload, 2);
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        this.socket.write(encodeFrame(0x8, payload, this.role === 'client'));
      }
    } catch {
      // Ignore write failures during shutdown.
    }
    this.socket.end();
    this.emit('close', code, reason);
  }

  private destroy(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.resetBuffers();
    this.socket.destroy();
    this.emit('close', code, reason);
  }

  private resetBuffers(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
    this.fragments = [];
    this.fragmentedOpcode = null;
    this.fragmentedBytes = 0;
  }

  private peekBytes(count: number): Buffer {
    if (this.chunks.length === 1) return this.chunks[0]!.subarray(0, count);
    const merged = Buffer.concat(this.chunks, this.bufferedBytes);
    this.chunks = [merged];
    return merged.subarray(0, count);
  }

  private consumeBytes(count: number): Buffer {
    if (this.chunks.length > 1) {
      this.chunks = [Buffer.concat(this.chunks, this.bufferedBytes)];
    }
    const head = this.chunks[0]!;
    const slice = head.subarray(0, count);
    const remaining = head.length - count;
    if (remaining === 0) {
      this.chunks = [];
      this.bufferedBytes = 0;
    } else {
      // Copy residual bytes if the backing slab is much larger than remaining data so GC can free it.
      const tail = head.subarray(count);
      this.chunks = head.buffer.byteLength > 65536 && remaining < 4096 ? [Buffer.from(tail)] : [tail];
      this.bufferedBytes = remaining;
    }
    return slice;
  }

  private onData(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;

    // Hard cap on buffered bytes so a peer cannot trickle > maxPayloadBytes + header overhead.
    const hardLimit = this.maxPayloadBytes + 64;
    if (this.bufferedBytes > hardLimit) {
      // Peek first 2..10 bytes to check if single frame already exceeds limit.
      const header = this.peekBytes(Math.min(this.bufferedBytes, 10));
      const lenField = header[1]! & 0x7f;
      if (lenField === 127 && header.length >= 10 && header.readBigUInt64BE(2) > BigInt(this.maxPayloadBytes)) {
        this.close(1009, 'message too large');
        return;
      }
      if (lenField === 126 && header.length >= 4 && header.readUInt16BE(2) > this.maxPayloadBytes) {
        this.close(1009, 'message too large');
        return;
      }
    }

    while (this.bufferedBytes >= 2) {
      const header = this.peekBytes(Math.min(this.bufferedBytes, 14));
      const b0 = header[0]!;
      const b1 = header[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;

      if (rsv !== 0) {
        this.close(1002, 'unexpected RSV bits');
        return;
      }
      if (this.role === 'server' && !masked) {
        this.close(1002, 'client frames must be masked');
        return;
      }
      if (this.role === 'client' && masked) {
        this.close(1002, 'server frames must not be masked');
        return;
      }
      // Reject unsupported binary frames immediately before buffering any payload.
      if (opcode === 0x2) {
        this.close(1003, 'binary frames are not supported');
        return;
      }

      let offset = 2;
      if (length === 126) {
        if (this.bufferedBytes < 4) return;
        length = header.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.bufferedBytes < 10) return;
        const big = header.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'message too large');
          return;
        }
        length = Number(big);
        offset = 10;
      }

      if (length > this.maxPayloadBytes) {
        this.close(1009, 'message too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + length;
      if (this.bufferedBytes < totalLen) return;

      const rawFrame = this.consumeBytes(totalLen);
      const payload = Buffer.allocUnsafe(length);
      if (masked) {
        const maskOffset = offset;
        const dataOffset = offset + 4;
        for (let i = 0; i < length; i++) {
          payload[i] = rawFrame[dataOffset + i]! ^ rawFrame[maskOffset + (i & 3)]!;
        }
      } else {
        rawFrame.copy(payload, 0, offset, offset + length);
      }

      this.handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    // Control frames (0x8..0xA)
    if ((opcode & 0x8) !== 0) {
      if (!fin || payload.length > 125) {
        this.close(1002, 'invalid control frame');
        return;
      }
      if (opcode === 0x8) {
        if (payload.length === 1) {
          this.close(1002, 'invalid close payload');
          return;
        }
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        let reason = '';
        if (payload.length > 2) {
          try {
            reason = utf8Decoder.decode(payload.subarray(2));
          } catch {
            this.close(1007, 'invalid UTF-8 in close reason');
            return;
          }
        }
        this.close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong (with backpressure guard)
        this.writeFrame(0xA, payload);
        return;
      }
      if (opcode === 0xA) {
        this.emit('pong', payload);
        return;
      }
      this.close(1002, 'unknown control opcode');
      return;
    }

    if (opcode === 0x0) {
      if (this.fragmentedOpcode === null) {
        this.close(1002, 'unexpected continuation');
        return;
      }
      if (this.fragments.length >= MAX_WS_FRAGMENTS) {
        this.close(1009, 'too many fragments');
        return;
      }
      this.fragmentedBytes += payload.length;
      if (this.fragmentedBytes > this.maxPayloadBytes) {
        this.close(1009, 'message too large');
        return;
      }
      this.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragments, this.fragmentedBytes);
        const origOpcode = this.fragmentedOpcode;
        this.fragments = [];
        this.fragmentedOpcode = null;
        this.fragmentedBytes = 0;
        this.deliverData(origOpcode, full);
      }
      return;
    }

    if (opcode === 0x1) {
      if (this.fragmentedOpcode !== null) {
        this.close(1002, 'interleaved data frame');
        return;
      }
      if (fin) {
        this.deliverData(opcode, payload);
      } else {
        this.fragmentedOpcode = opcode;
        this.fragmentedBytes = payload.length;
        this.fragments = [payload];
      }
      return;
    }

    this.close(1002, 'unsupported opcode');
  }

  private deliverData(_opcode: number, payload: Buffer): void {
    let text: string;
    try {
      text = utf8Decoder.decode(payload);
    } catch {
      this.close(1007, 'invalid UTF-8 payload');
      return;
    }
    this.emit('message', text);
  }
}

/** Completes an incoming HTTP Upgrade handshake and returns a server-side WsConnection. */
export function acceptWebSocket(
  req: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
  options: WsConnectionOptions = {},
): WsConnection | undefined {
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key.trim()) || version !== '13' || upgrade !== 'websocket') {
    rejectHttpUpgrade(socket, 400, 'Bad Request');
    return undefined;
  }
  const accept = computeWebSocketAccept(key.trim());
  try {
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );
  } catch {
    socket.destroy();
    return undefined;
  }
  return new WsConnection(socket, 'server', head, options);
}

export function rejectHttpUpgrade(socket: net.Socket, status: number, message: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
    );
  } catch {
    // Ignore socket errors.
  }
  socket.destroy();
}

/** Opens a client-side RFC 6455 WebSocket connection over loopback TCP with optional custom headers. */
export function connectWebSocket(
  urlString: string,
  headers: Record<string, string> = {},
  timeoutMs = 5000,
): Promise<WsConnection> {
  return new Promise((resolve, reject) => {
    for (const [k, v] of Object.entries(headers)) {
      if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) {
        reject(new Error('Invalid header containing CR/LF'));
        return;
      }
    }
    const parsed = new URL(urlString);
    const host = parsed.hostname;
    const port = Number(parsed.port || (parsed.protocol === 'wss:' ? 443 : 80));
    const path = `${parsed.pathname}${parsed.search}`;
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAccept(key);

    const socket = net.createConnection({ host, port });
    let settled = false;
    let raw: Buffer = Buffer.alloc(0);

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };

    const timer = setTimeout(() => fail(new Error('WebSocket handshake timed out')), timeoutMs);

    socket.once('error', fail);
    socket.once('close', () => fail(new Error('WebSocket closed before handshake completed')));

    socket.once('connect', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      socket.write(lines.join('\r\n'));
    });

    const onData = (chunk: Buffer) => {
      raw = raw.length === 0 ? chunk : Buffer.concat([raw, chunk]);
      const headerEnd = raw.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (raw.length > 16384) fail(new Error('Handshake header too large'));
        return;
      }
      const headerText = raw.subarray(0, headerEnd).toString('utf8');
      const rest = raw.subarray(headerEnd + 4);
      const [statusLine, ...headerLines] = headerText.split('\r\n');
      if (!statusLine?.startsWith('HTTP/1.1 101')) {
        fail(new Error(`WebSocket upgrade failed: ${statusLine ?? 'invalid response'}`));
        return;
      }
      const responseHeaders = new Map<string, string>();
      for (const line of headerLines) {
        const colon = line.indexOf(':');
        if (colon > 0) responseHeaders.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      if (responseHeaders.get('sec-websocket-accept') !== expectedAccept) {
        fail(new Error('Invalid Sec-WebSocket-Accept header'));
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', fail);
      resolve(new WsConnection(socket, 'client', rest));
    };

    socket.on('data', onData);
  });
}
