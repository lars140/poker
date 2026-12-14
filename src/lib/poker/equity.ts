import { buildDeck, seededRng, type Card, type Rng } from "./cards";
import type { VariantRules } from "./variants";

/**
 * Monte Carlo equity of `hole` against `opponents` random hands, given the visible board.
 * Only uses cards the player can actually see — bots never peek at the deck.
 * Returns the share of the pot won on average (ties count proportionally), 0..1.
 */
export function estimateEquity(
  rules: VariantRules,
  hole: readonly Card[],
  board: readonly Card[],
  opponents: number,
  samples: number,
  rng: Rng = seededRng(Date.now()),
): number {
  if (opponents <= 0) return 1;
  const known = new Set([...hole, ...board]);
  const rest = buildDeck(rules.deck).filter((c) => !known.has(c));
  const boardSize = rules.stages.reduce((n, s) => n + (s.deal ?? 0), 0);
  const missing = boardSize - board.length;
  const need = missing + opponents * rules.holeCards;
  if (need > rest.length) return 1 / (opponents + 1);

  let total = 0;
  const pool = rest.slice();
  for (let s = 0; s < samples; s++) {
    // Partial Fisher–Yates: only shuffle the cards we need.
    for (let i = 0; i < need; i++) {
      const j = i + rng(pool.length - i);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const fullBoard = missing > 0 ? [...board, ...pool.slice(0, missing)] : (board as Card[]);
    const mine = rules.evaluate(hole, fullBoard);
    let ties = 1;
    let lost = false;
    for (let o = 0; o < opponents; o++) {
      const start = missing + o * rules.holeCards;
      const theirs = rules.evaluate(pool.slice(start, start + rules.holeCards), fullBoard);
      if (theirs > mine) { lost = true; break; }
      if (theirs === mine) ties++;
    }
    if (!lost) total += 1 / ties;
  }
  return total / samples;
}

/** Share of the final pot a call must win to break even. */
export const potOdds = (toCall: number, pot: number) => (toCall > 0 ? toCall / (pot + toCall) : 0);
