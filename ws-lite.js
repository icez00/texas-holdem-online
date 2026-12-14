// Zero-dependency RFC 6455 WebSocket server helper for Node.js.
// Supports fragmentation, 16/64-bit payload lengths, masking, ping/pong, and clean close.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 64 * 1024; // 64 KB per message

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export class WsConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.isAlive = true;
    this.closed = false;
    this._buf = Buffer.alloc(0);
    this._fragments = [];
    this._fragOpcode = 0;

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);

    socket.on('data', chunk => this._onData(chunk));
    socket.on('end', () => this._cleanup());
    socket.on('close', () => this._cleanup());
    socket.on('error', err => {
      this.emit('error', err);
      this._cleanup();
    });
  }

  send(text) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
      return true;
    } catch {
      this._cleanup();
      return false;
    }
  }

  sendJson(obj) {
    return this.send(JSON.stringify(obj));
  }

  ping(payload = '') {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(0x9, Buffer.from(payload)));
      return true;
    } catch {
      this._cleanup();
      return false;
    }
  }

  pong(payload) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(0xa, payload || Buffer.alloc(0)));
      return true;
    } catch {
      this._cleanup();
      return false;
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    if (!this.socket.destroyed) {
      const reasonBuf = Buffer.from(String(reason || '').slice(0, 100), 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.socket.end(encodeFrame(0x8, payload));
      } catch {
        this.socket.destroy();
      }
    }
    this.emit('close', code, reason);
  }

  terminate() {
    if (!this.socket.destroyed) this.socket.destroy();
    this._cleanup();
  }

  _cleanup() {
    if (this.closed) return;
    this.closed = true;
    if (!this.socket.destroyed) this.socket.destroy();
    this._buf = Buffer.alloc(0);
    this._fragments = [];
    this.emit('close', 1006, '');
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    if (this._buf.length > MAX_PAYLOAD * 2) {
      this.close(1009, 'Message too big');
      return;
    }

    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this._buf.length < 4) return;
        len = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD)) {
          this.close(1009, 'Message too big');
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      if (len > MAX_PAYLOAD) {
        this.close(1009, 'Message too big');
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this._buf.length < offset + maskLen + len) return;

      let maskKey = null;
      if (masked) {
        maskKey = this._buf.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this._buf.subarray(offset, offset + len));
      this._buf = this._buf.subarray(offset + len);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      this.isAlive = true;

      // Control frames (ping, pong, close)
      if (opcode === 0x8) {
        this.close(1000, '');
        return;
      }
      if (opcode === 0x9) {
        this.pong(payload);
        continue;
      }
      if (opcode === 0xa) {
        this.emit('pong', payload);
        continue;
      }

      // Data frames (text / continuation)
      if (opcode === 0x1 || opcode === 0x2) {
        this._fragOpcode = opcode;
        this._fragments = [payload];
      } else if (opcode === 0x0 && this._fragOpcode) {
        this._fragments.push(payload);
      } else {
        continue;
      }

      if (fin) {
        const full = this._fragments.length === 1 ? this._fragments[0] : Buffer.concat(this._fragments);
        const op = this._fragOpcode;
        this._fragments = [];
        this._fragOpcode = 0;
        if (op === 0x1) {
          this.emit('message', full.toString('utf8'));
        }
      }
    }
  }
}

export function attachWebSocketServer(httpServer, { path = '/ws', onConnection }) {
  const clients = new Set();

  httpServer.on('upgrade', (req, socket) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    if (reqUrl.pathname !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgrade !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n');

    socket.write(headers);
    const ws = new WsConnection(socket, req);
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => {});
    onConnection(ws, reqUrl);
  });

  // Periodic WebSocket-level ping/pong to detect half-open / dropped mobile sockets
  const heartbeat = setInterval(() => {
    for (const ws of clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 10000);
  heartbeat.unref?.();

  return {
    clients,
    close() {
      clearInterval(heartbeat);
      for (const ws of clients) ws.close(1001, 'Server shutting down');
    },
  };
}
