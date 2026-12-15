import { DurableObject } from "cloudflare:workers";
import { CODE_ALPHABET, CODE_LENGTH, normalizeCode, PVP_BLINDS, type ClientMessage, type HubMessage, type Person, type RoomSummary, type ServerMessage } from "../../src/lib/poker/protocol";
import { Room, RoomError, type RoomSnapshot } from "../../src/lib/poker/room";
import {
  assertUid, HubCore, removeFriend, respondToRequest, sendFriendRequest, sendInvite, SocialError,
  type Directory, type HubApi, type HubState, type PushItem, type RoomInfo,
} from "../../src/lib/poker/social";
import { signPushKey, verifyPushKey, verifyTicket } from "../../src/lib/poker/ticket";
import { isPushEndpoint, sendPush } from "../../src/lib/poker/vapid";
import { isVariantId, type VariantId } from "../../src/lib/poker/variants";

// PrimePoker Training Center — live tables, friends and invitations.
//   Worker (this file)  : verifies signed tickets, routes to Durable Objects. Not reachable from the internet
//                         (workers_dev = false); only the Pages project talks to it through a service binding.
//   Lobby (one instance): directory of tables, their join codes and who may enter private ones.
//   TableRoom (per table): the authoritative game, see src/lib/poker/room.ts.
//   UserHub (per user)   : friends, friend requests, invitations, push subscriptions, live notification socket.
// Nothing here touches the league database: training data and league data never meet.

export interface Env {
  TABLE_ROOM: DurableObjectNamespace<TableRoom>;
  LOBBY: DurableObjectNamespace<Lobby>;
  HUB: DurableObjectNamespace<UserHub>;
  TRAINING_SECRET: string;
  /** Web Push (optional): without these, invitations still arrive as popups while the app is open. */
  VAPID_PRIVATE_JWK?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_SUBJECT?: string;
}

const MAX_SOCKETS_PER_ROOM = 60;
const MAX_HUB_SOCKETS = 8;
const MAX_MESSAGE_BYTES = 2048;
const MAX_ROOMS = 200;
const MAX_ROOMS_PER_CREATOR = 3;
const MAX_ALLOWED_PER_PRIVATE_ROOM = 60;
const EMPTY_ROOM_TTL_MS = 2 * 60_000;
const JOIN_ATTEMPTS_PER_MINUTE = 10;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

