import { describe, expect, it } from "vitest";
import { signPushKey, signTicket, verifyPushKey, verifyTicket } from "./ticket";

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

describe("push keys", () => {
  it("accepts only keys this server signed, for the uid they were issued to", async () => {
    const key = await signPushKey("u1", "abcdef0123456789", "secret");
    expect(await verifyPushKey(key, "secret")).toBe("u1");
    expect(await verifyPushKey(key, "other-secret")).toBeNull();
    const [, random, mac] = key.split(".");
    expect(await verifyPushKey(`u2.${random}.${mac}`, "secret")).toBeNull(); // cannot be moved to another account
    expect(await verifyPushKey(`u1.${random}x.${mac}`, "secret")).toBeNull();
    for (const bad of ["", "u1", "u1.abc", "u1.abc.def.ghi", "u1.abc.!!!", "x".repeat(300), null, undefined]) {
      expect(await verifyPushKey(bad as string, "secret")).toBeNull();
    }
    expect(await verifyPushKey(key, "")).toBeNull();
  });

  it("is not interchangeable with a ticket signature", async () => {
    const ticket = await signTicket({ uid: "u1", name: "Ann", room: "*", exp: 10_000 }, "secret");
    expect(await verifyPushKey(ticket, "secret")).toBeNull();
  });
});
