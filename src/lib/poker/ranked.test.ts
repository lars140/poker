import { describe, expect, it } from "vitest";
import { seededRng } from "./cards";
import {
  applyTournament, applyTraining, DEMOTION_BUFFER, naturalRank, newProfile, PROMOTION_SHIELD, RANK_START, rankInfo, rankName,
  REAL_FLOOR, TRAINING_POINTS, type Entry, type RankProfile,
} from "./ranked";

const at = (rating: number, rank = naturalRank(rating)): RankProfile => ({ ...newProfile(), rating, rank, bestRank: rank, shieldFloor: RANK_START[rank - 1] });
const entries = (ratings: number[]): Entry[] => ratings.map((r, i) => ({ uid: `p${i}`, profile: at(r), place: i + 1 }));

describe("ranks", () => {
  it("has ten ranks, the first one is Training", () => {
    expect(RANK_START).toHaveLength(10);
    expect(rankName(1)).toBe("Training");
    expect(rankName(10)).toBe("Legend");
    expect([...RANK_START]).toEqual([...RANK_START].sort((a, b) => a - b));
  });

  it("maps ratings to ranks and reports progress", () => {
    expect(naturalRank(900)).toBe(1);
    expect(naturalRank(999)).toBe(1);
    expect(naturalRank(1000)).toBe(2);
    expect(naturalRank(5000)).toBe(10);
    const info = rankInfo({ rating: 1042, rank: 2 });
    expect(info).toMatchObject({ rank: 2, name: "Rounder", from: 1000, to: 1085 });
    expect(info.progress).toBeCloseTo(42 / 85);
    expect(rankInfo({ rating: 2500, rank: 10 })).toMatchObject({ to: null, progress: 1 });
    expect(rankInfo(newProfile()).training).toBe(true);
  });
});

describe("Training (bots only)", () => {
  it("is mastered in a few tournaments and never costs points", () => {
    let p = newProfile();
    let games = 0;
    for (const place of [3, 2, 4]) {
      const r = applyTraining(p, place, 1);
      expect(r.change.delta).toBeGreaterThan(0);
      p = r.profile;
      games++;
      if (p.rank >= 2) break;
    }
    expect(p.rank).toBe(1); // 30 + 40 + 20 = 90: not yet
    const done = applyTraining(p, 1, 2);
    expect(done.change).toMatchObject({ promoted: true, mastered: true, rankBefore: 1, rankAfter: 2 });
    expect(done.profile.rating).toBeGreaterThanOrEqual(REAL_FLOOR);
    expect(games).toBe(3);
  });

  it("a winner masters it in two tournaments, even the worst finish gives points", () => {
    const win = applyTraining(applyTraining(newProfile(), 1, 0).profile, 1, 0);
    expect(win.change.mastered).toBe(true);
    expect(TRAINING_POINTS.every((x) => x > 0)).toBe(true);
    expect(applyTraining(newProfile(), 6, 0).change.delta).toBe(TRAINING_POINTS[5]);
  });
});

