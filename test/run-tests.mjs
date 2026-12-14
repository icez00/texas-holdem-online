import assert from 'node:assert/strict';
import { evaluateBest, evaluate5 } from '../engine/evaluator.js';
import { PokerTable } from '../engine/table.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

// 1. Hand evaluator tests
test('evaluator: all 10 categories strictly ordered', () => {
  const hands = [
    ['As', 'Kd', '9c', '6h', '2s'], // high card
    ['As', 'Ad', '9c', '6h', '2s'], // pair
    ['As', 'Ad', '9c', '9h', '2s'], // two pair
    ['As', 'Ad', 'Ac', '6h', '2s'], // trips
    ['5s', '4d', '3c', '2h', 'As'], // wheel straight
    ['6s', '5d', '4c', '3h', '2s'], // 6-high straight
    ['As', 'Js', '9s', '6s', '2s'], // flush
    ['Ks', 'Kd', 'Kc', '2h', '2s'], // full house
    ['7s', '7d', '7c', '7h', '2s'], // quads
    ['9s', '8s', '7s', '6s', '5s'], // straight flush
    ['As', 'Ks', 'Qs', 'Js', 'Ts'], // royal flush
  ];
  const evals = hands.map(h => evaluate5(h));
  assert.equal(evals[0].name, '高牌');
  assert.equal(evals[4].name, '顺子');
  assert.equal(evals[10].name, '皇家同花顺');
  for (let i = 1; i < evals.length; i++) {
    assert.ok(evals[i].score > evals[i - 1].score, `Expected ${evals[i].name} > ${evals[i - 1].name}`);
  }
});

test('evaluator: 7-card best hand picks flush over two pair & handles tie', () => {
  const flush7 = evaluateBest(['Ah', 'Kh', '2c', '9h', '5h', 'Kd', '3h']);
  assert.equal(flush7.name, '同花');
  const tieA = evaluateBest(['As', 'Kd', 'Qc', 'Jh', 'Ts', '2c', '3d']);
  const tieB = evaluateBest(['Ah', 'Ks', 'Qd', 'Jc', 'Th', '4s', '5c']);
  assert.equal(tieA.score, tieB.score);
});

// 2. Heads-up blinds & turn order
test('table: heads-up dealer posts SB, acts first preflop & last postflop', () => {
  const t = new PokerTable('HU01', { smallBlind: 10, bigBlind: 20, startingStack: 1000, rng: mulberry32(42) });
  const p1 = t.join({ name: 'Alice' }).player;
  const p2 = t.join({ name: 'Bob' }).player;
  const res = t.startHand(p1.id);
  assert.equal(res.ok, true);
  assert.equal(t.sbSeat, t.dealerSeat);
  assert.notEqual(t.bbSeat, t.dealerSeat);
  // Preflop: SB/Dealer acts first
  assert.equal(t.turnSeat, t.sbSeat);

  // SB calls, BB checks -> flop
  const sbId = t.seats[t.sbSeat];
  const bbId = t.seats[t.bbSeat];
  assert.equal(t.handleAction(sbId, { type: 'call' }).ok, true);
  assert.equal(t.turnSeat, t.bbSeat);
  assert.equal(t.handleAction(bbId, { type: 'check' }).ok, true);
  assert.equal(t.street, 'flop');
  assert.equal(t.community.length, 3);
  // Postflop: BB acts first, Dealer acts last
  assert.equal(t.turnSeat, t.bbSeat);
});

// 3. Side pots & uncalled all-in excess
test('table: 3-player side pots computed and awarded accurately', () => {
  const t = new PokerTable('SP01', { smallBlind: 10, bigBlind: 20, startingStack: 1000, rng: mulberry32(99) });
  const a = t.join({ name: 'Short' }).player;
  const b = t.join({ name: 'Mid' }).player;
  const c = t.join({ name: 'Big' }).player;
  a.chips = 100;
  b.chips = 300;
  c.chips = 600;
  const totalBefore = a.chips + b.chips + c.chips;

  assert.equal(t.startHand(a.id).ok, true);
  // Everyone pushes all-in
  for (let safety = 0; safety < 10 && t.isBettingStreet(); safety++) {
    const pid = t.seats[t.turnSeat];
    const r = t.handleAction(pid, { type: 'allin' });
    assert.equal(r.ok, true, r.error);
  }
  assert.equal(t.street, 'showdown');
  assert.equal(t.community.length, 5);
  assert.equal(a.chips + b.chips + c.chips, totalBefore, 'Chips must be strictly conserved');
  // Big stack must at least recover uncalled 300 excess
  assert.ok(c.chips >= 300, `Big stack should keep at least 300 uncalled chips, got ${c.chips}`);
});

// 4. Privacy & Reconnection & Idempotency
test('table: hole cards stay private, actionId deduplicates, token reconnects cleanly', () => {
  const t = new PokerTable('PR01', { smallBlind: 10, bigBlind: 20, startingStack: 1000, rng: mulberry32(7) });
  const j1 = t.join({ name: 'A' });
  const j2 = t.join({ name: 'B' });
  t.startHand(j1.player.id);

  const viewA = t.serializeFor(j1.player.id);
  const seatA = viewA.seats.find(s => s && s.id === j1.player.id);
  const seatB = viewA.seats.find(s => s && s.id === j2.player.id);
  assert.ok(seatA.hole[0] !== '??' && seatA.hole[1] !== '??');
  assert.deepEqual(seatB.hole, ['??', '??']);

  // Disconnect and reconnect with token
  t.markDisconnected(j1.player.id);
  assert.equal(j1.player.connected, false);
  const rec = t.join({ name: 'A', token: j1.player.token });
  assert.equal(rec.reconnected, true);
  assert.equal(rec.player.id, j1.player.id);
  assert.equal(rec.player.connected, true);

  // Action deduplication
  const actor = t.seats[t.turnSeat];
  const r1 = t.handleAction(actor, { type: 'call', actionId: 'act-1' });
  const r2 = t.handleAction(actor, { type: 'call', actionId: 'act-1' });
  assert.equal(r1.ok, true);
  assert.equal(r2.duplicate, true);
});

// 5. Multi-hand bot simulation verifying chip conservation and zero deadlocks
test('table: 25-hand 4-bot stress simulation conserves chips without deadlock', () => {
  const t = new PokerTable('SIM1', { smallBlind: 10, bigBlind: 20, startingStack: 1000, rng: mulberry32(2026) });
  for (let i = 0; i < 4; i++) t.join({ name: `Bot${i}`, isBot: true });
  let totalChips = 4000;
  let now = Date.now();

  for (let hand = 0; hand < 25; hand++) {
    for (const p of t.seatedPlayers()) {
      if (p.chips === 0) {
        p.chips = 1000;
        totalChips += 1000;
      }
    }
    const s = t.startHand();
    assert.equal(s.ok, true, s.error);
    let guard = 0;
    while (t.isBettingStreet() && guard < 200) {
      now += 700;
      t.tick(now);
      guard++;
    }
    assert.equal(t.street, 'showdown', `Hand ${hand + 1} did not reach showdown`);
    const sum = t.seatedPlayers().reduce((acc, p) => acc + p.chips, 0);
    assert.equal(sum, totalChips, `Chip mismatch on hand ${hand + 1}: ${sum} != ${totalChips}`);
  }
});

console.log(`\nAll ${passed} unit tests passed!`);
