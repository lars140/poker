import { INVITE_TTL_MS, type Friend, type FriendRequest, type Invite, type Person, type SocialState } from "./protocol";
import type { VariantId } from "./variants";

// Friends, friend requests and table invitations. The state of one user lives in a UserHub Durable Object;
// HubCore is its logic without any Cloudflare API, and the functions at the bottom orchestrate calls between
// two hubs (A asks B, B answers A ...). Everything here is separate from league data.

export class SocialError extends Error {}

export const LIMITS = { friends: 50, incoming: 30, outgoing: 30, invites: 10, push: 5 } as const;
const REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Someone whose request was ignored cannot notify the same person again for this long. */
export const MUTE_MS = 30 * 24 * 60 * 60 * 1000;
/** Minimum gap between two invitations from the same friend, so a friend cannot spam popups and pushes. */
export const INVITE_COOLDOWN_MS = 15_000;

/**
 * Account ids are used as object keys. Only plain ids are accepted: "__proto__" must never become a key
 * (assigning it would replace the object's prototype, and `"__proto__" in obj` is always true).
 */
const SAFE_UID = /^[A-Za-z0-9-]{1,64}$/;
export function assertUid(uid: unknown): asserts uid is string {
  if (typeof uid !== "string" || !SAFE_UID.test(uid)) throw new SocialError("Invalid player.");
}
const own = (record: object, key: string) => Object.hasOwn(record, key);

export interface PushSub {
  endpoint: string;
  /** SHA-256 of the key the service worker presents to collect what to show. */
  keyHash: string;
  at: number;
}

export interface HubState {
  uid: string;
  name: string;
  friends: Record<string, { name: string; since: number }>;
  incoming: Record<string, { name: string; at: number }>;
  outgoing: Record<string, { name: string; at: number }>;
  invites: Invite[];
  push: PushSub[];
  /** People whose friend requests were ignored (uid -> when). Their further requests are dropped silently. */
  muted?: Record<string, number>;
  /** When each friend last invited me (uid -> when), for the invitation cooldown. */
  lastInviteAt?: Record<string, number>;
}

/** What a push notification should say; computed on request by the service worker. */
export interface PushItem {
  tag: string;
  title: string;
  body: string;
  url: string;
}

export class HubCore {
  constructor(public state: HubState) {}

  static create(uid: string, name: string): HubCore {
    return new HubCore({ uid, name, friends: {}, incoming: {}, outgoing: {}, invites: [], push: [] });
  }

  setName(name: string) {
    this.state.name = name;
  }

  isFriend(uid: string) {
    return own(this.state.friends, uid);
  }

  private liveInvites(now: number) {
    return this.state.invites.filter((i) => i.expiresAt > now);
  }

  private liveRequests(now: number) {
    return Object.entries(this.state.incoming).filter(([, r]) => now - r.at < REQUEST_TTL_MS);
  }

  social(now: number): SocialState {
    const toList = (rec: Record<string, { name: string; at: number }>): FriendRequest[] =>
      Object.entries(rec).filter(([, r]) => now - r.at < REQUEST_TTL_MS).map(([uid, r]) => ({ uid, name: r.name, at: r.at })).sort((a, b) => b.at - a.at);
    const friends: Friend[] = Object.entries(this.state.friends).map(([uid, f]) => ({ uid, name: f.name, since: f.since })).sort((a, b) => a.name.localeCompare(b.name));
    return { friends, incoming: toList(this.state.incoming), outgoing: toList(this.state.outgoing), invites: this.liveInvites(now) };
  }

  /** Someone asks to be my friend. If I already asked them, we simply become friends. */
  receiveRequest(from: Person, now: number): "pending" | "accepted" | "friends" {
    const s = this.state;
    assertUid(from.uid);
    if (from.uid === s.uid) throw new SocialError("You cannot add yourself.");
    if (this.isFriend(from.uid)) return "friends";
    if (own(s.outgoing, from.uid)) {
      this.becameFriends(from, now);
      return "accepted";
    }
    // Repeating a request changes nothing (and notifies nobody); ignored senders are muted. Both look like "pending".
    if (own(s.incoming, from.uid)) return "pending";
    if (now - (s.muted?.[from.uid] ?? -Infinity) < MUTE_MS) return "pending";
    if (this.liveRequests(now).length >= LIMITS.incoming) throw new SocialError("That player has too many open friend requests.");
    s.incoming[from.uid] = { name: from.name, at: now };
    return "pending";
  }

