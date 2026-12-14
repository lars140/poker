// Cards are two-character strings: rank (23456789TJQKA) + suit (cdhs), e.g. "Ah", "Td".
// Strings keep the state JSON-friendly for the WebSocket protocol and readable in tests.

export type Card = string;
export type DeckKind = "standard" | "short";

export const RANK_CHARS = "23456789TJQKA";
export const SUIT_CHARS = "cdhs";

/** 2..14 (ace high). */
export const rankOf = (card: Card) => RANK_CHARS.indexOf(card[0]) + 2;
export const suitOf = (card: Card) => card[1];

export function buildDeck(kind: DeckKind): Card[] {
  const lowest = kind === "short" ? 6 : 2;
  const deck: Card[] = [];
  for (const suit of SUIT_CHARS) {
    for (let rank = lowest; rank <= 14; rank++) deck.push(RANK_CHARS[rank - 2] + suit);
  }
  return deck;
}

/** Returns a uniformly distributed integer in [0, maxExclusive). */
export type Rng = (maxExclusive: number) => number;

/** Cryptographically secure, unbiased (rejection sampling) — used for every real shuffle. */
export const secureRng: Rng = (maxExclusive) => {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 2 ** 32) throw new RangeError("Invalid range.");
  const limit = Math.floor(2 ** 32 / maxExclusive) * maxExclusive;
  const buffer = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buffer);
    if (buffer[0] < limit) return buffer[0] % maxExclusive;
  }
};

/** Deterministic generator for tests and bot simulations (mulberry32). Never used to shuffle a real deck. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return (maxExclusive) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const float = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.floor(float * maxExclusive);
  };
}

/** Fisher–Yates; returns a new array. */
export function shuffle<T>(items: readonly T[], rng: Rng = secureRng): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const SUIT_SYMBOL: Record<string, string> = { c: "♣", d: "♦", h: "♥", s: "♠" };
export const suitSymbol = (card: Card) => SUIT_SYMBOL[suitOf(card)] ?? "?";
export const rankLabel = (card: Card) => (card[0] === "T" ? "10" : card[0]);
export const isRed = (card: Card) => card[1] === "h" || card[1] === "d";
/** Placeholder sent to clients for cards they may not see. */
export const HIDDEN: Card = "xx";
