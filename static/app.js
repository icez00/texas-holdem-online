// Pure-static, network-resilient online Texas Hold'em client.
// Host browser runs authoritative PokerTable; Guests sync privately over MQTT-over-WSS.

import { PokerTable } from './table.js';
import { BROKERS, MqttWsClient } from './mqtt-ws.js';

const SUIT_SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
const RANK_TEXT = { T: '10' };
const STREET_CN = {
  waiting: '等待开局',
  preflop: '翻牌前',
  flop: '翻牌',
  turn: '转牌',
  river: '河牌',
  showdown: '摊牌结算',
};
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomRoomCode() {
  const b = new Uint8Array(5);
  globalThis.crypto.getRandomValues(b);
  let out = '';
  for (let i = 0; i < 5; i++) out += CODE_CHARS[b[i] % CODE_CHARS.length];
  return out;
}

const $ = id => document.getElementById(id);
const el = {
  toast: $('toast'),
  lobby: $('lobby'),
  nickInput: $('nick-input'),
  tabJoin: $('tab-join'),
  tabCreate: $('tab-create'),
  joinBox: $('join-box'),
  createBox: $('create-box'),
  roomInput: $('room-input'),
  blindsSelect: $('blinds-select'),
  stackSelect: $('stack-select'),
  timeoutSelect: $('timeout-select'),
  brokerSelect: $('broker-select'),
  btnJoin: $('btn-join'),
  btnCreate: $('btn-create'),
  lobbyError: $('lobby-error'),
  tableView: $('table-view'),
  roomCode: $('room-code'),
  btnCopy: $('btn-copy'),
  blindsPill: $('blinds-pill'),
  netPill: $('net-pill'),
  netText: $('net-text'),
  btnSound: $('btn-sound'),
  btnLogToggle: $('btn-log-toggle'),
  btnLeave: $('btn-leave'),
  reconnectBar: $('reconnect-bar'),
  seatsGrid: $('seats-grid'),
  streetLabel: $('street-label'),
  handLabel: $('hand-label'),
  community: $('community'),
  potTotal: $('pot-total'),
  sidePots: $('side-pots'),
  showdownBanner: $('showdown-banner'),
  sideDrawer: $('side-drawer'),
  logList: $('log-list'),
  chatList: $('chat-list'),
  chatForm: $('chat-form'),
  chatInput: $('chat-input'),
  selfCards: $('self-cards'),
  selfName: $('self-name'),
  selfHandHint: $('self-hand-hint'),
  selfChips: $('self-chips'),
  actionBar: $('action-bar'),
};

const sfx = {
  ctx: null,
  enabled: (() => { try { return localStorage.getItem('holdem_sound') !== '0'; } catch { return true; } })(),
  beep(freq, dur = 0.07, type = 'triangle', gain = 0.05) {
    if (!this.enabled) return;
    try {
      this.ctx ??= new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state === 'suspended') this.ctx.resume();
      const t = this.ctx.currentTime;
      const o = this.ctx.createOscillator();
      const v = this.ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t);
      v.gain.setValueAtTime(gain, t);
      v.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(v).connect(this.ctx.destination);
      o.start(t);
      o.stop(t + dur + 0.01);
    } catch {}
  },
  turn() { this.beep(660, 0.09, 'sine', 0.06); },
  deal() { this.beep(420, 0.05, 'triangle', 0.04); },
  win() { this.beep(523, 0.09); setTimeout(() => this.beep(659, 0.12), 90); },
};

function updateSoundBtn() {
  el.btnSound.textContent = sfx.enabled ? '🔊' : '🔇';
}
updateSoundBtn();

let toastTimer = null;
function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 2800);
}

