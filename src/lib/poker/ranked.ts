// Ranked ladder: ten ranks per poker variant, rating changes from the finishing place in a tournament.
//
//   Rank 1 "Training"  is played against bots only and is mastered within a few tournaments (fixed points per place).
//   Ranks 2..10        are played against real players (Elo between all finishers, see applyTournament).
//
// The numbers come from a pacing simulation (Plackett-Luce results, 80 players): an average player needs about
// 15 tournaments for rank 3, 75 for rank 5 and 340 for rank 10; strong players need about 290 for rank 10. Climbing is
// slightly "generous" (gains count a bit more than losses), a fresh promotion is protected for a few tournaments and
// demotion needs a margin below the threshold, so progress feels steady with occasional setbacks, not a see-saw.

import type { VariantId } from "./variants";

export const RANKS = [
  { rank: 1, name: "Training" },
  { rank: 2, name: "Rounder" },
  { rank: 3, name: "Regular" },
  { rank: 4, name: "Grinder" },
  { rank: 5, name: "Card Shark" },
  { rank: 6, name: "High Roller" },
  { rank: 7, name: "Pro" },
  { rank: 8, name: "Master" },
  { rank: 9, name: "Grandmaster" },
  { rank: 10, name: "Legend" },
] as const;

/** Rating at which each rank starts. Rank 1 is 900-999, rank 2 starts at 1000 (the entry to real tournaments). */
export const RANK_START = [900, 1000, 1085, 1180, 1280, 1390, 1510, 1640, 1775, 1920] as const;
export const RATING_START = RANK_START[0];
/** Rating cannot fall below this once rank 2 was reached, so Training is never replayed. */
export const REAL_FLOOR = RANK_START[1];

export const TOURNAMENT_K = 60;
export const GAIN_FACTOR = 1.18;
export const LOSS_FACTOR = 0.95;
/** Tournaments after a promotion in which the rating cannot fall below the new rank's threshold. */
export const PROMOTION_SHIELD = 3;
/** A player is demoted only when the rating is this far below the rank threshold. */
export const DEMOTION_BUFFER = 40;
/** Rating points per finishing place (1st..6th) in Training tournaments. Never negative. */
export const TRAINING_POINTS = [50, 40, 30, 20, 10, 5] as const;

/** Real tournaments run with 3 to 6 players. */
export const MIN_PLAYERS = 3;
export const MAX_PLAYERS = 6;

export interface RankProfile {
  rating: number;
  /** Current rank (sticky: it follows the rating with the shield and margin rules above). */
  rank: number;
  games: number;
  wins: number;
  /** Top-half finishes. */
  podiums: number;
  /** Protected tournaments left after a promotion. */
  shield: number;
  /** The rating cannot fall below this while the shield lasts. */
  shieldFloor: number;
  bestRank: number;
  lastDelta: number;
  updatedAt: number;
}

export function newProfile(now = 0): RankProfile {
  return { rating: RATING_START, rank: 1, games: 0, wins: 0, podiums: 0, shield: 0, shieldFloor: RATING_START, bestRank: 1, lastDelta: 0, updatedAt: now };
}

export const rankName = (rank: number) => RANKS[Math.min(10, Math.max(1, rank)) - 1].name;

/** The rank a rating is worth, ignoring shield and margin. */
export function naturalRank(rating: number): number {
  let rank = 1;
  for (let k = 1; k < RANK_START.length; k++) if (rating >= RANK_START[k]) rank = k + 1;
  return rank;
}

export interface RankInfo {
  rank: number;
  name: string;
  rating: number;
  /** Rating where this rank starts / where the next one starts (null at the top). */
  from: number;
  to: number | null;
  /** 0..1 progress to the next rank. */
  progress: number;
  /** Real-player tournaments unlock at rank 2. */
  training: boolean;
}

export function rankInfo(p: Pick<RankProfile, "rating" | "rank">): RankInfo {
  const from = RANK_START[p.rank - 1];
  const to = p.rank < 10 ? RANK_START[p.rank] : null;
  const progress = to === null ? 1 : Math.min(1, Math.max(0, (p.rating - from) / (to - from)));
  return { rank: p.rank, name: rankName(p.rank), rating: Math.round(p.rating), from, to, progress, training: p.rank === 1 };
}

