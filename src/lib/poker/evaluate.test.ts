import { describe, expect, it } from "vitest";
import { bestOfAny, bestOmaha, describeScore, score5, SHORT_DECK, STANDARD } from "./evaluate";
import { buildDeck, seededRng, shuffle } from "./cards";

const h = (s: string) => s.split(" ");
const best = (cards: string, rules = STANDARD) => bestOfAny(h(cards), rules);
const name = (cards: string, rules = STANDARD) => describeScore(best(cards, rules), rules);

describe("standard hand ranking", () => {
  it("orders all categories correctly", () => {
    const ladder = [
      "Ah Kd 9c 7s 3h", // high card
      "2h 2d 9c 7s 3h", // pair
      "2h 2d 3c 3s 9h", // two pair
      "2h 2d 2c 7s 3h", // trips
      "Ah 2d 3c 4s 5h", // wheel
      "2h 7h 9h Jh Kh", // flush
      "2h 2d 2c 3s 3h", // full house
      "2h 2d 2c 2s 3h", // quads
      "Ah 2h 3h 4h 5h", // steel wheel
    ];
    const scores = ladder.map((c) => score5(h(c)));
    expect([...scores].sort((a, b) => a - b)).toEqual(scores);
  });

  it("names hands like a dealer", () => {
    expect(name("Kh Kd Ks 7c 7d 2s 3h")).toBe("Full House, Kings over Sevens");
    expect(name("Ah Ad 9c 9s 4h 3d 2c")).toBe("Two Pair, Aces and Nines");
    expect(name("Th Jd Qc Ks Ah 2d 2c")).toBe("Straight, Ace high");
    expect(name("Ah 2d 3c 4s 5h Kd 9c")).toBe("Straight, Five high");
    expect(name("Ah Kh Qh Jh Th 9h 8h")).toBe("Royal Flush");
    expect(name("7c 7d 2s 3h 9c Jd Kh")).toBe("Pair of Sevens");
    expect(name("Ac Td 7s 4h 2c")).toBe("Ace high");
  });

  it("uses kickers and recognises exact ties", () => {
    expect(best("Ah Ad Kc 7s 3h")).toBeGreaterThan(best("As Ac Qc 7d 3c"));
    expect(best("Ah Ad Kc 7s 3h")).toBe(best("As Ac Kd 7c 3d"));
    // Board plays: both players have the same straight.
    expect(best("2c 3d 5h 6s 7c 8d 9h")).toBe(best("2h 4d 5h 6s 7c 8d 9h"));
    // Second pair counterfeited by the board: 7 card best uses the top two pairs.
    expect(best("Kh Kd Qc Qs 3h 3d Ac")).toBe(best("Kc Ks Qh Qd 2h 2d Ad"));
  });

  it("does not treat K-A-2-3-4 as a straight", () => {
    expect(name("Kh Ad 2c 3s 4h")).toBe("Ace high");
  });

  it("finds the best five of seven in random hands consistently", () => {
    const rng = seededRng(7);
    for (let i = 0; i < 200; i++) {
      const cards = shuffle(buildDeck("standard"), rng).slice(0, 7);
      const s = bestOfAny(cards);
      expect(describeScore(s)).not.toBe("");
      // Adding a card never makes a hand worse.
      expect(bestOfAny(cards.slice(0, 6))).toBeLessThanOrEqual(s);
    }
  });
});

describe("short deck ranking", () => {
  it("ranks a flush above a full house and trips above a straight", () => {
    expect(best("6h 8h Th Qh Ah", SHORT_DECK)).toBeGreaterThan(best("Kh Kd Ks 7c 7d", SHORT_DECK));
    expect(best("7h 7d 7s Kc Qd", SHORT_DECK)).toBeGreaterThan(best("9h Td Jc Qs Kh", SHORT_DECK));
    // Under standard rules it is the other way round.
    expect(best("6h 8h Th Qh Ah")).toBeLessThan(best("Kh Kd Ks 7c 7d"));
  });

  it("plays A-6-7-8-9 as the lowest straight", () => {
    expect(name("Ah 6d 7c 8s 9h", SHORT_DECK)).toBe("Straight, Nine high");
    expect(best("Ah 6d 7c 8s 9h", SHORT_DECK)).toBeLessThan(best("6h 7d 8c 9s Th", SHORT_DECK));
    expect(name("Ah 6h 7h 8h 9h", SHORT_DECK)).toBe("Straight Flush, Nine high");
    expect(name("Ah 6d 7c 8s 9h", STANDARD)).toBe("Ace high");
  });

  it("names hands with the short deck order", () => {
    expect(name("Kh Kd Ks 7c 7d Qh 6s", SHORT_DECK)).toBe("Full House, Kings over Sevens");
    expect(name("6h 8h Th Qh Ah Ad As", SHORT_DECK)).toBe("Flush, Ace high");
  });

  it("builds a 36-card deck without 2 to 5", () => {
    const deck = buildDeck("short");
    expect(deck).toHaveLength(36);
    expect(deck.some((c) => "2345".includes(c[0]))).toBe(false);
  });
});

describe("omaha", () => {
  it("uses exactly two hole cards and three board cards", () => {
    // Four hearts on board + one heart in hand is NOT a flush in Omaha.
    const hole = h("Ah Kc Qd Js");
    const board = h("2h 5h 8h 9h Tc");
    expect(describeScore(bestOmaha(hole, board))).not.toMatch(/Flush/);
    // Hold'em would see the flush.
    expect(name("Ah Kc 2h 5h 8h 9h Tc")).toBe("Flush, Ace high");
  });

  it("cannot play four of a kind from the hand", () => {
    const score = bestOmaha(h("Ah Ad Ac As"), h("2c 7d 9h Js 3c"));
    expect(describeScore(score)).toBe("Pair of Aces");
  });

  it("finds a straight that needs two specific hole cards", () => {
    expect(describeScore(bestOmaha(h("Th Jc 2d 2s"), h("Qh Kd Ac 4s 3c")))).toBe("Straight, Ace high");
  });
});