async function sha256Hex(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Errors thrown inside a Durable Object arrive as plain Errors, so user-facing ones carry this marker. */
const SOCIAL_MARK = "SOCIAL:";
const asClientError = (e: unknown): string | null => {
  const message = e instanceof Error ? e.message : "";
  if (e instanceof SocialError) return e.message;
  const at = message.indexOf(SOCIAL_MARK);
  return at >= 0 ? message.slice(at + SOCIAL_MARK.length).trim() : null;
};

const directory = (env: Env): Directory => (uid) => env.HUB.get(env.HUB.idFromName(uid)) as unknown as HubApi;

/** Closes a fresh WebSocket right away with an application close code (4404 missing, 4403 forbidden). */
function rejectSocket(code: number, reason: string) {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(code, reason);
  return new Response(null, { status: 101, webSocket: pair[0] });
}

// --- Worker entry -----------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const first = parts[0];
    // The room id is part of what a ticket is valid for; everything that is not a table uses a lobby pass ("*").
    const scope = first === "rooms" && parts[1] && parts[1] !== "join" ? parts[1] : first === "hub" && parts[1] === "ws" ? "hub" : "*";
    const bearer = request.headers.get("Authorization")?.replace(/^Bearer /, "");
    const ticket = await verifyTicket(bearer ?? url.searchParams.get("ticket"), env.TRAINING_SECRET, scope, Date.now());
    if (!ticket) return json({ error: "Unauthorized." }, 401);
    const me: Person = { uid: ticket.uid, name: ticket.name };
    const lobby = env.LOBBY.get(env.LOBBY.idFromName("lobby"));
    const isWs = request.headers.get("Upgrade") === "websocket";

    try {
      // --- live notifications socket ---
      if (first === "hub" && parts[1] === "ws" && isWs) {
        if (ticket.room !== "hub") return json({ error: "Unauthorized." }, 401);
        const headers = new Headers(request.headers);
        headers.set("x-uid", me.uid);
        headers.set("x-name", encodeURIComponent(me.name));
        return env.HUB.get(env.HUB.idFromName(me.uid)).fetch(new Request("https://hub/ws", { headers }));
      }

      // --- tables ---
      if (first === "rooms") {
        if (parts.length === 1 && request.method === "GET") return lobby.fetch("https://lobby/list");
        if (parts.length === 1 && request.method === "POST") {
          const body = (await request.json().catch(() => null)) as { variant?: unknown; maxSeats?: unknown; private?: unknown } | null;
          if (!body || !isVariantId(body.variant) || !Number.isInteger(body.maxSeats) || (body.maxSeats as number) < 2 || (body.maxSeats as number) > 10) {
            return json({ error: "Choose a variant and 2 to 10 seats." }, 400);
          }
          return lobby.fetch("https://lobby/create", { method: "POST", body: JSON.stringify({ variant: body.variant, maxSeats: body.maxSeats, private: body.private === true, creator: me.uid }) });
        }
        if (parts[1] === "join" && request.method === "POST") {
          const body = (await request.json().catch(() => null)) as { code?: unknown } | null;
          const code = normalizeCode(typeof body?.code === "string" ? body.code : "");
          if (code.length !== CODE_LENGTH) return json({ error: "Enter the 6-character table code." }, 400);
          return lobby.fetch("https://lobby/join", { method: "POST", body: JSON.stringify({ code, uid: me.uid }) });
        }
        if (parts.length === 3 && parts[2] === "ws" && isWs) {
          // A lobby pass ("*") is valid for list/create/join only; entering a table needs a ticket made for exactly this table.
          if (ticket.room !== parts[1]) return json({ error: "Unauthorized." }, 401);
          const access = await lobby.fetch(`https://lobby/access?id=${encodeURIComponent(parts[1])}&uid=${encodeURIComponent(me.uid)}`);
          // Accept and close with an application code so the browser can tell the cases apart from a network error.
          if (access.status === 404) return rejectSocket(4404, "Table not found");
          if (access.status === 403) return rejectSocket(4403, "This table is private");
          const headers = new Headers(request.headers);
          // Identity comes from the verified ticket only, never from client-supplied headers.
          headers.set("x-uid", me.uid);
          headers.set("x-name", encodeURIComponent(me.name));
          return env.TABLE_ROOM.get(env.TABLE_ROOM.idFromName(parts[1])).fetch(new Request("https://room/ws", { headers }));
        }
        return json({ error: "Not found." }, 404);
      }

      // --- friends, invitations, push ---
      const dir = directory(env);
      const now = Date.now();
      const readBody = async () => ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
      const str = (v: unknown, max = 100) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
      const route = `${request.method} /${parts.join("/")}`;
      const hubOf = (uid: string) => env.HUB.get(env.HUB.idFromName(uid)) as unknown as UserHub;

      if (route === "GET /social") {
        await dir(me.uid).identify(me);
        const state = await dir(me.uid).social(now);
        // Presence is looked up only when asked for: it costs one call per friend.
        const online = url.searchParams.get("presence") ? (await Promise.all(state.friends.map(async (f) => ((await dir(f.uid).isOnline()) ? f.uid : null)))).filter(Boolean) : undefined;
        return json({ ...state, online });
      }
      if (route === "POST /friends/request") {
        const b = await readBody();
        const uid = str(b.uid), name = str(b.name, 60);
        if (!uid || !name) return json({ error: "Invalid request." }, 400);
        assertUid(uid);
        return json({ result: await sendFriendRequest(dir, me, { uid, name }, now) });
      }
      if (route === "POST /friends/respond") {
        const b = await readBody();
        const uid = str(b.uid);
        if (!uid || typeof b.accept !== "boolean") return json({ error: "Invalid request." }, 400);
        assertUid(uid);
        await respondToRequest(dir, me, uid, b.accept, now);
        return json({ ok: true });
      }
      if (route === "POST /friends/remove") {
        const uid = str((await readBody()).uid);
        if (!uid) return json({ error: "Invalid request." }, 400);
        assertUid(uid);
        await removeFriend(dir, me, uid);
        return json({ ok: true });
      }
      if (route === "POST /invites") {
        const b = await readBody();
        const uid = str(b.uid), roomId = str(b.roomId, 32);
        if (!uid || !roomId) return json({ error: "Invalid request." }, 400);
        assertUid(uid);
        const grant = async (id: string, from: string, to: string): Promise<RoomInfo> => {
          const res = await lobby.fetch("https://lobby/grant", { method: "POST", body: JSON.stringify({ id, from, to }) });
          if (!res.ok) throw new SocialError(res.status === 404 ? "That table no longer exists." : "You are not at that table.");
          return (await res.json()) as RoomInfo;
        };
        await sendInvite(dir, me, uid, roomId, grant, now, () => crypto.randomUUID().slice(0, 8));
        return json({ ok: true });
      }
      if (route === "POST /invites/dismiss") {
        const id = str((await readBody()).id);
        if (!id) return json({ error: "Invalid request." }, 400);
        await dir(me.uid).dismissInvite(id);
        return json({ ok: true });
      }
      if (route === "GET /push/key") return json({ key: env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK ? env.VAPID_PUBLIC_KEY : null });
      if (route === "POST /push/subscribe") {
        const b = await readBody();
        // The browser contributes randomness; the server binds it to this account and signs it.
        const random = str(b.key, 64);
        if (!isPushEndpoint(b.endpoint) || !random || !/^[A-Za-z0-9]{16,64}$/.test(random)) return json({ error: "Invalid subscription." }, 400);
        const key = await signPushKey(me.uid, random, env.TRAINING_SECRET);
        await dir(me.uid).identify(me);
        await hubOf(me.uid).addPush(b.endpoint, await sha256Hex(key), now);
        return json({ ok: true, key });
      }
      if (route === "POST /push/unsubscribe") {
        const endpoint = str((await readBody()).endpoint, 1000);
        if (endpoint) await hubOf(me.uid).removePush(endpoint);
        return json({ ok: true });
      }
      if (route === "POST /push/pending") {
        // Called by the service worker, which has no login: the subscription key it presents is the credential.
        const key = str((await readBody()).key, 200);
        // The signature is checked before any Durable Object is touched, so random callers cannot wake or create objects.
        const uid = await verifyPushKey(key, env.TRAINING_SECRET);
        if (!key || !uid) return json({ error: "Unknown subscription." }, 404);
        const items = await hubOf(uid).pending(await sha256Hex(key), now);
        return items ? json({ items }) : json({ error: "Unknown subscription." }, 404);
      }
      return json({ error: "Not found." }, 404);
    } catch (e) {
      const message = asClientError(e);
      if (message !== null) return json({ error: message }, 400);
      console.error("Worker error", e);
      return json({ error: "Something went wrong." }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

// --- Lobby ------------------------------------------------------------------------------

interface LobbyEntry extends RoomSummary {
  creator?: string;
  code: string;
  private: boolean;
  /** Who may enter a private table: the creator, people who entered its code, people who were invited. */
  allowed: string[];
}

export class Lobby extends DurableObject<Env> {
  /** Kept in memory while the object is awake, so reads never touch storage; writes happen only on real changes. */
  private cached: Map<string, LobbyEntry> | null = null;
  private joinAttempts = new Map<string, number[]>();

  private async rooms(): Promise<Map<string, LobbyEntry>> {
    this.cached ??= (await this.ctx.storage.get<Map<string, LobbyEntry>>("rooms")) ?? new Map();
    return this.cached;
  }

  /** Removes long-empty tables (and their stored game state). Returns true if anything was removed. */
  private async prune(rooms: Map<string, LobbyEntry>): Promise<boolean> {
    const now = Date.now();
    let removed = false;
    for (const [id, r] of rooms) {
      if (r.seated === 0 && now - r.updatedAt > EMPTY_ROOM_TTL_MS) {
        rooms.delete(id);
        removed = true;
        await this.env.TABLE_ROOM.get(this.env.TABLE_ROOM.idFromName(id)).destroy();
      }
    }
    return removed;
  }

  private newCode(rooms: Map<string, LobbyEntry>): string {
    const used = new Set([...rooms.values()].map((r) => r.code));
    for (;;) {
      const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
      const code = Array.from(bytes, (b) => CODE_ALPHABET[b & 31]).join(""); // 32 symbols: no modulo bias
      if (!used.has(code)) return code;
    }
  }

  private mayEnter(r: LobbyEntry, uid: string) {
    return !r.private || r.allowed.includes(uid);
  }

  private allow(r: LobbyEntry, uid: string): boolean {
    if (!r.private || r.allowed.includes(uid)) return true;
    if (r.allowed.length >= MAX_ALLOWED_PER_PRIVATE_ROOM) return false;
    r.allowed.push(uid);
    return true;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const rooms = await this.rooms();

    if (url.pathname === "/list") {
      if (await this.prune(rooms)) await this.ctx.storage.put("rooms", rooms);
      // Private tables are never listed; the list is identical for everybody (and cached at the edge).
      const list = [...rooms.values()].filter((r) => !r.private).map((r) => ({ id: r.id, name: r.name, variant: r.variant, maxSeats: r.maxSeats, seated: r.seated, smallBlind: r.smallBlind, bigBlind: r.bigBlind, playing: r.playing, updatedAt: r.updatedAt }));
      list.sort((a, b) => b.seated - a.seated || b.updatedAt - a.updatedAt);
      return json({ rooms: list });
    }

    if (url.pathname === "/access") {
      const r = rooms.get(url.searchParams.get("id") ?? "");
      if (!r) return json({ error: "Not found." }, 404);
      return this.mayEnter(r, url.searchParams.get("uid") ?? "") ? json({ ok: true }) : json({ error: "Private table." }, 403);
    }

    if (url.pathname === "/create" && request.method === "POST") {
      if (await this.prune(rooms)) await this.ctx.storage.put("rooms", rooms);
      const { variant, maxSeats, creator, private: isPrivate } = (await request.json()) as { variant: VariantId; maxSeats: number; creator: string; private: boolean };
      if (rooms.size >= MAX_ROOMS) return json({ error: "Too many open tables. Try again later." }, 429);
      if ([...rooms.values()].filter((r) => r.creator === creator).length >= MAX_ROOMS_PER_CREATOR) {
        return json({ error: `You can have at most ${MAX_ROOMS_PER_CREATOR} open tables.` }, 429);
      }
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
      const code = this.newCode(rooms);
      const name = `${isPrivate ? "Private table" : "Table"} ${code.slice(0, 4)}`;
      const entry: LobbyEntry = { id, name, variant, maxSeats, seated: 0, ...PVP_BLINDS, playing: false, updatedAt: Date.now(), creator, code, private: isPrivate, allowed: [creator] };
      await this.env.TABLE_ROOM.get(this.env.TABLE_ROOM.idFromName(id)).init(id, name, { variant, maxSeats, ...PVP_BLINDS }, code);
      rooms.set(id, entry);
      await this.ctx.storage.put("rooms", rooms);
      return json({ roomId: id, code });
    }

    if (url.pathname === "/join" && request.method === "POST") {
      const { code, uid } = (await request.json()) as { code: string; uid: string };
      // Codes are short, so guessing is slowed down per player.
      const now = Date.now();
      const recent = (this.joinAttempts.get(uid) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= JOIN_ATTEMPTS_PER_MINUTE) return json({ error: "Too many attempts. Wait a minute and try again." }, 429);
      this.joinAttempts.set(uid, [...recent, now]);
      const r = [...rooms.values()].find((x) => x.code === code);
      if (!r) return json({ error: "No table with that code." }, 404);
      if (!this.allow(r, uid)) return json({ error: "That table has no free guest places." }, 403);
      await this.ctx.storage.put("rooms", rooms);
      return json({ roomId: r.id });
    }

    // Used for invitations: the sender must have access, the invitee gets access.
    if (url.pathname === "/grant" && request.method === "POST") {
      const { id, from, to } = (await request.json()) as { id: string; from: string; to: string };
      const r = rooms.get(id);
      if (!r) return json({ error: "Not found." }, 404);
      if (!this.mayEnter(r, from)) return json({ error: "No access." }, 403);
      if (!this.allow(r, to)) return json({ error: "No free guest places." }, 403);
      await this.ctx.storage.put("rooms", rooms);
      return json({ roomId: r.id, roomName: r.name, variant: r.variant, code: r.code } satisfies RoomInfo);
    }

    if (url.pathname === "/update" && request.method === "POST") {
      const summary = (await request.json()) as RoomSummary;
      const existing = rooms.get(summary.id);
      if (existing) {
        rooms.set(summary.id, { ...existing, ...summary });
        await this.ctx.storage.put("rooms", rooms);
      }
      return json({ ok: true });
    }
    return json({ error: "Not found." }, 404);
  }
}

// --- One table --------------------------------------------------------------------------

interface Attachment {
  uid: string;
  name: string;
}

export class TableRoom extends DurableObject<Env> {
  private room: Room | null = null;
  /** Last "seated/playing" pair the lobby was told about, so it is only called on real changes. */
  private reported = "";
  /** What was last written to storage, so unchanged state is never written again. */
  private savedSnapshot = "";
  private savedAlarm: number | null | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keep-alive pings are answered by the runtime without waking this object.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async init(id: string, name: string, config: ConstructorParameters<typeof Room>[2], code: string) {
    this.room = new Room(id, name, config, Date.now());
    this.room.code = code;
    await this.save();
  }

  private async load(): Promise<Room | null> {
    if (!this.room) {
      const snapshot = await this.ctx.storage.get<RoomSnapshot>("room");
      if (snapshot) {
        this.room = Room.restore(snapshot);
        this.savedSnapshot = JSON.stringify(snapshot);
        const summary = this.room.summary();
        this.reported = `${summary.seated}/${summary.playing}`;
      }
    }
    return this.room;
  }

  /** Called by the lobby when an abandoned table is removed: frees its stored state. */
  async destroy() {
    for (const ws of this.ctx.getWebSockets()) ws.close(1001, "Table closed");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.room = null;
    this.savedSnapshot = "";
    this.savedAlarm = undefined;
  }

  async fetch(request: Request): Promise<Response> {
    const room = await this.load();
    if (!room) return new Response("Table not found", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS_PER_ROOM) return new Response("Table is full of spectators", { status: 503 });

    const uid = request.headers.get("x-uid")!;
    const name = decodeURIComponent(request.headers.get("x-name") ?? "Player");
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ uid, name } satisfies Attachment);

    const now = Date.now();
    room.connected(uid, now);
    this.send(server, { type: "chat", lines: room.chat });
    await this.afterChange(room);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const room = await this.load();
    const who = ws.deserializeAttachment() as Attachment | null;
    if (!room || !who) return;
    if (typeof raw !== "string" || raw.length > MAX_MESSAGE_BYTES) return this.send(ws, { type: "error", message: "Invalid message." });
    try {
      const message = JSON.parse(raw) as ClientMessage;
      if (typeof message !== "object" || message === null) throw new SyntaxError("not an object");
      if (message.type === "ping") return this.send(ws, { type: "pong" });
      room.handle(who.uid, who.name, message, Date.now());
    } catch (e) {
      const text = e instanceof RoomError ? e.message : e instanceof SyntaxError ? "Invalid message." : null;
      if (text === null) console.error("Room error", e);
      // A rejected message changed nothing: tell only the sender, do not broadcast or write.
      return this.send(ws, { type: "error", message: text ?? "Something went wrong." });
    }
    await this.afterChange(room);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    // The client closes with reason "left" when the player leaves on purpose: free the seat right away
    // instead of holding it for the reconnect grace period.
    if (reason === "left") await this.leftOnPurpose(ws);
    else await this.dropped(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      /* already closed */
    }
  }

  async webSocketError(ws: WebSocket) {
    await this.dropped(ws);
  }

  private othersOf(ws: WebSocket, uid: string) {
    return this.ctx.getWebSockets().filter((s) => s !== ws && (s.deserializeAttachment() as Attachment | null)?.uid === uid);
  }

  private async leftOnPurpose(ws: WebSocket) {
    const room = await this.load();
    const who = ws.deserializeAttachment() as Attachment | null;
    if (!room || !who) return;
    if (this.othersOf(ws, who.uid).length === 0) room.handle(who.uid, who.name, { type: "leave" }, Date.now());
    await this.afterChange(room);
  }

  private async dropped(ws: WebSocket) {
    const room = await this.load();
    const who = ws.deserializeAttachment() as Attachment | null;
    if (!room || !who) return;
    // The socket being closed may still be listed; count the *other* sockets of this user.
    if (this.othersOf(ws, who.uid).length === 0) room.disconnected(who.uid, Date.now());
    await this.afterChange(room);
  }

  async alarm() {
    const room = await this.load();
    if (!room) return;
    room.tick(Date.now());
    await this.afterChange(room);
  }

  private send(ws: WebSocket, message: ServerMessage) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      /* the socket is closing; its close handler cleans up */
    }
  }

  /** Persists, schedules the next timer, pushes personalised state to everybody and updates the lobby. */
  private async afterChange(room: Room) {
    const now = Date.now();
    const chat = room.drainChat();
    for (const ws of this.ctx.getWebSockets()) {
      const who = ws.deserializeAttachment() as Attachment | null;
      if (!who) continue;
      if (chat.length) this.send(ws, { type: "chat", lines: chat });
      this.send(ws, room.stateFor(who.uid, now));
    }
    await this.save();

    const summary = room.summary();
    const key = `${summary.seated}/${summary.playing}`;
    if (key !== this.reported) {
      this.reported = key;
      await this.env.LOBBY.get(this.env.LOBBY.idFromName("lobby")).fetch("https://lobby/update", { method: "POST", body: JSON.stringify(summary) });
    }
  }

  /** Writes only what actually changed: storage writes and alarm updates are the metered operations. */
  private async save() {
    const room = this.room;
    if (!room) return;
    const snapshot = JSON.stringify(room.snapshot());
    if (snapshot !== this.savedSnapshot) {
      await this.ctx.storage.put("room", room.snapshot());
      this.savedSnapshot = snapshot;
    }
    const wake = room.nextWakeup();
    if (wake !== this.savedAlarm) {
      if (wake === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(Math.max(wake, Date.now() + 1));
      this.savedAlarm = wake;
    }
  }
}