function tokenKey(room) { return `holdem_static_token_${room}`; }
function saveRoomToken(room, token) {
  if (room && token) { try { localStorage.setItem(tokenKey(room), token); } catch {} }
}
function loadRoomToken(room) {
  try { return localStorage.getItem(tokenKey(room)) || ''; } catch { return ''; }
}
function setNetStatus(level, label) {
  el.netPill.className = `net-pill ${level}`;
  el.netText.textContent = label;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// ---------- Connection & Role State ----------
let mqtt = null;
let role = null; // 'host' | 'guest'
let session = null; // { roomCode, name, brokerIdx, token, smallBlind, startingStack }
let hostTable = null;
let hostPlayerId = null;
let guestChannels = new Map(); // playerId -> guestClientId
let guestLastSeen = new Map(); // playerId -> timestamp
let hostTickTimer = null;

let guestPlayerId = null;
let guestPingTimer = null;
let guestJoinRetryTimer = null;
let guestJoinAttempts = 0;
let lastHostPong = 0;

let gameState = null;
let lastSeq = -1;
let lastWasMyTurn = false;
let lastHandNum = 0;
let reconnectTimer = null;
let reconnectAttempt = 0;
let intentionalClose = false;
let actionCounter = 0;
let pendingRaiseValue = null;
let lastActionBarKey = '';

const topicC2H = code => `th26v1/${code}/c2h`;
const topicH2C = (code, cid) => `th26v1/${code}/h2c/${cid}`;

function clearRuntimeTimers() {
  clearTimeout(reconnectTimer);
  clearInterval(guestPingTimer);
  clearInterval(guestJoinRetryTimer);
  reconnectTimer = null;
  guestPingTimer = null;
  guestJoinRetryTimer = null;
}

function stopHostLoop() {
  if (hostTickTimer) {
    clearInterval(hostTickTimer);
    hostTickTimer = null;
  }
}

function resetToLobby(message) {
  intentionalClose = true;
  clearRuntimeTimers();
  stopHostLoop();
  if (mqtt) { mqtt.close(); mqtt = null; }
  role = null;
  session = null;
  hostTable = null;
  hostPlayerId = null;
  guestPlayerId = null;
  guestChannels.clear();
  guestLastSeen.clear();
  gameState = null;
  lastSeq = -1;
  lastActionBarKey = '';
  el.tableView.hidden = true;
  el.reconnectBar.hidden = true;
  el.lobby.hidden = false;
  if (message) {
    el.lobbyError.textContent = message;
    el.lobbyError.hidden = false;
  }
  try { history.replaceState(null, '', location.pathname); } catch {}
}

// ---------- Host Engine Logic ----------
function hostBroadcastAll() {
  if (!hostTable) return;
  applyState(hostTable.serializeFor(hostPlayerId));
  if (!mqtt?.connected) return;
  for (const [pid, cid] of guestChannels.entries()) {
    if (!hostTable.players.has(pid)) {
      guestChannels.delete(pid);
      continue;
    }
    mqtt.publishJson(topicH2C(hostTable.roomCode, cid), {
      type: 'state',
      state: hostTable.serializeFor(pid),
    });
  }
}

function hostHandleGuestMessage(msg) {
  if (!hostTable || !msg || !msg.from) return;
  const fromCid = String(msg.from);
  const replyTopic = topicH2C(hostTable.roomCode, fromCid);

  if (msg.type === 'ping') {
    if (msg.playerId && hostTable.players.has(msg.playerId)) {
      guestLastSeen.set(msg.playerId, Date.now());
      guestChannels.set(msg.playerId, fromCid);
    }
    mqtt?.publishJson(replyTopic, { type: 'pong', ts: msg.ts, serverTime: Date.now() });
    return;
  }

  if (msg.type === 'join') {
    const joined = hostTable.join({ name: msg.name, token: msg.token });
    if (joined.error) {
      mqtt?.publishJson(replyTopic, { type: 'error', message: joined.error });
      return;
    }
    const p = joined.player;
    guestChannels.set(p.id, fromCid);
    guestLastSeen.set(p.id, Date.now());
    mqtt?.publishJson(replyTopic, {
      type: 'joined',
      roomCode: hostTable.roomCode,
      playerId: p.id,
      token: p.token,
      reconnected: joined.reconnected,
      state: hostTable.serializeFor(p.id),
    });
    hostBroadcastAll();
    return;
  }

  const pid = msg.playerId;
  if (!pid || !hostTable.players.has(pid)) {
    mqtt?.publishJson(replyTopic, { type: 'error', message: '座位已失效，正在重新加入…', needRejoin: true });
    return;
  }

  guestLastSeen.set(pid, Date.now());
  guestChannels.set(pid, fromCid);

  let result = null;
  switch (msg.type) {
    case 'sync':
      mqtt?.publishJson(replyTopic, { type: 'state', state: hostTable.serializeFor(pid) });
      return;
    case 'action':
      result = hostTable.handleAction(pid, {
        type: msg.action,
        amount: msg.amount,
        actionId: msg.actionId,
      });
      break;
    case 'rebuy':
      result = hostTable.rebuy(pid, msg.amount);
      break;
    case 'chat':
      if (hostTable.addChat(pid, msg.text)) result = { ok: true };
      break;
    case 'leave':
      guestChannels.delete(pid);
      guestLastSeen.delete(pid);
      hostTable.leave(pid);
      mqtt?.publishJson(replyTopic, { type: 'left' });
      hostBroadcastAll();
      return;
    default:
      return;
  }

  if (result?.error) {
    mqtt?.publishJson(replyTopic, { type: 'error', message: result.error });
    mqtt?.publishJson(replyTopic, { type: 'state', state: hostTable.serializeFor(pid) });
  } else if (result) {
    hostBroadcastAll();
  }
}

function hostLocalCommand(cmd) {
  if (!hostTable || !hostPlayerId) return;
  let result = null;
  switch (cmd.type) {
    case 'start':
      result = hostTable.startHand(hostPlayerId);
      break;
    case 'action':
      result = hostTable.handleAction(hostPlayerId, {
        type: cmd.action,
        amount: cmd.amount,
        actionId: cmd.actionId,
      });
      break;
    case 'add_bot':
      result = hostTable.addBot(hostPlayerId);
      break;
    case 'remove_bot':
      result = hostTable.removeBot(hostPlayerId);
      break;
    case 'rebuy':
      result = hostTable.rebuy(hostPlayerId, cmd.amount);
      break;
    case 'chat':
      if (hostTable.addChat(hostPlayerId, cmd.text)) result = { ok: true };
      break;
    case 'leave':
      for (const cid of guestChannels.values()) {
        mqtt?.publishJson(topicH2C(hostTable.roomCode, cid), { type: 'host_closed', message: '房主已关闭房间' });
      }
      resetToLobby('');
      return;
  }
  if (result?.error) showToast(result.error);
  else if (result) hostBroadcastAll();
}

function startHostTickLoop() {
  stopHostLoop();
  hostTickTimer = setInterval(() => {
    if (!hostTable) return;
    const now = Date.now();
    let changed = hostTable.tick(now);

    // Mark remote guests offline if silent > 18s so turn timer shortens automatically
    for (const [pid, ts] of guestLastSeen.entries()) {
      const p = hostTable.players.get(pid);
      if (p && !p.isBot && p.connected && now - ts > 18000) {
        if (hostTable.markDisconnected(pid)) changed = true;
      }
    }

    if (changed) hostBroadcastAll();
  }, 450);
}

// ---------- Transport Connect (Host & Guest) ----------
function connectTransport() {
  clearRuntimeTimers();
  if (mqtt) { mqtt.close(); mqtt = null; }
  intentionalClose = false;

  const broker = BROKERS[session.brokerIdx] || BROKERS[0];
  setNetStatus('warn', reconnectAttempt > 0 ? `重连中(${reconnectAttempt})` : `连接${broker.name}…`);
  if (gameState) el.reconnectBar.hidden = false;

  let opened = false;
  const connectTimeout = setTimeout(() => {
    if (!opened && mqtt) {
      // For host initial room creation, automatically fail over to backup broker if primary stalls
      if (role === 'host' && !gameState && session.brokerIdx === 0 && BROKERS.length > 1) {
        session.brokerIdx = 1;
        showToast('主线路连接慢，已自动切换到备用线路 HiveMQ');
      }
      mqtt.close();
    }
  }, 6500);

  const client = new MqttWsClient(broker.url, {
    keepAliveSec: 20,
    onOpen: () => {
      if (mqtt !== client) return;
      opened = true;
      clearTimeout(connectTimeout);
      reconnectAttempt = 0;
      el.reconnectBar.hidden = true;
      setNetStatus('ok', role === 'host' ? `房主 · ${broker.name}` : `已连接`);

      if (role === 'host') {
        client.subscribe(topicC2H(session.roomCode));
        if (!hostTable) {
          hostTable = new PokerTable(session.roomCode, {
            smallBlind: session.smallBlind,
            bigBlind: session.smallBlind * 2,
            startingStack: session.startingStack,
            turnTimeoutMs: session.turnTimeoutMs,
          });
          const joined = hostTable.join({ name: session.name });
          hostPlayerId = joined.player.id;
          startHostTickLoop();
        }
        el.lobbyError.hidden = true;
        el.lobby.hidden = true;
        el.tableView.hidden = false;
        try {
          history.replaceState(null, '', `${location.pathname}?room=${encodeURIComponent(session.roomCode)}&b=${session.brokerIdx}`);
        } catch {}
        hostBroadcastAll();
      } else {
        // Guest subscribes to private channel and sends join
        client.subscribe(topicH2C(session.roomCode, client.clientId));
        guestJoinAttempts = 0;
        const sendJoin = () => {
          guestJoinAttempts++;
          client.publishJson(topicC2H(session.roomCode), {
            type: 'join',
            from: client.clientId,
            name: session.name,
            token: session.token || loadRoomToken(session.roomCode),
          });
        };
        setTimeout(sendJoin, 120);
        guestJoinRetryTimer = setInterval(() => {
          if (guestPlayerId) {
            clearInterval(guestJoinRetryTimer);
            guestJoinRetryTimer = null;
            return;
          }
          if (guestJoinAttempts >= 5) {
            clearInterval(guestJoinRetryTimer);
            guestJoinRetryTimer = null;
            resetToLobby(`未找到房间 ${session.roomCode}（请确认房主页面处于打开状态且房间号正确）`);
            return;
          }
          sendJoin();
        }, 1800);

        // Start Guest -> Host RTT heartbeat every 5s
        lastHostPong = Date.now();
        guestPingTimer = setInterval(() => {
          if (!guestPlayerId || !client.connected) return;
          if (Date.now() - lastHostPong > 22000) {
            setNetStatus('bad', '房主无响应');
            el.reconnectBar.textContent = '房主网络波动或已离开，正在尝试恢复连接…';
            el.reconnectBar.hidden = false;
          }
          client.publishJson(topicC2H(session.roomCode), {
            type: 'ping',
            from: client.clientId,
            playerId: guestPlayerId,
            ts: Date.now(),
          });
        }, 5000);
      }
    },
    onMessage: (_topic, msg) => {
      if (mqtt !== client) return;
      if (role === 'host') {
        hostHandleGuestMessage(msg);
      } else {
        guestHandleHostMessage(msg);
      }
    },
    onClose: () => {
      clearTimeout(connectTimeout);
      if (mqtt !== client) return;
      clearRuntimeTimers();
      if (intentionalClose || !session) return;

      reconnectAttempt++;
      const delay = Math.min(4000, 500 * Math.pow(2, Math.min(reconnectAttempt - 1, 3)));
      setNetStatus('bad', `重连中(${reconnectAttempt})`);
      el.reconnectBar.textContent = '网络波动，正在自动重连并恢复牌局状态…';
      el.reconnectBar.hidden = false;
      reconnectTimer = setTimeout(connectTransport, delay);
    },
    onError: () => {},
  });

  mqtt = client;
  client.connect();
}

function guestHandleHostMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'pong') {
    lastHostPong = Date.now();
    el.reconnectBar.hidden = true;
    if (typeof msg.ts === 'number') {
      const rtt = Math.max(1, Date.now() - msg.ts);
      const cls = rtt < 220 ? 'ok' : rtt < 500 ? 'warn' : 'bad';
      setNetStatus(cls, `${rtt}ms`);
    }
    return;
  }

  if (msg.type === 'error') {
    if (msg.needRejoin && mqtt?.connected) {
      mqtt.publishJson(topicC2H(session.roomCode), {
        type: 'join',
        from: mqtt.clientId,
        name: session.name,
        token: session.token || loadRoomToken(session.roomCode),
      });
      return;
    }
    if (!gameState) {
      resetToLobby(msg.message);
    } else {
      showToast(msg.message);
    }
    return;
  }

  if (msg.type === 'host_closed') {
    resetToLobby(msg.message || '房主已关闭房间');
    return;
  }

  if (msg.type === 'left') {
    resetToLobby('');
    return;
  }

  if (msg.type === 'joined') {
    clearInterval(guestJoinRetryTimer);
    guestJoinRetryTimer = null;
    guestPlayerId = msg.playerId;
    session.token = msg.token;
    saveRoomToken(msg.roomCode, msg.token);
    lastHostPong = Date.now();
    el.lobbyError.hidden = true;
    el.lobby.hidden = true;
    el.tableView.hidden = false;
    el.reconnectBar.hidden = true;
    try {
      history.replaceState(null, '', `${location.pathname}?room=${encodeURIComponent(msg.roomCode)}&b=${session.brokerIdx}`);
    } catch {}
    if (msg.reconnected) showToast('已自动重连并恢复座位');
    applyState(msg.state);
    mqtt?.publishJson(topicC2H(session.roomCode), {
      type: 'ping',
      from: mqtt.clientId,
      playerId: guestPlayerId,
      ts: Date.now(),
    });
    return;
  }

  if (msg.type === 'state' && msg.state) {
    lastHostPong = Date.now();
    el.reconnectBar.hidden = true;
    applyState(msg.state);
  }
}

