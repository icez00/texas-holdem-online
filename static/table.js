// Server-authoritative Texas Hold'em table state machine.
// Supports 2-9 seats, heads-up blind rules, side pots, odd-chip distribution,
// idempotent actions, disconnect grace timeouts, and optional simple AI bots.

function randomHex(n) { const b = new Uint8Array(n); globalThis.crypto.getRandomValues(b); return Array.from(b, x => x.toString(16).padStart(2, '0')).join(''); }
import { createDeck, shuffleDeck, evaluateBest } from './evaluator.js';

export const MAX_SEATS = 9;
export const STREETS = ['waiting', 'preflop', 'flop', 'turn', 'river', 'showdown'];

export class PokerTable {
  constructor(roomCode, options = {}) {
    this.roomCode = roomCode;
    const rawTurnMs = options.turnTimeoutMs;
    const turnTimeoutMs = rawTurnMs === 0 ? 0 : Math.max(15000, Math.floor(rawTurnMs ?? 90000));
    this.config = {
      smallBlind: Math.max(1, Math.floor(options.smallBlind ?? 10)),
      bigBlind: Math.max(2, Math.floor(options.bigBlind ?? 20)),
      startingStack: Math.max(100, Math.floor(options.startingStack ?? 1000)),
      turnTimeoutMs,
      disconnectedTimeoutMs: Math.max(10000, Math.floor(options.disconnectedTimeoutMs ?? 30000)),
      showdownDelayMs: Math.max(2000, Math.floor(options.showdownDelayMs ?? 5500)),
    };
    this.rng = options.rng || Math.random;

    this.seq = 0;
    this.hostId = null;
    this.players = new Map(); // id -> player object
    this.tokenIndex = new Map(); // token -> playerId
    this.seats = new Array(MAX_SEATS).fill(null); // seatIndex -> playerId | null

    this.handNumber = 0;
    this.street = 'waiting'; // waiting | preflop | flop | turn | river | showdown
    this.deck = [];
    this.community = [];
    this.dealerSeat = -1;
    this.sbSeat = -1;
    this.bbSeat = -1;
    this.turnSeat = -1;
    this.turnDeadline = 0;
    this.nextHandAt = 0;

    this.currentBet = 0;
    this.minRaise = this.config.bigBlind;
    this.lastFullRaiseSize = this.config.bigBlind;

    this.lastShowdown = null; // summary of winners & pots for UI
    this.logs = [];
    this.chat = [];
    this.createdAt = Date.now();
    this.lastActivityAt = Date.now();
  }

  touch() {
    this.seq++;
    this.lastActivityAt = Date.now();
  }

  addLog(text) {
    this.logs.push({ id: ++this.seq, time: Date.now(), text });
    if (this.logs.length > 40) this.logs.shift();
  }

  addChat(playerId, text) {
    const p = this.players.get(playerId);
    if (!p) return false;
    const clean = String(text || '').trim().slice(0, 120);
    if (!clean) return false;
    this.chat.push({ id: ++this.seq, time: Date.now(), name: p.name, text: clean });
    if (this.chat.length > 30) this.chat.shift();
    this.lastActivityAt = Date.now();
    return true;
  }

