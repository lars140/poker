import { signTicket, TICKET_TTL_MS, verifyTicket } from "../lib/poker/ticket";

// /api/training/*: the bridge between the website (which has a login session) and the training Worker
// (which only understands signed tickets). It never reads or writes league data; the only thing it takes from the
// league database is "who is this session?" — and only once per PASS_TTL_MS.
//
//   POST /session            Bearer <session token>  -> { pass }     (the only call that reads D1)
//   GET  /rooms              X-Training-Pass         -> table list   (cached at the edge for LIST_CACHE_SECONDS)
//   POST /rooms              X-Training-Pass         -> create table
//   POST /rooms/:id/ticket   X-Training-Pass         -> { ticket }   (signed here, no extra request)
//   GET  /rooms/:id/ws       ?ticket=                -> WebSocket    (verified by the Worker)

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
  whoami: (token: string | undefined) => Promise<Identity | null>,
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

  // The one call that needs the session (and therefore D1). Everything else uses the signed pass it returns.
  if (parts.length === 1 && parts[0] === "session" && request.method === "POST") {
    const auth = request.headers.get("Authorization");
    const me = await whoami(auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined);
    if (!me) return json(401, { error: "Please log in." }, cors);
    const expiresAt = now + PASS_TTL_MS;
    return json(200, { pass: await signTicket({ uid: me.id, name: cleanName(me.name), room: "*", exp: expiresAt }, secret), expiresAt }, cors);
  }

  if (parts[0] !== "rooms") return json(404, { error: "Not found." }, cors);
  const roomId = parts[1];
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

  if (roomId === undefined && request.method === "GET") {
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
  if (roomId === undefined && request.method === "POST") {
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
