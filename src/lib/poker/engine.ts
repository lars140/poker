import { buildDeck, secureRng, shuffle, type Card, type Rng } from "./cards";
import { VARIANTS, type VariantId, type VariantRules } from "./variants";

// The table engine shared by the bot mode (browser) and the PvP server (Durable Object).
// State is plain JSON. Every exported function that changes state returns a new object and never mutates its input.

export interface TableConfig {
  variant: VariantId;
  maxSeats: number;
  smallBlind: number;
  bigBlind: number;
  /** Tournament table: nobody can sit out, everybody with chips is dealt in. */
  tournament?: boolean;
}

export interface Seat {
  id: string;
  name: string;
  stack: number;
  isBot?: boolean;
  sittingOut: boolean;
  // Per-hand state (reset by startHand).
  inHand: boolean;
  cards: Card[];
  /** Chips put in during the current betting round. */
  bet: number;
  /** Chips put in during the whole hand (antes, blinds, bets). Basis for side pots. */
  committed: number;
  folded: boolean;
  allIn: boolean;
  /** Acted in the current betting/draw round. */
  acted: boolean;
  /** The bet level right after this seat's last action this round (null = has not acted). Used for re-raise rights. */
  lastLevel: number | null;
  /** Cards shown at showdown. */
  revealed: boolean;
  /** Chips at the start of the current hand, before antes and blinds (decides tournament places for simultaneous busts). */
  startStack?: number;
  lastAction?: string;
}

export type Action =
  | { type: "fold" }
  | { type: "check" }
  | { type: "call" }
  | { type: "bet"; to: number }
  | { type: "raise"; to: number }
  | { type: "allin" }
  | { type: "draw"; discard: number[] };

export interface LogEntry {
  stage: string;
  seat: number;
  name: string;
  action: string;
  amount?: number;
}

export interface Pot {
  amount: number;
  eligible: number[];
}

export interface PotResult extends Pot {
  winners: number[];
  /** Chips each winner received from this pot, same order as winners. */
  shares: number[];
}

export interface HandResult {
  showdown: boolean;
  pots: PotResult[];
  /** Total won per seat (net of nothing — the gross amount pushed to the seat). */
  winnings: { seat: number; amount: number }[];
  /** Hand names of every seat that reached showdown. */
  hands: { seat: number; score: number; name: string }[];
}

export interface HandState {
  number: number;
  stageIndex: number;
  phase: "bet" | "draw" | "complete";
  deck: Card[];
  discards: Card[];
  board: Card[];
  button: number;
  smallBlindSeat: number;
  bigBlindSeat: number;
  currentBet: number;
  /** Size of the last full raise this round (NL/PL), or the fixed increment (limit). */
  minRaise: number;
  /** Bets and full raises this round, the big blind counts as one (fixed-limit cap). */
  raises: number;
  toAct: number;
  log: LogEntry[];
  result?: HandResult;
}

export interface TableState {
  config: TableConfig;
  seats: (Seat | null)[];
  button: number;
  handCount: number;
  hand: HandState | null;
}

export class PokerError extends Error {}

export const FIXED_LIMIT_CAP = 4;

const clone = <T>(value: T): T => structuredClone(value);
export const rulesOf = (state: TableState): VariantRules => VARIANTS[state.config.variant];

export function createTable(config: TableConfig): TableState {
  if (!Number.isInteger(config.maxSeats) || config.maxSeats < 2 || config.maxSeats > 10) throw new PokerError("A table has 2 to 10 seats.");
  if (!(config.bigBlind > 0 && config.smallBlind > 0 && config.smallBlind <= config.bigBlind)) throw new PokerError("Invalid blinds.");
  return { config: { ...config }, seats: Array.from({ length: config.maxSeats }, () => null), button: -1, handCount: 0, hand: null };
}

function emptyHandFields() {
  return { inHand: false, cards: [], bet: 0, committed: 0, folded: false, allIn: false, acted: false, lastLevel: null, revealed: false, lastAction: undefined };
}