  // Join new player or reclaim existing seat by token
  join({ name, token, isBot = false }) {
    const now = Date.now();
    if (token && this.tokenIndex.has(token)) {
      const existingId = this.tokenIndex.get(token);
      const existing = this.players.get(existingId);
      if (existing) {
        existing.connected = true;
        existing.disconnectedAt = 0;
        if (name && name.trim()) existing.name = name.trim().slice(0, 14);
        if (this.turnSeat === existing.seat && this.isBettingStreet()) {
          this.setTurn(existing.seat);
        }
        this.addLog(`${existing.name} 重连回到座位 ${existing.seat + 1}`);
        this.touch();
        return { player: existing, reconnected: true };
      }
    }

    const freeSeat = this.seats.findIndex(s => s === null);
    if (freeSeat === -1) return { error: '房间已满（最多 9 人）' };

    const cleanName = (String(name || '').trim() || `玩家${freeSeat + 1}`).slice(0, 14);
    const id = (isBot ? 'bot_' : 'p_') + randomHex(6);
    const newToken = isBot ? null : randomHex(16);

    const player = {
      id,
      token: newToken,
      name: cleanName,
      seat: freeSeat,
      isBot,
      connected: true,
      disconnectedAt: 0,
      chips: this.config.startingStack,
      // Per-hand fields:
      inHand: false,
      folded: false,
      allIn: false,
      hole: [],
      streetBet: 0,
      totalContribution: 0,
      actedThisStreet: false,
      lastAction: '',
      recentActionIds: [],
      sittingOut: false,
    };

    this.players.set(id, player);
    if (newToken) this.tokenIndex.set(newToken, id);
    this.seats[freeSeat] = id;

    if (!this.hostId && !isBot) {
      this.hostId = id;
    }

    this.addLog(`${cleanName} 入座 #${freeSeat + 1}`);
    this.touch();
    return { player, reconnected: false };
  }

  markDisconnected(playerId) {
    const p = this.players.get(playerId);
    if (!p || p.isBot) return false;
    if (!p.connected) return false;
    p.connected = false;
    p.disconnectedAt = Date.now();
    // If it's currently their turn, shorten deadline so the table doesn't stall
    if (this.turnSeat === p.seat && this.isBettingStreet()) {
      const shortened = Date.now() + this.config.disconnectedTimeoutMs;
      if (!this.turnDeadline || shortened < this.turnDeadline) this.turnDeadline = shortened;
    }
    this.addLog(`${p.name} 暂时掉线（保留座位）`);
    this.touch();
    return true;
  }

  leave(playerId) {
    const p = this.players.get(playerId);
    if (!p) return false;

    const wasTurn = this.turnSeat === p.seat && this.isBettingStreet();
    if (p.inHand && !p.folded) {
      p.folded = true;
      p.lastAction = '离开弃牌';
    }
    p.inHand = false;

    this.seats[p.seat] = null;
    this.players.delete(playerId);
    if (p.token) this.tokenIndex.delete(p.token);

    if (this.hostId === playerId) {
      const nextHost = [...this.players.values()].find(x => !x.isBot);
      this.hostId = nextHost ? nextHost.id : null;
    }

    this.addLog(`${p.name} 离开了房间`);

    if (this.isBettingStreet()) {
      const remaining = this.activeInHandPlayers();
      if (remaining.length <= 1) {
        this.finishByFold();
      } else if (wasTurn) {
        this.advanceAfterAction(p.seat);
      }
    }

    this.touch();
    return true;
  }

  addBot(requesterId) {
    if (requesterId && requesterId !== this.hostId) return { error: '只有房主可以添加机器人' };
    const botNum = [...this.players.values()].filter(p => p.isBot).length + 1;
    const res = this.join({ name: `陪练Bot${botNum}`, isBot: true });
    return res.error ? res : { ok: true, ...res };
  }

  removeBot(requesterId) {
    if (requesterId && requesterId !== this.hostId) return { error: '只有房主可以移除机器人' };
    const bot = [...this.players.values()].reverse().find(p => p.isBot);
    if (!bot) return { error: '当前没有机器人' };
    this.leave(bot.id);
    return { ok: true };
  }

  rebuy(playerId, amount) {
    const p = this.players.get(playerId);
    if (!p) return { error: '玩家不存在' };
    if (p.inHand && !p.folded && this.isBettingStreet()) {
      return { error: '本手牌进行中，结束后才能补码' };
    }
    const target = Math.max(this.config.bigBlind * 10, Math.min(this.config.startingStack * 5, Math.floor(amount || this.config.startingStack)));
    if (p.chips >= target) return { error: '筹码已足够' };
    p.chips = target;
    p.sittingOut = false;
    this.addLog(`${p.name} 补充筹码至 ${p.chips}`);
    this.touch();
    return { ok: true };
  }

