import { describe, expect, it } from "vitest";
import { seededRng } from "./cards";
import { BETWEEN_HANDS_MS, FIRST_HAND_DELAY_MS, Room, RoomError } from "./room";
import { MAX_TIMEOUTS, PVP_BLINDS, PVP_STARTING_STACK, RECONNECT_SECONDS, TURN_SECONDS } from "./protocol";

const make = () => new Room("r1", "NLHE #1", { variant: "nlhe", maxSeats: 6, ...PVP_BLINDS }, 0, seededRng(11));
const seated = (names: string[]) => {
  const room = make();
  names.forEach((n) => room.handle(n, n, { type: "sit" }, 0));
  return room;
};
const startHand = (room: Room, at = FIRST_HAND_DELAY_MS) => room.tick(at);

describe("live room", () => {
  it("seats players with the fixed starting stack and starts automatically with two players", () => {
    const room = make();
    room.handle("a", "Ann", { type: "sit" }, 0);
    expect(room.nextHandAt).toBeNull();
    expect(room.summary()).toMatchObject({ seated: 1, playing: false });
    room.handle("b", "Ben", { type: "sit" }, 1000);
    expect(room.nextHandAt).toBe(1000 + FIRST_HAND_DELAY_MS);
    expect(room.table.seats[0]!.stack).toBe(PVP_STARTING_STACK);
    startHand(room, 1000 + FIRST_HAND_DELAY_MS);
    expect(room.table.hand!.phase).toBe("bet");
    expect(room.summary().playing).toBe(true);
    expect(() => room.handle("a", "Ann", { type: "sit" }, 5000)).toThrow(RoomError);
  });

  it("never reveals the deck or other players' hole cards", () => {
    const room = seated(["a", "b", "c"]);
    startHand(room);
    const view = room.stateFor("a", 4000);
    const json = JSON.stringify(view);
    const mine = room.table.seats[0]!.cards;
    expect(view.view.seats[0]!.cards).toEqual(mine);
    expect(view.view.seats[1]!.cards).toEqual(["xx", "xx"]);
    for (const other of [...room.table.seats[1]!.cards, ...room.table.seats[2]!.cards, ...room.table.hand!.deck.slice(0, 5)]) {
      expect(json).not.toContain(`"${other}"`);
    }
    const spectator = JSON.stringify(room.stateFor("nobody", 4000).view);
    for (const c of mine) expect(spectator).not.toContain(`"${c}"`);
  });

  it("rejects actions out of turn and for stale hands", () => {
    const room = seated(["a", "b", "c"]);
    startHand(room);
    const hand = room.table.hand!;
    const waiting = room.table.seats[hand.toAct === 0 ? 1 : 0]!.id;
    expect(() => room.handle(waiting, waiting, { type: "action", action: { type: "fold" }, hand: hand.number }, 5000)).toThrow(/not your turn/);
    const actor = room.table.seats[hand.toAct]!.id;
    expect(() => room.handle(actor, actor, { type: "action", action: { type: "fold" }, hand: hand.number + 1 }, 5000)).toThrow(/already over/);
    expect(() => room.handle("ghost", "x", { type: "action", action: { type: "fold" }, hand: hand.number }, 5000)).toThrow(/seat/);
  });

  it("auto-folds (or checks) after the turn timer and sits a player out after repeated timeouts", () => {
    const room = seated(["a", "b"]);
    let now = FIRST_HAND_DELAY_MS;
    startHand(room, now);
    const first = room.table.seats[room.table.hand!.toAct]!;
    expect(room.deadline).toBe(now + TURN_SECONDS * 1000);
    now = room.deadline!;
    room.tick(now); // facing the big blind: folds
    expect(room.table.hand!.phase).toBe("complete");
    expect(room.table.seats.find((s) => s!.id === first.id)!.lastAction).toBe("Fold");

    // The same player keeps timing out; the other player folds immediately whenever it is their turn.
    for (let hands = 0; hands < 10 && !room.table.seats.find((s) => s!.id === first.id)!.sittingOut; hands++) {
      now = room.nextHandAt ?? now;
      room.tick(now);
      while (room.table.hand!.phase !== "complete") {
        const actor = room.table.seats[room.table.hand!.toAct]!;
        if (actor.id === first.id) room.tick((now = room.deadline!));
        else room.handle(actor.id, actor.id, { type: "action", action: { type: "fold" }, hand: room.table.hand!.number }, now);
      }
    }
    expect(room.table.seats.find((s) => s!.id === first.id)!.sittingOut).toBe(true);
    expect(MAX_TIMEOUTS).toBe(2);
  });

  it("holds a disconnected player's seat for 60 seconds, then removes them", () => {
    const room = seated(["a", "b", "c"]);
    startHand(room);
    room.disconnected("c", 4000);
    expect(room.stateFor("a", 4000).disconnected).toEqual([2]);
    room.tick(4000 + (RECONNECT_SECONDS - 1) * 1000);
    expect(room.seatOf("c")).not.toBeNull();
    room.connected("c", 4000 + 30_000); // came back in time
    room.tick(4000 + (RECONNECT_SECONDS + 5) * 1000);
    expect(room.seatOf("c")).not.toBeNull();

    room.disconnected("c", 100_000);
    room.tick(100_000 + RECONNECT_SECONDS * 1000);
    expect(room.seatOf("c")).toBeNull();
    expect(room.summary().seated).toBe(2);
  });

  it("folds a leaving player, keeps chips conserved and starts the next hand with the remaining players", () => {
    const room = seated(["a", "b", "c"]);
    startHand(room);
    room.handle("b", "b", { type: "leave" }, 5000);
    expect(room.seatOf("b")).toBeNull();
    // Play out whatever is left: everyone folds/checks on timeout.
    let now = 5000;
    for (let guard = 0; guard < 20 && room.table.hand!.phase !== "complete"; guard++) {
      now = room.deadline!;
      room.tick(now);
    }
    expect(room.table.hand!.phase).toBe("complete");
    const total = room.table.seats.reduce((s, x) => s + (x?.stack ?? 0), 0);
    // The leaver's chips stay in the pot and are won by someone still at the table: nothing is created from thin air.
    expect(total).toBeLessThanOrEqual(3 * PVP_STARTING_STACK);
    expect(total).toBeGreaterThanOrEqual(2 * PVP_STARTING_STACK);
    expect(room.nextHandAt).toBe(now + BETWEEN_HANDS_MS);
  });

  it("lets a busted player rebuy only between hands", () => {
    const room = seated(["a", "b"]);
    startHand(room);
    expect(() => room.handle("a", "a", { type: "rebuy" }, 5000)).toThrow(/still have chips/);
    room.table.seats[0]!.stack = 0; // simulate a bust
    room.table.hand!.phase = "complete";
    room.handle("a", "a", { type: "rebuy" }, 6000);
    expect(room.table.seats[0]!.stack).toBe(PVP_STARTING_STACK);
  });

  it("reports an impossible seat as a normal player error, not a server error", () => {
    const room = make();
    for (const seat of [99, -1, 1.5]) expect(() => room.handle("a", "a", { type: "sit", seat }, 0)).toThrow(RoomError);
    expect(room.seatOf("a")).toBeNull();
  });

  it("sanitises and rate-limits chat, and only accepts known emotes", () => {
    const room = seated(["a", "b"]);
    room.drainChat();
    room.handle("a", "Ann", { type: "chat", text: "  hello\u0007 world  " }, 1000);
    expect(room.drainChat()).toMatchObject([{ name: "Ann", text: "hello  world" }]);
    expect(() => room.handle("a", "Ann", { type: "chat", text: "again" }, 1100)).toThrow(/too fast/);
    expect(() => room.handle("a", "Ann", { type: "emote", emote: "💀" as never }, 2000)).toThrow(/emote/);
    room.handle("a", "Ann", { type: "emote", emote: "GG" }, 3000);
    expect(room.chat.at(-1)).toMatchObject({ text: "GG", emote: true });
    expect(() => room.handle("ghost", "x", { type: "chat", text: "hi" }, 4000)).toThrow(/seat/);
  });

  it("survives a snapshot round trip (Durable Object eviction)", () => {
    const room = seated(["a", "b", "c"]);
    startHand(room);
    const copy = Room.restore(JSON.parse(JSON.stringify(room.snapshot())), seededRng(1));
    expect(copy.stateFor("a", 1).view).toEqual(room.stateFor("a", 1).view);
    expect(copy.deadline).toBe(room.deadline);
    expect(copy.nextWakeup()).toBe(room.nextWakeup());
  });

  it("shows rank, rating and picture of seated humans to everybody, and nothing for strangers", () => {
    const room = seated(["a", "b"]);
    expect(room.missingMeta().sort()).toEqual(["a", "b"]);
    expect(room.setMeta("a", { rank: 3, rating: 1120, av: "ab12cd34ef" })).toBe(true);
    expect(room.setMeta("a", { rank: 3, rating: 1120, av: "ab12cd34ef" })).toBe(false); // unchanged: nothing to save
    room.setMeta("b", {});
    room.setMeta("outsider", { rank: 9, rating: 1900 });
    const seen = room.stateFor("b", 0).view.seats;
    expect(seen[0]).toMatchObject({ id: "a", rank: 3, rating: 1120, av: "ab12cd34ef" });
    expect(JSON.stringify(seen)).not.toContain("1900"); // somebody who is not seated is not shown
    expect(room.missingMeta()).toEqual([]);
    expect(room.pruneMeta()).toBe(true); // "outsider" is dropped
    expect(Object.keys(room.meta).sort()).toEqual(["a", "b"]);
    room.forgetMeta("a");
    expect(room.missingMeta()).toEqual(["a"]);
  });

  it("keeps player data across a restore and survives hostile ids", () => {
    const room = make();
    room.handle("__proto__", "Mallory", { type: "sit" }, 0);
    room.setMeta("__proto__", { rank: 2, rating: 1010 });
    const back = Room.restore(JSON.parse(JSON.stringify(room.snapshot())));
    expect(({} as Record<string, unknown>).rank).toBeUndefined();
    expect(back.stateFor("__proto__", 0).view.seats[0]).toMatchObject({ rank: 2, rating: 1010 });
  });
});