function sendCommand(cmd) {
  if (role === 'host') {
    hostLocalCommand(cmd);
    return;
  }
  if (!mqtt?.connected || !session) {
    showToast('网络重连中，请稍候…');
    return;
  }
  mqtt.publishJson(topicC2H(session.roomCode), {
    ...cmd,
    from: mqtt.clientId,
    playerId: guestPlayerId,
  });
}

// Network & foreground recovery
window.addEventListener('online', () => {
  if (session && (!mqtt || !mqtt.connected)) {
    reconnectAttempt = 0;
    connectTransport();
  }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && session) {
    if (!mqtt || !mqtt.connected) {
      reconnectAttempt = 0;
      connectTransport();
    } else if (role === 'guest' && guestPlayerId) {
      sendCommand({ type: 'sync' });
      sendCommand({ type: 'ping', ts: Date.now() });
    } else if (role === 'host') {
      hostBroadcastAll();
    }
  }
});
window.addEventListener('beforeunload', e => {
  if (role === 'host' && hostTable && hostTable.players.size > 1) {
    e.preventDefault();
    e.returnValue = '你是房主，关闭页面将结束当前房间';
  }
});

// ---------- Rendering ----------
function renderCard(code, { small = false, winSet = null } = {}) {
  const div = document.createElement('div');
  if (!code) {
    div.className = `card slot${small ? ' sm' : ''}`;
    return div;
  }
  if (code === '??') {
    div.className = `card back${small ? ' sm' : ''}`;
    return div;
  }
  const r = RANK_TEXT[code[0]] || code[0];
  const s = code[1];
  const isRed = s === 'h' || s === 'd';
  const hi = winSet && winSet.has(code);
  div.className = `card${small ? ' sm' : ''}${isRed ? ' red' : ''}${hi ? ' win-hi' : ''}`;
  div.innerHTML = `<span class="rk">${r}</span><span class="st">${SUIT_SYM[s] || s}</span>`;
  return div;
}

