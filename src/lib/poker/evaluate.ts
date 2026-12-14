import { rankOf, suitOf, type Card } from "./cards";

// Hand categories (what the hand *is*). How they rank against each other depends on the variant:
// in Short Deck a flush beats a full house and three of a kind beats a straight.
export const HIGH_CARD = 0, PAIR = 1, TWO_PAIR = 2, TRIPS = 3, STRAIGHT = 4, FLUSH = 5, FULL_HOUSE = 6, QUADS = 7, STRAIGHT_FLUSH = 8;

const STANDARD_ORDER = [0, 1, 2, 3, 4, 5, 6, 7, 8];
//                    HC P  2P 3K ST FL FH 4K SF
const SHORT_ORDER = [0, 1, 2, 4, 3, 6, 5, 7, 8];

export interface HandRules {
  /** Short Deck (6+): A-6-7-8-9 is the lowest straight, flush > full house, trips > straight. */
  short: boolean;
}

export const STANDARD: HandRules = { short: false };
export const SHORT_DECK: HandRules = { short: true };

const BASE = 15;
const CATEGORY_UNIT = BASE ** 5;

/**
 * Score of exactly five cards; higher is better. Layout: strength(category) * 15^5 + up to five tie-break ranks.
 * Two scores from the same rules compare directly.
 */
export function score5(cards: readonly Card[], rules: HandRules = STANDARD): number {
  const counts = new Array<number>(15).fill(0);
  const ranks: number[] = [];
  let flush = true;
  const suit = suitOf(cards[0]);
  for (const card of cards) {
    const r = rankOf(card);
    counts[r]++;
    ranks.push(r);
    if (suitOf(card) !== suit) flush = false;
  }

  // Distinct ranks ordered by (count desc, rank desc).
  const groups: number[] = [];
  for (let r = 14; r >= 2; r--) if (counts[r]) groups.push(r);
  groups.sort((a, b) => counts[b] - counts[a] || b - a);

  let straightHigh = 0;
  if (groups.length === 5) {
    const sorted = ranks.slice().sort((a, b) => b - a);
    if (sorted[0] - sorted[4] === 4) straightHigh = sorted[0];
    // Wheel: A-2-3-4-5 (standard) or A-6-7-8-9 (short deck), the ace plays low.
    else if (sorted[0] === 14) {
      const low = rules.short ? 5 : 1;
      if (sorted[1] - low === 4 && sorted[4] === low + 1) straightHigh = sorted[1];
    }
  }

  let category: number;
  let tiebreak: number[];
  if (straightHigh && flush) [category, tiebreak] = [STRAIGHT_FLUSH, [straightHigh]];
  else if (counts[groups[0]] === 4) [category, tiebreak] = [QUADS, groups];
  else if (counts[groups[0]] === 3 && counts[groups[1]] === 2) [category, tiebreak] = [FULL_HOUSE, groups];
  else if (flush) [category, tiebreak] = [FLUSH, groups];
  else if (straightHigh) [category, tiebreak] = [STRAIGHT, [straightHigh]];
  else if (counts[groups[0]] === 3) [category, tiebreak] = [TRIPS, groups];
  else if (counts[groups[0]] === 2 && counts[groups[1]] === 2) [category, tiebreak] = [TWO_PAIR, groups];
  else if (counts[groups[0]] === 2) [category, tiebreak] = [PAIR, groups];
  else [category, tiebreak] = [HIGH_CARD, groups];

  const order = rules.short ? SHORT_ORDER : STANDARD_ORDER;
  let score = order[category] * CATEGORY_UNIT;
  for (let i = 0; i < 5; i++) score += (tiebreak[i] ?? 0) * BASE ** (4 - i);
  return score;
}

function combinations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const pick = (start: number, acc: number[]) => {
    if (acc.length === k) return void out.push(acc.slice());
    for (let i = start; i < n; i++) {
      acc.push(i);
      pick(i + 1, acc);
      acc.pop();
    }
  };
  pick(0, []);
  return out;
}

