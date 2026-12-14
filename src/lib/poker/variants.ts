import type { Card, DeckKind } from "./cards";
import { bestOfAny, bestOmaha, describeScore, SHORT_DECK, STANDARD, type HandRules } from "./evaluate";

export type BettingStructure = "no-limit" | "pot-limit" | "fixed-limit";

export interface Stage {
  name: string;
  kind: "bet" | "draw";
  /** Community cards dealt when the stage starts. */
  deal?: number;
  /** Fixed-limit only: this stage uses the big bet (2 × big blind). */
  bigBet?: boolean;
}

/**
 * Everything that differs between poker variants. The table engine (engine.ts) is variant-agnostic;
 * adding a variant means adding one object to VARIANTS.
 */
export interface VariantRules {
  id: VariantId;
  name: string;
  short: string;
  description: string;
  betting: BettingStructure;
  deck: DeckKind;
  holeCards: number;
  stages: Stage[];
  /** Ante as a multiple of the big blind, posted by the button only ("button") or by everyone ("all"). */
  ante?: { who: "button" | "all"; bigBlinds: number };
  handRules: HandRules;
  /** Score of the best hand (higher wins), or -1 if not enough cards yet. */
  evaluate(hole: readonly Card[], board: readonly Card[]): number;
  describe(score: number): string;
}

export type VariantId = "nlhe" | "plo" | "lhe" | "short-deck" | "five-card-draw";

const HOLDEM_STAGES: Stage[] = [
  { name: "Preflop", kind: "bet" },
  { name: "Flop", kind: "bet", deal: 3 },
  { name: "Turn", kind: "bet", deal: 1, bigBet: true },
  { name: "River", kind: "bet", deal: 1, bigBet: true },
];

const holdemStyle = (rules: HandRules) => ({
  handRules: rules,
  evaluate: (hole: readonly Card[], board: readonly Card[]) => bestOfAny([...hole, ...board], rules),
  describe: (score: number) => describeScore(score, rules),
});

export const VARIANTS: Record<VariantId, VariantRules> = {
  nlhe: {
    id: "nlhe", name: "No-Limit Texas Hold'em", short: "NLHE",
    description: "Two hole cards, five community cards, bet any amount.",
    betting: "no-limit", deck: "standard", holeCards: 2, stages: HOLDEM_STAGES,
    ...holdemStyle(STANDARD),
  },
  plo: {
    id: "plo", name: "Pot-Limit Omaha", short: "PLO",
    description: "Four hole cards — use exactly two of them with three from the board. Max bet is the pot.",
    betting: "pot-limit", deck: "standard", holeCards: 4, stages: HOLDEM_STAGES,
    handRules: STANDARD,
    evaluate: (hole, board) => bestOmaha(hole, board, STANDARD),
    describe: (score) => describeScore(score, STANDARD),
  },
  lhe: {
    id: "lhe", name: "Limit Hold'em", short: "LHE",
    description: "Hold'em with fixed bet sizes: small bets preflop and flop, big bets on turn and river. Four bets cap.",
    betting: "fixed-limit", deck: "standard", holeCards: 2, stages: HOLDEM_STAGES,
    ...holdemStyle(STANDARD),
  },
  "short-deck": {
    id: "short-deck", name: "Short Deck (6+) Hold'em", short: "6+",
    description: "36-card deck without 2–5. Flush beats full house, trips beat a straight, A-6-7-8-9 is a straight. Button ante.",
    betting: "no-limit", deck: "short", holeCards: 2, stages: HOLDEM_STAGES,
    ante: { who: "button", bigBlinds: 1 },
    ...holdemStyle(SHORT_DECK),
  },
  "five-card-draw": {
    id: "five-card-draw", name: "Five-Card Draw", short: "Draw",
    description: "Five private cards, one betting round, swap up to five cards, final betting round.",
    betting: "no-limit", deck: "standard", holeCards: 5,
    stages: [
      { name: "Pre-draw", kind: "bet" },
      { name: "Draw", kind: "draw" },
      { name: "Post-draw", kind: "bet", bigBet: true },
    ],
    handRules: STANDARD,
    evaluate: (hole) => bestOfAny(hole, STANDARD),
    describe: (score) => describeScore(score, STANDARD),
  },
};

export const VARIANT_LIST: VariantRules[] = Object.values(VARIANTS);
export const isVariantId = (v: unknown): v is VariantId => typeof v === "string" && v in VARIANTS;

/** Blinds derived from the starting stack: 100 big blinds deep, rounded to a clean number. */
export function blindsFor(startingStack: number) {
  const bigBlind = Math.max(2, Math.round(startingStack / 100 / 2) * 2);
  return { smallBlind: bigBlind / 2, bigBlind };
}