export function sitDown(state: TableState, seatIndex: number, player: { id: string; name: string; stack: number; isBot?: boolean }): TableState {
  if (seatIndex < 0 || seatIndex >= state.seats.length) throw new PokerError("No such seat.");
  if (state.seats[seatIndex]) throw new PokerError("That seat is taken.");
  if (state.seats.some((s) => s?.id === player.id)) throw new PokerError("You are already seated.");
  const next = clone(state);
  next.seats[seatIndex] = { id: player.id, name: player.name, stack: player.stack, isBot: player.isBot, sittingOut: false, ...emptyHandFields() };
  return next;
}

/** Removes a player. During a hand they are folded first; their committed chips stay in the pot. */
export function standUp(state: TableState, seatIndex: number, rng: Rng = secureRng): TableState {
  let next = state;
  const hand = state.hand;
  const seat = state.seats[seatIndex];
  if (!seat) return state;
  if (hand && hand.phase !== "complete" && seat.inHand && !seat.folded) {
    next = clone(state);
    const s = next.seats[seatIndex]!;
    s.folded = true;
    s.lastAction = "Fold";
    next.hand!.log.push({ stage: stageName(next), seat: seatIndex, name: s.name, action: "folds" });
    const toAct = next.hand!.toAct;
    // Search again from just before the current actor so the turn only moves if it was this player's.
    next = advance(next, rng, toAct === seatIndex ? seatIndex : toAct - 1);
  }
  next = next === state ? clone(state) : next;
  // Keep the seat object while the hand is running so pots can still reference its contributions.
  if (next.hand && next.hand.phase !== "complete" && next.seats[seatIndex]!.inHand) {
    next.seats[seatIndex]!.sittingOut = true;
    next.seats[seatIndex]!.id = `left:${next.seats[seatIndex]!.id}`;
  } else {
    next.seats[seatIndex] = null;
  }
  return next;
}

export function setSittingOut(state: TableState, seatIndex: number, sittingOut: boolean): TableState {
  const next = clone(state);
  const seat = next.seats[seatIndex];
  if (!seat) throw new PokerError("No such seat.");
  seat.sittingOut = sittingOut;
  return next;
}

export function setStack(state: TableState, seatIndex: number, stack: number): TableState {
  const next = clone(state);
  const seat = next.seats[seatIndex];
  if (!seat) throw new PokerError("No such seat.");
  if (next.hand && next.hand.phase !== "complete" && seat.inHand) throw new PokerError("Wait until the hand is over.");
  seat.stack = stack;
  return next;
}

/** Seats that would be dealt into the next hand. */
export const eligibleSeats = (state: TableState) =>
  state.seats.flatMap((s, i) => (s && (!s.sittingOut || state.config.tournament) && !s.id.startsWith("left:") && s.stack > 0 ? [i] : []));

/** Changes the blinds between hands (tournament levels). */
export function setBlinds(state: TableState, smallBlind: number, bigBlind: number): TableState {
  if (handInProgress(state)) throw new PokerError("Blinds can only change between hands.");
  const next = clone(state);
  next.config.smallBlind = smallBlind;
  next.config.bigBlind = bigBlind;
  return next;
}

export const canStartHand = (state: TableState) =>
  (!state.hand || state.hand.phase === "complete") && eligibleSeats(state).length >= 2;

export const handInProgress = (state: TableState) => !!state.hand && state.hand.phase !== "complete";

const stageName = (state: TableState) => (state.hand ? rulesOf(state).stages[state.hand.stageIndex].name : "");

/** Next seat index after `from` (clockwise) that satisfies `pred`, or -1. */
function nextSeat(state: TableState, from: number, pred: (seat: Seat, index: number) => boolean): number {
  const n = state.seats.length;
  for (let step = 1; step <= n; step++) {
    const i = (((from + step) % n) + n) % n;
    const s = state.seats[i];
    if (s && pred(s, i)) return i;
  }
  return -1;
}

