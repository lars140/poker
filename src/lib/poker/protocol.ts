import type { Action } from "./engine";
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
    }
  | { type: "chat"; lines: ChatLine[] }
  | { type: "error"; message: string }
  | { type: "pong" };
