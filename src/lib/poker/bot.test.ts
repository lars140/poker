import { describe, expect, it } from "vitest";
import { botDecide, chooseDiscards, type Difficulty } from "./bot";
import { seededRng } from "./cards";
import { applyAction, createTable, sitDown, startHand, type TableState } from "./engine";
import { estimateEquity } from "./equity";
import { VARIANTS, type VariantId } from "./variants";

describe("bots", () => {
  it.each(["nlhe", "plo", "lhe", "short-deck", "five-card-draw"] as VariantId[])("play legal %s hands at every difficulty", (variant) => {
    const rng = seededRng(3);
    const levels: Difficulty[] = ["easy", "medium", "hard", "easy", "medium", "hard"];
    let t: TableState = createTable({ variant, maxSeats: 6, smallBlind: 10, bigBlind: 20 });
    levels.forEach((_, i) => (t = sitDown(t, i, { id: `b${i}`, name: `Bot ${i}`, stack: 2000, isBot: true })));
    for (let n = 0; n < 12; n++) {
      if (t.seats.filter((s) => s && s.stack > 0).length < 2) break;
      t = startHand(t, rng);
      let guard = 0;
      while (t.hand!.phase !== "complete" && guard++ < 300) {
        const i = t.hand!.toAct;
        t = applyAction(t, i, botDecide(t, i, levels[i], rng), rng);
      }
      expect(t.hand!.phase).toBe("complete");
      expect(t.seats.reduce((s, x) => s + (x?.stack ?? 0), 0)).toBe(12000);
    }
  });

  it("estimates equity sensibly", () => {
    const rng = seededRng(5);
    const aces = estimateEquity(VARIANTS.nlhe, ["Ah", "As"], [], 1, 2000, rng);
    const junk = estimateEquity(VARIANTS.nlhe, ["7c", "2d"], [], 1, 2000, rng);
    expect(aces).toBeGreaterThan(0.8);
    expect(junk).toBeLessThan(0.4);
    expect(estimateEquity(VARIANTS.nlhe, ["Ah", "Kh"], ["Qh", "Jh", "Th"], 3, 200, rng)).toBe(1);
  });

  it("draws sensibly in five-card draw", () => {
    const rng = seededRng(1);
    expect(chooseDiscards(["2h", "5h", "9h", "Jh", "Kh"], "easy", rng)).toEqual([]); // flush: stand pat
    expect(chooseDiscards(["Kh", "Kd", "7c", "7s", "2h"], "medium", rng)).toEqual([4]); // two pair: draw one
    expect(chooseDiscards(["Qh", "Qd", "Qc", "7s", "2h"], "medium", rng)).toEqual([3, 4]); // trips: draw two
    expect(chooseDiscards(["2h", "5h", "9h", "Jh", "Kc"], "hard", rng)).toEqual([4]); // four to a flush
    expect(chooseDiscards(["5c", "6d", "7h", "8s", "Kc"], "hard", rng)).toEqual([4]); // open-ended straight draw
    expect(chooseDiscards(["Jc", "Jd", "7h", "4s", "2c"], "medium", rng)).toEqual([2, 3, 4]); // pair: draw three
  });
});
