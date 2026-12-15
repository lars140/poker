import type { PlayerMeta } from "./avatar";
import { botDecide, thinkingTime } from "./bot";
import { secureRng, type Rng } from "./cards";
import {
  applyAction, canStartHand, createTable, defaultAction, PokerError, setBlinds, setSittingOut, setStack, sitDown, standUp, startHand,
  type TableConfig, type TableState,
} from "./engine";
import {
  CHAT_MAX, EMOTES, MAX_TIMEOUTS, PVP_STARTING_STACK, RECONNECT_SECONDS, TURN_SECONDS,
  type ChatLine, type ClientMessage, type RoomSummary, type ServerMessage,
} from "./protocol";
import type { Change } from "./ranked";
import { blindsForLevel, bustPlaces, ordinal, type Busted, type TournamentResult, type TournamentSpec, type TournamentState, type TournamentView } from "./tournament";
import { viewFor } from "./view";

// Authoritative logic of one live table. No Cloudflare APIs in here: the Durable Object only moves
// messages in and out, persists snapshot() and sets an alarm for nextWakeup(). That keeps it unit-testable.

export class RoomError extends Error {}

export const FIRST_HAND_DELAY_MS = 3000;
export const BETWEEN_HANDS_MS = 5000;
const CHAT_KEEP = 50;
/** Consecutive timeouts after which a human is out of a tournament. */
export const TOURNAMENT_STRIKES = 3;
const CHAT_MIN_INTERVAL_MS = 400;

export interface RoomSnapshot {
  id: string;
  name: string;
  /** Join code shown to the players (absent in tables created before codes existed). */
  code?: string | null;
  table: TableState;
  chat: ChatLine[];
  nextChatId: number;
  turnKey: string | null;
  deadline: number | null;
  nextHandAt: number | null;
  disconnectedAt: Record<string, number>;
  timeouts: Record<string, number>;
  updatedAt: number;
  tournament?: TournamentState | null;
  botAt?: number | null;
  meta?: Record<string, PlayerMeta>;
}

export class Room {
  table: TableState;
  chat: ChatLine[] = [];
  private nextChatId = 1;
  private pendingChat: ChatLine[] = [];
  private turnKey: string | null = null;
  deadline: number | null = null;
  nextHandAt: number | null = null;
  private disconnectedAt: Record<string, number> = {};
  private timeouts: Record<string, number> = {};
  private lastChatAt: Record<string, number> = {};
  updatedAt: number;
  /** Code others can use to join; set by the lobby when the table is created. */
  code: string | null = null;
  /** Set for ranked and training tournaments. */
  tournament: TournamentState | null = null;
  /** When the bot whose turn it is acts (they "think" for a moment like a person). */
  private botAt: number | null = null;
  /** Rank, rating and picture version of the humans at this table, set by the server when they connect. */
  meta: Record<string, PlayerMeta> = {};

  constructor(public id: string, public name: string, config: TableConfig, now: number, private rng: Rng = secureRng) {
    this.table = createTable(config);
    this.updatedAt = now;
  }

  static restore(s: RoomSnapshot, rng: Rng = secureRng): Room {
    const room = new Room(s.id, s.name, s.table.config, s.updatedAt, rng);
    Object.assign(room, {
      table: s.table, chat: s.chat, nextChatId: s.nextChatId, turnKey: s.turnKey, deadline: s.deadline,
      nextHandAt: s.nextHandAt, disconnectedAt: s.disconnectedAt, timeouts: s.timeouts, code: s.code ?? null,
      tournament: s.tournament ?? null, botAt: s.botAt ?? null, meta: s.meta ?? {},
    });
    return room;
  }

  snapshot(): RoomSnapshot {
    return {
      id: this.id, name: this.name, code: this.code, table: this.table, chat: this.chat, nextChatId: this.nextChatId, turnKey: this.turnKey,
      deadline: this.deadline, nextHandAt: this.nextHandAt, disconnectedAt: this.disconnectedAt, timeouts: this.timeouts,
      updatedAt: this.updatedAt, tournament: this.tournament, botAt: this.botAt, meta: this.meta,
    };
  }