function draw(hand: HandState, count: number, rng: Rng): Card[] {
  if (hand.deck.length < count) {
    // Only possible in Five-Card Draw with many players: reshuffle the discards, as in a live game.
    hand.deck = [...hand.deck, ...shuffle(hand.discards, rng)];
    hand.discards = [];
  }
  if (hand.deck.length < count) throw new PokerError("The deck ran out of cards.");
  return hand.deck.splice(0, count);
}

function pay(seat: Seat, amount: number, toPot: "bet" | "dead") {
  const paid = Math.min(amount, seat.stack);
  seat.stack -= paid;
  seat.committed += paid;
  if (toPot === "bet") seat.bet += paid;
  if (seat.stack === 0) seat.allIn = true;
  return paid;
}

export function startHand(state: TableState, rng: Rng = secureRng): TableState {
  if (!canStartHand(state)) throw new PokerError("At least two players with chips are needed to start a hand.");
  const next = clone(state);
  const rules = rulesOf(next);
  const { smallBlind, bigBlind } = next.config;

  // Clear seats of players who left during the previous hand.
  next.seats = next.seats.map((s) => (s && s.id.startsWith("left:") ? null : s));
  const players = eligibleSeats(next);
  next.seats.forEach((s, i) => {
    if (!s) return;
    Object.assign(s, emptyHandFields());
    s.inHand = players.includes(i);
    s.startStack = s.stack;
  });

  const inHand = (s: Seat) => s.inHand;
  next.button = nextSeat(next, next.button < 0 ? -1 : next.button, inHand);
  const headsUp = players.length === 2;
  // Heads-up the button posts the small blind and acts first preflop.
  const smallBlindSeat = headsUp ? next.button : nextSeat(next, next.button, inHand);
  const bigBlindSeat = nextSeat(next, smallBlindSeat, inHand);

  next.handCount += 1;
  const hand: HandState = {
    number: next.handCount, stageIndex: 0, phase: "bet",
    deck: shuffle(buildDeck(rules.deck), rng), discards: [], board: [],
    button: next.button, smallBlindSeat, bigBlindSeat,
    currentBet: 0, minRaise: bigBlind, raises: 1, toAct: -1, log: [],
  };
  next.hand = hand;
  const stage = rules.stages[0].name;

  if (rules.ante) {
    const amount = Math.max(1, Math.round(rules.ante.bigBlinds * bigBlind));
    const payers = rules.ante.who === "button" ? [next.button] : players;
    for (const i of payers) {
      const seat = next.seats[i]!;
      const paid = pay(seat, amount, "dead");
      hand.log.push({ stage, seat: i, name: seat.name, action: "posts ante", amount: paid });
    }
  }
  for (const [i, amount, label] of [[smallBlindSeat, smallBlind, "small blind"], [bigBlindSeat, bigBlind, "big blind"]] as const) {
    const seat = next.seats[i]!;
    const paid = pay(seat, amount, "bet");
    seat.lastAction = label === "small blind" ? "SB" : "BB";
    hand.log.push({ stage, seat: i, name: seat.name, action: `posts ${label}`, amount: paid });
  }
  hand.currentBet = Math.max(...players.map((i) => next.seats[i]!.bet));
  if (rules.betting === "fixed-limit") hand.minRaise = bigBlind;

  for (const i of players) next.seats[i]!.cards = draw(hand, rules.holeCards, rng);

  hand.toAct = bigBlindSeat; // advance() searches clockwise from here
  return advance(next, rng, bigBlindSeat);
}

export interface LegalActions {
  seat: number;
  /** Chips needed to call (capped by the stack). */
  toCall: number;
  canCheck: boolean;
  canCall: boolean;
  /** Raise/bet range as total bet for this round. null if raising is not allowed. */
  raise: { min: number; max: number; isBet: boolean } | null;
  /** Total bet this round when going all-in. */
  allInTo: number;
  /** Total of all chips in the pot right now (including this round's bets). */
  pot: number;
  /** Draw stage: how many cards may be exchanged (0 = not a draw stage). */
  maxDiscard: number;
}