  updateConfig(requesterId, patch = {}) {
    if (requesterId !== this.hostId) return { error: '只有房主可以修改规则' };
    if (this.isBettingStreet()) return { error: '请在本手牌结束后修改规则' };
    if (Number.isFinite(Number(patch.smallBlind))) {
      const sb = Math.max(1, Math.min(5000, Math.floor(Number(patch.smallBlind))));
      this.config.smallBlind = sb;
      this.config.bigBlind = sb * 2;
    }
    if (Number.isFinite(Number(patch.bigBlind))) {
      const bb = Math.max(2, Math.min(10000, Math.floor(Number(patch.bigBlind))));
      this.config.bigBlind = bb;
      this.config.smallBlind = Math.max(1, Math.floor(bb / 2));
    }
    if (Number.isFinite(Number(patch.startingStack))) {
      this.config.startingStack = Math.max(this.config.bigBlind * 10, Math.min(100000, Math.floor(Number(patch.startingStack))));
    }
    if (Number.isFinite(Number(patch.turnTimeoutSec))) {
      this.config.turnTimeoutMs = Math.max(10, Math.min(120, Math.floor(Number(patch.turnTimeoutSec)))) * 1000;
    }
    this.addLog(`房主更新盲注为 ${this.config.smallBlind}/${this.config.bigBlind}`);
    this.touch();
    return { ok: true };
  }

  isBettingStreet() {
    return this.street === 'preflop' || this.street === 'flop' || this.street === 'turn' || this.street === 'river';
  }

  seatedPlayers() {
    const out = [];
    for (let i = 0; i < MAX_SEATS; i++) {
      const pid = this.seats[i];
      if (pid) {
        const p = this.players.get(pid);
        if (p) out.push(p);
      }
    }
    return out;
  }

  eligibleToStartPlayers() {
    return this.seatedPlayers().filter(p => p.chips > 0 && !p.sittingOut);
  }

  activeInHandPlayers() {
    return this.seatedPlayers().filter(p => p.inHand && !p.folded);
  }

  canActPlayers() {
    return this.seatedPlayers().filter(p => p.inHand && !p.folded && !p.allIn);
  }

  nextSeatMatching(fromSeat, predicate) {
    for (let offset = 1; offset <= MAX_SEATS; offset++) {
      const s = (fromSeat + offset + MAX_SEATS) % MAX_SEATS;
      const pid = this.seats[s];
      if (!pid) continue;
      const p = this.players.get(pid);
      if (p && predicate(p)) return s;
    }
    return -1;
  }