  /** Stores what the table shows next to a player. Returns true when something changed (so unchanged data is never rewritten). */
  setMeta(userId: string, meta: PlayerMeta): boolean {
    const known = Object.hasOwn(this.meta, userId) ? this.meta[userId] : undefined;
    if (known && known.rank === meta.rank && known.rating === meta.rating && known.av === meta.av) return false;
    // A null-prototype-safe write: "__proto__" becomes an ordinary key.
    Object.defineProperty(this.meta, userId, { value: { ...meta }, enumerable: true, writable: true, configurable: true });
    return true;
  }

  /** Seated humans whose rank and picture are not known yet. */
  missingMeta(): string[] {
    return this.table.seats.flatMap((s) => (s && !s.isBot && !Object.hasOwn(this.meta, s.id) ? [s.id] : []));
  }

  /** Makes the next missingMeta() ask for this player again (they just connected: their picture may have changed). */
  forgetMeta(userId: string) {
    delete this.meta[userId];
  }

  /** Drops data of people who no longer sit at the table, so it cannot pile up. Returns true when something was removed. */
  pruneMeta(): boolean {
    const seated = new Set(this.table.seats.flatMap((s) => (s && !s.isBot ? [s.id] : [])));
    let changed = false;
    for (const id of Object.keys(this.meta)) {
      if (!seated.has(id)) {
        delete this.meta[id];
        changed = true;
      }
    }
    return changed;
  }

  // --- tournaments ---------------------------------------------------------------

  /** Seats the entrants (humans and bots) and schedules the first hand. The table must have been created with `tournament: true`. */
  startTournament(spec: TournamentSpec, now: number) {
    if (!this.table.config.tournament) throw new RoomError("This table is not a tournament table.");
    spec.entrants.forEach((e, i) => {
      this.table = sitDown(this.table, i, { id: e.uid, name: e.name, stack: spec.stack, isBot: !!e.bot });
      // Humans have to show up: until they connect, the usual 60 s seat hold counts down.
      if (!e.bot) this.disconnectedAt[e.uid] = now;
    });
    this.tournament = { spec, level: 0, handsInLevel: 0, places: [], finished: false, processed: 0, reported: false, outcome: null };
    this.nextHandAt = now + spec.firstHandDelayMs;
    this.system("The tournament starts in a moment. Good luck!", now);
  }

  private alive() {
    const t = this.tournament!;
    return t.spec.entrants.filter((e) => !t.places.some((p) => p.uid === e.uid));
  }

  tournamentView(): TournamentView | null {
    const t = this.tournament;
    if (!t) return null;
    const { smallBlind, bigBlind } = this.table.config;
    return {
      kind: t.spec.kind, level: t.level + 1, smallBlind, bigBlind, nextBigBlind: blindsForLevel(t.spec.stack, t.level + 1).bigBlind,
      handsLeftInLevel: Math.max(0, t.spec.handsPerLevel - t.handsInLevel), alive: this.alive().length, total: t.spec.entrants.length,
      places: [...t.places].sort((a, b) => a.place - b.place), finished: t.finished, outcome: t.outcome, startStack: t.spec.stack,
    };
  }

  /** The finished tournament, once, for the ranking service. */
  result(): TournamentResult | null {
    const t = this.tournament;
    if (!t || !t.finished || t.reported) return null;
    return { kind: t.spec.kind, roomId: this.id, variant: this.table.config.variant, places: [...t.places].sort((a, b) => a.place - b.place) };
  }

  /** Called with the rating changes after the ranking service processed the result. */
  setOutcome(changes: Change[]) {
    if (!this.tournament) return;
    this.tournament.reported = true;
    this.tournament.outcome = changes;
  }

  /** Eliminates players who lost their last chips in the hand that just ended, then raises the blinds or ends the tournament. */
  private processTournamentHand(now: number, handNumber: number) {
    const t = this.tournament!;
    t.processed = handNumber;
    const before = this.alive();
    const busted: Busted[] = [];
    for (const e of before) {
      const i = this.seatOf(e.uid);
      const seat = i === null ? null : this.table.seats[i];
      if (seat && seat.stack === 0) busted.push({ uid: e.uid, name: e.name, bot: !!e.bot, startStack: seat.startStack ?? 0, seat: i! });
    }
    for (const place of bustPlaces(busted, before.length)) {
      t.places.push(place);
      this.system(`${place.name} finished ${ordinal(place.place)}.`, now);
    }
    if (this.finishIfDone(now)) return;
    t.handsInLevel += 1;
    if (t.handsInLevel >= t.spec.handsPerLevel) {
      t.level += 1;
      t.handsInLevel = 0;
      const { smallBlind, bigBlind } = blindsForLevel(t.spec.stack, t.level);
      this.table = setBlinds(this.table, smallBlind, bigBlind);
      this.system(`Blinds are now ${smallBlind}/${bigBlind}.`, now);
    }
  }

