// Lightweight, network-resilient online Texas Hold'em server.
// Zero external dependencies: pure Node.js HTTP + RFC 6455 WebSocket + authoritative PokerTable.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PokerTable } from './engine/table.js';
import { attachWebSocketServer } from './ws-lite.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous I/O/0/1
function randomRoomCode() {
  let out = '';
  const bytes = crypto.randomBytes(4);
  for (let i = 0; i < 4; i++) out += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return out;
}

export function createPokerServer(options = {}) {
  const rooms = new Map(); // roomCode -> { table, sockets: Map<playerId, ws> }
  const startedAt = Date.now();

  function getOrCreateRoom(rawCode, config) {
    const clean = String(rawCode || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 8);
    let code = clean;
    if (!code) {
      do {
        code = randomRoomCode();
      } while (rooms.has(code));
    }
    let entry = rooms.get(code);
    if (!entry) {
      entry = {
        table: new PokerTable(code, config),
        sockets: new Map(),
      };
      rooms.set(code, entry);
    }
    return entry;
  }

  function broadcastRoom(entry) {
    for (const [playerId, ws] of entry.sockets.entries()) {
      if (ws.closed) continue;
      ws.sendJson({
        type: 'state',
        state: entry.table.serializeFor(playerId),
      });
    }
  }

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          ok: true,
          rooms: rooms.size,
          connections: wss.clients.size,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        })
      );
      return;
    }

    if (url.pathname === '/api/rooms') {
      const list = [];
      for (const [code, entry] of rooms.entries()) {
        const humans = [...entry.table.players.values()].filter(p => !p.isBot).length;
        if (humans === 0) continue;
        list.push({
          roomCode: code,
          players: entry.table.players.size,
          street: entry.table.street,
          blinds: `${entry.table.config.smallBlind}/${entry.table.config.bigBlind}`,
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ rooms: list.slice(0, 20) }));
      return;
    }

    // Static assets under public/
    const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(PUBLIC_DIR, safePath);
    if (!fullPath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    fs.readFile(fullPath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      });
      res.end(data);
    });
  });

  const wss = attachWebSocketServer(httpServer, {
    path: '/ws',
    onConnection(ws) {
      let currentRoom = null;
      let currentPlayerId = null;

      function detachSocket(markDisconnect = true) {
        if (!currentRoom || !currentPlayerId) return;
        const entry = currentRoom;
        const pid = currentPlayerId;
        // Only detach if this socket is still the active socket for pid
        if (entry.sockets.get(pid) === ws) {
          entry.sockets.delete(pid);
          if (markDisconnect && entry.table.markDisconnected(pid)) {
            broadcastRoom(entry);
          }
        }
        currentRoom = null;
        currentPlayerId = null;
      }

      ws.on('message', raw => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        // Application-level heartbeat for RTT display & mobile network liveness
        if (msg.type === 'ping') {
          ws.sendJson({ type: 'pong', ts: msg.ts, serverTime: Date.now() });
          return;
        }

        if (msg.type === 'join') {
          detachSocket(true);

          const isCreate = Boolean(msg.create);
          const requestedCode = String(msg.roomCode || '')
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '')
            .slice(0, 8);

          if (!isCreate && requestedCode && !rooms.has(requestedCode)) {
            // Allow joining via shared link even if room just got recreated, or create on demand
            // only if create=true OR autoCreate=true; otherwise inform user clearly.
            if (!msg.autoCreate) {
              ws.sendJson({ type: 'error', message: `房间 ${requestedCode} 不存在，请检查房间号或新建房间` });
              return;
            }
          }

          const cfg = isCreate
            ? {
                smallBlind: Number(msg.smallBlind) || 10,
                bigBlind: (Number(msg.smallBlind) || 10) * 2,
                startingStack: Number(msg.startingStack) || 1000,
                turnTimeoutMs: msg.turnTimeoutMs === 0 ? 0 : (Number(msg.turnTimeoutMs) || 90000),
              }
            : {};

          const entry = getOrCreateRoom(isCreate ? requestedCode : requestedCode, cfg);
          const joined = entry.table.join({
            name: msg.name,
            token: msg.token,
          });
          if (joined.error) {
            ws.sendJson({ type: 'error', message: joined.error });
            return;
          }

          const player = joined.player;
          // If this player already had an older open socket (e.g. fast reconnect / second tab), replace it silently
          const prevWs = entry.sockets.get(player.id);
          if (prevWs && prevWs !== ws) {
            entry.sockets.delete(player.id);
            prevWs.sendJson({ type: 'kicked', message: '已在其他窗口重连入座' });
            prevWs.close(4001, 'Replaced by newer connection');
          }

          currentRoom = entry;
          currentPlayerId = player.id;
          entry.sockets.set(player.id, ws);

          ws.sendJson({
            type: 'joined',
            roomCode: entry.table.roomCode,
            playerId: player.id,
            token: player.token,
            reconnected: joined.reconnected,
            state: entry.table.serializeFor(player.id),
          });
          broadcastRoom(entry);
          return;
        }

        if (!currentRoom || !currentPlayerId) {
          ws.sendJson({ type: 'error', message: '尚未加入房间' });
          return;
        }

        const entry = currentRoom;
        const table = entry.table;
        let result = null;

        switch (msg.type) {
          case 'sync':
            ws.sendJson({ type: 'state', state: table.serializeFor(currentPlayerId) });
            return;
          case 'start':
            result = table.startHand(currentPlayerId);
            break;
          case 'action':
            result = table.handleAction(currentPlayerId, {
              type: msg.action,
              amount: msg.amount,
              actionId: msg.actionId,
            });
            break;
          case 'add_bot':
            result = table.addBot(currentPlayerId);
            break;
          case 'remove_bot':
            result = table.removeBot(currentPlayerId);
            break;
          case 'rebuy':
            result = table.rebuy(currentPlayerId, msg.amount);
            break;
          case 'config':
            result = table.updateConfig(currentPlayerId, msg.patch);
            break;
          case 'chat':
            if (table.addChat(currentPlayerId, msg.text)) result = { ok: true };
            break;
          case 'leave': {
            const pid = currentPlayerId;
            entry.sockets.delete(pid);
            table.leave(pid);
            currentRoom = null;
            currentPlayerId = null;
            ws.sendJson({ type: 'left' });
            broadcastRoom(entry);
            return;
          }
          default:
            ws.sendJson({ type: 'error', message: `未知指令: ${msg.type}` });
            return;
        }

        if (result?.error) {
          ws.sendJson({ type: 'error', message: result.error });
          // Send fresh state on error so client UI immediately reconciles
          ws.sendJson({ type: 'state', state: table.serializeFor(currentPlayerId) });
        } else if (result) {
          broadcastRoom(entry);
        }
      });

      ws.on('close', () => detachSocket(true));
    },
  });

  // Periodic game tick (timeouts, bot decisions, auto-next-hand) + stale room cleanup
  const ticker = setInterval(() => {
    const now = Date.now();
    for (const [code, entry] of rooms.entries()) {
      const changed = entry.table.tick(now);
      if (changed) broadcastRoom(entry);

      // Remove permanently disconnected humans who have been offline > 10 minutes in waiting state
      let pruned = false;
      for (const p of [...entry.table.players.values()]) {
        if (!p.isBot && !p.connected && p.disconnectedAt && now - p.disconnectedAt > 10 * 60 * 1000 && !entry.table.isBettingStreet()) {
          entry.table.leave(p.id);
          pruned = true;
        }
      }
      if (pruned) broadcastRoom(entry);

      // Clean up empty rooms idle > 30 minutes
      const anySocket = entry.sockets.size > 0;
      if (!anySocket && now - entry.table.lastActivityAt > 30 * 60 * 1000) {
        rooms.delete(code);
      }
    }
  }, 400);
  ticker.unref?.();

  return {
    httpServer,
    wss,
    rooms,
    close() {
      clearInterval(ticker);
      wss.close();
      return new Promise(resolve => httpServer.close(() => resolve()));
    },
  };
}

function getLanAddresses() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const PORT = Number(process.env.PORT || 3456);
  const HOST = process.env.HOST || '0.0.0.0';
  const srv = createPokerServer();
  srv.httpServer.listen(PORT, HOST, () => {
    console.log(`\n[Hold'em Online] 服务端已启动`);
    console.log(`  本机访问: http://localhost:${PORT}`);
    for (const ip of getLanAddresses()) {
      console.log(`  局域网访问: http://${ip}:${PORT}`);
    }
    console.log(`  健康检查: http://localhost:${PORT}/health\n`);
  });

  const shutdown = () => {
    srv.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
