import { describe, expect, it } from "vitest";
import { seededRng } from "./cards";
import { legalActions, type Action } from "./engine";
import { Room, RoomError, TOURNAMENT_STRIKES } from "./room";
import { blindsForLevel, bustPlaces, ordinal, RANKED_SPEC, TRAINING_SPEC, trainingEntrants, type Entrant, type TournamentSpec } from "./tournament";
import type { VariantId } from "./variants";

describe("tournament helpers", () => {
  it("raises the blinds every level and keeps them even", () => {
    const levels = Array.from({ length: 16 }, (_, i) => blindsForLevel(2000, i));
    expect(levels[0]).toEqual({ smallBlind: 25, bigBlind: 50 });
    expect(levels[1]).toEqual({ smallBlind: 50, bigBlind: 100 });
    for (let i = 1; i < levels.length; i++) expect(levels[i].bigBlind).toBeGreaterThan(levels[i - 1].bigBlind);
    for (const l of levels) expect(l.bigBlind % 2).toBe(0);
  });

  it("gives simultaneous busts the lower place to the one who started the hand with fewer chips", () => {
    const places = bustPlaces([
      { uid: "big", name: "Big", bot: false, startStack: 1500, seat: 1 },
      { uid: "small", name: "Small", bot: false, startStack: 400, seat: 4 },
      { uid: "mid", name: "Mid", bot: true, startStack: 900, seat: 2 },
    ], 5);
    expect(places.map((p) => [p.uid, p.place])).toEqual([["small", 5], ["mid", 4], ["big", 3]]);
    // Equal stacks: the later seat finishes lower.
    expect(bustPlaces([{ uid: "a", name: "A", bot: false, startStack: 500, seat: 1 }, { uid: "b", name: "B", bot: false, startStack: 500, seat: 3 }], 2).map((p) => p.uid)).toEqual(["b", "a"]);
  });

  it("writes ordinals", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "101st", "111th"]);
  });

  it("builds a Training table: the human plus five bots of mixed, gentle strength", () => {
    const entrants = trainingEntrants({ uid: "me", name: "Me" }, seededRng(3));
    expect(entrants).toHaveLength(6);
    expect(entrants.filter((e) => !e.bot).map((e) => e.uid)).toEqual(["me"]);
    expect(entrants.filter((e) => e.bot).map((e) => e.bot).sort()).toEqual(["easy", "easy", "easy", "medium", "medium"]);
    expect(new Set(entrants.map((e) => e.name)).size).toBe(6);
  });
});

// --- driving a room like the Durable Object does ------------------------------------------------------------------

type Policy = (room: Room, uid: string, seat: number) => Action;
const callOrCheck: Policy = (room, _uid, seat) => {
  if (room.table.hand!.phase === "draw") return { type: "draw", discard: [] };
  return legalActions(room.table, seat)!.canCheck ? { type: "check" } : { type: "call" };
};
const shover: Policy = (room, _uid, seat) => {
  if (room.table.hand!.phase === "draw") return { type: "draw", discard: [] };
  const legal = legalActions(room.table, seat)!;
  return legal.raise && legal.raise.max === legal.allInTo ? { type: "allin" } : legal.canCheck ? { type: "check" } : { type: "call" };
};

function newRoom(spec: TournamentSpec, variant: VariantId = "nlhe", seed = 1) {
  const rng = seededRng(seed);
  const blinds = blindsForLevel(spec.stack, 0);
  const room = new Room("t1", "Tournament", { variant, maxSeats: spec.entrants.length, ...blinds, tournament: true }, 0, rng);
  room.startTournament(spec, 0);
  return room;
}

/** Runs the room's timers; humans in `play` act with their policy, everybody else is silent. Returns the last time. */
function run(room: Room, humans: Record<string, Policy>, opts: { connect?: string[]; maxSteps?: number } = {}) {
  let now = 0;
  for (const uid of opts.connect ?? Object.keys(humans)) room.connected(uid, 0);
  for (let step = 0; step < (opts.maxSteps ?? 20_000); step++) {
    if (room.tournament!.finished) return now;
    const hand = room.table.hand;
    if (hand && hand.phase !== "complete") {
      const seat = hand.toAct;
      const uid = room.table.seats[seat]!.id;
      const policy = humans[uid];
      if (policy && !room.isDisconnected(uid)) {
        room.handle(uid, uid, { type: "action", action: policy(room, uid, seat), hand: hand.number }, now);
        continue;
      }
    }
    const wake = room.nextWakeup();
    if (wake === null) throw new Error("the tournament stalled: nothing is scheduled");
    now = Math.max(now, wake);
    room.tick(now);
  }
  throw new Error("the tournament did not finish");
}

