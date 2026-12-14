// End-to-end WebSocket multiplayer, hole-card privacy, and abrupt disconnect/reconnect test.
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import http from 'node:http';
import { createPokerServer } from '../server.js';

// Minimal RFC 6455 masked client for Node 18/20 without extra deps
function connectTestWs(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const key = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    const queue = [];
    const waiters = [];

    function pushMsg(msg) {
      if (waiters.length) {
        const w = waiters.shift();
        w.resolve(msg);
      } else {
        queue.push(msg);
      }
    }

    function sendFrame(opcode, data) {
      const payload = Buffer.from(data, 'utf8');
      const mask = crypto.randomBytes(4);
      let header;
      if (payload.length < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | payload.length;
      } else {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
      }
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      socket.write(Buffer.concat([header, mask, masked]));
    }

    const client = {
      sendJson(obj) {
        sendFrame(0x1, JSON.stringify(obj));
      },
      nextMsg(predicate = () => true, timeoutMs = 4000) {
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Timeout waiting for WS message')), timeoutMs);
          const check = () => {
            while (queue.length) {
              const m = queue.shift();
              if (predicate(m)) {
                clearTimeout(timer);
                res(m);
                return;
              }
            }
            waiters.push({
              resolve(m) {
                if (predicate(m)) {
                  clearTimeout(timer);
                  res(m);
                } else {
                  check();
                }
              },
            });
          };
          check();
        });
      },
      dropAbruptly() {
        socket.destroy();
      },
      close() {
        try { sendFrame(0x8, ''); } catch {}
        socket.end();
      },
    };

    socket.on('connect', () => {
      socket.write(
        [
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n')
      );
    });

    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString('utf8');
        buf = buf.subarray(idx + 4);
        if (!head.startsWith('HTTP/1.1 101')) {
          reject(new Error('WS upgrade failed: ' + head));
          return;
        }
        upgraded = true;
        resolve(client);
      }
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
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
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1) {
          pushMsg(JSON.parse(payload.toString('utf8')));
        } else if (opcode === 0x9) {
          sendFrame(0xa, payload);
        }
      }
    });

    socket.on('error', err => {
      if (!upgraded) reject(err);
    });
  });
}

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath }, res => {
      let body = '';
      res.on('data', d => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function main() {
  const srv = createPokerServer();
  await new Promise(res => srv.httpServer.listen(0, '127.0.0.1', res));
  const { port } = srv.httpServer.address();

  try {
    // 1. Static page & health check
    const health = await httpGet(port, '/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).ok, true);
    const index = await httpGet(port, '/');
    assert.equal(index.status, 200);
    assert.ok(index.body.includes('线上德州扑克'));
    console.log('PASS: HTTP static & /health endpoints');

    // 2. Two players connect, create & join room
    const wsA = await connectTestWs(port);
    wsA.sendJson({ type: 'ping', ts: 12345 });
    const pong = await wsA.nextMsg(m => m.type === 'pong');
    assert.equal(pong.ts, 12345);
    console.log('PASS: WebSocket heartbeat ping/pong');

    wsA.sendJson({ type: 'join', name: 'Alice', create: true, smallBlind: 10, startingStack: 1000 });
    const joinA = await wsA.nextMsg(m => m.type === 'joined');
    assert.ok(joinA.roomCode.length >= 4);
    assert.ok(joinA.token);
    const roomCode = joinA.roomCode;

    const wsB = await connectTestWs(port);
    wsB.sendJson({ type: 'join', name: 'Bob', roomCode });
    const joinB = await wsB.nextMsg(m => m.type === 'joined');
    assert.equal(joinB.roomCode, roomCode);
    console.log(`PASS: Room ${roomCode} created & second player joined`);

    // 2b. Host adds and removes a practice bot (verifying broadcast fires immediately)
    wsA.sendJson({ type: 'add_bot' });
    const stWithBot = (await wsA.nextMsg(m => m.type === 'state' && m.state.seats.some(s => s && s.isBot))).state;
    assert.equal(stWithBot.seats.filter(Boolean).length, 3);
    wsA.sendJson({ type: 'remove_bot' });
    const stNoBot = (await wsA.nextMsg(m => m.type === 'state' && !m.state.seats.some(s => s && s.isBot))).state;
    assert.equal(stNoBot.seats.filter(Boolean).length, 2);
    console.log('PASS: Host add_bot / remove_bot broadcasts immediately');

    // 3. Start hand & verify private hole cards
    wsA.sendJson({ type: 'start' });
    const stA = (await wsA.nextMsg(m => m.type === 'state' && m.state.street === 'preflop')).state;
    const stB = (await wsB.nextMsg(m => m.type === 'state' && m.state.street === 'preflop')).state;

    const aOwn = stA.seats.find(s => s && s.id === joinA.playerId);
    const aSeesB = stA.seats.find(s => s && s.id === joinB.playerId);
    const bOwn = stB.seats.find(s => s && s.id === joinB.playerId);
    const bSeesA = stB.seats.find(s => s && s.id === joinA.playerId);

    assert.ok(aOwn.hole[0] !== '??' && aOwn.hole[1] !== '??');
    assert.deepEqual(aSeesB.hole, ['??', '??']);
    assert.ok(bOwn.hole[0] !== '??' && bOwn.hole[1] !== '??');
    assert.deepEqual(bSeesA.hole, ['??', '??']);
    console.log('PASS: Private hole cards strictly isolated per player');

    // 4. Abrupt disconnect & seamless token reconnect
    wsA.dropAbruptly();
    const bSeesOffline = (await wsB.nextMsg(m => m.type === 'state' && m.state.seats.some(s => s && s.id === joinA.playerId && !s.connected))).state;
    assert.equal(bSeesOffline.seats.find(s => s && s.id === joinA.playerId).connected, false);

    const wsA2 = await connectTestWs(port);
    wsA2.sendJson({ type: 'join', name: 'Alice', roomCode, token: joinA.token });
    const rejoinA = await wsA2.nextMsg(m => m.type === 'joined');
    assert.equal(rejoinA.reconnected, true);
    assert.equal(rejoinA.playerId, joinA.playerId);
    const restoredHole = rejoinA.state.seats.find(s => s && s.id === joinA.playerId).hole;
    assert.deepEqual(restoredHole, aOwn.hole, 'Reconnected player must recover exact same hole cards');
    console.log('PASS: Abrupt disconnect detected & token reconnect restored exact seat + hole cards');

    // 5. Complete hand via all-in & verify showdown + chip conservation
    let latestState = rejoinA.state;
    const sockById = new Map([
      [joinA.playerId, wsA2],
      [joinB.playerId, wsB],
    ]);

    for (let step = 0; step < 4 && latestState.street !== 'showdown'; step++) {
      const turnSeat = latestState.turnSeat;
      const actor = latestState.seats[turnSeat];
      sockById.get(actor.id).sendJson({ type: 'action', action: 'allin', actionId: `e2e-${step}` });
      latestState = (await wsA2.nextMsg(m => m.type === 'state' && m.state.seq > latestState.seq)).state;
    }

    assert.equal(latestState.street, 'showdown');
    assert.equal(latestState.community.length, 5);
    const totalChips = latestState.seats.filter(Boolean).reduce((sum, s) => sum + s.chips, 0);
    assert.equal(totalChips, 2000);
    console.log('PASS: Full all-in hand completed to showdown with 2000 chips conserved');

    wsA2.close();
    wsB.close();
  } finally {
    await srv.close();
  }
}

main().catch(err => {
  console.error('E2E TEST FAILED:', err);
  process.exit(1);
});
