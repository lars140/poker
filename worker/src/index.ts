import { DurableObject } from "cloudflare:workers";
import { isVariantId } from "../../src/lib/poker/variants";
import { PVP_BLINDS, type ClientMessage, type RoomSummary, type ServerMessage } from "../../src/lib/poker/protocol";
import { Room, RoomError, type RoomSnapshot } from "../../src/lib/poker/room";
import { verifyTicket } from "../../src/lib/poker/ticket";

// PrimePoker Training Center — live tables.
//   Worker (this file)  : verifies signed tickets, routes to Durable Objects. Not reachable from the internet
//                         (workers_dev = false); only the Pages project talks to it through a service binding.
//   Lobby (one instance): directory of open tables.
//   TableRoom (one per table): the authoritative game, see src/lib/poker/room.ts.
// Nothing here touches the league database: training data and league data never meet.

export interface Env {
  TABLE_ROOM: DurableObjectNamespace<TableRoom>;
  LOBBY: DurableObjectNamespace<Lobby>;
  TRAINING_SECRET: string;
}

const MAX_SOCKETS_PER_ROOM = 60;
const MAX_MESSAGE_BYTES = 2048;
const MAX_ROOMS = 200;
const MAX_ROOMS_PER_CREATOR = 3;
const EMPTY_ROOM_TTL_MS = 2 * 60_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

// --- Worker entry -----------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // ["rooms", id?, action?]
    if (parts[0] !== "rooms") return json({ error: "Not found." }, 404);
    const roomId = parts[1] ?? "*";
    const bearer = request.headers.get("Authorization")?.replace(/^Bearer /, "");
    const token = bearer ?? url.searchParams.get("ticket");
    const ticket = await verifyTicket(token, env.TRAINING_SECRET, roomId, Date.now());
    if (!ticket) return json({ error: "Unauthorized." }, 401);

    const lobby = env.LOBBY.get(env.LOBBY.idFromName("lobby"));

    if (parts.length === 1) {
      if (request.method === "GET") return lobby.fetch("https://lobby/list");
      if (request.method === "POST") {
        const body = (await request.json().catch(() => null)) as { variant?: unknown; maxSeats?: unknown } | null;
        if (!body || !isVariantId(body.variant) || !Number.isInteger(body.maxSeats) || (body.maxSeats as number) < 2 || (body.maxSeats as number) > 10) {
          return json({ error: "Choose a variant and 2 to 10 seats." }, 400);
        }
        return lobby.fetch("https://lobby/create", { method: "POST", body: JSON.stringify({ variant: body.variant, maxSeats: body.maxSeats, creator: ticket.uid }) });
      }
    }

    if (parts.length === 3 && parts[2] === "ws" && request.headers.get("Upgrade") === "websocket") {
      // A lobby pass ("*") is valid for list/create only; joining a table needs a ticket made for exactly this table.
      if (ticket.room !== roomId) return json({ error: "Unauthorized." }, 401);
      if ((await lobby.fetch(`https://lobby/has?id=${encodeURIComponent(roomId)}`)).status !== 200) {
        // Accept and close with 4404 so the browser can tell "table is gone" from a network error.
        const pair = new WebSocketPair();
        pair[1].accept();
        pair[1].close(4404, "Table not found");
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      const stub = env.TABLE_ROOM.get(env.TABLE_ROOM.idFromName(roomId));
      const headers = new Headers(request.headers);
      // Identity comes from the verified ticket only, never from client-supplied headers.
      headers.set("x-uid", ticket.uid);
      headers.set("x-name", encodeURIComponent(ticket.name));
      return stub.fetch(new Request("https://room/ws", { headers }));
    }
    return json({ error: "Not found." }, 404);
  },
} satisfies ExportedHandler<Env>;

// --- Lobby ------------------------------------------------------------------------------

interface LobbyEntry extends RoomSummary {
  creator?: string;
}

export class Lobby extends DurableObject<Env> {
  /** Kept in memory while the object is awake, so reads never touch storage; writes happen only on real changes. */
  private cached: Map<string, LobbyEntry> | null = null;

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

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const rooms = await this.rooms();

    if (url.pathname === "/list") {
      if (await this.prune(rooms)) await this.ctx.storage.put("rooms", rooms);
      const list = [...rooms.values()].map((r) => ({ id: r.id, name: r.name, variant: r.variant, maxSeats: r.maxSeats, seated: r.seated, smallBlind: r.smallBlind, bigBlind: r.bigBlind, playing: r.playing, updatedAt: r.updatedAt }));
      list.sort((a, b) => b.seated - a.seated || b.updatedAt - a.updatedAt);
      return json({ rooms: list });
    }

    if (url.pathname === "/has") return rooms.has(url.searchParams.get("id") ?? "") ? json({ ok: true }) : json({ error: "Not found." }, 404);

    if (url.pathname === "/create" && request.method === "POST") {
      if (await this.prune(rooms)) await this.ctx.storage.put("rooms", rooms);
      const { variant, maxSeats, creator } = (await request.json()) as { variant: RoomSummary["variant"]; maxSeats: number; creator: string };
      if (rooms.size >= MAX_ROOMS) return json({ error: "Too many open tables. Try again later." }, 429);
      if ([...rooms.values()].filter((r) => r.creator === creator).length >= MAX_ROOMS_PER_CREATOR) {
        return json({ error: `You can have at most ${MAX_ROOMS_PER_CREATOR} open tables.` }, 429);
      }
      const id = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
      const name = `Table ${id.slice(0, 4).toUpperCase()}`;
      const now = Date.now();
      const entry: LobbyEntry = { id, name, variant, maxSeats, seated: 0, ...PVP_BLINDS, playing: false, updatedAt: now, creator };
      await this.env.TABLE_ROOM.get(this.env.TABLE_ROOM.idFromName(id)).init(id, name, { variant, maxSeats, ...PVP_BLINDS });
      rooms.set(id, entry);
      await this.ctx.storage.put("rooms", rooms);
      return json({ roomId: id });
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

  async init(id: string, name: string, config: ConstructorParameters<typeof Room>[2]) {
    this.room = new Room(id, name, config, Date.now());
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

  private async leftOnPurpose(ws: WebSocket) {
    const room = await this.load();
    const who = ws.deserializeAttachment() as Attachment | null;
    if (!room || !who) return;
    const others = this.ctx.getWebSockets().filter((s) => s !== ws && (s.deserializeAttachment() as Attachment | null)?.uid === who.uid);
    if (others.length === 0) room.handle(who.uid, who.name, { type: "leave" }, Date.now());
    await this.afterChange(room);
  }

  private async dropped(ws: WebSocket) {
    const room = await this.load();
    const who = ws.deserializeAttachment() as Attachment | null;
    if (!room || !who) return;
    // The socket being closed may still be listed; count the *other* sockets of this user.
    const others = this.ctx.getWebSockets().filter((s) => s !== ws && (s.deserializeAttachment() as Attachment | null)?.uid === who.uid);
    if (others.length === 0) room.disconnected(who.uid, Date.now());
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