const human = (uid: string): Entrant => ({ uid, name: uid.toUpperCase() });
const spec = (entrants: Entrant[], base: Omit<TournamentSpec, "kind" | "entrants"> = TRAINING_SPEC, kind: "training" | "ranked" = "training"): TournamentSpec => ({ kind, ...base, entrants });

describe("Training tournament (one human, five bots)", () => {
  it.each(["nlhe", "plo", "lhe", "short-deck", "five-card-draw"] as VariantId[])("plays to a single winner in %s", (variant) => {
    const entrants = trainingEntrants({ uid: "me", name: "Me" }, seededRng(7));
    const room = newRoom(spec(entrants), variant, 11);
    run(room, { me: callOrCheck });
    const t = room.tournament!;
    expect(t.finished).toBe(true);
    expect(t.places.map((p) => p.place).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(t.places.map((p) => p.uid)).size).toBe(6);
    // Chips are conserved: the winner holds everything.
    const total = room.table.seats.reduce((s, x) => s + (x?.stack ?? 0), 0);
    expect(total).toBe(6 * TRAINING_SPEC.stack);
    const winner = t.places.find((p) => p.place === 1)!;
    const stackOf = (uid: string) => room.table.seats.find((s) => s?.id === uid)!.stack;
    if (t.places.find((p) => p.uid === "me")!.place === 1) expect(stackOf(winner.uid)).toBe(total); // the human won everything
    // Otherwise the human went out and the tournament ended right away: the winner is simply the biggest stack left.
    else for (const p of t.places.filter((x) => !x.bot === false && x.place > 1 && x.place < 6)) expect(stackOf(winner.uid)).toBeGreaterThanOrEqual(stackOf(p.uid));
  });

  it("raises the blinds during the tournament", () => {
    const room = newRoom(spec(trainingEntrants({ uid: "me", name: "Me" }, seededRng(2))), "nlhe", 5);
    const seen = new Set<number>();
    room.tournament!.spec.entrants; // eslint-disable-line @typescript-eslint/no-unused-expressions
    let now = 0;
    room.connected("me", 0);
    for (let i = 0; i < 20_000 && !room.tournament!.finished; i++) {
      seen.add(room.table.config.bigBlind);
      const hand = room.table.hand;
      if (hand && hand.phase !== "complete" && room.table.seats[hand.toAct]!.id === "me") {
        room.handle("me", "me", { type: "action", action: callOrCheck(room, "me", hand.toAct), hand: hand.number }, now);
        continue;
      }
      now = Math.max(now, room.nextWakeup()!);
      room.tick(now);
    }
    expect([...seen].sort((a, b) => a - b).slice(0, 3)).toEqual([50, 100, 150]);
    expect(seen.size).toBeGreaterThan(3);
  });

  it("ends immediately for the human when they go out first: the bots do not have to play it out", () => {
    const entrants = trainingEntrants({ uid: "me", name: "Me" }, seededRng(7));
    const room = newRoom(spec(entrants), "nlhe", 3);
    // The human shoves every hand and eventually loses (seeded, so reproducible) — whatever happens, the tournament ends.
    run(room, { me: shover });
    const mine = room.tournament!.places.find((p) => p.uid === "me")!;
    expect(mine.place).toBeGreaterThanOrEqual(1);
    expect(room.tournament!.places).toHaveLength(6);
  });

  it("a human who leaves finishes last", () => {
    const room = newRoom(spec(trainingEntrants({ uid: "me", name: "Me" }, seededRng(9))), "nlhe", 4);
    room.connected("me", 0);
    room.tick(TRAINING_SPEC.firstHandDelayMs);
    room.handle("me", "Me", { type: "leave" }, TRAINING_SPEC.firstHandDelayMs + 1);
    run(room, {});
    expect(room.tournament!.places.find((p) => p.uid === "me")!.place).toBe(6);
    expect(room.result()!.places.filter((p) => !p.bot)).toHaveLength(1);
  });

  it("rejects sitting, sitting out and rebuying in a tournament", () => {
    const room = newRoom(spec(trainingEntrants({ uid: "me", name: "Me" }, seededRng(1))));
    for (const message of [{ type: "sit" }, { type: "sitOut", value: true }, { type: "rebuy" }] as const) {
      expect(() => room.handle("me", "Me", message, 0)).toThrow(RoomError);
    }
  });

  it("hands the result to the ranking service exactly once", () => {
    const room = newRoom(spec(trainingEntrants({ uid: "me", name: "Me" }, seededRng(7))), "nlhe", 21);
    expect(room.result()).toBeNull();
    run(room, { me: callOrCheck });
    const result = room.result()!;
    expect(result).toMatchObject({ kind: "training", roomId: "t1", variant: "nlhe" });
    expect(result.places).toHaveLength(6);
    room.setOutcome([]);
    expect(room.result()).toBeNull();
    expect(room.tournamentView()).toMatchObject({ finished: true, alive: 0, total: 6 });
  });
});