  /** Ends the tournament when one player is left, or when only bots are (nobody to wait for). */
  private finishIfDone(now: number): boolean {
    const t = this.tournament!;
    if (t.finished) return true;
    const alive = this.alive();
    const hand = this.table.hand;
    if (hand && hand.phase !== "complete") return false; // wait for the running hand to be paid out
    if (alive.length > 1 && alive.some((e) => !e.bot)) return false;
    // Whoever is left finishes by chips (a single survivor is simply first).
    const stack = (uid: string) => this.table.seats[this.seatOf(uid) ?? -1]?.stack ?? 0;
    alive.sort((a, b) => stack(b.uid) - stack(a.uid));
    alive.forEach((e, i) => t.places.push({ uid: e.uid, name: e.name, place: i + 1, bot: !!e.bot }));
    t.finished = true;
    const winner = t.places.find((p) => p.place === 1);
    this.system(winner ? `${winner.name} wins the tournament!` : "The tournament is over.", now);
    this.deadline = null;
    this.nextHandAt = null;
    this.botAt = null;
    this.turnKey = null;
    return true;
  }

  /** A human leaves, disconnects for good or keeps timing out: they are out with the worst place still open. */
  private forfeit(userId: string, now: number) {
    const t = this.tournament;
    if (!t || t.finished) return;
    const entrant = t.spec.entrants.find((e) => e.uid === userId && !e.bot);
    if (!entrant || t.places.some((p) => p.uid === userId)) return;
    t.places.push({ uid: userId, name: entrant.name, place: this.alive().length, bot: false });
    this.system(`${entrant.name} left the tournament.`, now);
  }

  // --- queries ------------------------------------------------------------------

  seatOf(userId: string) {
    const i = this.table.seats.findIndex((s) => s?.id === userId);
    return i < 0 ? null : i;
  }

  /** Seated people (bots do not count: a table with only bots left is abandoned). */
  private live = () => this.table.seats.flatMap((s) => (s && !s.id.startsWith("left:") && !s.isBot ? [s] : []));

  summary(): RoomSummary {
    const hand = this.table.hand;
    const { variant, maxSeats, smallBlind, bigBlind } = this.table.config;
    return {
      id: this.id, name: this.name, variant, maxSeats, seated: this.live().length, smallBlind, bigBlind,
      playing: !!hand && hand.phase !== "complete", updatedAt: this.updatedAt,
    };
  }

  /** Personalised state for one user: only their own hole cards, the deck never leaves this class. */
  stateFor(userId: string, now: number): Extract<ServerMessage, { type: "state" }> {
    const seat = this.seatOf(userId);
    return {
      type: "state", view: viewFor(this.table, seat, this.meta), you: { userId, seat }, serverNow: now,
      deadline: this.deadline, nextHandAt: this.nextHandAt, roomName: this.name, code: this.code, tournament: this.tournamentView(),
      disconnected: Object.keys(this.disconnectedAt).flatMap((id) => { const s = this.seatOf(id); return s === null ? [] : [s]; }),
    };
  }

  /** Chat lines produced since the last call. */
  drainChat(): ChatLine[] {
    const lines = this.pendingChat;
    this.pendingChat = [];
    return lines;
  }

  /** Epoch ms of the next time tick() has something to do, or null. */
  nextWakeup(): number | null {
    const times = [this.deadline, this.nextHandAt, this.botAt, ...Object.values(this.disconnectedAt).map((t) => t + RECONNECT_SECONDS * 1000)];
    const valid = times.filter((t): t is number => t !== null);
    return valid.length ? Math.min(...valid) : null;
  }

  // --- connection lifecycle ------------------------------------------------------

  connected(userId: string, now: number) {
    delete this.disconnectedAt[userId];
    this.touch(now);
  }

  /** True while the player's connection is gone (their seat is held until the grace period ends). */
  isDisconnected(userId: string) {
    return Object.hasOwn(this.disconnectedAt, userId);
  }

