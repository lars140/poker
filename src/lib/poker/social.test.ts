import { describe, expect, it } from "vitest";
import { INVITE_TTL_MS } from "./protocol";
import {
  HubCore, INVITE_COOLDOWN_MS, LIMITS, MUTE_MS, removeFriend, respondToRequest, sendFriendRequest, sendInvite, SocialError,
  type Directory, type HubApi, type RoomInfo,
} from "./social";

const NOW = 1_000_000;
const ann = { uid: "a", name: "Ann" };
const ben = { uid: "b", name: "Ben" };
const cy = { uid: "c", name: "Cy" };

/** In-memory hubs wired together like the Durable Objects are. */
function world() {
  const hubs = new Map<string, HubCore>();
  const core = (uid: string) => {
    if (!hubs.has(uid)) hubs.set(uid, HubCore.create(uid, uid));
    return hubs.get(uid)!;
  };
  const dir: Directory = (uid) => {
    const c = core(uid);
    return {
      identify: async (m) => c.setName(m.name), social: async (now) => c.social(now), isOnline: async () => false,
      assertCanAdd: async (o) => c.assertCanAdd(o), receiveRequest: async (f, now) => c.receiveRequest(f, now),
      recordOutgoing: async (t, now) => c.recordOutgoing(t, now), becameFriends: async (o, now) => c.becameFriends(o, now),
      respond: async (u, a, now) => c.respond(u, a, now), forget: async (u) => c.forget(u), removeFriend: async (u) => c.removeFriend(u),
      isFriend: async (u) => c.isFriend(u), receiveInvite: async (i, now) => c.receiveInvite(i, now), dismissInvite: async (id) => c.dismissInvite(id),
    } satisfies HubApi;
  };
  return { core, dir };
}

describe("friends", () => {
  it("a request becomes a friendship once the other side accepts", async () => {
    const w = world();
    expect(await sendFriendRequest(w.dir, ann, ben, NOW)).toBe("pending");
    expect(w.core("a").social(NOW).outgoing.map((r) => r.uid)).toEqual(["b"]);
    expect(w.core("b").social(NOW).incoming.map((r) => r.name)).toEqual(["Ann"]);
    await respondToRequest(w.dir, ben, "a", true, NOW + 1);
    for (const [uid, other] of [["a", "b"], ["b", "a"]]) {
      const s = w.core(uid).social(NOW + 2);
      expect(s.friends.map((f) => f.uid)).toEqual([other]);
      expect(s.incoming).toEqual([]);
      expect(s.outgoing).toEqual([]);
    }
  });

  it("two crossing requests make friends immediately", async () => {
    const w = world();
    await sendFriendRequest(w.dir, ann, ben, NOW);
    expect(await sendFriendRequest(w.dir, ben, ann, NOW + 1)).toBe("accepted");
    expect(w.core("a").isFriend("b") && w.core("b").isFriend("a")).toBe(true);
  });

  it("declining clears the request on both sides and lets the sender try again later", async () => {
    const w = world();
    await sendFriendRequest(w.dir, ann, ben, NOW);
    await respondToRequest(w.dir, ben, "a", false, NOW + 1);
    expect(w.core("a").social(NOW + 2).outgoing).toEqual([]);
    expect(w.core("b").social(NOW + 2).incoming).toEqual([]);
    expect(await sendFriendRequest(w.dir, ann, ben, NOW + 3)).toBe("pending");
  });

  it("rejects adding yourself, duplicates and answering requests that do not exist", async () => {
    const w = world();
    await expect(sendFriendRequest(w.dir, ann, ann, NOW)).rejects.toThrow(SocialError);
    await sendFriendRequest(w.dir, ann, ben, NOW);
    await respondToRequest(w.dir, ben, "a", true, NOW);
    await expect(sendFriendRequest(w.dir, ann, ben, NOW)).rejects.toThrow(/already friends/);
    await expect(respondToRequest(w.dir, ben, "zzz", true, NOW)).rejects.toThrow(/no such friend request/);
  });

  it("removing a friend removes both directions", async () => {
    const w = world();
    await sendFriendRequest(w.dir, ann, ben, NOW);
    await respondToRequest(w.dir, ben, "a", true, NOW);
    await removeFriend(w.dir, ann, "b");
    expect(w.core("a").isFriend("b")).toBe(false);
    expect(w.core("b").isFriend("a")).toBe(false);
  });

  it("limits open requests so nobody can be flooded", async () => {
    const w = world();
    for (let i = 0; i < LIMITS.incoming; i++) await sendFriendRequest(w.dir, { uid: `x${i}`, name: `X${i}` }, ben, NOW);
    await expect(sendFriendRequest(w.dir, cy, ben, NOW)).rejects.toThrow(/too many open friend requests/);
    // The failed request left no trace on the sender's side.
    expect(w.core("c").social(NOW).outgoing).toEqual([]);
  });
});

