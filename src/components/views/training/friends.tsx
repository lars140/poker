"use client";

import { useEffect, useState } from "react";
import { Bell, BellOff, Check, Hash, Send, UserMinus, UserPlus, Users } from "lucide-react";
import { Avatar, useAction } from "@/components/ui";
import { CODE_LENGTH, normalizeCode } from "@/lib/poker/protocol";
import { currentPushState, disablePush, enablePush, type PushState } from "@/lib/push";
import { navigate } from "@/lib/router";
import { refreshPresence, useSocial } from "@/lib/social-store";
import { inviteFriend, joinByCode, removeFriendById, requestFriend, respondToFriend } from "@/lib/training-client";

const OnlineDot = ({ online }: { online: boolean }) => (
  <span role="img" aria-label={online ? "Online" : "Offline"} title={online ? "Online" : "Offline"} className={`inline-block size-2 shrink-0 rounded-full ${online ? "bg-accent" : "bg-line"}`} />
);

/** Enter a table by its 6-character code. */
export function JoinByCode() {
  const [code, setCode] = useState("");
  const { run, feedback, busy } = useAction();
  return (
    <form
      className="grid gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          const { roomId } = await joinByCode(code);
          navigate(`/training/live/${roomId}`);
        });
      }}
    >
      <label>
        <span className="label">Join with a code</span>
        <span className="flex gap-2">
          <input
            className="input font-mono uppercase tracking-[0.3em]" value={code} placeholder="K7QD2M" maxLength={CODE_LENGTH + 2} autoComplete="off" autoCapitalize="characters" spellCheck={false}
            onChange={(e) => setCode(normalizeCode(e.target.value))}
          />
          <button type="submit" className="btn btn-primary" disabled={busy || code.length !== CODE_LENGTH}><Hash size={14} aria-hidden />Join</button>
        </span>
      </label>
      {feedback}
    </form>
  );
}

function Notifications() {
  const [state, setState] = useState<PushState | null>(null);
  const { run, feedback, busy } = useAction();
  useEffect(() => {
    let alive = true;
    void currentPushState().then((s) => alive && setState(s));
    return () => { alive = false; };
  }, []);
  if (state === null || state === "unconfigured") return null;
  if (state === "unsupported") {
    return <p className="text-xs text-muted">Push notifications are not available in this browser. On iPhone, add the site to the Home Screen first. Invitations still pop up while the app is open.</p>;
  }
  if (state === "denied") return <p className="text-xs text-muted">Notifications are blocked for this site. Allow them in the browser settings to get invitations when the app is closed.</p>;
  const on = state === "on";
  return (
    <div className="grid gap-2">
      <button
        type="button" className="btn btn-sm justify-self-start" disabled={busy}
        onClick={() => void run(async () => {
          if (on) await disablePush();
          else await enablePush();
          setState(await currentPushState());
          return on ? "Notifications are off on this device." : "Notifications are on. You will be notified about invitations even when the app is closed.";
        })}
      >
        {on ? <BellOff size={14} aria-hidden /> : <Bell size={14} aria-hidden />}{on ? "Turn off notifications" : "Notify me about invitations"}
      </button>
      {feedback}
    </div>
  );
}

