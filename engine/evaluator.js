// Exact 5-to-7-card Texas Hold'em hand evaluator.
// Cards are encoded as strings like "As", "Td", "7h", "2c" (rank: 2-9,T,J,Q,K,A; suit: s,h,d,c).

export const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
export const SUITS = ['s', 'h', 'd', 'c'];

const RANK_VAL = Object.fromEntries(RANKS.map((r, i) => [r, i + 2])); // 2..14
const BASE = 15;
const POW = [1, BASE, BASE ** 2, BASE ** 3, BASE ** 4, BASE ** 5];

export const CATEGORY_NAMES = [
  '高牌',
  '一对',
  '两对',
  '三条',
  '顺子',
  '同花',
  '葫芦',
  '四条',
  '同花顺',
  '皇家同花顺',
];

export function createDeck() {
  const deck = [];
  for (const s of SUITS) {
    for (const r of RANKS) deck.push(r + s);
  }
  return deck;
}

export function shuffleDeck(deck, rng = Math.random) {
  const arr = deck.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function encodeScore(cat, tiebreakers) {
  let score = cat * POW[5];
  for (let i = 0; i < 5; i++) {
    score += (tiebreakers[i] || 0) * POW[4 - i];
  }
  return score;
}

export function evaluate5(cards) {
  const ranks = new Array(5);
  const suits = new Array(5);
  const counts = new Map();

  for (let i = 0; i < 5; i++) {
    const c = cards[i];
    const rv = RANK_VAL[c[0]];
    ranks[i] = rv;
    suits[i] = c[1];
    counts.set(rv, (counts.get(rv) || 0) + 1);
  }

  const isFlush = suits[0] === suits[1] && suits[1] === suits[2] && suits[2] === suits[3] && suits[3] === suits[4];

  // Sort unique groups by (count desc, rank desc)
  const groups = [...counts.entries()].sort((a, b) => (b[1] - a[1]) || (b[0] - a[0]));

  let isStraight = false;
  let straightHigh = 0;
  if (groups.length === 5) {
    const sorted = groups.map(g => g[0]); // descending
    if (sorted[0] - sorted[4] === 4) {
      isStraight = true;
      straightHigh = sorted[0];
    } else if (sorted[0] === 14 && sorted[1] === 5 && sorted[2] === 4 && sorted[3] === 3 && sorted[4] === 2) {
      // Wheel: A-2-3-4-5
      isStraight = true;
      straightHigh = 5;
    }
  }

  let cat = 0;
  let tb;

  if (isStraight && isFlush) {
    cat = straightHigh === 14 ? 9 : 8;
    tb = [straightHigh, 0, 0, 0, 0];
  } else if (groups[0][1] === 4) {
    cat = 7;
    tb = [groups[0][0], groups[1][0], 0, 0, 0];
  } else if (groups[0][1] === 3 && groups[1][1] === 2) {
    cat = 6;
    tb = [groups[0][0], groups[1][0], 0, 0, 0];
  } else if (isFlush) {
    cat = 5;
    tb = groups.map(g => g[0]);
  } else if (isStraight) {
    cat = 4;
    tb = [straightHigh, 0, 0, 0, 0];
  } else if (groups[0][1] === 3) {
    cat = 3;
    tb = [groups[0][0], groups[1][0], groups[2][0], 0, 0];
  } else if (groups[0][1] === 2 && groups[1][1] === 2) {
    cat = 2;
    tb = [groups[0][0], groups[1][0], groups[2][0], 0, 0];
  } else if (groups[0][1] === 2) {
    cat = 1;
    tb = [groups[0][0], groups[1][0], groups[2][0], groups[3][0], 0];
  } else {
    cat = 0;
    tb = groups.map(g => g[0]);
  }

  return {
    category: cat,
    name: CATEGORY_NAMES[cat],
    score: encodeScore(cat, tb),
    cards: cards.slice(),
  };
}

// Evaluates the best 5-card hand from 5..7 cards (or returns a quick pair/high-card label for 2..4 cards).
export function evaluateBest(cards) {
  const n = cards.length;
  if (n < 5) {
    const counts = new Map();
    for (const c of cards) {
      const rv = RANK_VAL[c[0]];
      counts.set(rv, (counts.get(rv) || 0) + 1);
    }
    const groups = [...counts.entries()].sort((a, b) => (b[1] - a[1]) || (b[0] - a[0]));
    if (groups[0]?.[1] === 4) return { category: 7, name: '四条', score: 0, cards: cards.slice() };
    if (groups[0]?.[1] === 3) return { category: 3, name: '三条', score: 0, cards: cards.slice() };
    if (groups[0]?.[1] === 2 && groups[1]?.[1] === 2) return { category: 2, name: '两对', score: 0, cards: cards.slice() };
    if (groups[0]?.[1] === 2) return { category: 1, name: '一对', score: 0, cards: cards.slice() };
    return { category: 0, name: '高牌', score: 0, cards: cards.slice() };
  }
  if (n === 5) return evaluate5(cards);

  let best = null;
  const pick = new Array(5);
  for (let a = 0; a < n - 4; a++) {
    pick[0] = cards[a];
    for (let b = a + 1; b < n - 3; b++) {
      pick[1] = cards[b];
      for (let c = b + 1; c < n - 2; c++) {
        pick[2] = cards[c];
        for (let d = c + 1; d < n - 1; d++) {
          pick[3] = cards[d];
          for (let e = d + 1; e < n; e++) {
            pick[4] = cards[e];
            const res = evaluate5(pick);
            if (!best || res.score > best.score) best = res;
          }
        }
      }
    }
  }
  return best;
}
