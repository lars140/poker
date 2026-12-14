import { describe, expect, it } from "vitest";
import { seededRng } from "./cards";
import {
  applyAction, computePots, createTable, legalActions, sitDown, standUp, startHand,
  type Action, type Seat, type TableState,
} from "./engine";
import type { VariantId } from "./variants";
import { viewFor } from "./view";

const rng = seededRng(42);

function table(stacks: number[], variant: VariantId = "nlhe", blinds = { smallBlind: 5, bigBlind: 10 }) {
  let t = createTable({ variant, maxSeats: Math.max(stacks.length, 2), ...blinds });
  stacks.forEach((stack, i) => (t = sitDown(t, i, { id: `p${i}`, name: `P${i}`, stack })));
  return t;
}

/** Replaces hole cards and the top of the deck so a hand plays out deterministically. */
function rig(t: TableState, holes: Record<number, string>, deckTop = ""): TableState {
  const next = structuredClone(t);
  for (const [seat, cards] of Object.entries(holes)) next.seats[Number(seat)]!.cards = cards.split(" ");
  const top = deckTop ? deckTop.split(" ") : [];
  const used = new Set([...Object.values(holes).flatMap((c) => c.split(" ")), ...top]);
  next.hand!.deck = [...top, ...next.hand!.deck.filter((c) => !used.has(c))];
  return next;
}

function act(t: TableState, ...actions: Action[]) {
  for (const a of actions) t = applyAction(t, t.hand!.toAct, a, rng);
  return t;
}

const stacks = (t: TableState) => t.seats.map((s) => s?.stack ?? 0);

describe("blinds and turn order", () => {
  it("posts blinds left of the button and starts preflop left of the big blind", () => {
    const t = startHand(table([1000, 1000, 1000, 1000]), rng);
    const { button, smallBlindSeat, bigBlindSeat, toAct } = t.hand!;
    expect([button, smallBlindSeat, bigBlindSeat, toAct]).toEqual([0, 1, 2, 3]);
    expect(t.seats[1]!.bet).toBe(5);
    expect(t.seats[2]!.bet).toBe(10);
  });

  it("heads-up: the button posts the small blind, acts first preflop and last postflop", () => {
    let t = startHand(table([1000, 1000]), rng);
    expect(t.hand!.button).toBe(0);
    expect(t.hand!.smallBlindSeat).toBe(0);
    expect(t.hand!.bigBlindSeat).toBe(1);
    expect(t.hand!.toAct).toBe(0);
    t = act(t, { type: "call" }, { type: "check" });
    expect(t.hand!.board).toHaveLength(3);
    expect(t.hand!.toAct).toBe(1); // big blind acts first after the flop
  });

  it("gives the big blind the option when everyone limps", () => {
    let t = startHand(table([1000, 1000, 1000]), rng);
    t = act(t, { type: "call" }, { type: "call" });
    expect(t.hand!.toAct).toBe(2);
    expect(legalActions(t, 2)!.canCheck).toBe(true);
    expect(legalActions(t, 2)!.raise).not.toBeNull();
  });

  it("moves the button and skips busted players", () => {
    let t = startHand(table([1000, 1000, 1000]), rng);
    t = act(t, { type: "fold" }, { type: "fold" });
    t = startHand(t, rng);
    expect(t.hand!.button).toBe(1);
  });

  it("awards the pot to the last player when everyone folds", () => {
    let t = startHand(table([1000, 1000, 1000]), rng);
    t = act(t, { type: "raise", to: 30 }, { type: "fold" }, { type: "fold" });
    expect(t.hand!.phase).toBe("complete");
    expect(t.hand!.result!.showdown).toBe(false);
    expect(stacks(t)).toEqual([1015, 995, 990]);
  });
});