export const totalPot = (state: TableState) => state.seats.reduce((sum, s) => sum + (s?.committed ?? 0), 0);

export function legalActions(state: TableState, seatIndex: number): LegalActions | null {
  const hand = state.hand;
  const seat = state.seats[seatIndex];
  if (!hand || hand.phase === "complete" || hand.toAct !== seatIndex || !seat) return null;
  const pot = totalPot(state);
  const allInTo = seat.bet + seat.stack;
  if (hand.phase === "draw") {
    return { seat: seatIndex, toCall: 0, canCheck: false, canCall: false, raise: null, allInTo, pot, maxDiscard: seat.cards.length };
  }
  const rules = rulesOf(state);
  const owed = Math.max(0, hand.currentBet - seat.bet);
  const toCall = Math.min(owed, seat.stack);

  let raise: LegalActions["raise"] = null;
  const contenders = state.seats.filter((s) => s?.inHand && !s.folded).length;
  const capped = rules.betting === "fixed-limit" && hand.raises >= FIXED_LIMIT_CAP && contenders > 2;
  // Someone else must still be able to respond to a raise.
  const othersWithChips = state.seats.some((s, i) => i !== seatIndex && s?.inHand && !s.folded && !s.allIn);
  const reopened = seat.lastLevel === null || hand.currentBet - seat.lastLevel >= hand.minRaise;
  if (seat.stack > owed && !capped && othersWithChips && reopened) {
    const minTo = hand.currentBet + hand.minRaise;
    let maxTo = allInTo;
    if (rules.betting === "pot-limit") maxTo = Math.min(allInTo, hand.currentBet + pot + owed);
    if (rules.betting === "fixed-limit") maxTo = Math.min(allInTo, minTo);
    raise = { min: Math.min(minTo, maxTo), max: maxTo, isBet: hand.currentBet === 0 };
  }
  return { seat: seatIndex, toCall, canCheck: owed === 0, canCall: owed > 0, raise, allInTo, pot, maxDiscard: 0 };
}