// --- One user: friends, invitations, notifications ------------------------------------------------

export class UserHub extends DurableObject<Env> {
  private core: HubCore | null = null;
  private saved = "";

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private async load(): Promise<HubCore | null> {
    if (!this.core) {
      const state = await this.ctx.storage.get<HubState>("hub");
      if (state) {
        this.core = new HubCore(state);
        this.saved = JSON.stringify(state);
      }
    }
    return this.core;
  }

  private async need(): Promise<HubCore> {
    const core = await this.load();
    if (!core) throw new Error(`${SOCIAL_MARK} That player has not opened the Training Center yet.`);
    return core;
  }

  /** Runs a hub operation; user-facing SocialErrors survive the trip across the RPC boundary. */
  private async guard<T>(fn: (core: HubCore) => T | Promise<T>, notify = false): Promise<T> {
    try {
      const result = await fn(await this.need());
      await this.commit(notify);
      return result;
    } catch (e) {
      if (e instanceof SocialError) throw new Error(`${SOCIAL_MARK} ${e.message}`);
      throw e;
    }
  }

  async identify(me: Person) {
    const core = await this.load();
    if (!core) this.core = HubCore.create(me.uid, me.name);
    else if (core.state.name !== me.name) core.setName(me.name);
    await this.commit(false);
  }