describe("raise rules", () => {
  it("requires at least the size of the last raise (no-limit)", () => {
    let t = startHand(table([1000, 1000, 1000, 1000]), rng);
    expect(legalActions(t, 3)!.raise).toEqual({ min: 20, max: 1000, isBet: false });
    t = act(t, { type: "raise", to: 50 }); // raise of 40
    expect(legalActions(t, 0)!.raise!.min).toBe(90);
    expect(() => applyAction(t, 0, { type: "raise", to: 80 }, rng)).toThrow();
  });

  it("an incomplete all-in raise does not reopen the betting for players who already acted", () => {
    let t = startHand(table([1000, 1000, 1000, 75]), rng);
    // seat 3 (UTG): call 10 → seat0 raises to 50 → seat1, seat2 fold → seat3 all-in for 75 (only +25)
    t = act(t, { type: "call" }, { type: "raise", to: 50 }, { type: "fold" }, { type: "fold" });
    expect(t.hand!.toAct).toBe(3);
    t = act(t, { type: "allin" });
    // Seat 0 already acted at 50 and faces only a 25 raise: call or fold only.
    expect(t.hand!.toAct).toBe(0);
    const legal = legalActions(t, 0)!;
    expect(legal.raise).toBeNull();
    expect(legal.toCall).toBe(25);
  });

  it("a player who has not acted yet may re-raise after an incomplete all-in", () => {
    let t = startHand(table([1000, 1000, 1000, 1000, 60]), rng);
    // UTG(3) raises to 40, seat 4 all-in 60 (+20, incomplete), seat 0 (button) has not acted.
    t = act(t, { type: "raise", to: 40 }, { type: "allin" });
    expect(t.hand!.toAct).toBe(0);
    expect(legalActions(t, 0)!.raise!.min).toBe(90); // 60 + last full raise (30)
    t = act(t, { type: "fold" }, { type: "fold" }, { type: "fold" });
    // Back to UTG who raised to 40 and faces only +20: no re-raise.
    expect(t.hand!.toAct).toBe(3);
    expect(legalActions(t, 3)!.raise).toBeNull();
  });

  it("allows an all-in below the minimum raise", () => {
    let t = startHand(table([1000, 1000, 1000, 15]), rng);
    expect(legalActions(t, 3)!.raise).toEqual({ min: 15, max: 15, isBet: false });
    t = act(t, { type: "raise", to: 15 });
    expect(t.seats[3]!.allIn).toBe(true);
    expect(t.hand!.currentBet).toBe(15);
  });

  it("pot-limit: the maximum raise is the pot after calling", () => {
    const t = startHand(table([1000, 1000, 1000, 1000], "plo", { smallBlind: 25, bigBlind: 50 }), rng);
    // pot 75, call 50 → raise to 50 + 75 + 50 = 175
    expect(legalActions(t, 3)!.raise).toEqual({ min: 100, max: 175, isBet: false });
    expect(() => applyAction(t, 3, { type: "allin" }, rng)).toThrow();
  });

  it("fixed-limit: fixed increments, big bets on the turn, four-bet cap", () => {
    let t = startHand(table([1000, 1000, 1000, 1000], "lhe"), rng);
    expect(legalActions(t, 3)!.raise).toEqual({ min: 20, max: 20, isBet: false });
    t = act(t, { type: "raise", to: 20 }, { type: "raise", to: 30 }, { type: "raise", to: 40 });
    // bet (BB) + 3 raises = cap reached
    expect(legalActions(t, 2)!.raise).toBeNull();
    t = act(t, { type: "call" }, { type: "call" }, { type: "call" });
    expect(t.hand!.stageIndex).toBe(1);
    t = act(t, { type: "check" }, { type: "check" }, { type: "check" }, { type: "check" });
    expect(t.hand!.stageIndex).toBe(2);
    expect(legalActions(t, t.hand!.toAct)!.raise).toEqual({ min: 20, max: 20, isBet: true });
  });
});

const seat = (committed: number, folded = false): Seat => ({
  id: "x", name: "x", stack: 0, sittingOut: false, inHand: true, cards: [], bet: 0, committed,
  folded, allIn: false, acted: true, lastLevel: null, revealed: false,
});

describe("side pots", () => {
  it("builds a main pot and side pots from different all-in amounts", () => {
    const pots = computePots([seat(100), seat(300), seat(500), seat(500)]);
    expect(pots).toEqual([
      { amount: 400, eligible: [0, 1, 2, 3] },
      { amount: 600, eligible: [1, 2, 3] },
      { amount: 400, eligible: [2, 3] },
    ]);
  });

  it("keeps folded chips in the pot but excludes the folded player", () => {
    const pots = computePots([seat(200, true), seat(100), seat(400), seat(400)]);
    expect(pots).toEqual([
      { amount: 400, eligible: [1, 2, 3] },
      { amount: 700, eligible: [2, 3] },
    ]);
    expect(pots.reduce((s, p) => s + p.amount, 0)).toBe(1100);
  });

  it("pays side pots to the right players at showdown", () => {
    let t = startHand(table([100, 300, 500]), rng);
    // Seat 0 = button, 1 = SB, 2 = BB. Seat 0 has the best hand, seat 1 the second best.
    t = rig(t, { 0: "Ah Ad", 1: "Kh Kd", 2: "Qh Qd" }, "2c 7s 8d 9c 3s Jd 4h 5c");
    t = act(t, { type: "allin" }, { type: "allin" }, { type: "call" });
    expect(t.hand!.phase).toBe("complete");
    // Main 300 → seat 0, side 400 → seat 1, the rest (200) is returned to seat 2.
    expect(stacks(t)).toEqual([300, 400, 200]);
    expect(t.hand!.result!.hands.find((x) => x.seat === 0)!.name).toBe("Pair of Aces");
  });

  it("splits a pot evenly and gives the odd chip to the first seat left of the button", () => {
    let t = startHand(table([1000, 1000, 1000], "nlhe", { smallBlind: 5, bigBlind: 10 }), rng);
    // Burn cards included: royal flush on the board, so every remaining player ties.
    t = rig(t, { 0: "2c 3d", 1: "2d 3c", 2: "4h 4d" }, "5s Ah Kh Qh 6s Jh 7s Th");
    t = act(t, { type: "call" }, { type: "call" }, { type: "check" });
    // Flop: SB(1) bets 15, BB(2) folds, button(0) calls → pot 30 + 30 = 60, then checked down.
    t = act(t, { type: "bet", to: 15 }, { type: "fold" }, { type: "call" });
    t = act(t, { type: "check" }, { type: "check" }, { type: "check" }, { type: "check" });
    expect(t.hand!.phase).toBe("complete");
    const pot = t.hand!.result!.pots[0];
    expect(pot.amount).toBe(60);
    expect(pot.winners).toEqual([1, 0]);
    expect(pot.shares).toEqual([30, 30]);
  });

  it("gives the odd chip of a split to the earlier seat", () => {
    let t = startHand(table([1000, 1000, 1000], "nlhe", { smallBlind: 5, bigBlind: 10 }), rng);
    t = rig(t, { 0: "2c 3d", 1: "2d 3c", 2: "4h 4d" }, "5s Ah Kh Qh 6s Jh 7s Th");
    // Button raises to 25, SB (5 dead) folds, BB calls → 55, an odd pot split by seats 2 and 0.
    t = act(t, { type: "raise", to: 25 }, { type: "fold" }, { type: "call" });
    t = act(t, ...Array.from({ length: 6 }, () => ({ type: "check" }) as Action));
    const pot = t.hand!.result!.pots[0];
    expect(pot.amount).toBe(55);
    expect(pot.winners).toEqual([2, 0]); // seat 2 is first left of the button (seat 1 folded)
    expect(pot.shares).toEqual([28, 27]);
  });
});

