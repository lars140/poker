import { signTicket, TICKET_TTL_MS } from "../lib/poker/ticket";

// /api/training/*: the bridge between the website (which has a login session) and the training Worker
// (which only understands signed tickets). It never reads or writes league data; the only thing it takes from the
// league database is "who is this session?".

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

const json = (status: number, body: unknown, headers: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" } });

export function corsFor(request: Request, env: TrainingEnv): Record<string, string> {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  const headers: Record<string, string> = { Vary: "Origin" };
  if (origin && allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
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
): Promise<Response> {
  const cors = corsFor(request, env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (!env.TRAINING || !env.TRAINING_SECRET) return json(503, { error: "Live tables are not set up on this server yet." }, cors);

  const url = new URL(request.url);
  const parts = url.pathname.replace(/^\/api\/training\/?/, "").split("/").filter(Boolean); // ["rooms", id?, action?]
  if (parts[0] !== "rooms") return json(404, { error: "Not found." }, cors);
  const roomId = parts[1];
  if (roomId !== undefined && !/^[a-z0-9]{6,32}$/.test(roomId)) return json(404, { error: "Table not found." }, cors);

  // WebSocket: authenticated by the ticket in the query string (checked by the Worker), plus an Origin check,
  // because browsers do not apply CORS to WebSockets.
  if (parts[2] === "ws" && request.headers.get("Upgrade") === "websocket") {
    const origin = request.headers.get("Origin");
    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
    if (origin && origin !== url.origin && !allowed.includes(origin)) return json(403, { error: "Forbidden." }, {});
    const target = new URL(`https://training/rooms/${roomId}/ws`);
    target.search = url.search;
    return env.TRAINING.fetch(new Request(target, request));
  }

  const auth = request.headers.get("Authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
  const me = await whoami(token);
  if (!me) return json(401, { error: "Please log in." }, cors);
  const name = cleanName(me.name);
  const ticketFor = (room: string) => signTicket({ uid: me.id, name, room, exp: now + TICKET_TTL_MS }, env.TRAINING_SECRET!);
  const forward = async (path: string, init: RequestInit, room: string) => {
    const res = await env.TRAINING!.fetch(`https://training${path}`, {
      ...init,
      headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${await ticketFor(room)}` },
    });
    return new Response(res.body, { status: res.status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
  };

  if (roomId === undefined) {
    if (request.method === "GET") return forward("/rooms", { method: "GET" }, "*");
    if (request.method === "POST") {
      const text = await request.text();
      if (text.length > 1000) return json(413, { error: "Request too large." }, cors);
      return forward("/rooms", { method: "POST", body: text }, "*");
    }
  }
  if (roomId !== undefined && parts[2] === "ticket" && parts.length === 3 && request.method === "POST") {
    const exists = await forward(`/rooms/${roomId}/exists`, { method: "GET" }, roomId);
    if (!exists.ok) return exists;
    return json(200, { ticket: await ticketFor(roomId) }, cors);
  }
  return json(404, { error: "Not found." }, cors);
}