const comboCache = new Map<string, number[][]>();
function combos(n: number, k: number) {
  const key = `${n}/${k}`;
  let c = comboCache.get(key);
  if (!c) comboCache.set(key, (c = combinations(n, k)));
  return c;
}

/** Best five-card score out of any 5+ cards (Hold'em, Short Deck, Draw). -1 if fewer than five cards. */
export function bestOfAny(cards: readonly Card[], rules: HandRules = STANDARD): number {
  if (cards.length < 5) return -1;
  if (cards.length === 5) return score5(cards, rules);
  let best = -1;
  const five: Card[] = new Array(5);
  for (const combo of combos(cards.length, 5)) {
    for (let i = 0; i < 5; i++) five[i] = cards[combo[i]];
    const s = score5(five, rules);
    if (s > best) best = s;
  }
  return best;
}

/** Omaha: exactly two hole cards and exactly three board cards. -1 if the board has fewer than three cards. */
export function bestOmaha(hole: readonly Card[], board: readonly Card[], rules: HandRules = STANDARD): number {
  if (board.length < 3 || hole.length < 2) return -1;
  let best = -1;
  const five: Card[] = new Array(5);
  for (const h of combos(hole.length, 2)) {
    for (const b of combos(board.length, 3)) {
      five[0] = hole[h[0]]; five[1] = hole[h[1]];
      five[2] = board[b[0]]; five[3] = board[b[1]]; five[4] = board[b[2]];
      const s = score5(five, rules);
      if (s > best) best = s;
    }
  }
  return best;
}

const SINGULAR = ["", "", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Jack", "Queen", "King", "Ace"];
const PLURAL = ["", "", "Twos", "Threes", "Fours", "Fives", "Sixes", "Sevens", "Eights", "Nines", "Tens", "Jacks", "Queens", "Kings", "Aces"];

export const CATEGORY_NAMES = ["High Card", "Pair", "Two Pair", "Three of a Kind", "Straight", "Flush", "Full House", "Four of a Kind", "Straight Flush"];

/** Decodes a score into its category (HIGH_CARD..STRAIGHT_FLUSH) and tie-break ranks. */
export function decodeScore(score: number, rules: HandRules = STANDARD) {
  const strength = Math.floor(score / CATEGORY_UNIT);
  const order = rules.short ? SHORT_ORDER : STANDARD_ORDER;
  const category = order.indexOf(strength);
  const ranks: number[] = [];
  let rest = score % CATEGORY_UNIT;
  for (let i = 4; i >= 0; i--) {
    ranks.push(Math.floor(rest / BASE ** i));
    rest %= BASE ** i;
  }
  return { category, ranks };
}

/** "Full House, Kings over Sevens", "Two Pair, Aces and Nines", "Straight, Ten high"… */
export function describeScore(score: number, rules: HandRules = STANDARD): string {
  if (score < 0) return "";
  const { category, ranks: [a, b] } = decodeScore(score, rules);
  switch (category) {
    case STRAIGHT_FLUSH: return a === 14 ? "Royal Flush" : `Straight Flush, ${SINGULAR[a]} high`;
    case QUADS: return `Four of a Kind, ${PLURAL[a]}`;
    case FULL_HOUSE: return `Full House, ${PLURAL[a]} over ${PLURAL[b]}`;
    case FLUSH: return `Flush, ${SINGULAR[a]} high`;
    case STRAIGHT: return `Straight, ${SINGULAR[a]} high`;
    case TRIPS: return `Three of a Kind, ${PLURAL[a]}`;
    case TWO_PAIR: return `Two Pair, ${PLURAL[a]} and ${PLURAL[b]}`;
    case PAIR: return `Pair of ${PLURAL[a]}`;
    default: return `${SINGULAR[a]} high`;
  }
}