describe("five-card draw", () => {
  it("lets every player exchange cards and plays a second betting round", () => {
    let t = startHand(table([1000, 1000, 1000], "five-card-draw"), rng);
    expect(t.seats[0]!.cards).toHaveLength(5);
    t = act(t, { type: "call" }, { type: "call" }, { type: "check" });
    expect(t.hand!.phase).toBe("draw");
    const before = t.seats[t.hand!.toAct]!.cards.slice(2);
    const drawer = t.hand!.toAct;
    t = act(t, { type: "draw", discard: [0, 1] });
    expect(t.seats[drawer]!.cards.slice(0, 3)).toEqual(before);
    expect(t.seats[drawer]!.cards).toHaveLength(5);
    t = act(t, { type: "draw", discard: [] }, { type: "draw", discard: [0, 1, 2, 3, 4] });
    expect(t.hand!.phase).toBe("bet");
    t = act(t, { type: "check" }, { type: "check" }, { type: "check" });
    expect(t.hand!.phase).toBe("complete");
    expect(t.hand!.result!.showdown).toBe(true);
  });
});

describe("chip conservation and hidden information", () => {
  it("never creates or destroys chips over many random hands", () => {
    const r = seededRng(99);
    for (const variant of ["nlhe", "plo", "lhe", "short-deck", "five-card-draw"] as VariantId[]) {
      let t = table([500, 800, 1200, 300, 2000, 700], variant);
      const total = 5500;
      for (let n = 0; n < 60; n++) {
        if (t.seats.filter((s) => s && s.stack > 0).length < 2) break;
        t = startHand(t, r);
        let guard = 0;
        while (t.hand!.phase !== "complete" && guard++ < 200) {
          const i = t.hand!.toAct;
          const legal = legalActions(t, i)!;
          const roll = r(10);
          let a: Action;
          if (t.hand!.phase === "draw") a = { type: "draw", discard: roll < 5 ? [0, 2] : [] };
          else if (legal.raise && roll < 3) a = { type: "raise", to: legal.raise.min + r(legal.raise.max - legal.raise.min + 1) };
          else if (roll < 5 && legal.canCall) a = { type: "call" };
          else if (legal.canCheck) a = { type: "check" };
          else a = roll < 7 ? { type: "call" } : { type: "fold" };
          t = applyAction(t, i, a, r);
          const inPlay = t.seats.reduce((s, x) => s + (x?.stack ?? 0) + (t.hand!.phase === "complete" ? 0 : x?.committed ?? 0), 0);
          expect(inPlay).toBe(total);
        }
        expect(t.hand!.phase).toBe("complete");
      }
    }
  });

  it("only shows a player their own cards until showdown", () => {
    const t = startHand(table([1000, 1000, 1000]), rng);
    const view = viewFor(t, 1);
    expect(view.seats[1]!.cards).toEqual(t.seats[1]!.cards);
    expect(view.seats[0]!.cards).toEqual(["xx", "xx"]);
    expect(JSON.stringify(view)).not.toContain(t.hand!.deck[0] + '"');
    expect(view.legal).toBeNull(); // not seat 1's turn
  });

  it("folds a player who leaves mid-hand and keeps the turn order", () => {
    let t = startHand(table([1000, 1000, 1000, 1000]), rng);
    expect(t.hand!.toAct).toBe(3);
    t = standUp(t, 1, rng);
    expect(t.hand!.toAct).toBe(3);
    expect(t.seats[1]!.folded).toBe(true);
    t = act(t, { type: "fold" }, { type: "fold" });
    expect(t.hand!.phase).toBe("complete");
    expect(t.seats[2]!.stack).toBe(1005);
  });
});