  startHand(requesterId = null) {
    if (requesterId && requesterId !== this.hostId) {
      return { error: '只有房主可以手动开始' };
    }
    if (this.isBettingStreet()) return { error: '当前手牌尚未结束' };

    const eligible = this.eligibleToStartPlayers();
    if (eligible.length < 2) {
      this.street = 'waiting';
      this.turnSeat = -1;
      this.turnDeadline = 0;
      this.nextHandAt = 0;
      return { error: '至少需要 2 名有筹码的玩家才能开局' };
    }

    this.handNumber++;
    this.deck = shuffleDeck(createDeck(), this.rng);
    this.community = [];
    this.lastShowdown = null;
    this.nextHandAt = 0;

    for (const p of this.seatedPlayers()) {
      const plays = p.chips > 0 && !p.sittingOut;
      p.inHand = plays;
      p.folded = false;
      p.allIn = false;
      p.hole = plays ? [this.deck.pop(), this.deck.pop()] : [];
      p.streetBet = 0;
      p.totalContribution = 0;
      p.actedThisStreet = false;
      p.lastAction = '';
    }

    // Rotate dealer button clockwise among players in hand
    const startSearch = this.dealerSeat >= 0 ? this.dealerSeat : MAX_SEATS - 1;
    this.dealerSeat = this.nextSeatMatching(startSearch, p => p.inHand);

    const headsUp = eligible.length === 2;
    if (headsUp) {
      // Official Heads-Up rule: Dealer posts Small Blind, other posts Big Blind.
      this.sbSeat = this.dealerSeat;
      this.bbSeat = this.nextSeatMatching(this.dealerSeat, p => p.inHand);
    } else {
      this.sbSeat = this.nextSeatMatching(this.dealerSeat, p => p.inHand);
      this.bbSeat = this.nextSeatMatching(this.sbSeat, p => p.inHand);
    }

    this.street = 'preflop';
    this.currentBet = 0;
    this.lastFullRaiseSize = this.config.bigBlind;
    this.minRaise = this.config.bigBlind;

    this.postBlind(this.sbSeat, this.config.smallBlind, '小盲');
    this.postBlind(this.bbSeat, this.config.bigBlind, '大盲');
    // Ensure preflop currentBet is at least bigBlind if BB posted full, or actual max blind
    this.currentBet = Math.max(
      this.players.get(this.seats[this.sbSeat]).streetBet,
      this.players.get(this.seats[this.bbSeat]).streetBet
    );
    this.minRaise = this.config.bigBlind;

    this.addLog(`--- 第 ${this.handNumber} 手开始（盲注 ${this.config.smallBlind}/${this.config.bigBlind}） ---`);

    // Check if everyone (or all but 1) is already all-in from blinds
    const canAct = this.canActPlayers();
    if (canAct.length <= 1 && this.activeInHandPlayers().every(p => p.allIn || p.streetBet >= this.currentBet)) {
      this.runoutToShowdown();
      this.touch();
      return { ok: true };
    }

    // Preflop first to act: in heads-up SB (dealer) acts first; in 3+ player left of BB acts first
    const firstFrom = headsUp ? this.bbSeat : this.bbSeat;
    const firstTurn = this.nextSeatMatching(firstFrom, p => p.inHand && !p.folded && !p.allIn);
    this.setTurn(firstTurn);
    this.touch();
    return { ok: true };
  }

  postBlind(seat, amount, label) {
    const p = this.players.get(this.seats[seat]);
    const paid = Math.min(amount, p.chips);
    p.chips -= paid;
    p.streetBet += paid;
    p.totalContribution += paid;
    if (p.chips === 0) p.allIn = true;
    p.lastAction = `${label} ${paid}`;
  }

  setTurn(seat) {
    this.turnSeat = seat;
    if (seat === -1) {
      this.turnDeadline = 0;
      return;
    }
    const p = this.players.get(this.seats[seat]);
    const ms = p && !p.connected ? this.config.disconnectedTimeoutMs : this.config.turnTimeoutMs;
    this.turnDeadline = ms > 0 ? Date.now() + ms : 0;
  }

  getLegalActions(playerId) {
    if (!this.isBettingStreet()) return null;
    const p = this.players.get(playerId);
    if (!p || p.seat !== this.turnSeat || !p.inHand || p.folded || p.allIn) return null;

    const toCall = Math.max(0, this.currentBet - p.streetBet);
    const maxBet = p.streetBet + p.chips; // total streetBet if all-in
    const canCheck = toCall === 0;
    const canCall = toCall > 0;
    const callAmount = Math.min(toCall, p.chips);

    // Can raise only if player has chips beyond toCall AND betting hasn't been closed by a short all-in
    // If player already acted and currentBet hasn't increased by a full raise since, standard rule still lets them call/fold;
    // since we reset actedThisStreet on full raises only, !p.actedThisStreet means raising is open!
    const canRaise = p.chips > toCall && !p.actedThisStreet;
    const minRaiseTo = Math.min(maxBet, this.currentBet + Math.max(this.minRaise, this.config.bigBlind));

    return {
      canFold: true,
      canCheck,
      canCall,
      callAmount,
      canRaise,
      minRaiseTo,
      maxRaiseTo: maxBet,
      currentBet: this.currentBet,
      pot: this.totalPot(),
    };
  }

