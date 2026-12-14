import { rankOf, suitOf, type Card, type Rng } from "./cards";
import { legalActions, rulesOf, totalPot, type Action, type LegalActions, type TableState } from "./engine";
import { estimateEquity, potOdds } from "./equity";
import { decodeScore, HIGH_CARD, PAIR, score5, STRAIGHT, TRIPS, TWO_PAIR } from "./evaluate";

export type Difficulty = "easy" | "medium" | "hard";

export const DIFFICULTIES: { id: Difficulty; label: string; description: string }[] = [
  { id: "easy", label: "Easy", description: "Loose and passive: calls a lot, rarely raises." },
  { id: "medium", label: "Medium", description: "Plays hand strength and pot odds." },
  { id: "hard", label: "Hard", description: "Uses position, tighter ranges, value sizing and the occasional bluff." },
];

const SAMPLES: Record<Difficulty, number> = { easy: 80, medium: 200, hard: 350 };

/** Realistic "thinking" pause in ms: quick for easy decisions, longer for big ones. */
export function thinkingTime(state: TableState, seatIndex: number, rng: Rng): number {
  const legal = legalActions(state, seatIndex);
  const big = legal && legal.toCall > (state.seats[seatIndex]?.stack ?? 0) * 0.3;
  return 600 + rng(900) + (big ? 700 + rng(800) : 0);
}

/** Picks an action for a bot. Uses only the bot's own cards and the public board. */
export function botDecide(state: TableState, seatIndex: number, difficulty: Difficulty, rng: Rng): Action {
  const legal = legalActions(state, seatIndex);
  const hand = state.hand;
  const seat = state.seats[seatIndex];
  if (!legal || !hand || !seat) throw new Error("Bot asked to act out of turn.");
  if (hand.phase === "draw") return { type: "draw", discard: chooseDiscards(seat.cards, difficulty, rng) };

  const rules = rulesOf(state);
  const opponents = state.seats.filter((s, i) => i !== seatIndex && s?.inHand && !s.folded).length;
  const samples = Math.round(SAMPLES[difficulty] / (rules.holeCards >= 4 ? 3 : 1));
  let equity = estimateEquity(rules, seat.cards, hand.board, opponents, samples, rng);
  const random = () => rng(10_000) / 10_000;
  if (difficulty === "easy") equity = Math.min(1, Math.max(0, equity + (random() - 0.5) * 0.2));

  // 1.0 = an average hand against this many opponents.
  const strength = equity * (opponents + 1);
  const pot = legal.pot;
  const odds = potOdds(legal.toCall, pot);
  const bb = state.config.bigBlind;
  const preflop = hand.stageIndex === 0;
  const lastStage = hand.stageIndex === rules.stages.length - 1;

  const sized = (fraction: number): Action => {
    const r = legal.raise!;
    const target = Math.round(hand.currentBet + fraction * (pot + legal.toCall));
    let to = Math.min(r.max, Math.max(r.min, target));
    if (to >= legal.allInTo * 0.85) to = r.max; // don't leave a silly remainder behind
    return { type: r.isBet ? "bet" : "raise", to };
  };
  const passive = (): Action => (legal.canCheck ? { type: "check" } : { type: "fold" });
  const call = (): Action => (legal.canCheck ? { type: "check" } : { type: "call" });

  if (difficulty === "easy") {
    if (legal.raise && strength > 1.9 && random() < 0.35) return sized(0.5);
    if (legal.canCheck) return legal.raise && strength > 1.4 && random() < 0.15 ? sized(0.4) : { type: "check" };
    // Calls almost anything that is not a huge bet.
    const huge = legal.toCall > seat.stack * 0.5 + bb * 5;
    if (huge) return equity > odds ? call() : passive();
    return equity > odds * 0.55 || random() < 0.25 ? call() : passive();
  }

  if (difficulty === "medium") {
    if (legal.raise && strength > 1.6) return sized(strength > 2.2 ? 1 : 0.65);
    if (legal.canCheck) return legal.raise && strength > 1.25 && random() < 0.5 ? sized(0.5) : { type: "check" };
    if (preflop && legal.toCall <= bb && strength > 0.85) return call();
    return equity >= odds + 0.04 ? call() : passive();
  }

  // Hard: position, tighter ranges, mixed sizing, bluffs and slow-plays.
  const lateness = positionFactor(state, seatIndex); // 0 = early, 1 = button
  const threshold = 1 - 0.15 * lateness;
  const facingBigBet = legal.toCall > pot * 0.6;

  if (legal.raise && strength > 1.9) {
    if (!preflop && !lastStage && legal.canCheck && random() < 0.15) return { type: "check" }; // slow-play, check-raise later
    return sized(0.55 + random() * 0.5);
  }
  if (legal.raise && strength > 1.45 * threshold && !facingBigBet) return sized(preflop ? 0.75 : 0.6);

  if (legal.canCheck) {
    // Bluff when few opponents are left and position allows, more often on the river.
    const bluffChance = (opponents <= 2 ? 0.12 : 0.03) + (lastStage ? 0.06 : 0) + 0.06 * lateness;
    if (legal.raise && !preflop && random() < bluffChance) return sized(0.5 + random() * 0.25);
    return { type: "check" };
  }
  if (preflop) {
    if (strength >= 1.15 * threshold) return call();
    if (legal.toCall <= bb && strength > 0.95 * threshold) return call();
    return passive();
  }
  // Ranges of players who bet are stronger than random: demand a margin, more against big bets.
  const margin = facingBigBet ? 0.1 : 0.05;
  if (equity >= odds + margin) return call();
  // Occasional float/bluff-raise with position.
  if (legal.raise && !lastStage && lateness > 0.6 && opponents === 1 && random() < 0.06) return sized(0.8);
  return passive();
}

