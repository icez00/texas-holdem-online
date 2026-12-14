// Zero-dependency MQTT v3.1.1 over WebSocket client for browser & Node.js.
// Handles CONNECT/CONNACK, SUBSCRIBE/SUBACK, PUBLISH (QoS 0), PINGREQ/PINGRESP, and fragmented/coalesced frames.

export const BROKERS = [
  { name: 'EMQX', url: 'wss://broker.emqx.io:8084/mqtt' },
  { name: 'HiveMQ', url: 'wss://broker.hivemq.com:8884/mqtt' },
];

const te = new TextEncoder();
const td = new TextDecoder();

function encodeVarInt(len) {
  const out = [];
  let x = len;
  do {
    let b = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) b |= 0x80;
    out.push(b);
  } while (x > 0);
  return out;
}

function encodeString(str) {
  const bytes = te.encode(str);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function buildPacket(typeAndFlags, body) {
  const rem = encodeVarInt(body.length);
  const header = new Uint8Array(1 + rem.length);
  header[0] = typeAndFlags;
  for (let i = 0; i < rem.length; i++) header[1 + i] = rem[i];
  return concatBytes(header, body);
}

function buildConnect(clientId, keepAliveSec = 25) {
  const proto = encodeString('MQTT');
  const vh = concatBytes(
    proto,
    new Uint8Array([
      4, // MQTT 3.1.1
      0x02, // CleanSession = 1
      (keepAliveSec >> 8) & 0xff,
      keepAliveSec & 0xff,
    ])
  );
  const payload = encodeString(clientId);
  return buildPacket(0x10, concatBytes(vh, payload));
}

function buildSubscribe(packetId, topics) {
  const parts = [new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff])];
  for (const t of topics) {
    parts.push(encodeString(t), new Uint8Array([0])); // QoS 0
  }
  return buildPacket(0x82, concatBytes(...parts));
}

function buildPublish(topic, payloadText) {
  const tBytes = encodeString(topic);
  const pBytes = te.encode(payloadText);
  return buildPacket(0x30, concatBytes(tBytes, pBytes));
}

function buildPingReq() {
  return new Uint8Array([0xc0, 0x00]);
}

function buildDisconnect() {
  return new Uint8Array([0xe0, 0x00]);
}

export class MqttWsClient {
  constructor(brokerUrl, { WebSocketImpl = globalThis.WebSocket, keepAliveSec = 25, onOpen, onMessage, onClose, onError } = {}) {
    this.brokerUrl = brokerUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.keepAliveSec = keepAliveSec;
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.onError = onError;

    this.clientId = 'th_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    this.ws = null;
    this.connected = false;
    this.closed = false;
    this._pktId = 1;
    this._buf = new Uint8Array(0);
    this._pingTimer = null;
    this._pongAt = 0;
  }

  connect() {
    this.closed = false;
    const ws = new this.WebSocketImpl(this.brokerUrl, ['mqtt']);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      ws.send(buildConnect(this.clientId, this.keepAliveSec));
    });

    ws.addEventListener('message', ev => {
      if (this.ws !== ws) return;
      const chunk = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(ev.data);
      this._onBytes(chunk);
    });

    ws.addEventListener('error', err => {
      if (this.ws !== ws) return;
      this.onError?.(err);
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this._stopPing();
      const wasClosed = this.closed;
      this.connected = false;
      this.closed = true;
      this.onClose?.(wasClosed);
    });
  }

  subscribe(topics) {
    if (!this.connected || !this.ws || this.ws.readyState !== 1) return false;
    const list = Array.isArray(topics) ? topics : [topics];
    const id = this._pktId = (this._pktId % 65530) + 1;
    this.ws.send(buildSubscribe(id, list));
    return true;
  }

  publishJson(topic, obj) {
    if (!this.connected || !this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(buildPublish(topic, JSON.stringify(obj)));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    this.closed = true;
    this.connected = false;
    this._stopPing();
    if (this.ws) {
      try {
        if (this.ws.readyState === 1) this.ws.send(buildDisconnect());
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  _startPing() {
    this._stopPing();
    this._pongAt = Date.now();
    this._pingTimer = setInterval(() => {
      if (!this.connected || !this.ws || this.ws.readyState !== 1) return;
      if (Date.now() - this._pongAt > this.keepAliveSec * 2200) {
        try { this.ws.close(); } catch {}
        return;
      }
      try { this.ws.send(buildPingReq()); } catch {}
    }, Math.max(8000, Math.floor(this.keepAliveSec * 600)));
  }

  _stopPing() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  _onBytes(chunk) {
    this._buf = this._buf.length ? concatBytes(this._buf, chunk) : chunk;

    while (this._buf.length >= 2) {
      const header = this._buf[0];
      const pktType = header >> 4;

      // Decode remaining length (1..4 bytes)
      let mult = 1;
      let remLen = 0;
      let pos = 1;
      let completeVarInt = false;
      while (pos < this._buf.length && pos <= 4) {
        const b = this._buf[pos++];
        remLen += (b & 0x7f) * mult;
        if ((b & 0x80) === 0) {
          completeVarInt = true;
          break;
        }
        mult *= 128;
      }
      if (!completeVarInt) return;
      if (this._buf.length < pos + remLen) return;

      const body = this._buf.subarray(pos, pos + remLen);
      this._buf = this._buf.subarray(pos + remLen);
      this._pongAt = Date.now();

      if (pktType === 2) {
        // CONNACK
        const returnCode = body[1];
        if (returnCode === 0) {
          this.connected = true;
          this._startPing();
          this.onOpen?.();
        } else {
          this.onError?.(new Error(`MQTT CONNACK rejected: ${returnCode}`));
          this.close();
        }
      } else if (pktType === 3) {
        // PUBLISH
        const qos = (header >> 1) & 0x03;
        if (body.length < 2) continue;
        const topicLen = (body[0] << 8) | body[1];
        let off = 2 + topicLen;
        if (off > body.length) continue;
        const topic = td.decode(body.subarray(2, off));
        if (qos > 0) off += 2; // skip packetId if broker sends QoS>0
        const text = td.decode(body.subarray(off));
        let json = null;
        try { json = JSON.parse(text); } catch {}
        if (json !== null) this.onMessage?.(topic, json);
      } else if (pktType === 13) {
        // PINGRESP
        this._pongAt = Date.now();
      }
    }
  }
}