function applyState(st) {
  if (st.seq < lastSeq && st.handNumber === gameState?.handNumber) return;
  const prevStreet = gameState?.street;
  lastSeq = st.seq;
  gameState = st;

  const isMyTurn = Boolean(st.legalActions);
  if (isMyTurn && !lastWasMyTurn) {
    sfx.turn();
    pendingRaiseValue = st.legalActions.minRaiseTo;
  }
  lastWasMyTurn = isMyTurn;

  if (st.handNumber !== lastHandNum && st.handNumber > 0) {
    lastHandNum = st.handNumber;
    sfx.deal();
  }
  if (st.street === 'showdown' && prevStreet !== 'showdown') {
    const won = st.lastShowdown?.payouts?.some(p => p.winners.some(w => w.id === st.selfId));
    if (won) sfx.win();
  }

  render();
}

function render() {
  const st = gameState;
  if (!st) return;

  el.roomCode.textContent = st.roomCode;
  const tmText = st.config.turnTimeoutMs > 0 ? `${Math.round(st.config.turnTimeoutMs / 1000)}s` : '不限时';
  el.blindsPill.textContent = `盲注 ${st.config.smallBlind}/${st.config.bigBlind} · ${tmText}`;
  el.streetLabel.textContent = STREET_CN[st.street] || st.street;
  el.handLabel.textContent = `第 ${st.handNumber} 手`;
  el.potTotal.textContent = st.pot;

  if (st.pots && st.pots.length > 1) {
    el.sidePots.textContent = st.pots.map((p, i) => `${i === 0 ? '主池' : `边池${i}`} ${p.amount}`).join(' · ');
  } else {
    el.sidePots.textContent = '';
  }

  const winCardSet = new Set();
  if (st.street === 'showdown' && st.lastShowdown && !st.lastShowdown.byFold) {
    const winnerIds = new Set();
    for (const p of st.lastShowdown.payouts || []) {
      for (const w of p.winners) winnerIds.add(w.id);
    }
    for (const wid of winnerIds) {
      const rev = st.lastShowdown.revealed?.[wid];
      if (rev?.bestCards) rev.bestCards.forEach(c => winCardSet.add(c));
    }
  }

  el.community.innerHTML = '';
  for (let i = 0; i < 5; i++) {
    el.community.appendChild(renderCard(st.community[i] || null, { winSet: winCardSet }));
  }

  if (st.street === 'showdown' && st.lastShowdown?.payouts?.length) {
    const lines = st.lastShowdown.payouts.map(p => {
      const label = st.lastShowdown.payouts.length > 1 ? (p.potIndex === 0 ? '主池：' : `边池${p.potIndex}：`) : '';
      return label + p.winners.map(w => `${escapeHtml(w.name)}（${escapeHtml(w.handName)}）赢得 ${w.share}`).join(' / ');
    });
    const nextSec = Math.ceil((st.nextHandInMs || 0) / 1000);
    el.showdownBanner.innerHTML = lines.join('<br>') + (nextSec > 0 ? `<br><span style="color:#cbd5e1;font-size:12px">${nextSec} 秒后自动开始下一手</span>` : '');
    el.showdownBanner.hidden = false;
  } else {
    el.showdownBanner.hidden = true;
  }

  el.seatsGrid.innerHTML = '';
  const occupied = st.seats.filter(Boolean);
  for (const s of occupied) {
    const card = document.createElement('div');
    const cls = ['seat-card'];
    if (s.id === st.selfId) cls.push('is-self');
    if (s.seat === st.turnSeat) cls.push('is-turn');
    if (s.folded) cls.push('is-folded');
    if (!s.connected) cls.push('is-offline');
    card.className = cls.join(' ');

    const badges = [];
    if (s.seat === st.dealerSeat) badges.push('<span class="badge d">D</span>');
    if (s.seat === st.sbSeat) badges.push('<span class="badge sb">SB</span>');
    if (s.seat === st.bbSeat) badges.push('<span class="badge bb">BB</span>');
    if (s.isHost) badges.push('<span class="badge">房主</span>');
    if (s.isBot) badges.push('<span class="badge">Bot</span>');
    if (!s.connected) badges.push('<span class="badge off">离线</span>');

    const revHand = st.lastShowdown?.revealed?.[s.id]?.handName;
    const turnSec = s.seat === st.turnSeat && st.turnTotalMs > 0 ? Math.ceil(st.turnRemainingMs / 1000) : 0;
    const actionLabel = revHand
      ? `亮牌：${revHand}`
      : s.seat === st.turnSeat
        ? (turnSec > 0 ? `思考中 ${turnSec}s` : '思考中…')
        : (s.lastAction || '');

    card.innerHTML = `
      <div class="seat-head">
        <span class="seat-name">${escapeHtml(s.name)}</span>
        <span class="badges">${badges.join('')}</span>
      </div>
      <div class="seat-row">
        <span class="seat-chips">筹码 <strong>${s.chips}</strong></span>
        <span class="seat-bet">${s.streetBet > 0 ? `下注 ${s.streetBet}` : ''}</span>
      </div>
      <div class="seat-cards"></div>
      <div class="seat-action">${escapeHtml(actionLabel)}</div>
    `;

    const cardsBox = card.querySelector('.seat-cards');
    if (s.hole) {
      for (const c of s.hole) cardsBox.appendChild(renderCard(c, { small: true, winSet: winCardSet }));
    }

    if (s.seat === st.turnSeat && st.turnTotalMs > 0) {
      const pct = Math.max(0, Math.min(100, (st.turnRemainingMs / st.turnTotalMs) * 100));
      const bar = document.createElement('div');
      bar.className = 'turn-bar';
      bar.innerHTML = `<div class="turn-bar-fill" style="width:${pct.toFixed(1)}%"></div>`;
      card.appendChild(bar);
    }

    el.seatsGrid.appendChild(card);
  }

  const me = st.seats.find(s => s && s.id === st.selfId);
  el.selfCards.innerHTML = '';
  if (me?.hole) {
    for (const c of me.hole) el.selfCards.appendChild(renderCard(c, { winSet: winCardSet }));
  } else {
    el.selfCards.appendChild(renderCard(null));
    el.selfCards.appendChild(renderCard(null));
  }
  el.selfName.textContent = me ? me.name : '观战';
  el.selfChips.textContent = me ? me.chips : 0;
  el.selfHandHint.textContent = st.myHandHint ? `当前：${st.myHandHint}` : '';
  el.selfHandHint.hidden = !st.myHandHint;

  renderActionBar(st, me);
  renderSideLists(st);
}