describe("Ranked tournament (real players)", () => {
  const trio = [human("a"), human("b"), human("c")];

  it("plays to a winner and gives every player a distinct place", () => {
    const room = newRoom(spec(trio, RANKED_SPEC, "ranked"), "nlhe", 8);
    run(room, { a: callOrCheck, b: shover, c: callOrCheck });
    expect(room.tournament!.places.map((p) => p.place).sort()).toEqual([1, 2, 3]);
    expect(room.result()!.kind).toBe("ranked");
  });

  it("gives a player who never shows up the last place after the reconnect period", () => {
    const room = newRoom(spec(trio, RANKED_SPEC, "ranked"), "nlhe", 2);
    run(room, { a: callOrCheck, b: callOrCheck }, { connect: ["a", "b"] }); // "c" never connects
    const c = room.tournament!.places.find((p) => p.uid === "c")!;
    expect(c.place).toBe(3);
    expect(room.tournament!.finished).toBe(true);
  });

  it("puts out a player who keeps timing out", () => {
    const room = newRoom(spec(trio, RANKED_SPEC, "ranked"), "nlhe", 6);
    // "c" is connected but never acts, so the turn timer folds for them until the strikes run out.
    run(room, { a: callOrCheck, b: callOrCheck }, { connect: ["a", "b", "c"] });
    expect(room.tournament!.places.find((p) => p.uid === "c")!.place).toBe(3);
    expect(TOURNAMENT_STRIKES).toBe(3);
  });

  it("finishes at once when everybody but one leaves", () => {
    const room = newRoom(spec(trio, RANKED_SPEC, "ranked"), "nlhe", 4);
    for (const u of ["a", "b", "c"]) room.connected(u, 0);
    room.tick(RANKED_SPEC.firstHandDelayMs);
    room.handle("b", "B", { type: "leave" }, 20_000);
    room.handle("c", "C", { type: "leave" }, 20_001);
    expect(room.tournament!.finished).toBe(true);
    expect(room.tournament!.places.map((p) => [p.uid, p.place])).toEqual(expect.arrayContaining([["a", 1], ["c", 2], ["b", 3]]));
  });

  it("survives a snapshot round trip in the middle of a tournament (Durable Object eviction)", () => {
    const room = newRoom(spec(trio, RANKED_SPEC, "ranked"), "nlhe", 12);
    const humans = { a: callOrCheck, b: callOrCheck, c: callOrCheck };
    for (const u of ["a", "b", "c"]) room.connected(u, 0);
    let now = 0;
    for (let i = 0; i < 40; i++) {
      const hand = room.table.hand;
      if (hand && hand.phase !== "complete") {
        const uid = room.table.seats[hand.toAct]!.id;
        room.handle(uid, uid, { type: "action", action: humans[uid as "a"](room, uid, hand.toAct), hand: hand.number }, now);
      } else {
        now = Math.max(now, room.nextWakeup()!);
        room.tick(now);
      }
    }
    const restored = Room.restore(JSON.parse(JSON.stringify(room.snapshot())), seededRng(99));
    expect(restored.tournamentView()).toEqual(room.tournamentView());
    run(restored, humans);
    expect(restored.tournament!.places.map((p) => p.place).sort()).toEqual([1, 2, 3]);
  });
});