  handleAction(playerId, action = {}) {
    if (!this.isBettingStreet()) return { error: '当前不在下注阶段' };
    const p = this.players.get(playerId);
    if (!p) return { error: '玩家不在房间中' };

    // Idempotency guard against network retries / double-clicks
    if (action.actionId) {
      if (p.recentActionIds.includes(action.actionId)) {
        return { ok: true, duplicate: true };
      }
      p.recentActionIds.push(action.actionId);
      if (p.recentActionIds.length > 50) p.recentActionIds.shift();
    }

    if (p.seat !== this.turnSeat) return { error: '还没轮到你行动' };
    const legal = this.getLegalActions(playerId);
    if (!legal) return { error: '当前无法行动' };

    const type = action.type;
    if (type === 'fold') {
      p.folded = true;
      p.actedThisStreet = true;
      p.lastAction = '弃牌';
      this.addLog(`${p.name} 弃牌`);
    } else if (type === 'check') {
      if (!legal.canCheck) return { error: '当前需要跟注，不能过牌' };
      p.actedThisStreet = true;
      p.lastAction = '过牌';
      this.addLog(`${p.name} 过牌`);
    } else if (type === 'call') {
      if (!legal.canCall) return { error: '当前无需跟注，请过牌' };
      const paid = legal.callAmount;
      p.chips -= paid;
      p.streetBet += paid;
      p.totalContribution += paid;
      p.actedThisStreet = true;
      if (p.chips === 0) {
        p.allIn = true;
        p.lastAction = `全下 ${p.streetBet}`;
        this.addLog(`${p.name} 跟注全下（共 ${p.streetBet}）`);
      } else {
        p.lastAction = `跟注 ${paid}`;
        this.addLog(`${p.name} 跟注 ${paid}`);
      }
    } else if (type === 'raise' || type === 'allin') {
      let targetBet = type === 'allin' ? legal.maxRaiseTo : Math.floor(Number(action.amount));
      if (!Number.isFinite(targetBet)) return { error: '无效的加注金额' };

      if (type === 'allin' && !legal.canRaise) {
        // Short stack all-in that is <= currentBet behaves as a call all-in
        const paid = p.chips;
        p.chips = 0;
        p.streetBet += paid;
        p.totalContribution += paid;
        p.allIn = true;
        p.actedThisStreet = true;
        p.lastAction = `全下 ${p.streetBet}`;
        this.addLog(`${p.name} 全下（共 ${p.streetBet}）`);
      } else {
        if (!legal.canRaise) return { error: '本轮加注已封顶，只能跟注或弃牌' };
        if (targetBet > legal.maxRaiseTo) targetBet = legal.maxRaiseTo;
        if (targetBet < legal.minRaiseTo && targetBet < legal.maxRaiseTo) {
          return { error: `最小加注到 ${legal.minRaiseTo}` };
        }
        if (targetBet <= this.currentBet) {
          return { error: '加注额必须大于当前最高注' };
        }

        const prevBet = this.currentBet;
        const delta = targetBet - p.streetBet;
        p.chips -= delta;
        p.streetBet = targetBet;
        p.totalContribution += delta;
        if (p.chips === 0) p.allIn = true;

        const raiseIncrement = targetBet - prevBet;
        const isFullRaise = raiseIncrement >= this.minRaise || prevBet === 0;
        this.currentBet = targetBet;

        if (isFullRaise) {
          this.minRaise = Math.max(this.config.bigBlind, raiseIncrement);
          this.lastFullRaiseSize = this.minRaise;
          // Reopen action for all other active non-all-in players
          for (const other of this.seatedPlayers()) {
            if (other.id !== p.id && other.inHand && !other.folded && !other.allIn) {
              other.actedThisStreet = false;
            }
          }
        }
        p.actedThisStreet = true;

        if (p.allIn) {
          p.lastAction = `全下 ${p.streetBet}`;
          this.addLog(`${p.name} 全下到 ${p.streetBet}`);
        } else {
          const verb = prevBet === 0 ? '下注' : '加注到';
          p.lastAction = `${verb} ${p.streetBet}`;
          this.addLog(`${p.name} ${verb} ${p.streetBet}`);
        }
      }
    } else {
      return { error: `未知操作: ${type}` };
    }

    const alive = this.activeInHandPlayers();
    if (alive.length <= 1) {
      this.finishByFold();
    } else {
      this.advanceAfterAction(p.seat);
    }

    this.touch();
    return { ok: true };
  }