export interface Change {
  uid: string;
  place: number;
  players: number;
  ratingBefore: number;
  ratingAfter: number;
  delta: number;
  rankBefore: number;
  rankAfter: number;
  promoted: boolean;
  demoted: boolean;
  /** Finished the Training rank with this tournament. */
  mastered: boolean;
  kind: "training" | "ranked";
}

/** Applies a new rating to a profile: promotion, shield and margin rules, counters. */
function settle(p: RankProfile, rawRating: number, place: number, players: number, now: number): RankProfile {
  const before = p.rank;
  let rating = rawRating;
  if (p.rank >= 2) rating = Math.max(REAL_FLOOR, rating); // Training is never replayed
  rating = Math.max(RATING_START, rating);
  if (p.shield > 0 && rating < p.shieldFloor) rating = p.shieldFloor;

  let shield = p.shield > 0 ? p.shield - 1 : 0;
  let shieldFloor = p.shieldFloor;
  const natural = naturalRank(rating);
  let rank = before;
  if (natural > before) {
    rank = natural;
    shield = PROMOTION_SHIELD;
    shieldFloor = RANK_START[rank - 1];
  } else if (natural < before && rating < RANK_START[before - 1] - DEMOTION_BUFFER) {
    rank = natural;
  }
  return {
    ...p,
    rating, rank, shield, shieldFloor,
    games: p.games + 1,
    wins: p.wins + (place === 1 ? 1 : 0),
    podiums: p.podiums + (place <= Math.ceil(players / 2) ? 1 : 0),
    bestRank: Math.max(p.bestRank, rank),
    lastDelta: rating - p.rating,
    updatedAt: now,
  };
}

function toChange(uid: string, kind: Change["kind"], place: number, players: number, before: RankProfile, after: RankProfile): Change {
  return {
    uid, kind, place, players,
    ratingBefore: Math.round(before.rating), ratingAfter: Math.round(after.rating), delta: Math.round(after.rating) - Math.round(before.rating),
    rankBefore: before.rank, rankAfter: after.rank,
    promoted: after.rank > before.rank, demoted: after.rank < before.rank,
    mastered: before.rank === 1 && after.rank >= 2,
  };
}

/** Training tournament against bots: fixed points per place, no losses. */
export function applyTraining(profile: RankProfile, place: number, now: number): { profile: RankProfile; change: Change } {
  const points = TRAINING_POINTS[Math.min(TRAINING_POINTS.length, Math.max(1, place)) - 1];
  const next = settle(profile, profile.rating + points, place, 6, now);
  return { profile: next, change: toChange("", "training", place, 6, profile, next) };
}

export interface Entry {
  uid: string;
  profile: RankProfile;
  /** 1 = winner. */
  place: number;
}

/**
 * Tournament against real players. Every pair of players is compared (Elo): beating a higher-rated player is worth
 * more. Fewer players mean a smaller reward (a 3-player tournament pays 40% of a full one), so short tournaments
 * cannot be farmed.
 */
export function applyTournament(entries: Entry[], now: number): { profile: RankProfile; change: Change; uid: string }[] {
  const n = entries.length;
  if (n < MIN_PLAYERS) throw new Error(`A ranked tournament needs at least ${MIN_PLAYERS} players.`);
  const size = Math.min(1, (n - 1) / (MAX_PLAYERS - 1));
  return entries.map((a) => {
    let sum = 0;
    for (const b of entries) {
      if (a === b) continue;
      const expected = 1 / (1 + 10 ** ((b.profile.rating - a.profile.rating) / 400));
      sum += (a.place < b.place ? 1 : 0) - expected;
    }
    const raw = (TOURNAMENT_K / (n - 1)) * sum * size;
    const delta = raw >= 0 ? raw * GAIN_FACTOR : raw * LOSS_FACTOR;
    const next = settle(a.profile, a.profile.rating + delta, a.place, n, now);
    return { uid: a.uid, profile: next, change: toChange(a.uid, "ranked", a.place, n, a.profile, next) };
  });
}

/** Per-variant profile map as kept by the ranking service. */
export type Ratings = Partial<Record<VariantId, RankProfile>>;

/** What the ladder page shows per variant (computed by the ranking service). */
export interface RankedStats extends RankInfo {
  games: number;
  wins: number;
  podiums: number;
  bestRank: number;
  lastDelta: number;
  shield: number;
}

export interface LeaderboardRow {
  position: number;
  uid: string;
  name: string;
  rank: number;
  rating: number;
  games: number;
  wins: number;
  /** Version of the player's profile picture, if they have one. */
  av?: string;
}