  /** Called when the user's last socket closed. Their seat is held for RECONNECT_SECONDS. */
  disconnected(userId: string, now: number) {
    if (this.seatOf(userId) === null) return;
    this.disconnectedAt[userId] = now;
    this.touch(now);
  }

  // --- messages -----------------------------------------------------------------

  handle(userId: string, name: string, message: ClientMessage, now: number) {
    try {
      this.dispatch(userId, name, message, now);
    } catch (e) {
      // Rule violations (taking a seat that does not exist, ...) are the player's mistake, not a server error.
      if (e instanceof PokerError) throw new RoomError(e.message);
      throw e;
    }
  }

  private dispatch(userId: string, name: string, message: ClientMessage, now: number) {
    if (this.tournament && (message.type === "sit" || message.type === "sitOut" || message.type === "rebuy")) {
      throw new RoomError("That is not possible in a tournament.");
    }
    switch (message.type) {
      case "ping":
        return;
      case "sit": {
        if (this.seatOf(userId) !== null) throw new RoomError("You are already seated.");
        const free = message.seat !== undefined ? message.seat : this.table.seats.findIndex((s) => !s);
        if (free < 0 || !Number.isInteger(free)) throw new RoomError("The table is full.");
        this.table = sitDown(this.table, free, { id: userId, name, stack: PVP_STARTING_STACK });
        delete this.timeouts[userId];
        this.system(`${name} sat down.`, now);
        break;
      }
      case "leave":
        this.leave(userId, now);
        break;
      case "sitOut": {
        const seat = this.requireSeat(userId);
        this.table = setSittingOut(this.table, seat, !!message.value);
        if (!message.value) delete this.timeouts[userId];
        break;
      }
      case "rebuy": {
        const seat = this.requireSeat(userId);
        const s = this.table.seats[seat]!;
        if (s.stack > 0) throw new RoomError("You still have chips.");
        if (s.inHand && this.table.hand && this.table.hand.phase !== "complete") throw new RoomError("Wait until the hand is over.");
        this.table = setStack(this.table, seat, PVP_STARTING_STACK);
        break;
      }
      case "action": {
        const seat = this.requireSeat(userId);
        const hand = this.table.hand;
        if (!hand || hand.phase === "complete" || message.hand !== hand.number) throw new RoomError("That hand is already over.");
        try {
          this.table = applyAction(this.table, seat, message.action, this.rng);
        } catch (e) {
          if (e instanceof PokerError) throw new RoomError(e.message);
          throw e;
        }
        delete this.timeouts[userId];
        break;
      }
      case "chat": {
        this.requireSeat(userId);
        this.rateLimit(userId, now);
        const text = String(message.text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, CHAT_MAX);
        if (!text) return;
        this.say({ name, text }, now);
        return;
      }
      case "emote": {
        this.requireSeat(userId);
        this.rateLimit(userId, now);
        if (!(EMOTES as readonly string[]).includes(message.emote)) throw new RoomError("Unknown emote.");
        this.say({ name, text: message.emote, emote: true }, now);
        return;
      }
      default:
        throw new RoomError("Unknown message.");
    }
    this.touch(now);
    this.sync(now);
  }

