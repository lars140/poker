import { signTicket, TICKET_TTL_MS, verifyTicket } from "../lib/poker/ticket";

// /api/training/*: the bridge between the website (which has a login session) and the training Worker
// (which only understands signed tickets). It never reads or writes league data; the only thing it takes from the
// league database is "who is this session?" — and only once per PASS_TTL_MS.
//
//   POST /session            Bearer <session token>  -> { pass }     (reads D1 once per pass)
//   GET  /rooms              X-Training-Pass         -> table list   (cached at the edge for LIST_CACHE_SECONDS)
//   POST /rooms              X-Training-Pass         -> create table (optionally private)
//   POST /rooms/join         X-Training-Pass         -> enter a table by its code
//   POST /rooms/:id/ticket   X-Training-Pass         -> { ticket }   (signed here, no extra request)
//   GET  /rooms/:id/ws       ?ticket=                -> WebSocket    (verified by the Worker)
//   POST /hub/ticket         X-Training-Pass         -> { ticket }   for the personal notification socket
//   GET  /hub/ws             ?ticket=                -> WebSocket    (friend requests and invitations arrive here)
//   GET  /social, POST /friends/*, /invites*, /push/*              -> friends, invitations, Web Push
//   GET  /ranked/profile|leaderboard, POST /ranked/queue|leave|training -> ranked ladder
//   POST /friends/request    Bearer + X-Training-Pass {username}    -> the username is resolved here, from the league
//                                                                      accounts, so a client can never name an id itself

export const PASS_TTL_MS = 10 * 60_000;
export const LIST_CACHE_SECONDS = 5;

export interface TrainingEnv {
  /** Service binding to the primepoker-training Worker. Missing in setups that did not deploy it. */
  TRAINING?: { fetch(input: Request | string, init?: RequestInit): Promise<Response> };
  TRAINING_SECRET?: string;
  ALLOWED_ORIGINS?: string;
}

export interface Identity {
  id: string;
  name: string;
}

/** What the bridge needs from the account database. Both calls read it, so they are used sparingly. */
export interface Accounts {
  /** Who is this session? */
  whoami(token: string | undefined): Promise<Identity | null>;
  /** Which account has this username? Only called for a valid session. */
  lookup(token: string | undefined, username: string): Promise<Identity | null>;
}

/** Plain forwards: client call -> Worker path. Bodies are validated by the Worker. */
const FORWARDS = new Set([
  "GET /social", "POST /friends/respond", "POST /friends/remove", "POST /invites", "POST /invites/dismiss",
  "GET /push/key", "POST /push/subscribe", "POST /push/unsubscribe", "POST /rooms/join",
  "GET /ranked/profile", "GET /ranked/leaderboard", "POST /ranked/queue", "POST /ranked/leave", "POST /ranked/training",
]);

/** The part of the Workers Cache API that is used here (caches.default). */
export interface ListCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