function sendPokerAction(action, amount) {
  const actionId = `${session?.roomCode || 'r'}_${++actionCounter}_${Date.now()}`;
  sendCommand({ type: 'action', action, amount, actionId });
}

function updateMyTurnTimer(st) {
  const pill = document.getElementById('my-turn-timer');
  if (!pill || !st) return;
  if (st.turnTotalMs > 0 && st.turnRemainingMs > 0) {
    const sec = Math.ceil(st.turnRemainingMs / 1000);
    pill.textContent = `轮到你 · ${sec}s`;
    pill.classList.toggle('urgent', sec <= 15);
  } else {
    pill.textContent = '轮到你 · 不限时';
    pill.classList.remove('urgent');
  }
}

function renderActionBar(st, me) {
  const isHost = role === 'host';

  if (st.street === 'waiting' || st.street === 'showdown') {
    lastActionBarKey = '';
    el.actionBar.innerHTML = '';
    const row = document.createElement('div');
    row.className = 'action-main-row';
    const eligibleCount = st.seats.filter(s => s && s.chips > 0).length;

    if (me && me.chips < st.config.startingStack) {
      row.appendChild(
        makeBtn(`补码至 ${st.config.startingStack}`, 'warn', () => {
          sendCommand({ type: 'rebuy', amount: st.config.startingStack });
        })
      );
    }

    if (isHost) {
      if (st.seats.filter(Boolean).length < 9) {
        row.appendChild(makeBtn('+ 陪练Bot', '', () => sendCommand({ type: 'add_bot' })));
      }
      if (st.seats.some(s => s && s.isBot)) {
        row.appendChild(makeBtn('- 移除Bot', '', () => sendCommand({ type: 'remove_bot' })));
      }
      const startBtn = makeBtn(
        st.street === 'showdown' ? '立即开下一手' : '开始发牌',
        'success',
        () => sendCommand({ type: 'start' })
      );
      if (eligibleCount < 2) {
        startBtn.disabled = true;
        startBtn.title = '至少需要 2 名玩家（发链接给朋友或点 + 陪练Bot）';
      }
      row.appendChild(startBtn);
    } else {
      const span = document.createElement('span');
      span.className = 'wait-hint';
      span.textContent = eligibleCount < 2 ? '等待更多朋友加入…' : '等待房主开始下一手…';
      row.appendChild(span);
    }
    el.actionBar.appendChild(row);
    return;
  }

  const legal = st.legalActions;
  if (!legal) {
    lastActionBarKey = '';
    el.actionBar.innerHTML = '';
    const turnPlayer = st.turnSeat >= 0 ? st.seats[st.turnSeat] : null;
    const span = document.createElement('span');
    span.className = 'wait-hint';
    if (me?.folded) span.textContent = '你已弃牌，等待本手结束…';
    else if (me?.allIn) span.textContent = '你已全下，等待摊牌…';
    else if (turnPlayer) span.textContent = `等待 ${turnPlayer.name} 行动…`;
    else span.textContent = '本手进行中…';
    el.actionBar.appendChild(span);
    return;
  }

  // Keep existing raise slider & number input intact during the same turn so chat/sync never interrupts dragging
  const key = `turn:${st.handNumber}:${st.street}:${st.turnSeat}:${st.currentBet}:${legal.callAmount}:${legal.canRaise}:${legal.minRaiseTo}:${legal.maxRaiseTo}:${me?.chips}`;
  if (key === lastActionBarKey && el.actionBar.childElementCount > 0) {
    updateMyTurnTimer(st);
    return;
  }
  lastActionBarKey = key;
  el.actionBar.innerHTML = '';

  const mainRow = document.createElement('div');
  mainRow.className = 'action-main-row';

  const timerPill = document.createElement('span');
  timerPill.id = 'my-turn-timer';
  timerPill.className = 'turn-timer-pill';
  mainRow.appendChild(timerPill);

  mainRow.appendChild(makeBtn('弃牌 (F)', 'danger', () => sendPokerAction('fold')));

  if (legal.canCheck) {
    mainRow.appendChild(makeBtn('过牌 (C)', 'primary', () => sendPokerAction('check')));
  } else if (legal.canCall) {
    const label = legal.callAmount >= (me?.chips || 0) ? `跟注全下 ${legal.callAmount} (C)` : `跟注 ${legal.callAmount} (C)`;
    mainRow.appendChild(makeBtn(label, 'primary', () => sendPokerAction('call')));
  }

  let raiseBtn = null;
  let minR = 0;
  let maxR = 0;
  if (legal.canRaise) {
    minR = legal.minRaiseTo;
    maxR = legal.maxRaiseTo;
    let val = pendingRaiseValue;
    if (!Number.isFinite(val) || val < minR || val > maxR) val = minR;
    pendingRaiseValue = val;

    raiseBtn = makeBtn(val >= maxR ? `全下 ${maxR}` : `加注到 ${val}`, 'warn', () => {
      const target = Math.max(minR, Math.min(maxR, Math.floor(pendingRaiseValue || minR)));
      sendPokerAction(target >= maxR ? 'allin' : 'raise', target);
    });
    mainRow.appendChild(raiseBtn);
  }

  el.actionBar.appendChild(mainRow);
  updateMyTurnTimer(st);

  if (legal.canRaise) {
    const panel = document.createElement('div');
    panel.className = 'raise-panel';

    const presetsRow = document.createElement('div');
    presetsRow.className = 'raise-presets';

    const sliderRow = document.createElement('div');
    sliderRow.className = 'raise-slider-row';

    const stepUnit = Math.max(1, st.config.bigBlind);
    const minusBtn = document.createElement('button');
    minusBtn.type = 'button';
    minusBtn.className = 'step-btn';
    minusBtn.textContent = '−';
    minusBtn.title = `减少 ${stepUnit}`;

    const numInput = document.createElement('input');
    numInput.type = 'number';
    numInput.className = 'raise-num';
    numInput.inputMode = 'numeric';
    numInput.min = String(minR);
    numInput.max = String(maxR);
    numInput.value = String(pendingRaiseValue);

    const plusBtn = document.createElement('button');
    plusBtn.type = 'button';
    plusBtn.className = 'step-btn';
    plusBtn.textContent = '+';
    plusBtn.title = `增加 ${stepUnit}`;

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'raise-slider';
    slider.min = String(minR);
    slider.max = String(maxR);
    slider.step = String(Math.max(1, Math.min(st.config.smallBlind, maxR - minR || 1)));
    slider.value = String(pendingRaiseValue);

    const potRef = Math.max(legal.pot, st.config.bigBlind);
    const presetDefs = [
      ['最小', minR],
      ['1/2池', Math.max(minR, Math.min(maxR, Math.round(legal.currentBet + potRef * 0.5)))],
      ['2/3池', Math.max(minR, Math.min(maxR, Math.round(legal.currentBet + potRef * 0.67)))],
      ['底池', Math.max(minR, Math.min(maxR, Math.round(legal.currentBet + potRef)))],
      ['2x池', Math.max(minR, Math.min(maxR, Math.round(legal.currentBet + potRef * 2)))],
      ['全下', maxR],
    ];
    const presetBtns = [];

    const syncVal = (next, { fromInput = false } = {}) => {
      const clamped = Math.max(minR, Math.min(maxR, Math.floor(Number(next) || minR)));
      pendingRaiseValue = clamped;
      slider.value = String(clamped);
      if (!fromInput) numInput.value = String(clamped);
      if (raiseBtn) raiseBtn.textContent = clamped >= maxR ? `全下 ${maxR}` : `加注到 ${clamped}`;
      for (const item of presetBtns) {
        item.btn.classList.toggle('active', item.target === clamped);
      }
    };

    for (const [label, target] of presetDefs) {
      const qb = document.createElement('button');
      qb.type = 'button';
      qb.className = 'quick-bet';
      qb.textContent = label;
      qb.addEventListener('click', () => syncVal(target));
      presetsRow.appendChild(qb);
      presetBtns.push({ btn: qb, target });
    }

    minusBtn.addEventListener('click', () => syncVal(pendingRaiseValue - stepUnit));
    plusBtn.addEventListener('click', () => syncVal(pendingRaiseValue + stepUnit));
    slider.addEventListener('input', () => syncVal(slider.value));
    numInput.addEventListener('input', () => {
      const raw = Number(numInput.value);
      if (Number.isFinite(raw) && raw > 0) syncVal(raw, { fromInput: true });
    });
    numInput.addEventListener('blur', () => syncVal(numInput.value));
    numInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        syncVal(numInput.value);
        raiseBtn?.click();
      }
    });

    syncVal(pendingRaiseValue);
    sliderRow.append(minusBtn, numInput, plusBtn, slider);
    panel.append(presetsRow, sliderRow);
    el.actionBar.appendChild(panel);
  }
}