  /** Runs due timers: reconnect expiry, turn timeouts, starting the next hand. */
  tick(now: number) {
    for (let guard = 0; guard < 30; guard++) {
      let progressed = false;
      for (const [userId, at] of Object.entries(this.disconnectedAt)) {
        if (now >= at + RECONNECT_SECONDS * 1000) {
          const name = this.table.seats[this.seatOf(userId) ?? -1]?.name ?? "A player";
          this.leave(userId, now, `${name} was disconnected and left the table.`);
          progressed = true;
        }
      }
      const hand = this.table.hand;
      const running = !!hand && hand.phase !== "complete";
      if (running && this.botAt !== null && now >= this.botAt) {
        const seatIndex = hand!.toAct;
        const seat = this.table.seats[seatIndex];
        this.botAt = null;
        if (seat?.isBot) {
          const level = this.tournament?.spec.entrants.find((e) => e.uid === seat.id)?.bot ?? "medium";
          let action;
          try {
            action = botDecide(this.table, seatIndex, level, this.rng);
          } catch {
            action = defaultAction(this.table, seatIndex); // a bot must never stall the table
          }
          this.table = applyAction(this.table, seatIndex, action, this.rng);
        }
        this.sync(now);
        progressed = true;
      } else if (running && this.deadline !== null && now >= this.deadline) {
        const seatIndex = hand!.toAct;
        const seat = this.table.seats[seatIndex]!;
        this.table = applyAction(this.table, seatIndex, defaultAction(this.table, seatIndex), this.rng);
        const count = (this.timeouts[seat.id] = (this.timeouts[seat.id] ?? 0) + 1);
        if (this.tournament) {
          // Nobody can sit out of a tournament: auto-fold, and after three timeouts in a row the player is out.
          if (count >= TOURNAMENT_STRIKES && !seat.isBot) this.leave(seat.id, now, `${seat.name} did not respond and is out of the tournament.`);
        } else if (count >= MAX_TIMEOUTS && this.table.seats[seatIndex]?.id === seat.id) {
          this.table = setSittingOut(this.table, seatIndex, true);
          this.system(`${seat.name} timed out and is now sitting out.`, now);
        }
        this.sync(now);
        progressed = true;
      } else if (this.nextHandAt !== null && now >= this.nextHandAt) {
        this.nextHandAt = null;
        if (canStartHand(this.table)) this.table = startHand(this.table, this.rng);
        this.sync(now);
        progressed = true;
      }
      if (!progressed) break;
    }
    this.touch(now);
  }

  // --- internals -------------------------------------------------------------------

  private leave(userId: string, now: number, message?: string) {
    const seat = this.seatOf(userId);
    delete this.disconnectedAt[userId];
    delete this.timeouts[userId];
    if (seat === null) return;
    const name = this.table.seats[seat]!.name;
    this.forfeit(userId, now);
    this.table = standUp(this.table, seat, this.rng);
    if (!this.tournament) this.system(message ?? `${name} left the table.`, now);
    else if (message) this.system(message, now);
    this.touch(now);
    this.sync(now);
  }

  private requireSeat(userId: string) {
    const seat = this.seatOf(userId);
    if (seat === null) throw new RoomError("Take a seat first.");
    return seat;
  }

  private rateLimit(userId: string, now: number) {
    if (now - (this.lastChatAt[userId] ?? 0) < CHAT_MIN_INTERVAL_MS) throw new RoomError("You are sending messages too fast.");
    this.lastChatAt[userId] = now;
  }

  private say(line: Omit<ChatLine, "id" | "at">, at: number) {
    const full = { ...line, id: this.nextChatId++, at };
    this.chat = [...this.chat, full].slice(-CHAT_KEEP);
    this.pendingChat.push(full);
  }

  private system(text: string, now: number) {
    this.say({ name: "", text, system: true }, now);
  }

  /** updatedAt is only informational, so it is bumped at most every 30 s: events that change nothing do not dirty the snapshot. */
  private touch(now: number) {
    if (now - this.updatedAt > 30_000) this.updatedAt = now;
  }

  /** Re-derives the turn deadline and the next-hand timer after any change of the table. */
  private sync(now: number) {
    const hand = this.table.hand;
    const t = this.tournament;
    if (t && hand && hand.phase === "complete" && t.processed !== hand.number) this.processTournamentHand(now, hand.number);
    if (t && !t.finished) this.finishIfDone(now);
    if (t?.finished) {
      this.turnKey = null;
      this.deadline = null;
      this.nextHandAt = null;
      this.botAt = null;
      return;
    }
    if (hand && hand.phase !== "complete") {
      const key = `${hand.number}:${hand.stageIndex}:${hand.toAct}`;
      if (key !== this.turnKey) {
        this.turnKey = key;
        this.deadline = now + (t?.spec.turnSeconds ?? TURN_SECONDS) * 1000;
        this.botAt = this.table.seats[hand.toAct]?.isBot ? now + thinkingTime(this.table, hand.toAct, this.rng) : null;
      }
      this.nextHandAt = null;
      return;
    }
    this.turnKey = null;
    this.deadline = null;
    this.botAt = null;
    if (!canStartHand(this.table)) this.nextHandAt = null;
    else if (this.nextHandAt === null) this.nextHandAt = now + (hand ? t?.spec.betweenHandsMs ?? BETWEEN_HANDS_MS : t?.spec.firstHandDelayMs ?? FIRST_HAND_DELAY_MS);
  }
}
