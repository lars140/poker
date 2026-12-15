import type { PlayerMeta } from "./avatar";
import { HIDDEN, type Card } from "./cards";
import { computePots, legalActions, rulesOf, type HandResult, type LegalActions, type LogEntry, type Pot, type TableConfig, type TableState } from "./engine";

// What one player is allowed to see. The server sends only this; the deck never leaves the engine.

export interface SeatView {
  index: number;
  id: string;
  name: string;
  stack: number;
  isBot?: boolean;
  sittingOut: boolean;
  inHand: boolean;
  /** Own cards, revealed cards at showdown, otherwise HIDDEN placeholders. */
  cards: Card[];
  bet: number;
  folded: boolean;
  allIn: boolean;
  lastAction?: string;
  /** Ranking and picture of a human player (see avatar.ts); absent for bots and in practice tables. */
  rank?: number;
  rating?: number;
  av?: string;
}

export interface TableView {
  config: TableConfig;
  seats: (SeatView | null)[];
  viewerSeat: number | null;
  hand: null | {
    number: number;
    stage: string;
    phase: "bet" | "draw" | "complete";
    board: Card[];
    button: number;
    smallBlindSeat: number;
    bigBlindSeat: number;
    currentBet: number;
    toAct: number;
    pots: Pot[];
    totalPot: number;
    log: LogEntry[];
    result?: HandResult;
  };
  /** Only present when it is the viewer's turn. */
  legal: LegalActions | null;
}

export function viewFor(state: TableState, viewerSeat: number | null, meta?: Record<string, PlayerMeta>): TableView {
  const hand = state.hand;
  return {
    config: state.config,
    viewerSeat,
    seats: state.seats.map((s, index) => {
      if (!s) return null;
      const visible = index === viewerSeat || s.revealed;
      // Own-property lookup only: a player id like "__proto__" must not reach Object.prototype.
      const m = !s.isBot && meta && Object.hasOwn(meta, s.id) ? meta[s.id] : undefined;
      return {
        index, id: s.id, name: s.name, stack: s.stack, isBot: s.isBot, sittingOut: s.sittingOut, inHand: s.inHand,
        cards: visible ? s.cards : s.cards.map(() => HIDDEN),
        bet: s.bet, folded: s.folded, allIn: s.allIn, lastAction: s.lastAction,
        ...(m ? { rank: m.rank, rating: m.rating, av: m.av } : {}),
      };
    }),
    hand: hand && {
      number: hand.number,
      stage: rulesOf(state).stages[hand.stageIndex].name,
      phase: hand.phase,
      board: hand.board,
      button: hand.button,
      smallBlindSeat: hand.smallBlindSeat,
      bigBlindSeat: hand.bigBlindSeat,
      currentBet: hand.currentBet,
      toAct: hand.toAct,
      pots: computePots(state.seats),
      totalPot: state.seats.reduce((sum, s) => sum + (s?.committed ?? 0), 0),
      log: hand.log,
      result: hand.result,
    },
    legal: viewerSeat === null ? null : legalActions(state, viewerSeat),
  };
}

export interface HandSummary {
  number: number;
  variant: string;
  board: Card[];
  /** Cards of the viewer and of everyone shown at showdown. */
  shown: { seat: number; name: string; cards: Card[]; hand?: string }[];
  log: LogEntry[];
  winners: { seat: number; name: string; amount: number; hand?: string }[];
  totalPot: number;
}

/** History entry for a finished hand, from one player's point of view. */
export function summarize(view: TableView): HandSummary | null {
  const hand = view.hand;
  if (!hand || hand.phase !== "complete" || !hand.result) return null;
  const nameOf = (i: number) => view.seats[i]?.name ?? `Seat ${i + 1}`;
  const handName = (i: number) => hand.result!.hands.find((h) => h.seat === i)?.name;
  return {
    number: hand.number,
    variant: view.config.variant,
    board: hand.board,
    shown: view.seats.flatMap((s) =>
      s && s.inHand && !s.cards.includes("xx") ? [{ seat: s.index, name: s.name, cards: s.cards, hand: handName(s.index) }] : [],
    ),
    log: hand.log,
    winners: hand.result.winnings.map((w) => ({ seat: w.seat, name: nameOf(w.seat), amount: w.amount, hand: handName(w.seat) })),
    totalPot: hand.totalPot,
  };
}