describe("real tournaments", () => {
  it("pays more for better places and the winner gains while the last place loses", () => {
    const res = applyTournament(entries([1200, 1200, 1200, 1200, 1200, 1200]), 0);
    const deltas = res.map((r) => r.change.delta);
    expect(deltas).toEqual([...deltas].sort((a, b) => b - a));
    expect(deltas[0]).toBeGreaterThan(25);
    expect(deltas[5]).toBeLessThan(-20);
    expect(res.reduce((s, r) => s + r.change.delta, 0)).toBeGreaterThan(0); // slightly generous on purpose
  });

  it("rewards beating stronger players and punishes losing to weaker ones", () => {
    const underdog = applyTournament([{ uid: "u", profile: at(1100), place: 1 }, { uid: "s", profile: at(1600), place: 2 }, { uid: "x", profile: at(1300), place: 3 }], 0);
    const favourite = applyTournament([{ uid: "u", profile: at(1600), place: 1 }, { uid: "s", profile: at(1100), place: 2 }, { uid: "x", profile: at(1300), place: 3 }], 0);
    expect(underdog[0].change.delta).toBeGreaterThan(favourite[0].change.delta);
    const upset = applyTournament([{ uid: "w", profile: at(1100), place: 1 }, { uid: "l", profile: at(1600), place: 2 }, { uid: "y", profile: at(1300), place: 3 }], 0);
    const expected = applyTournament([{ uid: "w", profile: at(1600), place: 1 }, { uid: "l", profile: at(1100), place: 2 }, { uid: "y", profile: at(1300), place: 3 }], 0);
    expect(upset[1].change.delta).toBeLessThan(0);
    expect(upset[1].change.delta).toBeLessThan(expected[1].change.delta); // the strong player loses more than the weak one who "expectedly" lost
  });

  it("pays a short tournament less than a full one", () => {
    const full = applyTournament(entries([1200, 1200, 1200, 1200, 1200, 1200]), 0)[0].change.delta;
    const short = applyTournament(entries([1200, 1200, 1200]), 0)[0].change.delta;
    expect(short).toBeLessThan(full * 0.6);
    expect(() => applyTournament(entries([1200, 1200]), 0)).toThrow(/at least 3/);
  });

  it("protects a fresh promotion for a few tournaments and demotes only below a margin", () => {
    let p = at(1080, 2);
    const up = applyTournament([{ uid: "a", profile: p, place: 1 }, { uid: "b", profile: at(1100), place: 2 }, { uid: "c", profile: at(1100), place: 3 }], 0)[0];
    expect(up.change.promoted).toBe(true);
    p = up.profile;
    expect(p.rank).toBe(3);
    expect(p.shield).toBe(PROMOTION_SHIELD);
    // Three bad tournaments in a row: protected, the rating stays at the rank threshold.
    for (let i = 0; i < PROMOTION_SHIELD; i++) {
      p = applyTournament([{ uid: "a", profile: p, place: 3 }, { uid: "b", profile: at(1100), place: 1 }, { uid: "c", profile: at(1100), place: 2 }], 0)[0].profile;
      expect(p.rank).toBe(3);
      expect(p.rating).toBeGreaterThanOrEqual(RANK_START[2]);
    }
    expect(p.shield).toBe(0);
    // Shield is over: a loss may take the rating below the threshold, but the rank holds until the margin is crossed.
    const sticky = applyTournament([{ uid: "a", profile: { ...p, rating: RANK_START[2] + 5 }, place: 3 }, { uid: "b", profile: at(1100), place: 1 }, { uid: "c", profile: at(1100), place: 2 }], 0)[0];
    expect(sticky.profile.rating).toBeLessThan(RANK_START[2]);
    expect(sticky.profile.rating).toBeGreaterThan(RANK_START[2] - DEMOTION_BUFFER);
    expect(sticky.profile.rank).toBe(3);
    const far = applyTournament([{ uid: "a", profile: { ...p, rating: RANK_START[2] - DEMOTION_BUFFER + 2 }, place: 3 }, { uid: "b", profile: at(1100), place: 1 }, { uid: "c", profile: at(1100), place: 2 }], 0)[0];
    expect(far.change.demoted).toBe(true);
  });

  it("never drops back into Training and keeps counters", () => {
    const p = { ...at(REAL_FLOOR, 2), shield: 0 };
    const res = applyTournament(entries([1200, 1200, 1200]).map((e, i) => (i === 2 ? { ...e, profile: p, place: 3 } : e)), 0).find((r) => r.uid === "p2")!;
    expect(res.profile.rating).toBeGreaterThanOrEqual(REAL_FLOOR);
    expect(res.profile.rank).toBe(2);
    expect(res.profile.games).toBe(1);
    expect(res.profile.podiums).toBe(0);
    const winner = applyTournament(entries([1200, 1200, 1200]), 0)[0].profile;
    expect(winner).toMatchObject({ wins: 1, podiums: 1, games: 1, bestRank: expect.any(Number) });
  });
});