function makeBtn(text, cls, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn${cls ? ' ' + cls : ''}`;
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

function renderSideLists(st) {
  el.logList.innerHTML = '';
  for (const item of st.logs || []) {
    const li = document.createElement('li');
    li.textContent = item.text;
    el.logList.appendChild(li);
  }
  el.logList.scrollTop = el.logList.scrollHeight;

  el.chatList.innerHTML = '';
  for (const item of st.chat || []) {
    const li = document.createElement('li');
    li.innerHTML = `<strong>${escapeHtml(item.name)}：</strong>${escapeHtml(item.text)}`;
    el.chatList.appendChild(li);
  }
  el.chatList.scrollTop = el.chatList.scrollHeight;
}

// Smooth local turn-bar & seconds countdown
setInterval(() => {
  if (!gameState || gameState.turnSeat === -1 || !gameState.turnTotalMs || !gameState.turnRemainingMs) return;
  gameState.turnRemainingMs = Math.max(0, gameState.turnRemainingMs - 500);
  const sec = Math.ceil(gameState.turnRemainingMs / 1000);
  const turnCard = el.seatsGrid.querySelector('.seat-card.is-turn');
  if (turnCard) {
    const fill = turnCard.querySelector('.turn-bar-fill');
    if (fill) {
      const pct = Math.max(0, Math.min(100, (gameState.turnRemainingMs / gameState.turnTotalMs) * 100));
      fill.style.width = `${pct.toFixed(1)}%`;
    }
    const act = turnCard.querySelector('.seat-action');
    if (act && act.textContent.startsWith('思考中')) {
      act.textContent = `思考中 ${sec}s`;
    }
  }
  updateMyTurnTimer(gameState);
}, 500);

// ---------- Lobby & Controls ----------
function setTab(mode) {
  const isJoin = mode === 'join';
  el.tabJoin.classList.toggle('active', isJoin);
  el.tabCreate.classList.toggle('active', !isJoin);
  el.joinBox.hidden = !isJoin;
  el.createBox.hidden = isJoin;
  el.lobbyError.hidden = true;
}

el.tabJoin.addEventListener('click', () => setTab('join'));
el.tabCreate.addEventListener('click', () => setTab('create'));

function getNick() {
  const nick = el.nickInput.value.trim() || `玩家${Math.floor(10 + Math.random() * 89)}`;
  el.nickInput.value = nick;
  try { localStorage.setItem('holdem_nick', nick); } catch {}
  return nick;
}

el.btnCreate.addEventListener('click', () => {
  const nick = getNick();
  el.lobbyError.hidden = true;
  role = 'host';
  hostTable = null;
  hostPlayerId = null;
  guestChannels.clear();
  guestLastSeen.clear();
  const timeoutSec = Number(el.timeoutSelect.value);
  session = {
    roomCode: randomRoomCode(),
    name: nick,
    brokerIdx: Number(el.brokerSelect.value) || 0,
    smallBlind: Number(el.blindsSelect.value) || 10,
    startingStack: Number(el.stackSelect.value) || 1000,
    turnTimeoutMs: timeoutSec === 0 ? 0 : (timeoutSec || 90) * 1000,
  };
  reconnectAttempt = 0;
  connectTransport();
});

el.btnJoin.addEventListener('click', () => {
  const code = el.roomInput.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (!code) {
    el.lobbyError.textContent = '请输入房间号';
    el.lobbyError.hidden = false;
    return;
  }
  const nick = getNick();
  const urlBroker = Number(new URLSearchParams(location.search).get('b'));
  const brokerIdx = Number.isInteger(urlBroker) && urlBroker >= 0 && urlBroker < BROKERS.length ? urlBroker : 0;
  el.lobbyError.hidden = true;
  role = 'guest';
  guestPlayerId = null;
  session = {
    roomCode: code,
    name: nick,
    brokerIdx,
    token: loadRoomToken(code),
  };
  reconnectAttempt = 0;
  connectTransport();
});

el.roomInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') el.btnJoin.click();
});

el.btnCopy.addEventListener('click', async () => {
  if (!gameState || !session) return;
  const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(gameState.roomCode)}&b=${session.brokerIdx}`;
  try {
    await navigator.clipboard.writeText(link);
    showToast(`已复制邀请链接（房间 ${gameState.roomCode}）`);
  } catch {
    prompt('复制下方链接发给朋友：', link);
  }
});

