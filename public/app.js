// Minimalist, network-resilient Texas Hold'em web client.
// Features: exponential-backoff auto-reconnect, RTT ping monitor, token seat recovery, idempotent actions.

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

// Lightweight WebAudio sound cues (zero asset downloads)
const sfx = {
  ctx: null,
  enabled: localStorage.getItem('holdem_sound') !== '0',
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
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 2600);
}

// Persistent session state
let ws = null;
let session = null; // { roomCode, name, token, create, smallBlind, startingStack }
let gameState = null;
let lastSeq = -1;
let lastWasMyTurn = false;
let lastHandNum = 0;
let reconnectTimer = null;
let reconnectAttempt = 0;
let pingTimer = null;
let pongDeadline = 0;
let currentRtt = null;
let intentionalClose = false;
let actionCounter = 0;
let pendingRaiseValue = null;
let lastActionBarKey = '';

function tokenKey(room) { return `holdem_token_${room}`; }
function saveRoomToken(room, token) {
  if (room && token) {
    try { localStorage.setItem(tokenKey(room), token); } catch {}
  }
}
function loadRoomToken(room) {
  try { return localStorage.getItem(tokenKey(room)) || ''; } catch { return ''; }
}

function setNetStatus(level, label) {
  el.netPill.className = `net-pill ${level}`;
  el.netText.textContent = label;
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

function sendMsg(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function clearTimers() {
  clearTimeout(reconnectTimer);
  clearInterval(pingTimer);
  reconnectTimer = null;
  pingTimer = null;
}

function connectSocket() {
  clearTimers();
  if (ws) {
    try { ws.close(); } catch {}
    ws = null;
  }
  intentionalClose = false;

  setNetStatus('warn', reconnectAttempt > 0 ? `重连中(${reconnectAttempt})` : '连接中…');
  if (session && gameState) el.reconnectBar.hidden = false;

  const sock = new WebSocket(wsUrl());
  ws = sock;

  sock.addEventListener('open', () => {
    if (ws !== sock) return;
    reconnectAttempt = 0;
    el.reconnectBar.hidden = true;
    setNetStatus('ok', '已连接');

    if (session) {
      sendMsg({
        type: 'join',
        roomCode: session.roomCode,
        name: session.name,
        token: session.token || loadRoomToken(session.roomCode),
        create: Boolean(session.create),
        autoCreate: Boolean(session.autoCreate),
        smallBlind: session.smallBlind,
        startingStack: session.startingStack,
        turnTimeoutMs: session.turnTimeoutMs,
      });
    }

    // Start client heartbeat every 6s; if no pong within 14s, force reconnect cleanly
    pongDeadline = Date.now() + 14000;
    pingTimer = setInterval(() => {
      if (ws !== sock || sock.readyState !== WebSocket.OPEN) return;
      if (Date.now() > pongDeadline) {
        sock.close();
        return;
      }
      sendMsg({ type: 'ping', ts: Date.now() });
    }, 6000);
    sendMsg({ type: 'ping', ts: Date.now() });
  });

  sock.addEventListener('message', ev => {
    if (ws !== sock) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === 'pong') {
      pongDeadline = Date.now() + 14000;
      if (typeof msg.ts === 'number') {
        currentRtt = Math.max(1, Date.now() - msg.ts);
        const cls = currentRtt < 120 ? 'ok' : currentRtt < 300 ? 'warn' : 'bad';
        setNetStatus(cls, `${currentRtt}ms`);
      }
      return;
    }

    if (msg.type === 'error') {
      if (!gameState) {
        el.lobbyError.textContent = msg.message;
        el.lobbyError.hidden = false;
      } else {
        showToast(msg.message);
      }
      return;
    }

    if (msg.type === 'kicked') {
      intentionalClose = true;
      clearTimers();
      showToast(msg.message || '连接已切换');
      setNetStatus('bad', '已断开');
      return;
    }

    if (msg.type === 'left') {
      intentionalClose = true;
      clearTimers();
      session = null;
      gameState = null;
      lastSeq = -1;
      el.tableView.hidden = true;
      el.lobby.hidden = false;
      history.replaceState(null, '', '/');
      return;
    }

    if (msg.type === 'joined') {
      session.roomCode = msg.roomCode;
      session.token = msg.token;
      session.create = false;
      session.autoCreate = false;
      saveRoomToken(msg.roomCode, msg.token);
      el.lobbyError.hidden = true;
      el.lobby.hidden = true;
      el.tableView.hidden = false;
      history.replaceState(null, '', `/?room=${encodeURIComponent(msg.roomCode)}`);
      if (msg.reconnected) showToast('已自动重连并恢复座位');
      applyState(msg.state);
      return;
    }

    if (msg.type === 'state' && msg.state) {
      applyState(msg.state);
    }
  });

  sock.addEventListener('close', () => {
    if (ws !== sock) return;
    clearInterval(pingTimer);
    pingTimer = null;
    if (intentionalClose || !session) return;

    reconnectAttempt++;
    const delay = Math.min(4000, 500 * Math.pow(2, Math.min(reconnectAttempt - 1, 3)));
    setNetStatus('bad', `重连中(${reconnectAttempt})`);
    el.reconnectBar.hidden = false;
    reconnectTimer = setTimeout(connectSocket, delay);
  });

  sock.addEventListener('error', () => {
    // close handler triggers backoff reconnect
  });
}

// Immediately recover connection when network returns or mobile browser foregrounds tab
window.addEventListener('online', () => {
  if (session && (!ws || ws.readyState !== WebSocket.OPEN)) {
    reconnectAttempt = 0;
    connectSocket();
  }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && session) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reconnectAttempt = 0;
      connectSocket();
    } else {
      sendMsg({ type: 'sync' });
      sendMsg({ type: 'ping', ts: Date.now() });
    }
  }
});

