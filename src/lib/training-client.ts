"use client";

import { API_URL } from "@/lib/config";
import type { RoomSummary } from "@/lib/poker/protocol";
import type { VariantId } from "@/lib/poker/variants";
import { apiRequest } from "@/lib/session";

// Live (PvP) Training Center API. Requests go through the Pages Function at /api/training/*, which checks the
// session and forwards to the Durable Objects of the training worker.

export const listRooms = () => apiRequest<{ rooms: RoomSummary[] }>("GET", "/api/training/rooms");

export const createRoom = (variant: VariantId, maxSeats: number) =>
  apiRequest<{ roomId: string }>("POST", "/api/training/rooms", { variant, maxSeats });

/** A short-lived (60 s) signed ticket for one table. It authenticates the WebSocket without putting the session token in a URL. */
export const roomTicket = (roomId: string) =>
  apiRequest<{ ticket: string }>("POST", `/api/training/rooms/${encodeURIComponent(roomId)}/ticket`);

export function roomSocketUrl(roomId: string, ticket: string) {
  const base = API_URL || window.location.origin;
  const url = new URL(`/api/training/rooms/${encodeURIComponent(roomId)}/ws`, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}
