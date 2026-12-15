import { MAX_PLAYERS, MIN_PLAYERS } from "./ranked";
import type { QueueState } from "./protocol";
import type { VariantId } from "./variants";

// The ranked queue, one line per poker variant. Pure bookkeeping: the ranking service (a Durable Object) persists it
// and carries out what it decides.
//
//   6 players waiting  -> the tournament starts at once.
//   3 to 5 waiting     -> a 60 s countdown starts when the third player joined; then it starts with whoever is there.
//   fewer than 3       -> no countdown; waiting continues.

export const QUEUE_WAIT_MS = 60_000;

export interface QueueEntry {
  uid: string;
  name: string;
  at: number;
}

export interface SavedQueue {
  queues: Record<string, QueueEntry[]>;
  startAt: Record<string, number | null>;
}

export class QueueBook {
  queues: Record<string, QueueEntry[]>;
  startAt: Record<string, number | null>;

  constructor(saved?: SavedQueue) {
    this.queues = saved?.queues ?? {};
    this.startAt = saved?.startAt ?? {};
  }

  save(): SavedQueue {
    return { queues: this.queues, startAt: this.startAt };
  }

  list(variant: string): QueueEntry[] {
    return this.queues[variant] ?? [];
  }

  /** Variants in which this player is waiting (a player waits in at most one). */
  where(uid: string): string[] {
    return Object.keys(this.queues).filter((v) => this.list(v).some((e) => e.uid === uid));
  }

  /** Puts a player at the end of a queue (moving them if they waited elsewhere). Returns the variants they left. */
  join(variant: string, entry: QueueEntry): string[] {
    const left = this.leave(entry.uid);
    this.queues[variant] = [...this.list(variant), entry];
    return left;
  }

  /** Removes a player from every queue. Returns the variants they were in. */
  leave(uid: string): string[] {
    const was = this.where(uid);
    for (const v of was) this.queues[v] = this.list(v).filter((e) => e.uid !== uid);
    return was;
  }

  /** Starts or cancels the countdown after the queue changed. */
  refresh(variant: string, now: number) {
    const size = this.list(variant).length;
    if (size < MIN_PLAYERS) this.startAt[variant] = null;
    else if (this.startAt[variant] == null) this.startAt[variant] = now + QUEUE_WAIT_MS;
  }

  /** True when a tournament should start: the table is full, or the countdown is over with enough players. */
  ready(variant: string, now: number): boolean {
    const size = this.list(variant).length;
    if (size >= MAX_PLAYERS) return true;
    const at = this.startAt[variant];
    return size >= MIN_PLAYERS && at != null && now >= at;
  }

  /**
   * Takes the players for a tournament out of the queue. `present` are the waiting players who are still online
   * (somebody who closed the app is dropped). Returns null if too few remain; the queue then keeps those who are present.
   */
  take(variant: string, present: QueueEntry[], now: number): QueueEntry[] | null {
    const online = this.list(variant).filter((e) => present.some((p) => p.uid === e.uid));
    if (online.length < MIN_PLAYERS) {
      this.queues[variant] = online;
      this.startAt[variant] = null;
      return null;
    }
    const players = online.slice(0, MAX_PLAYERS);
    this.queues[variant] = online.slice(MAX_PLAYERS);
    this.startAt[variant] = null;
    this.refresh(variant, now);
    return players;
  }

  state(variant: VariantId): QueueState {
    return { variant, size: this.list(variant).length, min: MIN_PLAYERS, max: MAX_PLAYERS, startsAt: this.startAt[variant] ?? null };
  }

  /** When the next countdown ends, or null. */
  nextDue(): number | null {
    const times = Object.entries(this.startAt).flatMap(([v, t]) => (t != null && this.list(v).length >= MIN_PLAYERS ? [t] : []));
    return times.length ? Math.min(...times) : null;
  }
}
