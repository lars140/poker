import { describe, expect, it } from "vitest";
import { signTicket, verifyTicket } from "./ticket";

const ticket = { uid: "u1", name: "Ann", room: "abc", exp: 10_000 };

describe("tickets", () => {
  it("accepts a valid ticket for its room", async () => {
    const token = await signTicket(ticket, "secret");
    expect(await verifyTicket(token, "secret", "abc", 5000)).toEqual(ticket);
  });

  it("rejects expired, wrong-room, wrong-secret and tampered tickets", async () => {
    const token = await signTicket(ticket, "secret");
    expect(await verifyTicket(token, "secret", "abc", 10_001)).toBeNull();
    expect(await verifyTicket(token, "secret", "other", 5000)).toBeNull();
    expect(await verifyTicket(token, "wrong", "abc", 5000)).toBeNull();
    const [body, mac] = token.split(".");
    const forged = btoa(JSON.stringify({ ...ticket, uid: "admin" })).replace(/=+$/, "");
    expect(await verifyTicket(`${forged}.${mac}`, "secret", "abc", 5000)).toBeNull();
    expect(await verifyTicket(`${body}.`, "secret", "abc", 5000)).toBeNull();
    expect(await verifyTicket("garbage", "secret", "abc", 5000)).toBeNull();
    expect(await verifyTicket(null, "secret", "abc", 5000)).toBeNull();
    expect(await verifyTicket(token, "", "abc", 5000)).toBeNull();
  });

  it("lobby tickets (room *) work for any room", async () => {
    const token = await signTicket({ ...ticket, room: "*" }, "secret");
    expect(await verifyTicket(token, "secret", "anything", 5000)).not.toBeNull();
  });
});