  advanceAfterAction(fromSeat) {
    const needToAct = this.nextSeatMatching(
      fromSeat,
      p => p.inHand && !p.folded && !p.allIn && (!p.actedThisStreet || p.streetBet < this.currentBet)
    );

    if (needToAct !== -1) {
      this.setTurn(needToAct);
      return;
    }

    // Current street betting is complete -> advance street
    this.advanceStreet();
  }

  advanceStreet() {
    for (const p of this.seatedPlayers()) {
      p.streetBet = 0;
      p.actedThisStreet = false;
      if (p.inHand && !p.folded && !p.allIn) p.lastAction = '';
    }
    this.currentBet = 0;
    this.minRaise = this.config.bigBlind;
    this.lastFullRaiseSize = this.config.bigBlind;

    if (this.street === 'preflop') {
      this.street = 'flop';
      this.community.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
      this.addLog(`翻牌：${this.community.join(' ')}`);
    } else if (this.street === 'flop') {
      this.street = 'turn';
      this.community.push(this.deck.pop());
      this.addLog(`转牌：${this.community[3]}`);
    } else if (this.street === 'turn') {
      this.street = 'river';
      this.community.push(this.deck.pop());
      this.addLog(`河牌：${this.community[4]}`);
    } else if (this.street === 'river') {
      this.finishByShowdown();
      return;
    }

    // If fewer than 2 players can still bet (everyone else all-in), auto-runout remaining board!
    if (this.canActPlayers().length < 2) {
      this.runoutToShowdown();
      return;
    }

    const firstTurn = this.nextSeatMatching(this.dealerSeat, p => p.inHand && !p.folded && !p.allIn);
    this.setTurn(firstTurn);
  }

  runoutToShowdown() {
    while (this.community.length < 5) {
      this.community.push(this.deck.pop());
    }
    this.addLog(`全下亮牌，公共牌：${this.community.join(' ')}`);
    this.finishByShowdown();
  }

  totalPot() {
    let sum = 0;
    for (const p of this.players.values()) sum += p.totalContribution;
    return sum;
  }

