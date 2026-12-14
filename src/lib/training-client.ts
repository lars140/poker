"use client";

import { API_URL } from "@/lib/config";
import type { RoomSummary } from "@/lib/poker/protocol";
import type { VariantId } from "@/lib/poker/variants";
import { ApiError, apiRequest, sessionToken } from "@/lib/session";

// Live (PvP) Training Center API. Requests go through the Pages Function at /api/training/*.
//
// To keep the number of requests (and database reads) low, the session is exchanged for a signed "pass" once;
// the pass is then valid for 10 minutes and checked without touching the database. It is only kept in memory.

interface Pass {
  pass: string;
  expiresAt: number;
  /** The session token this pass was issued for: a pass never outlives a log-out / log-in as someone else. */
  forToken?: string | null;
}

let current: Pass | null = null;
let pending: Promise<Pass> | null = null;
const MARGIN_MS = 60_000;

async function getPass(force = false): Promise<string> {
  const token = sessionToken();
  if (!force && current && current.forToken === token && current.expiresAt - Date.now() > MARGIN_MS) return current.pass;
  // Concurrent callers share one request.
  pending ??= apiRequest<Pass>("POST", "/api/training/session")
    .then((p) => (current = { ...p, forToken: token }))
    .finally(() => { pending = null; });
  return (await pending).pass;
}

async function withPass<T>(call: (pass: string) => Promise<T>): Promise<T> {
  try {
    return await call(await getPass());
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 401) throw e;
    return call(await getPass(true)); // the pass may have expired or the secret rotated: retry once
  }
}

const authed = (pass: string) => ({ "X-Training-Pass": pass });

export const listRooms = () =>
  withPass((pass) => apiRequest<{ rooms: RoomSummary[] }>("GET", "/api/training/rooms", undefined, authed(pass)));

export const createRoom = (variant: VariantId, maxSeats: number) =>
  withPass((pass) => apiRequest<{ roomId: string }>("POST", "/api/training/rooms", { variant, maxSeats }, authed(pass)));

/** A short-lived (60 s) signed ticket for one table. It authenticates the WebSocket without putting the session token in a URL. */
export const roomTicket = (roomId: string) =>
  withPass((pass) => apiRequest<{ ticket: string }>("POST", `/api/training/rooms/${encodeURIComponent(roomId)}/ticket`, undefined, authed(pass)));

export function roomSocketUrl(roomId: string, ticket: string) {
  const base = API_URL || window.location.origin;
  const url = new URL(`/api/training/rooms/${encodeURIComponent(roomId)}/ws`, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}