export function applyAction(state: TableState, seatIndex: number, action: Action, rng: Rng = secureRng): TableState {
  const legal = legalActions(state, seatIndex);
  if (!legal) throw new PokerError("It is not your turn.");
  const next = clone(state);
  const hand = next.hand!;
  const seat = next.seats[seatIndex]!;
  const stage = rulesOf(next).stages[hand.stageIndex].name;
  const log = (text: string, amount?: number) => hand.log.push({ stage, seat: seatIndex, name: seat.name, action: text, amount });

  if (hand.phase === "draw") {
    if (action.type !== "draw") throw new PokerError("Choose the cards you want to exchange.");
    const discard = [...new Set(action.discard)];
    if (discard.some((i) => !Number.isInteger(i) || i < 0 || i >= seat.cards.length)) throw new PokerError("Invalid card selection.");
    const kept = seat.cards.filter((_, i) => !discard.includes(i));
    hand.discards.push(...seat.cards.filter((_, i) => discard.includes(i)));
    seat.cards = [...kept, ...draw(hand, discard.length, rng)];
    seat.acted = true;
    seat.lastAction = discard.length ? `Draws ${discard.length}` : "Stands pat";
    log(discard.length ? `draws ${discard.length}` : "stands pat");
    return advance(next, rng, seatIndex);
  }

  const raiseTo = (to: number) => {
    const increase = to - hand.currentBet;
    pay(seat, to - seat.bet, "bet");
    if (increase >= hand.minRaise) {
      if (rulesOf(next).betting !== "fixed-limit") hand.minRaise = increase;
      hand.raises += 1;
    }
    hand.currentBet = Math.max(hand.currentBet, seat.bet);
  };

  switch (action.type) {
    case "fold":
      seat.folded = true;
      seat.lastAction = "Fold";
      log("folds");
      break;
    case "check":
      if (!legal.canCheck) throw new PokerError("You cannot check, there is a bet to call.");
      seat.lastAction = "Check";
      log("checks");
      break;
    case "call":
      if (!legal.canCall) throw new PokerError("There is nothing to call.");
      pay(seat, legal.toCall, "bet");
      seat.lastAction = seat.allIn ? "All-in" : "Call";
      log(seat.allIn ? "calls all-in" : "calls", legal.toCall);
      break;
    case "bet":
    case "raise": {
      const to = Math.floor(action.to);
      // legal.raise.min already drops to the all-in amount when the stack cannot cover a full raise.
      if (!legal.raise) throw new PokerError("You cannot raise now.");
      if (!(to >= legal.raise.min && to <= legal.raise.max)) throw new PokerError(`Bet between ${legal.raise.min} and ${legal.raise.max}.`);
      const isBet = hand.currentBet === 0;
      raiseTo(to);
      seat.lastAction = seat.allIn ? "All-in" : isBet ? "Bet" : "Raise";
      log(seat.allIn ? `${isBet ? "bets" : "raises to"} ${to} (all-in)` : isBet ? "bets" : "raises to", to);
      break;
    }
    case "allin": {
      const to = legal.allInTo;
      if (legal.raise && legal.raise.max === to) {
        raiseTo(to);
        log(`goes all-in for ${to}`, to);
      } else if (legal.canCall && legal.toCall === seat.stack) {
        pay(seat, legal.toCall, "bet");
        log("calls all-in", legal.toCall);
      } else throw new PokerError("All-in is not possible here (bet limit).");
      seat.lastAction = "All-in";
      break;
    }
    default:
      throw new PokerError("Unknown action.");
  }
  seat.acted = true;
  seat.lastLevel = hand.currentBet;
  return advance(next, rng, seatIndex);
}

/** Safe default when a player times out: check if possible, otherwise fold; stand pat in a draw. */
export function defaultAction(state: TableState, seatIndex: number): Action {
  const legal = legalActions(state, seatIndex);
  if (state.hand?.phase === "draw") return { type: "draw", discard: [] };
  return legal?.canCheck ? { type: "check" } : { type: "fold" };
}

const contenders = (state: TableState) => state.seats.flatMap((s, i) => (s?.inHand && !s.folded ? [i] : []));

function needsAction(state: TableState, seat: Seat): boolean {
  const hand = state.hand!;
  if (!seat.inHand || seat.folded) return false;
  if (hand.phase === "draw") return !seat.acted;
  if (seat.allIn) return false;
  const active = state.seats.filter((s) => s?.inHand && !s.folded && !s.allIn).length;
  if (seat.bet < hand.currentBet) return true;
  // Alone with chips and nothing to call: there is nobody left to bet against.
  if (active <= 1) return false;
  return !seat.acted;
}

/** Moves the hand forward after an action: next player, next stage, run-out, or showdown. Mutates `state`. */
function advance(state: TableState, rng: Rng, lastActor: number): TableState {
  const hand = state.hand!;
  const rules = rulesOf(state);
  for (;;) {
    const alive = contenders(state);
    if (alive.length === 1) return finish(state, false);

    const nextUp = nextSeat(state, lastActor, (s) => needsAction(state, s));
    if (nextUp >= 0) {
      hand.toAct = nextUp;
      return state;
    }
    // Round complete.
    if (hand.stageIndex === rules.stages.length - 1) return finish(state, true);

    hand.stageIndex += 1;
    const stage = rules.stages[hand.stageIndex];
    hand.phase = stage.kind;
    hand.currentBet = 0;
    hand.raises = 0;
    hand.minRaise = rules.betting === "fixed-limit" && stage.bigBet ? state.config.bigBlind * 2 : state.config.bigBlind;
    for (const s of state.seats) {
      if (!s?.inHand) continue;
      s.bet = 0;
      s.acted = false;
      s.lastLevel = null;
      if (!s.folded && !s.allIn) s.lastAction = undefined;
    }
    if (stage.deal) {
      hand.discards.push(...draw(hand, 1, rng)); // burn card
      hand.board.push(...draw(hand, stage.deal, rng));
    }
    lastActor = hand.button; // first to act is the first active seat left of the button
  }
}