  recordOutgoing(to: Person, now: number) {
    const s = this.state;
    assertUid(to.uid);
    if (!own(s.outgoing, to.uid) && Object.keys(s.outgoing).length >= LIMITS.outgoing) throw new SocialError("You have too many open friend requests.");
    s.outgoing[to.uid] = { name: to.name, at: now };
  }

  assertCanAdd(other: Person) {
    const s = this.state;
    assertUid(other.uid);
    if (other.uid === s.uid) throw new SocialError("You cannot add yourself.");
    if (this.isFriend(other.uid)) throw new SocialError(`You are already friends with ${other.name}.`);
    if (Object.keys(s.friends).length >= LIMITS.friends) throw new SocialError("Your friend list is full.");
    if (!own(s.outgoing, other.uid) && Object.keys(s.outgoing).length >= LIMITS.outgoing) throw new SocialError("You have too many open friend requests.");
  }

  becameFriends(other: Person, now: number) {
    const s = this.state;
    assertUid(other.uid);
    if (!this.isFriend(other.uid) && Object.keys(s.friends).length >= LIMITS.friends) throw new SocialError("The friend list is full.");
    delete s.incoming[other.uid];
    delete s.outgoing[other.uid];
    s.friends[other.uid] = { name: other.name, since: s.friends[other.uid]?.since ?? now };
  }

  /** Answer a request I received. */
  respond(uid: string, accept: boolean, now: number): { accepted: boolean; other: Person } {
    const s = this.state;
    if (typeof uid !== "string" || !own(s.incoming, uid)) throw new SocialError("There is no such friend request.");
    const request = s.incoming[uid];
    const other = { uid, name: request.name };
    if (accept) this.becameFriends(other, now);
    else {
      delete s.incoming[uid];
      // Ignoring is remembered, so the same person cannot make this one's phone buzz again and again.
      const muted = { ...(s.muted ?? {}), [uid]: now };
      const keep = Object.entries(muted).sort((a, b) => b[1] - a[1]).slice(0, 200);
      s.muted = Object.fromEntries(keep);
    }
    return { accepted: accept, other };
  }

  /** The other side removed me or declined my request. */
  forget(uid: string) {
    if (typeof uid !== "string" || !SAFE_UID.test(uid)) return;
    delete this.state.friends[uid];
    delete this.state.outgoing[uid];
    delete this.state.incoming[uid];
    this.state.invites = this.state.invites.filter((i) => i.from.uid !== uid);
  }

  removeFriend(uid: string): boolean {
    const had = this.isFriend(uid);
    this.forget(uid);
    return had;
  }

  receiveInvite(invite: Invite, now: number) {
    const s = this.state;
    if (!this.isFriend(invite.from.uid)) throw new SocialError("Invitations are only accepted from friends.");
    if (now - (s.lastInviteAt?.[invite.from.uid] ?? -Infinity) < INVITE_COOLDOWN_MS) throw new SocialError(`Please wait a few seconds before inviting ${s.name} again.`);
    const times = { ...(s.lastInviteAt ?? {}), [invite.from.uid]: now };
    s.lastInviteAt = Object.fromEntries(Object.entries(times).sort((a, b) => b[1] - a[1]).slice(0, LIMITS.friends));
    // One open invitation per sender and table: re-inviting refreshes it instead of stacking up.
    s.invites = this.liveInvites(now).filter((i) => !(i.from.uid === invite.from.uid && i.roomId === invite.roomId));
    s.invites.unshift(invite);
    s.invites = s.invites.slice(0, LIMITS.invites);
  }

  dismissInvite(id: string) {
    this.state.invites = this.state.invites.filter((i) => i.id !== id);
  }

  // --- push -------------------------------------------------------------------------------

  addPush(sub: PushSub) {
    const rest = this.state.push.filter((p) => p.endpoint !== sub.endpoint);
    this.state.push = [sub, ...rest].slice(0, LIMITS.push);
  }

  removePush(endpoint: string) {
    this.state.push = this.state.push.filter((p) => p.endpoint !== endpoint);
  }

