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
  const lookups: string[] = [];
  const accounts = {
    whoami: async (token: string | undefined) => (whoamiCalls++, token === "good" ? { id: "u1", name: "Ann" } : null),
    lookup: async (token: string | undefined, username: string) => (lookups.push(username), token === "good" && username.toLowerCase() === "ben" ? { id: "u2", name: "Ben" } : null),
  };
  const call = (method: string, path: string, init: RequestInit & { token?: string; pass?: string; at?: number } = {}) =>
    handleTraining(
      new Request(`https://poker.test${path}`, {
        method, body: init.body,
        headers: { ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}), ...(init.pass ? { "X-Training-Pass": init.pass } : {}), ...(init.headers as object) },
      }),
      env, accounts, init.at ?? NOW, cache,
    );
  const pass = async () => ((await (await call("POST", "/api/training/session", { token: "good" })).json()) as { pass: string }).pass;
  return { env, calls, call, pass, whoamiCalls: () => whoamiCalls, lookups };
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

  it("resolves friend usernames on the server, so a client can never name an account id itself", async () => {
    const t = setup();
    const pass = await t.pass();
    const res = await t.call("POST", "/api/training/friends/request", { pass, token: "good", body: JSON.stringify({ username: "BEN", uid: "evil-id", name: "Hacker" }) });
    expect(res.status).toBe(200);
    expect(t.lookups).toEqual(["BEN"]);
    const sent = JSON.parse(String(t.calls[0].body));
    expect(sent).toEqual({ uid: "u2", name: "Ben" }); // from the account database, not from the request
    expect(t.calls[0].url).toBe("https://training/friends/request");
    expect((await t.call("POST", "/api/training/friends/request", { pass, token: "good", body: JSON.stringify({ username: "nobody" }) })).status).toBe(404);
    expect((await t.call("POST", "/api/training/friends/request", { pass, token: "bad", body: JSON.stringify({ username: "ben" }) })).status).toBe(404);
    expect((await t.call("POST", "/api/training/friends/request", { pass, token: "good", body: "{}" })).status).toBe(400);
    expect(t.calls).toHaveLength(1);
  });

  it("forwards friend, invitation, push and join-by-code calls only with a valid pass", async () => {
    const t = setup();
    const routes: [string, string][] = [
      ["GET", "/api/training/social?presence=1"], ["POST", "/api/training/friends/respond"], ["POST", "/api/training/friends/remove"],
      ["POST", "/api/training/invites"], ["POST", "/api/training/invites/dismiss"], ["GET", "/api/training/push/key"],
      ["POST", "/api/training/push/subscribe"], ["POST", "/api/training/push/unsubscribe"], ["POST", "/api/training/rooms/join"],
      ["GET", "/api/training/ranked/profile"], ["GET", "/api/training/ranked/leaderboard?variant=nlhe"], ["POST", "/api/training/ranked/queue"],
      ["POST", "/api/training/ranked/leave"], ["POST", "/api/training/ranked/training"],
    ];
    for (const [method, path] of routes) expect((await t.call(method, path, method === "POST" ? { body: "{}" } : {})).status, `${method} ${path} without pass`).toBe(401);
    expect(t.calls).toHaveLength(0);
    const pass = await t.pass();
    for (const [method, path] of routes) expect((await t.call(method, path, { pass, ...(method === "POST" ? { body: "{}" } : {}) })).status, `${method} ${path}`).toBe(200);
    expect(t.calls.map((c) => new URL(c.url).pathname + new URL(c.url).search)).toContain("/social?presence=1");
    expect(t.calls.map((c) => new URL(c.url).pathname)).toContain("/rooms/join");
    expect((await t.call("POST", "/api/training/invites", { pass, body: "x".repeat(3000) })).status).toBe(413);
    expect((await t.call("POST", "/api/training/unknown", { pass, body: "{}" })).status).toBe(404);
  });

  it("issues a personal-socket ticket that is bound to the hub, not to a table", async () => {
    const t = setup();
    const pass = await t.pass();
    const { ticket } = (await (await t.call("POST", "/api/training/hub/ticket", { pass })).json()) as { ticket: string };
    expect(await verifyTicket(ticket, SECRET, "hub", NOW)).toMatchObject({ uid: "u1", room: "hub" });
    expect(await verifyTicket(ticket, SECRET, "abc123def4", NOW)).toBeNull();
    const ws = await t.call("GET", "/api/training/hub/ws?ticket=x", { headers: { Upgrade: "websocket", Origin: "https://poker.test" } });
    expect(ws.status).toBe(200);
    expect(t.calls.at(-1)!.url).toBe("https://training/hub/ws?ticket=x");
    expect((await t.call("GET", "/api/training/hub/ws?ticket=x", { headers: { Upgrade: "websocket", Origin: "https://evil.example" } })).status).toBe(403);
  });

  it("lets the service worker collect notifications without a login, via a worker-side check of its key", async () => {
    const t = setup();
    const res = await t.call("POST", "/api/training/push/pending", { body: JSON.stringify({ key: "u1.abcdef" }) });
    expect(res.status).toBe(200);
    expect(t.calls[0].url).toBe("https://training/push/pending");
    expect(await verifyTicket(t.calls[0].auth!.replace("Bearer ", ""), SECRET, "*", NOW)).toMatchObject({ uid: "-" });
    expect((await t.call("POST", "/api/training/push/pending", { body: "x".repeat(500) })).status).toBe(413);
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

  describe("profile pictures", () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(20).fill(1)]);
    const withPicture = (type = "image/jpeg", version = "aabbccdd11") => {
      const worker: string[] = [];
      const t = setup({
        TRAINING: {
          async fetch(input) {
            worker.push(typeof input === "string" ? input : (input as Request).url);
            return new Response(jpeg, { status: 200, headers: { "Content-Type": type, "X-Avatar-Version": version } });
          },
        },
      });
      return { t, worker };
    };

    it("is public, cached for good under its version, and asks the Worker only once", async () => {
      const { t, worker } = withPicture();
      const first = await t.call("GET", "/api/training/avatar/u1?v=aabbccdd11");
      expect(first.status).toBe(200);
      expect(first.headers.get("Cache-Control")).toContain("immutable");
      expect(first.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(first.headers.get("Content-Security-Policy")).toContain("sandbox");
      await t.call("GET", "/api/training/avatar/u1?v=aabbccdd11");
      expect(worker).toHaveLength(1); // the second one came from the edge cache
    });

    it("does not cache a stale version as immutable", async () => {
      const { t } = withPicture("image/jpeg", "newversion1");
      const res = await t.call("GET", "/api/training/avatar/u1?v=aabbccdd11");
      expect(res.headers.get("Cache-Control")).not.toContain("immutable");
    });

    it("refuses odd ids and anything the Worker returns that is not a picture", async () => {
      const { t, worker } = withPicture("text/html");
      expect((await t.call("GET", "/api/training/avatar/a.b")).status).toBe(404);
      expect(worker).toHaveLength(0);
      expect((await t.call("GET", "/api/training/avatar/u1")).status).toBe(502);
    });

    it("caches 'no picture' briefly", async () => {
      const worker: string[] = [];
      const t = setup({ TRAINING: { async fetch(input) { worker.push(String(input)); return new Response("{}", { status: 404 }); } } });
      const a = await t.call("GET", "/api/training/avatar/u9");
      expect(a.status).toBe(404);
      expect(a.headers.get("Cache-Control")).toContain("max-age=60");
      await t.call("GET", "/api/training/avatar/u9");
      expect(worker).toHaveLength(1);
    });

    it("upload needs a pass, is size-limited and is forwarded as raw bytes", async () => {
      const t = setup();
      expect((await t.call("POST", "/api/training/ranked/avatar", { body: jpeg })).status).toBe(401);
      const pass = await t.pass();
      expect((await t.call("POST", "/api/training/ranked/avatar", { pass, body: new Uint8Array(40_001) })).status).toBe(413);
      expect(t.calls).toHaveLength(0);
      const ok = await t.call("POST", "/api/training/ranked/avatar", { pass, body: jpeg });
      expect(ok.status).toBe(200);
      expect(t.calls[0]).toMatchObject({ url: "https://training/ranked/avatar", method: "POST" });
    });
  });
});