const json = (status: number, body: unknown, headers: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" } });

const allowedOrigins = (env: TrainingEnv) => (env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);

export function corsFor(request: Request, env: TrainingEnv): Record<string, string> {
  const origin = request.headers.get("Origin");
  const headers: Record<string, string> = { Vary: "Origin" };
  if (origin && allowedOrigins(env).includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-Training-Pass";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

const cleanName = (name: string) => name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 24) || "Player";

export async function handleTraining(
  request: Request,
  env: TrainingEnv,
  accounts: Accounts,
  now = Date.now(),
  cache?: ListCache,
): Promise<Response> {
  const cors = corsFor(request, env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (!env.TRAINING || !env.TRAINING_SECRET) return json(503, { error: "Live tables are not set up on this server yet." }, cors);
  const secret = env.TRAINING_SECRET;

  const url = new URL(request.url);
  const parts = url.pathname.replace(/^\/api\/training\/?/, "").split("/").filter(Boolean);

  // WebSocket: authenticated by the ticket in the query string (checked by the Worker), plus an Origin check,
  // because browsers do not apply CORS to WebSockets.
  if (parts[0] === "rooms" && parts[2] === "ws" && request.headers.get("Upgrade") === "websocket") {
    if (!/^[a-z0-9]{6,32}$/.test(parts[1])) return json(404, { error: "Table not found." }, {});
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin && !allowedOrigins(env).includes(origin)) return json(403, { error: "Forbidden." }, {});
    const target = new URL(`https://training/rooms/${parts[1]}/ws`);
    target.search = url.search;
    return env.TRAINING.fetch(new Request(target, request));
  }

  if (parts[0] === "hub" && parts[1] === "ws" && request.headers.get("Upgrade") === "websocket") {
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin && !allowedOrigins(env).includes(origin)) return json(403, { error: "Forbidden." }, {});
    const target = new URL("https://training/hub/ws");
    target.search = url.search;
    return env.TRAINING.fetch(new Request(target, request));
  }

  // The service worker has no login; it proves itself with the key of its push subscription (checked by the Worker).
  if (parts.length === 2 && parts[0] === "push" && parts[1] === "pending" && request.method === "POST") {
    const text = await request.text();
    if (text.length > 400) return json(413, { error: "Request too large." }, cors);
    const anonymous = await signTicket({ uid: "-", name: "-", room: "*", exp: now + TICKET_TTL_MS }, secret);
    const res = await env.TRAINING.fetch("https://training/push/pending", { method: "POST", body: text, headers: { "Content-Type": "application/json", Authorization: `Bearer ${anonymous}` } });
    return new Response(res.body, { status: res.status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }

  // The one call that needs the session (and therefore D1). Everything else uses the signed pass it returns.
  if (parts.length === 1 && parts[0] === "session" && request.method === "POST") {
    const auth = request.headers.get("Authorization");
    const me = await accounts.whoami(auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined);
    if (!me) return json(401, { error: "Please log in." }, cors);
    const expiresAt = now + PASS_TTL_MS;
    return json(200, { pass: await signTicket({ uid: me.id, name: cleanName(me.name), room: "*", exp: expiresAt }, secret), expiresAt }, cors);
  }

  const route = `${request.method} /${parts.join("/")}`;
  const social = FORWARDS.has(route) || route === "POST /friends/request" || route === "POST /hub/ticket";
  if (parts[0] !== "rooms" && !social) return json(404, { error: "Not found." }, cors);
  // "join" is a keyword, not a table id.
  const roomId = parts[0] === "rooms" && parts[1] !== "join" ? parts[1] : undefined;
  if (roomId !== undefined && !/^[a-z0-9]{6,32}$/.test(roomId)) return json(404, { error: "Table not found." }, cors);

  const pass = request.headers.get("X-Training-Pass");
  const me = await verifyTicket(pass, secret, "*", now);
  if (!me || me.room !== "*") return json(401, { error: "Please log in." }, cors);

  const forward = async (path: string, init: RequestInit) => {
    const res = await env.TRAINING!.fetch(`https://training${path}`, {
      ...init,
      headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${pass}` },
    });
    return new Response(res.body, { status: res.status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
  };

  if (route === "POST /hub/ticket") {
    return json(200, { ticket: await signTicket({ uid: me.uid, name: me.name, room: "hub", exp: now + TICKET_TTL_MS }, secret) }, cors);
  }
  if (route === "POST /friends/request") {
    const text = await request.text();
    let username = "";
    try {
      const parsed = JSON.parse(text) as { username?: unknown };
      username = typeof parsed.username === "string" ? parsed.username : "";
    } catch {
      /* handled below */
    }
    if (!username.trim() || text.length > 300) return json(400, { error: "Enter a username." }, cors);
    const auth = request.headers.get("Authorization");
    const other = await accounts.lookup(auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined, username);
    if (!other) return json(404, { error: "No account with that username." }, cors);
    return forward("/friends/request", { method: "POST", body: JSON.stringify({ uid: other.id, name: cleanName(other.name) }) });
  }
  if (FORWARDS.has(route)) {
    const text = request.method === "POST" ? await request.text() : undefined;
    if (text !== undefined && text.length > 2000) return json(413, { error: "Request too large." }, cors);
    return forward(`/${parts.join("/")}${url.search}`, { method: request.method, ...(text ? { body: text } : {}) });
  }

  if (parts[0] === "rooms" && roomId === undefined && request.method === "GET" && parts.length === 1) {
    // The list is the same for everybody, so one worker call serves all pollers for a few seconds.
    const key = new Request("https://training-cache.internal/rooms");
    const hit = await cache?.match(key);
    if (hit) return new Response(hit.body, { status: 200, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
    const res = await forward("/rooms", { method: "GET" });
    if (res.ok && cache) {
      await cache.put(key, new Response(await res.clone().text(), { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${LIST_CACHE_SECONDS}` } }));
    }
    return res;
  }
  if (parts[0] === "rooms" && roomId === undefined && request.method === "POST" && parts.length === 1) {
    const text = await request.text();
    if (text.length > 1000) return json(413, { error: "Request too large." }, cors);
    return forward("/rooms", { method: "POST", body: text });
  }
  if (roomId !== undefined && parts[2] === "ticket" && parts.length === 3 && request.method === "POST") {
    // Signed locally: whether the table exists is decided by the WebSocket handshake (close code 4404).
    return json(200, { ticket: await signTicket({ uid: me.uid, name: me.name, room: roomId, exp: now + TICKET_TTL_MS }, secret) }, cors);
  }
  return json(404, { error: "Not found." }, cors);
}