// Rendering helpers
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

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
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

  // Highlight winning 5 cards at showdown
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

  // Community cards (always 5 slots)
  el.community.innerHTML = '';
  for (let i = 0; i < 5; i++) {
    el.community.appendChild(renderCard(st.community[i] || null, { winSet: winCardSet }));
  }

  // Showdown banner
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

  // Seats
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
      for (const c of s.hole) {
        cardsBox.appendChild(renderCard(c, { small: true, winSet: winCardSet }));
      }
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

  // Self dock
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
  sendMsg({ type: 'action', action, amount, actionId });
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
  const isHost = st.hostId === st.selfId;

  // Between hands: waiting or showdown
  if (st.street === 'waiting' || st.street === 'showdown') {
    lastActionBarKey = '';
    el.actionBar.innerHTML = '';
    const row = document.createElement('div');
    row.className = 'action-main-row';
    const eligibleCount = st.seats.filter(s => s && s.chips > 0).length;

    if (me && me.chips < st.config.startingStack) {
      const btnRebuy = makeBtn(`补码至 ${st.config.startingStack}`, 'warn', () => {
        sendMsg({ type: 'rebuy', amount: st.config.startingStack });
      });
      row.appendChild(btnRebuy);
    }

    if (isHost) {
      if (st.seats.filter(Boolean).length < 9) {
        row.appendChild(makeBtn('+ 陪练Bot', '', () => sendMsg({ type: 'add_bot' })));
      }
      if (st.seats.some(s => s && s.isBot)) {
        row.appendChild(makeBtn('- 移除Bot', '', () => sendMsg({ type: 'remove_bot' })));
      }
      const startBtn = makeBtn(
        st.street === 'showdown' ? '立即开下一手' : '开始发牌',
        'success',
        () => sendMsg({ type: 'start' })
      );
      if (eligibleCount < 2) {
        startBtn.disabled = true;
        startBtn.title = '至少需要 2 名玩家（可先点 + 陪练Bot）';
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

  // Active betting street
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
      for (const item of presetBtns) item.btn.classList.toggle('active', item.target === clamped);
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

// Smooth local turn-bar & seconds countdown tick between server pushes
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

// Lobby events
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

function startSession(opts) {
  const nick = el.nickInput.value.trim() || `玩家${Math.floor(10 + Math.random() * 89)}`;
  el.nickInput.value = nick;
  try { localStorage.setItem('holdem_nick', nick); } catch {}
  el.lobbyError.hidden = true;
  session = { name: nick, ...opts };
  reconnectAttempt = 0;
  connectSocket();
}

el.btnJoin.addEventListener('click', () => {
  const code = el.roomInput.value.trim().toUpperCase();
  if (!code) {
    el.lobbyError.textContent = '请输入房间号';
    el.lobbyError.hidden = false;
    return;
  }
  startSession({ roomCode: code, create: false, token: loadRoomToken(code) });
});

el.btnCreate.addEventListener('click', () => {
  const timeoutSec = Number(el.timeoutSelect.value);
  startSession({
    roomCode: '',
    create: true,
    smallBlind: Number(el.blindsSelect.value) || 10,
    startingStack: Number(el.stackSelect.value) || 1000,
    turnTimeoutMs: timeoutSec === 0 ? 0 : (timeoutSec || 90) * 1000,
  });
});

el.roomInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') el.btnJoin.click();
});

// Topbar & drawer events
el.btnCopy.addEventListener('click', async () => {
  if (!gameState) return;
  const link = `${location.origin}/?room=${encodeURIComponent(gameState.roomCode)}`;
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
  if (confirm('确定离开当前房间吗？')) {
    sendMsg({ type: 'leave' });
  }
});

el.chatForm.addEventListener('submit', e => {
  e.preventDefault();
  const txt = el.chatInput.value.trim();
  if (!txt) return;
  sendMsg({ type: 'chat', text: txt });
  el.chatInput.value = '';
});

// Keyboard shortcuts during player's turn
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

const urlRoom = new URLSearchParams(location.search).get('room');
if (urlRoom) {
  const clean = urlRoom.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  el.roomInput.value = clean;
  setTab('join');
  // Auto-rejoin seamlessly if returning to an active seat on this browser
  const existingToken = loadRoomToken(clean);
  if (existingToken && savedNick) {
    startSession({ roomCode: clean, create: false, token: existingToken });
  }
}