/** 0 for the first seat to act after the button, 1 for the button. */
function positionFactor(state: TableState, seatIndex: number): number {
  const hand = state.hand!;
  const n = state.seats.length;
  const active = state.seats.flatMap((s, i) => (s?.inHand && !s.folded ? [i] : []));
  if (active.length <= 1) return 1;
  const distance = (i: number) => (i - hand.button - 1 + 2 * n) % n;
  const ordered = active.sort((a, b) => distance(a) - distance(b));
  return ordered.indexOf(seatIndex) / (ordered.length - 1);
}

/** Five-Card Draw: which card positions to throw away. */
export function chooseDiscards(cards: readonly Card[], difficulty: Difficulty, rng: Rng): number[] {
  const { category } = decodeScore(score5(cards));
  if (category >= STRAIGHT) return []; // straight or better: stand pat
  const counts = new Map<number, number>();
  for (const c of cards) counts.set(rankOf(c), (counts.get(rankOf(c)) ?? 0) + 1);
  const indexes = cards.map((_, i) => i);
  const throwAllBut = (keep: (c: Card) => boolean) => indexes.filter((i) => !keep(cards[i]));

  if (category === TRIPS || category === TWO_PAIR) return throwAllBut((c) => counts.get(rankOf(c))! >= 2);

  if (difficulty !== "easy") {
    // Four to a flush: draw one.
    const bySuit = new Map<string, number>();
    for (const c of cards) bySuit.set(suitOf(c), (bySuit.get(suitOf(c)) ?? 0) + 1);
    const flushSuit = [...bySuit].find(([, n]) => n === 4)?.[0];
    if (flushSuit && category === HIGH_CARD && (difficulty === "hard" || rng(2) === 0)) return throwAllBut((c) => suitOf(c) === flushSuit);
    // Open-ended four to a straight (hard only).
    if (difficulty === "hard" && category === HIGH_CARD) {
      const ranks = [...new Set(cards.map(rankOf))].sort((a, b) => a - b);
      for (let i = 0; i + 3 < ranks.length; i++) {
        if (ranks[i + 3] - ranks[i] === 3 && ranks[i + 3] < 14) {
          const run = new Set(ranks.slice(i, i + 4));
          const keep = new Set<number>();
          return indexes.filter((k) => {
            const r = rankOf(cards[k]);
            if (run.has(r) && !keep.has(r)) { keep.add(r); return false; }
            return true;
          });
        }
      }
    }
  }
  if (category === PAIR) {
    const pairRank = [...counts].find(([, n]) => n === 2)![0];
    // Hard keeps an ace kicker with a low pair sometimes.
    const aceKicker = difficulty === "hard" && pairRank < 11 && counts.has(14) && rng(3) === 0;
    return throwAllBut((c) => rankOf(c) === pairRank || (aceKicker && rankOf(c) === 14));
  }
  // Nothing: keep the highest card (two with hard if they are A+K/Q), draw the rest.
  const sorted = indexes.slice().sort((a, b) => rankOf(cards[b]) - rankOf(cards[a]));
  const keepTwo = difficulty === "hard" && rankOf(cards[sorted[0]]) === 14 && rankOf(cards[sorted[1]]) >= 12;
  const keep = new Set(sorted.slice(0, keepTwo ? 2 : 1));
  return indexes.filter((i) => !keep.has(i));
}

/** Training-mode helper for the human seat: hand name, equity and pot odds. */
export function insight(state: TableState, seatIndex: number, rng: Rng) {
  const hand = state.hand;
  const seat = state.seats[seatIndex];
  if (!hand || hand.phase === "complete" || !seat?.inHand || seat.folded) return null;
  const rules = rulesOf(state);
  const opponents = state.seats.filter((s, i) => i !== seatIndex && s?.inHand && !s.folded).length;
  const score = rules.evaluate(seat.cards, hand.board);
  const legal: LegalActions | null = legalActions(state, seatIndex);
  const toCall = legal?.toCall ?? Math.max(0, Math.min(hand.currentBet - seat.bet, seat.stack));
  return {
    handName: score >= 0 ? rules.describe(score) : null,
    equity: estimateEquity(rules, seat.cards, hand.board, opponents, rules.holeCards >= 4 ? 300 : 800, rng),
    opponents,
    toCall,
    potOdds: potOdds(toCall, totalPot(state)),
  };
}

