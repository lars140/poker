import { describe, expect, it } from "vitest";
import { QUEUE_WAIT_MS, QueueBook, type QueueEntry } from "./queue";

const who = (n: number): QueueEntry => ({ uid: `u${n}`, name: `P${n}`, at: n });
const join = (book: QueueBook, variant: string, n: number, now: number) => {
  book.join(variant, who(n));
  book.refresh(variant, now);
};

describe("ranked queue", () => {
  it("starts at once when six players are waiting", () => {
    const book = new QueueBook();
    for (let n = 1; n <= 5; n++) join(book, "nlhe", n, 1000);
    expect(book.ready("nlhe", 1000)).toBe(false);
    join(book, "nlhe", 6, 1000);
    expect(book.ready("nlhe", 1000)).toBe(true);
    const players = book.take("nlhe", book.list("nlhe"), 1000)!;
    expect(players.map((p) => p.uid)).toEqual(["u1", "u2", "u3", "u4", "u5", "u6"]);
    expect(book.list("nlhe")).toEqual([]);
  });

  it("with fewer players it waits 60 seconds from the third player, then starts with whoever is there", () => {
    const book = new QueueBook();
    join(book, "plo", 1, 0);
    join(book, "plo", 2, 10_000);
    expect(book.state("plo").startsAt).toBeNull(); // two are not enough
    join(book, "plo", 3, 20_000);
    expect(book.state("plo")).toMatchObject({ size: 3, min: 3, max: 6, startsAt: 20_000 + QUEUE_WAIT_MS });
    join(book, "plo", 4, 50_000);
    expect(book.state("plo").startsAt).toBe(20_000 + QUEUE_WAIT_MS); // later arrivals do not extend the wait
    expect(book.ready("plo", 20_000 + QUEUE_WAIT_MS - 1)).toBe(false);
    expect(book.ready("plo", 20_000 + QUEUE_WAIT_MS)).toBe(true);
    expect(book.nextDue()).toBe(20_000 + QUEUE_WAIT_MS);
    expect(book.take("plo", book.list("plo"), 80_000)!.map((p) => p.uid)).toEqual(["u1", "u2", "u3", "u4"]);
  });

  it("never starts with fewer than three players and cancels the countdown if somebody leaves", () => {
    const book = new QueueBook();
    for (let n = 1; n <= 3; n++) join(book, "lhe", n, 0);
    book.leave("u2");
    book.refresh("lhe", 30_000);
    expect(book.state("lhe").startsAt).toBeNull();
    expect(book.ready("lhe", 10 * QUEUE_WAIT_MS)).toBe(false);
    expect(book.nextDue()).toBeNull();
    join(book, "lhe", 7, 40_000);
    expect(book.state("lhe").startsAt).toBe(40_000 + QUEUE_WAIT_MS); // a fresh countdown
  });

  it("keeps a player in one queue at a time", () => {
    const book = new QueueBook();
    join(book, "nlhe", 1, 0);
    expect(book.join("plo", who(1))).toEqual(["nlhe"]);
    expect(book.where("u1")).toEqual(["plo"]);
    expect(book.list("nlhe")).toEqual([]);
  });

  it("drops players who closed the app and does not start without enough players present", () => {
    const book = new QueueBook();
    for (let n = 1; n <= 4; n++) join(book, "nlhe", n, 0);
    const present = [who(1), who(2)]; // 3 and 4 are gone
    expect(book.take("nlhe", present, QUEUE_WAIT_MS)).toBeNull();
    expect(book.list("nlhe").map((e) => e.uid)).toEqual(["u1", "u2"]);
    expect(book.state("nlhe").startsAt).toBeNull();
    // Enough remain: they start, the absent ones are dropped.
    const book2 = new QueueBook();
    for (let n = 1; n <= 5; n++) join(book2, "nlhe", n, 0);
    const started = book2.take("nlhe", [who(1), who(2), who(3), who(5)], QUEUE_WAIT_MS)!;
    expect(started.map((p) => p.uid)).toEqual(["u1", "u2", "u3", "u5"]);
  });

  it("carries over more than six waiting players into the next tournament", () => {
    const book = new QueueBook();
    for (let n = 1; n <= 9; n++) join(book, "nlhe", n, 0);
    const first = book.take("nlhe", book.list("nlhe"), 0)!;
    expect(first).toHaveLength(6);
    expect(book.list("nlhe").map((e) => e.uid)).toEqual(["u7", "u8", "u9"]);
    expect(book.state("nlhe").startsAt).toBe(QUEUE_WAIT_MS); // three are left: a new countdown starts
  });

  it("survives being saved and restored", () => {
    const book = new QueueBook();
    for (let n = 1; n <= 3; n++) join(book, "nlhe", n, 5);
    const restored = new QueueBook(JSON.parse(JSON.stringify(book.save())));
    expect(restored.state("nlhe")).toEqual(book.state("nlhe"));
    expect(restored.nextDue()).toBe(book.nextDue());
  });
});
