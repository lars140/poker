import type { Difficulty } from "./bot";
import type { Change } from "./ranked";
import type { VariantId } from "./variants";

// Sit & Go tournament rules shared by the Room (server) and the UI: everybody starts with the same stack, blinds rise
// every few hands, players are eliminated when their chips are gone and the finishing place decides the rating.

export interface Entrant {
  uid: string;
  name: string;
  /** Set for bots; their level decides how well they play. */
  bot?: Difficulty;
}

export interface TournamentSpec {
  kind: "training" | "ranked";
  stack: number;
  /** Blinds go up after this many hands. */
  handsPerLevel: number;
  turnSeconds: number;
  firstHandDelayMs: number;
  betweenHandsMs: number;
  entrants: Entrant[];
}

export interface Placing {
  uid: string;
  name: string;
  /** 1 = winner. */
  place: number;
  bot: boolean;
}

export interface TournamentState {
  spec: TournamentSpec;
  level: number;
  handsInLevel: number;
  places: Placing[];
  finished: boolean;
  /** Last hand whose eliminations were processed. */
  processed: number;
  /** True once the result was handed to the ranking service. */
  reported: boolean;
  /** Rating changes, set when the ranking service has processed the result. */
  outcome: Change[] | null;
}

export interface TournamentView {
  kind: TournamentSpec["kind"];
  level: number;
  smallBlind: number;
  bigBlind: number;
  nextBigBlind: number;
  handsLeftInLevel: number;
  alive: number;
  total: number;
  places: Placing[];
  finished: boolean;
  outcome: Change[] | null;
  startStack: number;
}

export interface TournamentResult {
  kind: TournamentSpec["kind"];
  roomId: string;
  variant: VariantId;
  places: Placing[];
}

/** Big-blind multiples of the starting big blind per level. After the table the blinds grow by half each level. */
const MULTIPLIERS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48];

/** Blinds of a level. The first big blind is 1/40 of the starting stack (40 big blinds deep). */
export function blindsForLevel(stack: number, level: number) {
  const base = Math.max(2, Math.round(stack / 40 / 2) * 2);
  const multiplier = level < MULTIPLIERS.length ? MULTIPLIERS[level] : MULTIPLIERS.at(-1)! * 1.5 ** (level - MULTIPLIERS.length + 1);
  const bigBlind = Math.max(2, Math.round((base * multiplier) / 2) * 2);
  return { smallBlind: bigBlind / 2, bigBlind };
}

export interface Busted {
  uid: string;
  name: string;
  bot: boolean;
  /** Chips at the start of the hand in which the player went out. */
  startStack: number;
  seat: number;
}

/**
 * Places for players who went out in the same hand: the one who started the hand with fewer chips finishes lower;
 * equal stacks are decided by seat (later seat finishes lower). `alive` is the number of players still in before the hand
 * results are applied, so the first (worst) of them gets place `alive`.
 */
export function bustPlaces(busted: Busted[], alive: number): Placing[] {
  const worstFirst = busted.slice().sort((a, b) => a.startStack - b.startStack || b.seat - a.seat);
  return worstFirst.map((b, i) => ({ uid: b.uid, name: b.name, place: alive - i, bot: b.bot }));
}

export function ordinal(n: number): string {
  const lastTwo = n % 100;
  const suffix = lastTwo >= 11 && lastTwo <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix}`;
}

const BOT_NAMES = ["Ava", "Leo", "Mia", "Noah", "Zoe", "Finn", "Ida", "Max", "Lou", "Kai"];

/** One human against five bots of mixed (gentle) strength: Training is for learning the basics. */
export function trainingEntrants(human: { uid: string; name: string }, pick: (n: number) => number): Entrant[] {
  const names = BOT_NAMES.slice();
  const bots: Entrant[] = (["easy", "easy", "easy", "medium", "medium"] as const).map((bot, i) => {
    const name = names.splice(pick(names.length), 1)[0];
    return { uid: `bot-${i + 1}`, name, bot };
  });
  const all: Entrant[] = [{ uid: human.uid, name: human.name }, ...bots];
  // Random seat for the human, the bots keep their relative order.
  const seat = pick(all.length);
  const [h, ...rest] = all;
  rest.splice(seat, 0, h);
  return rest;
}

export const TRAINING_SPEC = { stack: 2000, handsPerLevel: 6, turnSeconds: 25, firstHandDelayMs: 4000, betweenHandsMs: 3000 } as const;
export const RANKED_SPEC = { stack: 2000, handsPerLevel: 5, turnSeconds: 25, firstHandDelayMs: 15000, betweenHandsMs: 4500 } as const;
