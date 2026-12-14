import { describe, expect, it } from "vitest";
import { generateVapidKeys, isPushEndpoint, sendPush, vapidAuthorization, verifyVapidJwt } from "./vapid";

describe("vapid", () => {
  it("signs a JWT that verifies with the public key and names the push service as audience", async () => {
    const keys = await generateVapidKeys();
    const header = await vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", keys, "https://poker.example", 1_700_000_000_000);
    const [, t, k] = header.match(/^vapid t=([^,]+), k=(.+)$/)!;
    expect(k).toBe(keys.publicKey);
    expect(await verifyVapidJwt(t, keys.publicKey)).toBe(true);
    const claims = JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "https://poker.example" });
    expect(claims.exp).toBe(1_700_000_000 + 12 * 3600);
    // Public key is an uncompressed P-256 point (65 bytes).
    expect(atob(keys.publicKey.replace(/-/g, "+").replace(/_/g, "/")).length).toBe(65);
    // A different key does not verify it.
    expect(await verifyVapidJwt(t, (await generateVapidKeys()).publicKey)).toBe(false);
  });

  it("only talks to known push services over https", () => {
    expect(isPushEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
    expect(isPushEndpoint("https://web.push.apple.com/x")).toBe(true);
    expect(isPushEndpoint("https://wns2-par02p.notify.windows.com/?token=x")).toBe(true);
    for (const bad of ["http://fcm.googleapis.com/x", "https://evil.example/x", "https://fcm.googleapis.com.evil.example/x", "https://user:pw@fcm.googleapis.com/x", "not a url", 5, null]) {
      expect(isPushEndpoint(bad)).toBe(false);
    }
  });

  it("sends an empty, authorised request and reports expired subscriptions", async () => {
    const keys = await generateVapidKeys();
    const seen: { url: string; init: RequestInit }[] = [];
    const respond = (status: number) => (async (url: string, init: RequestInit) => (seen.push({ url, init }), new Response(null, { status }))) as unknown as typeof fetch;
    expect(await sendPush("https://fcm.googleapis.com/x", keys, "https://poker.example", 0, respond(201))).toBe("sent");
    expect(seen[0].init.body).toBeUndefined();
    expect((seen[0].init.headers as Record<string, string>).Authorization).toMatch(/^vapid t=/);
    expect(await sendPush("https://fcm.googleapis.com/x", keys, "https://poker.example", 0, respond(410))).toBe("gone");
    expect(await sendPush("https://fcm.googleapis.com/x", keys, "https://poker.example", 0, respond(500))).toBe("failed");
    expect(await sendPush("https://evil.example/x", keys, "https://poker.example", 0, respond(201))).toBe("gone");
    expect(seen).toHaveLength(3); // the refused endpoint was never contacted
  });
});
