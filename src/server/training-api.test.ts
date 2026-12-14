import { describe, expect, it } from "vitest";
import { verifyTicket } from "../lib/poker/ticket";
import { handleTraining, type TrainingEnv } from "./training-api";

const SECRET = "test-secret";
const NOW = 1_000_000;

function setup(overrides: Partial<TrainingEnv> = {}) {
  const calls: { url: string; auth: string | null; method?: string; body?: unknown }[] = [];
  const env: TrainingEnv = {
    TRAINING_SECRET: SECRET,
    TRAINING: {
      async fetch(input, init) {
        const url = typeof input === "string" ? input : (input as Request).url;
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        calls.push({ url, auth: headers.get("Authorization"), method: init?.method, body: init?.body });
        return new Response(JSON.stringify({ ok: true }), { status: url.endsWith("/exists") && url.includes("missing") ? 404 : 200 });
      },
    },
    ...overrides,
  };
  const whoami = async (token: string | undefined) => (token === "good" ? { id: "u1", name: "Ann" } : null);
  const call = (method: string, path: string, init: RequestInit & { token?: string } = {}) =>
    handleTraining(
      new Request(`https://poker.test${path}`, { method, ...init, headers: { ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}), ...(init.headers as object) } }),
      env, whoami, NOW,
    );
  return { env, calls, call };
}

describe("training API", () => {
  it("requires a logged-in user and never reaches the worker without one", async () => {
    const t = setup();
    expect((await t.call("GET", "/api/training/rooms")).status).toBe(401);
    expect((await t.call("GET", "/api/training/rooms", { token: "bad" })).status).toBe(401);
    expect(t.calls).toHaveLength(0);
  });

  it("forwards lobby requests with a signed ticket for the verified identity", async () => {
    const t = setup();
    const res = await t.call("GET", "/api/training/rooms", { token: "good" });
    expect(res.status).toBe(200);
    expect(t.calls[0].url).toBe("https://training/rooms");
    const ticket = await verifyTicket(t.calls[0].auth!.replace("Bearer ", ""), SECRET, "*", NOW);
    expect(ticket).toMatchObject({ uid: "u1", name: "Ann", room: "*" });
  });

  it("issues a room ticket bound to that room, only if the table exists", async () => {
    const t = setup();
    const res = await t.call("POST", "/api/training/rooms/abc123def4/ticket", { token: "good" });
    const { ticket } = (await res.json()) as { ticket: string };
    expect(await verifyTicket(ticket, SECRET, "abc123def4", NOW)).toMatchObject({ uid: "u1", room: "abc123def4" });
    expect(await verifyTicket(ticket, SECRET, "otherroom1", NOW)).toBeNull();
    const missing = await t.call("POST", "/api/training/rooms/missing0001/ticket", { token: "good" });
    expect(missing.status).toBe(404);
  });

  it("rejects malformed room ids and unknown routes", async () => {
    const t = setup();
    expect((await t.call("POST", "/api/training/rooms/..%2Fadmin/ticket", { token: "good" })).status).toBe(404);
    expect((await t.call("GET", "/api/training/other", { token: "good" })).status).toBe(404);
  });

  it("answers 503 when the worker is not deployed", async () => {
    const t = setup({ TRAINING: undefined });
    const res = await t.call("GET", "/api/training/rooms", { token: "good" });
    expect(res.status).toBe(503);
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