  computePots() {
    const contributors = [...this.players.values()].filter(p => p.totalContribution > 0);
    const levels = [...new Set(contributors.map(p => p.totalContribution))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0;

    for (const level of levels) {
      const slice = level - prev;
      if (slice <= 0) continue;
      let amount = 0;
      const eligible = [];
      for (const p of contributors) {
        if (p.totalContribution >= level) {
          amount += slice;
          if (p.inHand && !p.folded) eligible.push(p.id);
        }
      }
      if (amount > 0) {
        // Merge consecutive pots with identical eligible sets
        const prevPot = pots[pots.length - 1];
        const key = eligible.slice().sort().join(',');
        if (prevPot && prevPot._key === key) {
          prevPot.amount += amount;
        } else {
          pots.push({ amount, eligible, _key: key });
        }
      }
      prev = level;
    }
    return pots.map(({ amount, eligible }) => ({ amount, eligible }));
  }

  finishByFold() {
    const winner = this.activeInHandPlayers()[0];
    const pot = this.totalPot();
    const payouts = [];
    if (winner && pot > 0) {
      winner.chips += pot;
      payouts.push({
        potIndex: 0,
        amount: pot,
        winners: [{ id: winner.id, name: winner.name, share: pot, handName: '对手全部弃牌' }],
      });
      this.addLog(`${winner.name} 赢得底池 ${pot}（对手弃牌）`);
    }

    this.street = 'showdown';
    this.turnSeat = -1;
    this.turnDeadline = 0;
    this.nextHandAt = Date.now() + this.config.showdownDelayMs;
    this.lastShowdown = {
      byFold: true,
      payouts,
      revealed: {},
    };
  }

  finishByShowdown() {
    const alive = this.activeInHandPlayers();
    const evals = new Map();
    const revealed = {};
    for (const p of alive) {
      const ev = evaluateBest([...p.hole, ...this.community]);
      evals.set(p.id, ev);
      revealed[p.id] = { hole: p.hole.slice(), handName: ev.name, bestCards: ev.cards };
    }

    const pots = this.computePots();
    const payouts = [];

    for (let i = 0; i < pots.length; i++) {
      const pot = pots[i];
      if (!pot.eligible.length) continue;

      let bestScore = -1;
      let winIds = [];
      for (const pid of pot.eligible) {
        const sc = evals.get(pid)?.score ?? -1;
        if (sc > bestScore) {
          bestScore = sc;
          winIds = [pid];
        } else if (sc === bestScore) {
          winIds.push(pid);
        }
      }

      // Order winners clockwise from left of dealer for odd chip distribution
      winIds.sort((a, b) => {
        const sa = (this.players.get(a).seat - this.dealerSeat - 1 + MAX_SEATS) % MAX_SEATS;
        const sb = (this.players.get(b).seat - this.dealerSeat - 1 + MAX_SEATS) % MAX_SEATS;
        return sa - sb;
      });

      const baseShare = Math.floor(pot.amount / winIds.length);
      let remainder = pot.amount - baseShare * winIds.length;
      const winList = [];

      for (const pid of winIds) {
        const extra = remainder > 0 ? 1 : 0;
        if (remainder > 0) remainder--;
        const share = baseShare + extra;
        const wp = this.players.get(pid);
        wp.chips += share;
        const handName = evals.get(pid).name;
        winList.push({ id: pid, name: wp.name, share, handName });
      }

      payouts.push({ potIndex: i, amount: pot.amount, winners: winList });
      const potLabel = i === 0 ? '主池' : `边池${i}`;
      const summary = winList.map(w => `${w.name}(${w.handName}) +${w.share}`).join('，');
      this.addLog(`${potLabel}(${pot.amount})：${summary}`);
    }

    this.street = 'showdown';
    this.turnSeat = -1;
    this.turnDeadline = 0;
    this.nextHandAt = Date.now() + this.config.showdownDelayMs;
    this.lastShowdown = {
      byFold: false,
      payouts,
      revealed,
    };
  }

  // Periodic tick driven by server (every ~500ms): handles timeouts, auto next-hand, and bot turns
  tick(now = Date.now()) {
    let changed = false;

    if (this.isBettingStreet() && this.turnSeat !== -1) {
      const pid = this.seats[this.turnSeat];
      const p = pid ? this.players.get(pid) : null;
      if (!p) {
        this.advanceAfterAction(this.turnSeat);
        this.touch();
        return true;
      }

      if (p.isBot) {
        // Bots act after a short human-readable delay (~650ms)
        if (!p._botThinkUntil) {
          p._botThinkUntil = now + 650;
        } else if (now >= p._botThinkUntil) {
          p._botThinkUntil = 0;
          this.actAsBot(p);
          return true;
        }
      } else if (this.turnDeadline && now >= this.turnDeadline) {
        const legal = this.getLegalActions(p.id);
        if (legal) {
          const autoType = legal.canCheck ? 'check' : 'fold';
          this.addLog(`${p.name} 超时自动${autoType === 'check' ? '过牌' : '弃牌'}`);
          this.handleAction(p.id, { type: autoType });
          return true;
        }
      }
    }

    if (this.street === 'showdown' && this.nextHandAt && now >= this.nextHandAt) {
      // Auto rebuy bots if busted so practice sessions continue smoothly
      for (const p of this.seatedPlayers()) {
        if (p.isBot && p.chips === 0) p.chips = this.config.startingStack;
      }
      if (this.eligibleToStartPlayers().length >= 2) {
        this.startHand();
      } else {
        this.street = 'waiting';
        this.nextHandAt = 0;
        this.touch();
      }
      changed = true;
    }

    return changed;
  }

  actAsBot(bot) {
    const legal = this.getLegalActions(bot.id);
    if (!legal) return;
    const ev = evaluateBest([...bot.hole, ...this.community]);
    const r = this.rng();
    const strength = ev.category; // 0..9

    if (legal.canCheck) {
      if ((strength >= 2 || (strength === 1 && r < 0.35) || r < 0.12) && legal.canRaise) {
        const raiseTo = Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo, Math.floor(legal.pot * 0.5)));
        this.handleAction(bot.id, { type: 'raise', amount: raiseTo });
      } else {
        this.handleAction(bot.id, { type: 'check' });
      }
      return;
    }