describe("pacing (the carrot)", () => {
  // 80 players of different skill play random 6-player tournaments; results follow a Plackett-Luce model, because
  // poker has a lot of luck: even the best players win only about 30% of the time.
  function ladder(games: number, seed: number) {
    const rng = seededRng(seed);
    const rand = () => rng(1_000_000) / 1_000_000;
    const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
    const players = Array.from({ length: 80 }, (_, i) => ({ i, skill: gauss(), profile: at(1000, 2), reached: {} as Record<number, number> }));
    for (let g = 0; g < (games * 80) / 6; g++) {
      const waiting = players.slice().sort((a, b) => a.profile.games - b.profile.games).slice(0, 18);
      const table: typeof players = [];
      while (table.length < 6) {
        const p = waiting[rng(waiting.length)];
        if (!table.includes(p)) table.push(p);
      }
      const pool = table.map((p) => ({ p, w: Math.exp(0.38 * p.skill) }));
      const order: typeof players = [];
      while (pool.length) {
        let u = rand() * pool.reduce((s, x) => s + x.w, 0);
        let k = 0;
        for (; k < pool.length - 1; k++) { u -= pool[k].w; if (u <= 0) break; }
        order.push(pool.splice(k, 1)[0].p);
      }
      const results = applyTournament(order.map((p, idx) => ({ uid: String(p.i), profile: p.profile, place: idx + 1 })), 0);
      results.forEach((r, idx) => {
        const p = order[idx];
        p.profile = r.profile;
        if (!(r.profile.rank in p.reached)) p.reached[r.profile.rank] = r.profile.games;
      });
    }
    return players.sort((a, b) => a.skill - b.skill);
  }
  const avgReach = (group: ReturnType<typeof ladder>, rank: number, cap: number) => group.reduce((s, p) => s + (p.reached[rank] ?? cap), 0) / group.length;

  it("takes a typical player a moderate number of tournaments per rank, and skilled players climb faster", () => {
    const players = ladder(420, 5);
    const median = players.slice(32, 48);
    const strong = players.slice(72);
    const weak = players.slice(4, 16);
    // First promotion comes early (a quick success), later ranks take longer.
    expect(avgReach(median, 3, 999)).toBeLessThan(40);
    const r4 = avgReach(median, 4, 999), r6 = avgReach(median, 6, 999), r8 = avgReach(median, 8, 999);
    expect(r4).toBeGreaterThan(20);
    expect(r4).toBeLessThan(90);
    expect(r6).toBeGreaterThan(80);
    expect(r6).toBeLessThan(200);
    expect(r8).toBeGreaterThan(150);
    // Nobody is a Legend after a couple of dozen tournaments, and skill matters.
    expect(avgReach(median, 10, 999)).toBeGreaterThan(200);
    expect(avgReach(strong, 6, 999)).toBeLessThan(avgReach(median, 6, 999));
    expect(avgReach(weak, 6, 999)).toBeGreaterThan(avgReach(median, 6, 999));
    // Even weak players keep climbing: the carrot never disappears.
    expect(avgReach(weak, 5, 999)).toBeLessThan(200);
  });

  it("shows more promotions than demotions for a typical player (no see-saw)", () => {
    const players = ladder(250, 9);
    const median = players.slice(32, 48);
    const stats = median.map((p) => p.profile.bestRank - 2);
    expect(median.every((p) => p.profile.rank >= 3)).toBe(true);
    expect(stats.reduce((s, x) => s + x, 0) / stats.length).toBeGreaterThan(2);
    // The current rank stays close to the best rank ever reached.
    expect(median.filter((p) => p.profile.bestRank - p.profile.rank <= 1).length).toBeGreaterThanOrEqual(Math.floor(median.length * 0.75));
  });
});
