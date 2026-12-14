import { describe, expect, it } from "vitest";
import { seededRng } from "./cards";
import { applyAction, canStartHand, type Action, createTable, legalActions, sitDown, standUp, startHand, type TableState } from "./engine";
import { RoomError, Room } from "./room";
import { VARIANTS, type VariantId } from "./variants";

/** A random but legal action: mixes folds, calls, min/max raises, all-ins and every kind of draw. */
function randomAction(t: TableState, seat: number, rng: (n: number) => number): Action {
  const legal = legalActions(t, seat)!;
  if (t.hand!.phase === "draw") return { type: "draw", discard: [0, 1, 2, 3, 4].filter(() => rng(2) === 0) };
  const roll = rng(10);
  if (legal.raise && roll < 3) return { type: legal.raise.isBet ? "bet" : "raise", to: legal.raise.min + rng(legal.raise.max - legal.raise.min + 1) };
  if (roll === 3 && legal.raise && legal.raise.max === legal.allInTo) return { type: "allin" }; // otherwise pot/fixed limit forbids it
  if (legal.canCheck) return { type: "check" };
  return roll < 8 ? { type: "call" } : { type: "fold" };
}

const isComplete = (t: TableState) => t.hand!.phase === "complete";

const VARIANT_IDS = Object.keys(VARIANTS) as VariantId[];

/** Chips on the table: stacks plus whatever is committed to a running hand. A departed player's stack no longer counts. */
const chips = (t: TableState) =>
  t.seats.reduce((s, x) => s + (x && !x.id.startsWith("left:") ? x.stack : 0) + (t.hand && t.hand.phase !== "complete" ? x?.committed ?? 0 : 0), 0);

describe("fuzz: engine", () => {
  it.each(VARIANT_IDS)("random play with odd stacks, leavers and all-ins never breaks %s", (variant) => {
    for (let seed = 1; seed <= 40; seed++) {
      const rng = seededRng(seed * 7919);
      const size = 2 + rng(9);
      let t = createTable({ variant, maxSeats: size, smallBlind: 5, bigBlind: 10 });
      let total = 0;
      for (let i = 0; i < size; i++) {
        const stack = 10 + rng(2000); // includes stacks below the big blind
        total += stack;
        t = sitDown(t, i, { id: `p${i}`, name: `P${i}`, stack, isBot: true });
      }
      for (let hand = 0; hand < 12; hand++) {
        if (!canStartHand(t)) break;
        t = startHand(t, rng);
        let guard = 0;
        while (t.hand!.phase !== "complete") {
          if (guard++ > 400) throw new Error(`stuck hand: ${variant} seed ${seed}`);
          const i = t.hand!.toAct;
          expect(t.seats[i], "toAct must point at a seated player").toBeTruthy();
          expect(legalActions(t, i), "the player to act must have legal actions").not.toBeNull();
          // Occasionally someone leaves mid-hand.
          if (rng(40) === 0) {
            const leaver = rng(size);
            const s = t.seats[leaver];
            if (s && !s.id.startsWith("left:")) {
              total -= s.stack;
              t = standUp(t, leaver, rng);
              expect(chips(t)).toBe(total);
              if (isComplete(t)) break;
              continue;
            }
          }
          t = applyAction(t, i, randomAction(t, i, rng), rng);
        }
        // Conservation after every hand (departed seats keep nothing but may still hold chips until cleared).
        expect(chips(t)).toBe(total);
        // Winners are paid exactly the pot.
        const paid = t.hand!.result!.winnings.reduce((s, w) => s + w.amount, 0);
        const pots = t.hand!.result!.pots.reduce((s, p) => s + p.amount, 0);
        expect(paid).toBe(pots);
        for (const s of t.seats) if (s) expect(s.stack).toBeGreaterThanOrEqual(0);
      }
    }
  }, 60_000);
});

describe("fuzz: live room", () => {
  it("random joins, leaves, actions, timeouts and disconnects keep the room consistent", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rng = seededRng(seed);
      const variant = VARIANT_IDS[seed % VARIANT_IDS.length];
      let now = 0;
      const room = new Room("r", "T", { variant, maxSeats: 2 + rng(9), smallBlind: 25, bigBlind: 50 }, now, rng);
      const users = Array.from({ length: 6 }, (_, i) => `u${i}`);
      for (let step = 0; step < 300; step++) {
        now += rng(12_000);
        const user = users[rng(users.length)];
        try {
          const roll = rng(10);
          if (roll === 0) room.handle(user, user, { type: "sit" }, now);
          else if (roll === 1) room.handle(user, user, { type: "leave" }, now);
          else if (roll === 2) room.handle(user, user, { type: "sitOut", value: rng(2) === 0 }, now);
          else if (roll === 3) room.handle(user, user, { type: "rebuy" }, now);
          else if (roll === 4) room.disconnected(user, now);
          else if (roll === 5) room.connected(user, now);
          else if (roll === 6) room.handle(user, user, { type: "chat", text: "hi" }, now);
          else {
            const hand = room.table.hand;
            const seat = room.seatOf(user);
            if (hand && hand.phase !== "complete" && seat !== null) {
              const legal = legalActions(room.table, seat);
              const action = !legal ? { type: "fold" as const }
                : legal.raise && rng(4) === 0 ? { type: "raise" as const, to: legal.raise.max }
                : legal.canCheck ? { type: "check" as const }
                : { type: rng(2) ? ("call" as const) : ("fold" as const) };
              room.handle(user, user, { type: "action", action, hand: hand.number }, now);
            }
          }
        } catch (e) {
          if (!(e instanceof RoomError)) throw e;
        }
        room.tick(now);

        // Invariants.
        const hand = room.table.hand;
        if (hand && hand.phase !== "complete") {
          expect(room.deadline, "a running hand always has a turn deadline").not.toBeNull();
          const actor = room.table.seats[hand.toAct];
          expect(actor?.inHand && !actor.folded, "the player to act is in the hand").toBe(true);
          expect(room.nextHandAt).toBeNull();
        }
        for (const s of room.table.seats) if (s) expect(s.stack).toBeGreaterThanOrEqual(0);
        const wake = room.nextWakeup();
        if (wake !== null) expect(wake).toBeGreaterThan(now - 1);
        // Snapshots must always be serialisable (they are written to Durable Object storage).
        expect(() => JSON.stringify(room.snapshot())).not.toThrow();
      }
    }
  });
});