describe("abuse protection", () => {
  it("never accepts ids that could tamper with object internals", async () => {
    const w = world();
    const evil = { uid: "__proto__", name: "Evil" };
    await expect(sendFriendRequest(w.dir, ann, evil, NOW)).rejects.toThrow(/Invalid player/);
    await expect(sendFriendRequest(w.dir, evil, ann, NOW)).rejects.toThrow(/Invalid player/);
    await expect(respondToRequest(w.dir, ann, "__proto__", true, NOW)).rejects.toThrow(/no such friend request/);
    const hub = w.core("a");
    expect(hub.isFriend("__proto__")).toBe(false);
    expect(hub.isFriend("constructor")).toBe(false);
    expect(Object.getPrototypeOf(hub.state.friends)).toBe(Object.prototype);
    expect(Object.keys(hub.state.friends)).toEqual([]);
  });

  it("repeating a friend request does not notify again", async () => {
    const w = world();
    await sendFriendRequest(w.dir, ann, ben, NOW);
    const before = JSON.stringify(w.core("b").state);
    for (let i = 1; i <= 5; i++) await sendFriendRequest(w.dir, ann, ben, NOW + i * 1000);
    expect(JSON.stringify(w.core("b").state)).toBe(before); // identical state: nothing changes, so no popup, no push
  });

  it("an ignored sender is muted for 30 days and cannot make the person's phone buzz again", async () => {
    const w = world();
    await sendFriendRequest(w.dir, ann, ben, NOW);
    await respondToRequest(w.dir, ben, "a", false, NOW + 1);
    const after = JSON.stringify(w.core("b").state);
    expect(await sendFriendRequest(w.dir, ann, ben, NOW + 1000)).toBe("pending"); // looks normal to the sender
    expect(w.core("b").social(NOW + 1000).incoming).toEqual([]);
    expect(JSON.stringify(w.core("b").state)).toBe(after);
    // ...but not forever.
    await sendFriendRequest(w.dir, ann, ben, NOW + MUTE_MS + 10);
    expect(w.core("b").social(NOW + MUTE_MS + 10).incoming.map((r) => r.uid)).toEqual(["a"]);
  });

  it("a friend cannot spam invitations", async () => {
    const w = world();
    await sendFriendRequest(w.dir, ann, ben, NOW);
    await respondToRequest(w.dir, ben, "a", true, NOW);
    const grant = async () => ({ roomId: "room1", roomName: "T", variant: "nlhe" as const, code: "ABC234" });
    let n = 0;
    await sendInvite(w.dir, ann, "b", "room1", grant, NOW, () => `i${++n}`);
    await expect(sendInvite(w.dir, ann, "b", "room1", grant, NOW + 1000, () => `i${++n}`)).rejects.toThrow(/wait a few seconds/);
    await sendInvite(w.dir, ann, "b", "room1", grant, NOW + INVITE_COOLDOWN_MS + 1, () => `i${++n}`);
    expect(w.core("b").social(NOW + INVITE_COOLDOWN_MS + 2).invites).toHaveLength(1);
  });
});

describe("invitations", () => {
  const info: RoomInfo = { roomId: "room1", roomName: "Table K7QD", variant: "nlhe", code: "K7QD2M" };
  const grant = async () => info;
  let n = 0;
  const id = () => `inv${++n}`;

  async function friends(w: ReturnType<typeof world>) {
    await sendFriendRequest(w.dir, ann, ben, NOW);
    await respondToRequest(w.dir, ben, "a", true, NOW);
  }

  it("only friends can be invited, and the invite carries table and code", async () => {
    const w = world();
    await expect(sendInvite(w.dir, ann, "b", "room1", grant, NOW, id)).rejects.toThrow(/only invite friends/);
    await friends(w);
    await sendInvite(w.dir, ann, "b", "room1", grant, NOW, id);
    expect(w.core("b").social(NOW).invites).toMatchObject([{ from: ann, roomId: "room1", code: "K7QD2M", variant: "nlhe" }]);
  });

  it("does not stack repeated invitations to the same table and expires old ones", async () => {
    const w = world();
    await friends(w);
    for (let i = 0; i < 5; i++) await sendInvite(w.dir, ann, "b", "room1", grant, NOW + i * (INVITE_COOLDOWN_MS + 1), id);
    const end = NOW + 4 * (INVITE_COOLDOWN_MS + 1);
    expect(w.core("b").social(end + 10).invites).toHaveLength(1);
    expect(w.core("b").social(end + INVITE_TTL_MS + 100).invites).toHaveLength(0);
  });

  it("does not deliver an invitation when the lobby refuses access", async () => {
    const w = world();
    await friends(w);
    const deny = async () => { throw new SocialError("That table no longer exists."); };
    await expect(sendInvite(w.dir, ann, "b", "gone", deny, NOW, id)).rejects.toThrow(/no longer exists/);
    expect(w.core("b").social(NOW).invites).toEqual([]);
  });

  it("drops invitations of someone who stops being a friend, and can be dismissed", async () => {
    const w = world();
    await friends(w);
    await sendInvite(w.dir, ann, "b", "room1", grant, NOW, id);
    const invite = w.core("b").social(NOW).invites[0];
    w.core("b").dismissInvite(invite.id);
    expect(w.core("b").social(NOW).invites).toEqual([]);
    await sendInvite(w.dir, ann, "b", "room1", grant, NOW + INVITE_COOLDOWN_MS + 1, id);
    await removeFriend(w.dir, ann, "b");
    expect(w.core("b").social(NOW + INVITE_COOLDOWN_MS + 1).invites).toEqual([]);
  });

  it("push: a service worker only gets notifications with the right key", async () => {
    const w = world();
    await friends(w);
    w.core("b").addPush({ endpoint: "https://fcm.googleapis.com/x", keyHash: "h1", at: NOW });
    await sendInvite(w.dir, ann, "b", "room1", grant, NOW, id);
    expect(w.core("b").pending("wrong", NOW)).toBeNull();
    const items = w.core("b").pending("h1", NOW)!;
    expect(items[0]).toMatchObject({ title: "Ann invited you to a table", url: "/#/training/live/room1" });
    // Subscriptions are capped and replaced per endpoint.
    for (let i = 0; i < 10; i++) w.core("b").addPush({ endpoint: `https://fcm.googleapis.com/${i}`, keyHash: `k${i}`, at: NOW });
    expect(w.core("b").state.push).toHaveLength(LIMITS.push);
  });
});
