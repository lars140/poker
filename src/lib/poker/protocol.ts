import type { Action } from "./engine";
import type { TournamentView } from "./tournament";
import type { VariantId } from "./variants";
import type { TableView } from "./view";

// Messages between the browser and a live table (TableRoom Durable Object). Shared by both sides.

export const PVP_STARTING_STACK = 5000;
export const PVP_BLINDS = { smallBlind: 25, bigBlind: 50 } as const;
export const TURN_SECONDS = 30;
export const RECONNECT_SECONDS = 60;
/** Consecutive timeouts after which a player is sat out automatically. */
export const MAX_TIMEOUTS = 2;
export const CHAT_MAX = 200;

export const EMOTES = ["👍", "👏", "😂", "😮", "😬", "🔥", "🙏", "GG", "NH"] as const;
export type Emote = (typeof EMOTES)[number];

export interface RoomSummary {
  id: string;
  name: string;
  variant: VariantId;
  maxSeats: number;
  seated: number;
  smallBlind: number;
  bigBlind: number;
  playing: boolean;
  updatedAt: number;
}

// --- friends & invitations ---------------------------------------------------------------

export interface Person {
  uid: string;
  name: string;
}

export interface Friend extends Person {
  since: number;
}

export interface FriendRequest extends Person {
  at: number;
}

export interface Invite {
  id: string;
  from: Person;
  roomId: string;
  roomName: string;
  variant: VariantId;
  /** Table code, so the invitee can also share or re-enter it. */
  code: string;
  at: number;
  expiresAt: number;
}

export interface SocialState {
  friends: Friend[];
  incoming: FriendRequest[];
  outgoing: FriendRequest[];
  invites: Invite[];
}

/** Where a player stands in a ranked queue. */
export interface QueueState {
  variant: VariantId;
  /** Players waiting for this variant, including you. */
  size: number;
  min: number;
  max: number;
  /** Epoch ms when the tournament starts with whoever is there, or null while fewer than `min` are waiting. */
  startsAt: number | null;
}

/** Sent over a user's hub socket: friends and invitations, the ranked queue, and "your tournament is ready". */
export type HubMessage =
  | { type: "social"; state: SocialState }
  | { type: "queue"; state: QueueState | null }
  | { type: "match"; roomId: string; variant: VariantId; kind: "training" | "ranked" };

export const INVITE_TTL_MS = 10 * 60_000;
/** Alphabet without 0/O/1/I so codes can be read out loud. */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 6;
export const normalizeCode = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, CODE_LENGTH);

export type ClientMessage =
  | { type: "sit"; seat?: number }
  | { type: "leave" }
  | { type: "action"; action: Action; hand: number }
  | { type: "sitOut"; value: boolean }
  | { type: "rebuy" }
  | { type: "chat"; text: string }
  | { type: "emote"; emote: Emote }
  | { type: "ping" };

export interface ChatLine {
  id: number;
  at: number;
  name: string;
  text: string;
  emote?: boolean;
  system?: boolean;
}

export type ServerMessage =
  | {
      type: "state";
      view: TableView;
      you: { userId: string; seat: number | null };
      /** Server clock (epoch ms) when this message was sent; clients use it to correct clock skew. */
      serverNow: number;
      /** Epoch ms (server clock) when the player to act times out, or null. */
      deadline: number | null;
      /** Epoch ms when the next hand starts, or null. */
      nextHandAt: number | null;
      /** Seats whose player is disconnected (seat is held). */
      disconnected: number[];
      roomName: string;
      /** Code others can use to join this table. */
      code: string | null;
      /** Present for ranked/training tournaments. */
      tournament: TournamentView | null;
    }
  | { type: "chat"; lines: ChatLine[] }
  | { type: "error"; message: string }
  | { type: "pong" };
