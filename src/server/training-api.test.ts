import { describe, expect, it } from "vitest";
import { signTicket, verifyTicket } from "../lib/poker/ticket";
import { handleTraining, PASS_TTL_MS, type ListCache, type TrainingEnv } from "./training-api";

const SECRET = "test-secret";
const NOW = 1_000_000;

function setup(overrides: Partial<TrainingEnv> = {}) {
  const calls: { url: string; auth: string | null; method?: string; body?: unknown }[] = [];
  const stored = new Map<string, Response>();
  const cache: ListCache = {
    async match(req) { return stored.get(req.url)?.clone(); },
    async put(req, res) { stored.set(req.url, res); },
  };
  const env: TrainingEnv = {
    TRAINING_SECRET: SECRET,
    TRAINING: {
      async fetch(input, init) {
        const url = typeof input === "string" ? input : (input as Request).url;
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        calls.push({ url, auth: headers.get("Authorization"), method: init?.method, body: init?.body });
        return new Response(JSON.stringify({ rooms: [{ id: "abc123def4" }] }), { status: 200 });
      },
    },
    ...overrides,
  };
  let whoamiCalls = 0;
  const whoami = async (token: string | undefined) => (whoamiCalls++, token === "good" ? { id: "u1", name: "Ann" } : null);
  const call = (method: string, path: string, init: RequestInit & { token?: string; pass?: string; at?: number } = {}) =>
    handleTraining(
      new Request(`https://poker.test${path}`, {
        method, body: init.body,
        headers: { ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}), ...(init.pass ? { "X-Training-Pass": init.pass } : {}), ...(init.headers as object) },
      }),
      env, whoami, init.at ?? NOW, cache,
    );
  const pass = async () => ((await (await call("POST", "/api/training/session", { token: "good" })).json()) as { pass: string }).pass;
  return { env, calls, call, pass, whoamiCalls: () => whoamiCalls };
}

describe("training API", () => {
  it("only the session call reads the database; it needs a valid login", async () => {
    const t = setup();
    expect((await t.call("POST", "/api/training/session")).status).toBe(401);
    expect((await t.call("POST", "/api/training/session", { token: "bad" })).status).toBe(401);
    const res = await t.call("POST", "/api/training/session", { token: "good" });
    const { pass, expiresAt } = (await res.json()) as { pass: string; expiresAt: number };
    expect(expiresAt).toBe(NOW + PASS_TTL_MS);
    expect(await verifyTicket(pass, SECRET, "*", NOW)).toMatchObject({ uid: "u1", name: "Ann", room: "*" });

    const before = t.whoamiCalls();
    await t.call("GET", "/api/training/rooms", { pass });
    await t.call("POST", "/api/training/rooms/abc123def4/ticket", { pass });
    expect(t.whoamiCalls()).toBe(before); // passes are checked by signature, not by D1
  });

  it("rejects missing, expired, forged and room-bound passes", async () => {
    const t = setup();
    const good = await t.pass();
    expect((await t.call("GET", "/api/training/rooms")).status).toBe(401);
    expect((await t.call("GET", "/api/training/rooms", { pass: "garbage" })).status).toBe(401);
    expect((await t.call("GET", "/api/training/rooms", { pass: good, at: NOW + PASS_TTL_MS + 1 })).status).toBe(401);
    const roomTicket = await signTicket({ uid: "u1", name: "Ann", room: "abc123def4", exp: NOW + 1000 }, SECRET);
    expect((await t.call("GET", "/api/training/rooms", { pass: roomTicket })).status).toBe(401); // a table ticket is not a pass
    expect((await t.call("GET", "/api/training/rooms", { pass: await signTicket({ uid: "u1", name: "Ann", room: "*", exp: NOW + 1000 }, "other-secret") })).status).toBe(401);
    expect(t.calls).toHaveLength(0);
  });

  it("serves the table list from a shared cache so many pollers cost one worker call", async () => {
    const t = setup();
    const pass = await t.pass();
    for (let i = 0; i < 5; i++) expect((await t.call("GET", "/api/training/rooms", { pass })).status).toBe(200);
    expect(t.calls.filter((c) => c.url === "https://training/rooms")).toHaveLength(1);
    // The worker sees the pass itself as the lobby credential.
    expect(await verifyTicket(t.calls[0].auth!.replace("Bearer ", ""), SECRET, "*", NOW)).toMatchObject({ uid: "u1" });
  });

  it("signs a table ticket locally for exactly that table, without asking the worker", async () => {
    const t = setup();
    const pass = await t.pass();
    const res = await t.call("POST", "/api/training/rooms/abc123def4/ticket", { pass });
    const { ticket } = (await res.json()) as { ticket: string };
    expect(await verifyTicket(ticket, SECRET, "abc123def4", NOW)).toMatchObject({ uid: "u1", room: "abc123def4" });
    expect(await verifyTicket(ticket, SECRET, "otherroom1", NOW)).toBeNull();
    expect(t.calls).toHaveLength(0);
  });

  it("creating a table is forwarded and never cached", async () => {
    const t = setup();
    const pass = await t.pass();
    await t.call("POST", "/api/training/rooms", { pass, body: JSON.stringify({ variant: "nlhe", maxSeats: 6 }) });
    await t.call("POST", "/api/training/rooms", { pass, body: JSON.stringify({ variant: "nlhe", maxSeats: 6 }) });
    expect(t.calls.filter((c) => c.method === "POST")).toHaveLength(2);
    expect((await t.call("POST", "/api/training/rooms", { pass, body: "x".repeat(2000) })).status).toBe(413);
  });

  it("rejects malformed room ids and unknown routes", async () => {
    const t = setup();
    const pass = await t.pass();
    expect((await t.call("POST", "/api/training/rooms/..%2Fadmin/ticket", { pass })).status).toBe(404);
    expect((await t.call("GET", "/api/training/other", { pass })).status).toBe(404);
  });

  it("answers 503 when the worker is not deployed", async () => {
    const t = setup({ TRAINING: undefined });
    expect((await t.call("POST", "/api/training/session", { token: "good" })).status).toBe(503);
  });

  it("passes WebSocket upgrades through but refuses foreign origins", async () => {
    const t = setup();
    const ok = await t.call("GET", "/api/training/rooms/abc123def4/ws?ticket=x", { headers: { Upgrade: "websocket", Origin: "https://poker.test" } });
    expect(ok.status).toBe(200);
    expect(t.calls[0].url).toBe("https://training/rooms/abc123def4/ws?ticket=x");
    const evil = await t.call("GET", "/api/training/rooms/abc123def4/ws?ticket=x", { headers: { Upgrade: "websocket", Origin: "https://evil.example" } });
    expect(evil.status).toBe(403);
    expect(t.calls).toHaveLength(1);
  });
});