el.btnSound.addEventListener('click', () => {
  sfx.enabled = !sfx.enabled;
  try { localStorage.setItem('holdem_sound', sfx.enabled ? '1' : '0'); } catch {}
  updateSoundBtn();
});

el.btnLogToggle.addEventListener('click', () => {
  el.sideDrawer.classList.toggle('collapsed');
});

el.btnLeave.addEventListener('click', () => {
  const tip = role === 'host' ? '你是房主，离开将解散当前房间，确定离开吗？' : '确定离开当前房间吗？';
  if (confirm(tip)) {
    sendCommand({ type: 'leave' });
  }
});

el.chatForm.addEventListener('submit', e => {
  e.preventDefault();
  const txt = el.chatInput.value.trim();
  if (!txt) return;
  sendCommand({ type: 'chat', text: txt });
  el.chatInput.value = '';
});

window.addEventListener('keydown', e => {
  if (!gameState?.legalActions) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  const k = e.key.toLowerCase();
  if (k === 'f') sendPokerAction('fold');
  else if (k === 'c') sendPokerAction(gameState.legalActions.canCheck ? 'check' : 'call');
});

// Bootstrap from saved nickname & ?room= query param
const savedNick = (() => { try { return localStorage.getItem('holdem_nick') || ''; } catch { return ''; } })();
if (savedNick) el.nickInput.value = savedNick;
if (window.innerWidth <= 780) el.sideDrawer.classList.add('collapsed');

const params = new URLSearchParams(location.search);
const urlRoom = params.get('room');
if (urlRoom) {
  const clean = urlRoom.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  el.roomInput.value = clean;
  setTab('join');
  const existingToken = loadRoomToken(clean);
  if (existingToken && savedNick) {
    el.btnJoin.click();
  }
}