  social(now: number) { return this.guard((c) => c.social(now)); }
  isOnline() { return this.ctx.getWebSockets().length > 0; }
  assertCanAdd(other: Person) { return this.guard((c) => c.assertCanAdd(other)); }
  receiveRequest(from: Person, now: number) { return this.guard((c) => c.receiveRequest(from, now), true); }
  recordOutgoing(to: Person, now: number) { return this.guard((c) => c.recordOutgoing(to, now)); }
  becameFriends(other: Person, now: number) { return this.guard((c) => c.becameFriends(other, now)); }
  respond(uid: string, accept: boolean, now: number) { return this.guard((c) => c.respond(uid, accept, now)); }
  forget(uid: string) { return this.guard((c) => c.forget(uid)); }
  removeFriend(uid: string) { return this.guard((c) => c.removeFriend(uid)); }
  isFriend(uid: string) { return this.guard((c) => c.isFriend(uid)); }
  receiveInvite(invite: Parameters<HubCore["receiveInvite"]>[0], now: number) { return this.guard((c) => c.receiveInvite(invite, now), true); }
  dismissInvite(id: string) { return this.guard((c) => c.dismissInvite(id)); }
  addPush(endpoint: string, keyHash: string, now: number) { return this.guard((c) => c.addPush({ endpoint, keyHash, at: now })); }
  removePush(endpoint: string) { return this.guard((c) => c.removePush(endpoint)); }
  async pending(keyHash: string, now: number): Promise<PushItem[] | null> {
    const core = await this.load();
    return core ? core.pending(keyHash, now) : null;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const uid = request.headers.get("x-uid")!;
    const name = decodeURIComponent(request.headers.get("x-name") ?? "Player");
    await this.identify({ uid, name });
    // A user needs a handful of tabs, not thousands of connections: the oldest ones are closed.
    const open = this.ctx.getWebSockets();
    for (const old of open.slice(0, Math.max(0, open.length - (MAX_HUB_SOCKETS - 1)))) old.close(1008, "Too many connections");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    this.send(pair[1], { type: "social", state: this.core!.social(Date.now()) });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** The hub socket is one-way (server to browser): anything the client sends is ignored. */
  webSocketMessage() {}

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      /* already closed */
    }
  }

  private send(ws: WebSocket, message: HubMessage) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      /* closing */
    }
  }

  /** Saves if something changed, tells every open tab, and "knocks" via Web Push when nobody is looking. */
  private async commit(notify: boolean) {
    const core = this.core;
    if (!core) return;
    const json = JSON.stringify(core.state);
    const changed = json !== this.saved;
    if (changed) {
      await this.ctx.storage.put("hub", core.state);
      this.saved = json;
      const message: HubMessage = { type: "social", state: core.social(Date.now()) };
      for (const ws of this.ctx.getWebSockets()) this.send(ws, message);
    }
    if (changed && notify && this.ctx.getWebSockets().length === 0 && core.state.push.length > 0) this.ctx.waitUntil(this.knock(core));
  }

  private async knock(core: HubCore) {
    const { VAPID_PRIVATE_JWK: privateJwk, VAPID_PUBLIC_KEY: publicKey } = this.env;
    if (!privateJwk || !publicKey) return;
    const subject = this.env.VAPID_SUBJECT ?? "https://example.invalid";
    let dropped = false;
    for (const sub of [...core.state.push]) {
      const result = await sendPush(sub.endpoint, { privateJwk, publicKey }, subject, Date.now());
      if (result === "gone") {
        core.removePush(sub.endpoint);
        dropped = true;
      }
    }
    if (dropped) await this.commit(false);
  }
}