    const cheap = legal.callAmount <= this.config.bigBlind * 2 || legal.callAmount <= bot.chips * 0.18;
    if (strength >= 3 && legal.canRaise && r < 0.6) {
      const raiseTo = Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo, Math.floor(legal.currentBet * 2.2)));
      this.handleAction(bot.id, { type: 'raise', amount: raiseTo });
    } else if (strength >= 1 || cheap || r < 0.25) {
      this.handleAction(bot.id, { type: 'call' });
    } else {
      this.handleAction(bot.id, { type: 'fold' });
    }
  }

  // Produce a player-safe snapshot (never leaks other players' hidden hole cards!)
  serializeFor(viewerId) {
    const now = Date.now();
    const viewer = viewerId ? this.players.get(viewerId) : null;
    const showAll = this.street === 'showdown' && this.lastShowdown && !this.lastShowdown.byFold;

    const seats = this.seats.map((pid, idx) => {
      if (!pid) return null;
      const p = this.players.get(pid);
      if (!p) return null;

      let hole = null;
      if (p.inHand && p.hole.length === 2) {
        if (p.id === viewerId) {
          hole = p.hole.slice();
        } else if (showAll && !p.folded) {
          hole = p.hole.slice();
        } else {
          hole = ['??', '??'];
        }
      }

      return {
        seat: idx,
        id: p.id,
        name: p.name,
        isBot: p.isBot,
        isHost: p.id === this.hostId,
        connected: p.connected,
        chips: p.chips,
        inHand: p.inHand,
        folded: p.folded,
        allIn: p.allIn,
        streetBet: p.streetBet,
        totalContribution: p.totalContribution,
        lastAction: p.lastAction,
        hole,
      };
    });

    let myHandHint = null;
    if (viewer && viewer.inHand && !viewer.folded && viewer.hole.length === 2) {
      myHandHint = evaluateBest([...viewer.hole, ...this.community]).name;
    }

    return {
      seq: this.seq,
      serverTime: now,
      roomCode: this.roomCode,
      hostId: this.hostId,
      selfId: viewerId,
      config: this.config,
      handNumber: this.handNumber,
      street: this.street,
      community: this.community.slice(),
      pot: this.totalPot(),
      pots: this.computePots(),
      currentBet: this.currentBet,
      dealerSeat: this.dealerSeat,
      sbSeat: this.sbSeat,
      bbSeat: this.bbSeat,
      turnSeat: this.turnSeat,
      turnRemainingMs: this.turnDeadline ? Math.max(0, this.turnDeadline - now) : 0,
      turnTotalMs: this.turnSeat !== -1 && this.seats[this.turnSeat] && !this.players.get(this.seats[this.turnSeat])?.connected
        ? this.config.disconnectedTimeoutMs
        : this.config.turnTimeoutMs,
      nextHandInMs: this.nextHandAt ? Math.max(0, this.nextHandAt - now) : 0,
      seats,
      legalActions: viewerId ? this.getLegalActions(viewerId) : null,
      myHandHint,
      lastShowdown: this.lastShowdown,
      logs: this.logs.slice(-14),
      chat: this.chat.slice(-15),
    };
  }
}
