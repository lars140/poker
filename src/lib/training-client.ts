"use client";

import { API_URL } from "@/lib/config";
import type { RoomSummary, SocialState } from "@/lib/poker/protocol";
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

export async function withPass<T>(call: (pass: string) => Promise<T>): Promise<T> {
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

export const createRoom = (variant: VariantId, maxSeats: number, isPrivate = false) =>
  withPass((pass) => apiRequest<{ roomId: string; code: string }>("POST", "/api/training/rooms", { variant, maxSeats, private: isPrivate }, authed(pass)));

/** Enter a table (public or private) by its 6-character code. Returns the table id to navigate to. */
export const joinByCode = (code: string) =>
  withPass((pass) => apiRequest<{ roomId: string }>("POST", "/api/training/rooms/join", { code }, authed(pass)));

// --- friends & invitations ---------------------------------------------------------------

export type SocialResponse = SocialState & { online?: string[] };

export const getSocial = (presence = false) =>
  withPass((pass) => apiRequest<SocialResponse>("GET", `/api/training/social${presence ? "?presence=1" : ""}`, undefined, authed(pass)));

export const requestFriend = (username: string) =>
  withPass((pass) => apiRequest<{ result: "pending" | "accepted" }>("POST", "/api/training/friends/request", { username }, authed(pass)));

export const respondToFriend = (uid: string, accept: boolean) =>
  withPass((pass) => apiRequest<{ ok: true }>("POST", "/api/training/friends/respond", { uid, accept }, authed(pass)));

export const removeFriendById = (uid: string) =>
  withPass((pass) => apiRequest<{ ok: true }>("POST", "/api/training/friends/remove", { uid }, authed(pass)));

export const inviteFriend = (uid: string, roomId: string) =>
  withPass((pass) => apiRequest<{ ok: true }>("POST", "/api/training/invites", { uid, roomId }, authed(pass)));

export const dismissInviteById = (id: string) =>
  withPass((pass) => apiRequest<{ ok: true }>("POST", "/api/training/invites/dismiss", { id }, authed(pass)));

export const pushKey = () =>
  withPass((pass) => apiRequest<{ key: string | null }>("GET", "/api/training/push/key", undefined, authed(pass)));

export const savePushSubscription = (endpoint: string, key: string) =>
  withPass((pass) => apiRequest<{ ok: true }>("POST", "/api/training/push/subscribe", { endpoint, key }, authed(pass)));

export const dropPushSubscription = (endpoint: string) =>
  withPass((pass) => apiRequest<{ ok: true }>("POST", "/api/training/push/unsubscribe", { endpoint }, authed(pass)));

/** Ticket for the personal notification socket (friend requests and invitations arrive there). */
export const hubTicket = () =>
  withPass((pass) => apiRequest<{ ticket: string }>("POST", "/api/training/hub/ticket", undefined, authed(pass)));

export function hubSocketUrl(ticket: string) {
  const url = new URL("/api/training/hub/ws", API_URL || window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}

/** The user id inside the current pass (needed to build the push key); fetched with the first session call. */
export const myUid = () => withPass((pass) => Promise.resolve(JSON.parse(atob(pass.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))).uid as string));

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