/** Splits committed chips into main and side pots. */
export function computePots(seats: readonly (Seat | null)[]): Pot[] {
  const levels = [...new Set(seats.map((s) => s?.committed ?? 0).filter((c) => c > 0))].sort((a, b) => a - b);
  const pots: Pot[] = [];
  let previous = 0;
  for (const level of levels) {
    let amount = 0;
    const eligible: number[] = [];
    seats.forEach((s, i) => {
      if (!s) return;
      amount += Math.max(0, Math.min(s.committed, level) - previous);
      if (s.inHand && !s.folded && s.committed >= level) eligible.push(i);
    });
    previous = level;
    const last = pots[pots.length - 1];
    if (eligible.length === 0 && last) last.amount += amount; // only folded money at this level
    else if (last && last.eligible.join() === eligible.join()) last.amount += amount;
    else pots.push({ amount, eligible });
  }
  return pots;
}

function finish(state: TableState, showdown: boolean): TableState {
  const hand = state.hand!;
  const rules = rulesOf(state);
  const stage = rules.stages[hand.stageIndex].name;
  const pots = computePots(state.seats);
  const alive = contenders(state);
  // All-in run-outs need no special case: advance() deals the remaining streets before calling finish().

  const scores = new Map<number, number>();
  if (showdown) for (const i of alive) scores.set(i, rules.evaluate(state.seats[i]!.cards, hand.board));

  // Odd chips go to the first winner clockwise from the button.
  const n = state.seats.length;
  const distance = (i: number) => (i - hand.button - 1 + 2 * n) % n;
  const order = (a: number, b: number) => distance(a) - distance(b);
  const won = new Map<number, number>();
  const potResults: PotResult[] = pots.map((pot) => {
    let winners: number[];
    if (pot.eligible.length === 1 || !showdown) winners = pot.eligible.length ? pot.eligible : alive;
    else {
      const best = Math.max(...pot.eligible.map((i) => scores.get(i)!));
      winners = pot.eligible.filter((i) => scores.get(i) === best);
    }
    winners = [...winners].sort(order);
    const base = Math.floor(pot.amount / winners.length);
    let remainder = pot.amount - base * winners.length;
    const shares = winners.map(() => base + (remainder-- > 0 ? 1 : 0));
    winners.forEach((w, k) => won.set(w, (won.get(w) ?? 0) + shares[k]));
    return { ...pot, winners, shares };
  });

  for (const [i, amount] of won) state.seats[i]!.stack += amount;
  const hands = showdown ? alive.map((i) => ({ seat: i, score: scores.get(i)!, name: rules.describe(scores.get(i)!) })) : [];
  if (showdown) for (const i of alive) state.seats[i]!.revealed = true;
  for (const [i, amount] of won) {
    const name = hands.find((h) => h.seat === i)?.name;
    hand.log.push({ stage, seat: i, name: state.seats[i]!.name, action: name ? `wins with ${name}` : "wins", amount });
  }
  hand.result = { showdown, pots: potResults, winnings: [...won].map(([seat, amount]) => ({ seat, amount })), hands };
  hand.phase = "complete";
  hand.toAct = -1;
  return state;
}

/** Frees seats of players who left during a hand. Call after a hand is complete. */
export function removeDeparted(state: TableState): TableState {
  if (!state.seats.some((s) => s?.id.startsWith("left:"))) return state;
  const next = clone(state);
  next.seats = next.seats.map((s) => (s && s.id.startsWith("left:") ? null : s));
  return next;
}
