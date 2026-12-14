"use client";

import { useSyncExternalStore } from "react";
import type { HubMessage, Invite, SocialState } from "@/lib/poker/protocol";
import { sessionToken } from "@/lib/session";
import { getSocial, hubSocketUrl, hubTicket } from "@/lib/training-client";

// App-wide store for friends, friend requests and invitations. One WebSocket to the user's hub delivers changes
// instantly; it idles for free (hibernating on the server) and reconnects with a growing delay.

export interface SocialSnapshot extends SocialState {
  connected: boolean;
  /** Friends seen online at the last presence refresh. */
  online: string[];
  /** Items that arrived while the app was running (not part of the first state after connecting). */
  fresh: { invites: Invite[]; requests: string[] };
}

const EMPTY: SocialSnapshot = { friends: [], incoming: [], outgoing: [], invites: [], connected: false, online: [], fresh: { invites: [], requests: [] } };

let snapshot: SocialSnapshot = EMPTY;
const listeners = new Set<() => void>();
const emit = (next: SocialSnapshot) => {
  snapshot = next;
  listeners.forEach((l) => l());
};

let socket: WebSocket | null = null;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let pingTimer: ReturnType<typeof setInterval> | undefined;
let attempt = 0;
let activeFor: string | null = null;
let seenFirst = false;

function onState(state: SocialState) {
  const prev = snapshot;
  const knownInvites = new Set(prev.invites.map((i) => i.id));
  const knownRequests = new Set(prev.incoming.map((r) => r.uid));
  // After a (re)connect everything is "old" — only things that arrive afterwards are announced with a sound/notification.
  const fresh = seenFirst
    ? { invites: state.invites.filter((i) => !knownInvites.has(i.id)), requests: state.incoming.filter((r) => !knownRequests.has(r.uid)).map((r) => r.uid) }
    : { invites: [], requests: [] };
  seenFirst = true;
  emit({ ...prev, ...state, connected: true, fresh });
}

async function connect(token: string) {
  clearTimeout(retryTimer);
  try {
    const { ticket } = await hubTicket();
    if (activeFor !== token) return;
    const ws = new WebSocket(hubSocketUrl(ticket));
    socket = ws;
    ws.onopen = () => {
      attempt = 0;
    };
    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as HubMessage;
        if (message.type === "social") onState(message.state);
      } catch {
        /* "pong" and other non-JSON keep-alives */
      }
    };
    ws.onclose = () => {
      if (socket === ws) socket = null;
      emit({ ...snapshot, connected: false });
      if (activeFor === token) schedule(token);
    };
  } catch {
    if (activeFor === token) schedule(token);
  }
}

function schedule(token: string) {
  attempt += 1;
  // 2 s, 4 s ... up to 60 s: a down server is not hammered.
  retryTimer = setTimeout(() => void connect(token), Math.min(60_000, 1000 * 2 ** attempt));
}

/** Starts (or restarts) the connection for the logged-in user. Safe to call repeatedly. */
export function startSocial() {
  const token = sessionToken();
  if (!token) return stopSocial();
  if (activeFor === token) return;
  stopSocial();
  activeFor = token;
  seenFirst = false;
  void connect(token);
  pingTimer = setInterval(() => {
    if (socket?.readyState === WebSocket.OPEN) socket.send("ping");
  }, 55_000);
}

export function stopSocial() {
  activeFor = null;
  clearTimeout(retryTimer);
  clearInterval(pingTimer);
  socket?.close(1000, "logout");
  socket = null;
  emit(EMPTY);
}

/** Looks up which friends are online right now (one call per friend on the server, so only on demand). */
export async function refreshPresence() {
  try {
    const data = await getSocial(true);
    emit({ ...snapshot, online: data.online ?? [] });
  } catch {
    /* presence is a nicety */
  }
}

export function useSocial(): SocialSnapshot {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => EMPTY,
  );
}