  /** Notifications for a service worker that proves it owns a subscription; null if the key is unknown. */
  pending(keyHash: string, now: number): PushItem[] | null {
    if (!this.state.push.some((p) => p.keyHash === keyHash)) return null;
    const items: PushItem[] = this.liveInvites(now).map((i) => ({
      tag: `invite-${i.id}`, title: `${i.from.name} invited you to a table`, body: `${variantLabel(i.variant)} · ${i.roomName}. Tap to join.`, url: `/#/training/live/${i.roomId}`,
    }));
    for (const [uid, r] of this.liveRequests(now)) {
      if (now - r.at < INVITE_TTL_MS) items.push({ tag: `friend-${uid}`, title: `${r.name} sent you a friend request`, body: "Tap to answer.", url: "/#/training" });
    }
    return items;
  }
}

const VARIANT_LABEL: Record<VariantId, string> = { nlhe: "No-Limit Hold'em", plo: "Pot-Limit Omaha", lhe: "Limit Hold'em", "short-deck": "Short Deck", "five-card-draw": "Five-Card Draw" };
export const variantLabel = (v: VariantId) => VARIANT_LABEL[v] ?? v;

// --- orchestration between hubs ------------------------------------------------------------------------------

/** The calls one hub offers to others. A Durable Object stub implements this over RPC; tests use HubCore directly. */
export interface HubApi {
  /** Creates the hub if it does not exist yet and keeps its display name current. */
  identify(me: Person): Promise<void>;
  social(now: number): Promise<SocialState>;
  isOnline(): Promise<boolean>;
  assertCanAdd(other: Person): Promise<void>;
  receiveRequest(from: Person, now: number): Promise<"pending" | "accepted" | "friends">;
  recordOutgoing(to: Person, now: number): Promise<void>;
  becameFriends(other: Person, now: number): Promise<void>;
  respond(uid: string, accept: boolean, now: number): Promise<{ accepted: boolean; other: Person }>;
  forget(uid: string): Promise<void>;
  removeFriend(uid: string): Promise<boolean>;
  isFriend(uid: string): Promise<boolean>;
  receiveInvite(invite: Invite, now: number): Promise<void>;
  dismissInvite(id: string): Promise<void>;
}

export type Directory = (uid: string) => HubApi;

export async function sendFriendRequest(dir: Directory, me: Person, other: Person, now: number): Promise<"pending" | "accepted"> {
  await dir(me.uid).identify(me);
  await dir(other.uid).identify(other);
  await dir(me.uid).assertCanAdd(other);
  const result = await dir(other.uid).receiveRequest(me, now);
  if (result === "friends") {
    // The other side thinks we are friends already: repair my side.
    await dir(me.uid).becameFriends(other, now);
    return "accepted";
  }
  if (result === "accepted") {
    await dir(me.uid).becameFriends(other, now);
    return "accepted";
  }
  await dir(me.uid).recordOutgoing(other, now);
  return "pending";
}

export async function respondToRequest(dir: Directory, me: Person, uid: string, accept: boolean, now: number) {
  await dir(me.uid).identify(me);
  const result = await dir(me.uid).respond(uid, accept, now);
  if (accept) await dir(uid).becameFriends(me, now);
  else await dir(uid).forget(me.uid);
  return result;
}

export async function removeFriend(dir: Directory, me: Person, uid: string) {
  await dir(me.uid).removeFriend(uid);
  await dir(uid).forget(me.uid);
}

export interface RoomInfo {
  roomId: string;
  roomName: string;
  variant: VariantId;
  code: string;
}

/**
 * Invite a friend to a table. `grantAccess` asks the lobby whether the sender may invite to that table and lets the
 * invitee in even if it is private; it throws if the table is gone or the sender has no access.
 */
export async function sendInvite(
  dir: Directory,
  me: Person,
  toUid: string,
  roomId: string,
  grantAccess: (roomId: string, from: string, to: string) => Promise<RoomInfo>,
  now: number,
  newId: () => string,
): Promise<void> {
  if (!(await dir(me.uid).isFriend(toUid))) throw new SocialError("You can only invite friends.");
  const info = await grantAccess(roomId, me.uid, toUid);
  await dir(toUid).receiveInvite({ id: newId(), from: me, roomId: info.roomId, roomName: info.roomName, variant: info.variant, code: info.code, at: now, expiresAt: now + INVITE_TTL_MS }, now);
}