export function FriendsSection() {
  const social = useSocial();
  const [username, setUsername] = useState("");
  const [confirming, setConfirming] = useState<string | null>(null);
  const add = useAction();
  const act = useAction();

  useEffect(() => {
    if (social.friends.length === 0) return;
    void refreshPresence();
    const id = setInterval(() => document.visibilityState === "visible" && void refreshPresence(), 60_000);
    return () => clearInterval(id);
  }, [social.friends.length]);

  return (
    <section aria-labelledby="friends-heading" className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Users size={20} aria-hidden className="text-accent" />
        <h2 id="friends-heading" className="text-xl font-bold">Friends</h2>
        <span className="badge">{social.friends.length}</span>
        {!social.connected && <span className="badge badge-warn">Connecting…</span>}
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="card grid content-start gap-4">
          {social.incoming.length > 0 && (
            <div className="grid gap-2">
              <h3 className="label mb-0">Friend requests</h3>
              {social.incoming.map((r) => (
                <div key={r.uid} className="row border border-accent/40 bg-accent-dim/40 px-3">
                  <span className="flex min-w-0 items-center gap-2"><Avatar name={r.name} size={28} uid={r.uid} /><span className="truncate font-semibold">{r.name}</span></span>
                  <span className="flex gap-2">
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void act.run(async () => { await respondToFriend(r.uid, true); })}><Check size={14} aria-hidden />Accept</button>
                    <button type="button" className="btn btn-sm" onClick={() => void act.run(async () => { await respondToFriend(r.uid, false); })}>Ignore</button>
                  </span>
                </div>
              ))}
            </div>
          )}

          <div className="grid gap-1">
            {social.friends.length === 0 && <p className="text-sm text-muted">No friends yet. Add someone by their PrimePoker username.</p>}
            {social.friends.map((f) => (
              <div key={f.uid} className="row">
                <span className="flex min-w-0 items-center gap-2"><Avatar name={f.name} size={28} uid={f.uid} /><span className="truncate font-semibold">{f.name}</span><OnlineDot online={social.online.includes(f.uid)} /></span>
                {confirming === f.uid ? (
                  <span className="flex gap-2">
                    <button type="button" className="btn btn-danger btn-sm" onClick={() => void act.run(async () => { await removeFriendById(f.uid); setConfirming(null); })}>Remove</button>
                    <button type="button" className="btn btn-sm" onClick={() => setConfirming(null)}>Keep</button>
                  </span>
                ) : (
                  <button type="button" className="btn btn-sm" onClick={() => setConfirming(f.uid)} aria-label={`Remove ${f.name}`}><UserMinus size={14} aria-hidden /></button>
                )}
              </div>
            ))}
          </div>

          {social.outgoing.length > 0 && (
            <p className="text-xs text-muted">Waiting for an answer from {social.outgoing.map((r) => r.name).join(", ")}.</p>
          )}
          {act.feedback}
        </div>

        <div className="card grid content-start gap-4">
          <form
            className="grid gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void add.run(async () => {
                const { result } = await requestFriend(username);
                setUsername("");
                return result === "accepted" ? "You are friends now." : "Friend request sent.";
              });
            }}
          >
            <label>
              <span className="label">Add a friend</span>
              <span className="flex gap-2">
                <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Username" maxLength={50} autoComplete="off" autoCapitalize="none" />
                <button type="submit" className="btn btn-primary" disabled={add.busy || !username.trim()}><UserPlus size={14} aria-hidden />Add</button>
              </span>
            </label>
            {add.feedback}
          </form>
          <Notifications />
        </div>
      </div>
    </section>
  );
}

/** Inside a table: invite friends with one click. */
export function InviteFriends({ roomId }: { roomId: string }) {
  const social = useSocial();
  const [sent, setSent] = useState<Set<string>>(new Set());
  const { run, feedback } = useAction();

  useEffect(() => {
    if (social.friends.length === 0) return;
    void refreshPresence();
  }, [social.friends.length]);

  return (
    <section className="card grid gap-3 p-4">
      <h2 className="card-title mb-0"><Send size={16} aria-hidden />Invite friends</h2>
      {social.friends.length === 0 && <p className="text-sm text-muted">Add friends in the Training Center to invite them with one click. Or share the table code.</p>}
      <ul className="grid gap-1">
        {social.friends.map((f) => (
          <li key={f.uid} className="row py-1">
            <span className="flex min-w-0 items-center gap-2"><Avatar name={f.name} size={24} uid={f.uid} /><span className="truncate text-sm font-semibold">{f.name}</span><OnlineDot online={social.online.includes(f.uid)} /></span>
            <button
              type="button" className="btn btn-sm" disabled={sent.has(f.uid)}
              onClick={() => void run(async () => {
                await inviteFriend(f.uid, roomId);
                setSent((s) => new Set(s).add(f.uid));
                return `Invited ${f.name}.`;
              })}
            >
              {sent.has(f.uid) ? <><Check size={14} aria-hidden />Invited</> : "Invite"}
            </button>
          </li>
        ))}
      </ul>
      {feedback}
    </section>
  );
}
