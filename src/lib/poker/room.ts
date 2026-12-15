import { secureRng, type Rng } from "./cards";
import {
  applyAction, canStartHand, createTable, defaultAction, PokerError, setSittingOut, setStack, sitDown, standUp, startHand,
  type TableConfig, type TableState,
} from "./engine";
import {
  CHAT_MAX, EMOTES, MAX_TIMEOUTS, PVP_STARTING_STACK, RECONNECT_SECONDS, TURN_SECONDS,
  type ChatLine, type ClientMessage, type RoomSummary, type ServerMessage,
} from "./protocol";
import { viewFor } from "./view";

// Authoritative logic of one live table. No Cloudflare APIs in here: the Durable Object only moves
// messages in and out, persists snapshot() and sets an alarm for nextWakeup(). That keeps it unit-testable.

export class RoomError extends Error {}

export const FIRST_HAND_DELAY_MS = 3000;
export const BETWEEN_HANDS_MS = 5000;
const CHAT_KEEP = 50;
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

  constructor(public id: string, public name: string, config: TableConfig, now: number, private rng: Rng = secureRng) {
    this.table = createTable(config);
    this.updatedAt = now;
  }

  static restore(s: RoomSnapshot, rng: Rng = secureRng): Room {
    const room = new Room(s.id, s.name, s.table.config, s.updatedAt, rng);
    Object.assign(room, {
      table: s.table, chat: s.chat, nextChatId: s.nextChatId, turnKey: s.turnKey, deadline: s.deadline,
      nextHandAt: s.nextHandAt, disconnectedAt: s.disconnectedAt, timeouts: s.timeouts, code: s.code ?? null,
    });
    return room;
  }

  snapshot(): RoomSnapshot {
    return {
      id: this.id, name: this.name, code: this.code, table: this.table, chat: this.chat, nextChatId: this.nextChatId, turnKey: this.turnKey,
      deadline: this.deadline, nextHandAt: this.nextHandAt, disconnectedAt: this.disconnectedAt, timeouts: this.timeouts,
      updatedAt: this.updatedAt,
    };
  }

  // --- queries ------------------------------------------------------------------

  seatOf(userId: string) {
    const i = this.table.seats.findIndex((s) => s?.id === userId);
    return i < 0 ? null : i;
  }

  private live = () => this.table.seats.flatMap((s) => (s && !s.id.startsWith("left:") ? [s] : []));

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
      type: "state", view: viewFor(this.table, seat), you: { userId, seat }, serverNow: now,
      deadline: this.deadline, nextHandAt: this.nextHandAt, roomName: this.name, code: this.code,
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
    const times = [this.deadline, this.nextHandAt, ...Object.values(this.disconnectedAt).map((t) => t + RECONNECT_SECONDS * 1000)];
    const valid = times.filter((t): t is number => t !== null);
    return valid.length ? Math.min(...valid) : null;
  }

  // --- connection lifecycle ------------------------------------------------------

  connected(userId: string, now: number) {
    delete this.disconnectedAt[userId];
    this.touch(now);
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
      if (hand && hand.phase !== "complete" && this.deadline !== null && now >= this.deadline) {
        const seatIndex = hand.toAct;
        const seat = this.table.seats[seatIndex]!;
        this.table = applyAction(this.table, seatIndex, defaultAction(this.table, seatIndex), this.rng);
        const count = (this.timeouts[seat.id] = (this.timeouts[seat.id] ?? 0) + 1);
        if (count >= MAX_TIMEOUTS && this.table.seats[seatIndex]?.id === seat.id) {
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
    this.table = standUp(this.table, seat, this.rng);
    this.system(message ?? `${name} left the table.`, now);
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
    if (hand && hand.phase !== "complete") {
      const key = `${hand.number}:${hand.stageIndex}:${hand.toAct}`;
      if (key !== this.turnKey) {
        this.turnKey = key;
        this.deadline = now + TURN_SECONDS * 1000;
      }
      this.nextHandAt = null;
      return;
    }
    this.turnKey = null;
    this.deadline = null;
    if (!canStartHand(this.table)) this.nextHandAt = null;
    else if (this.nextHandAt === null) this.nextHandAt = now + (hand ? BETWEEN_HANDS_MS : FIRST_HAND_DELAY_MS);
  }
}
