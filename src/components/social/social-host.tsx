"use client";

import { useEffect, useState } from "react";
import { Bell, Check, UserPlus, X } from "lucide-react";
import { Avatar } from "@/components/ui";
import type { Invite } from "@/lib/poker/protocol";
import { variantLabel } from "@/lib/poker/social";
import { showLocalNotification } from "@/lib/push";
import { navigate, usePath } from "@/lib/router";
import { consumeMatch, startSocial, stopSocial, useSocial } from "@/lib/social-store";
import { dismissInviteById, respondToFriend } from "@/lib/training-client";

/** Two short beeps. Browsers may refuse audio before the first click; that is fine. */
function beep() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [0, 0.18].forEach((delay, k) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = k ? 1040 : 780;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + delay);
      gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + delay + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + delay + 0.14);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + delay);
      osc.stop(ctx.currentTime + delay + 0.16);
    });
    setTimeout(() => void ctx.close(), 700);
  } catch {
    /* no audio available */
  }
}

/**
 * Keeps the connection to the user's personal hub alive while logged in and shows popups for friend requests and
 * table invitations, wherever in the app the user is. In the background it falls back to an OS notification.
 */
export function SocialHost() {
  const social = useSocial();
  const path = usePath();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    startSocial();
    return () => stopSocial();
  }, []);

  // A ranked or training tournament is ready: take the player to its table.
  useEffect(() => {
    if (!social.match) return;
    const { roomId } = social.match;
    consumeMatch();
    navigate(`/training/live/${roomId}`);
  }, [social.match]);

  // Announce things that arrive while the app is running.
  useEffect(() => {
    const { invites, requests } = social.fresh;
    if (!invites.length && !requests.length) return;
    beep();
    if (document.visibilityState !== "visible") {
      for (const i of invites) void showLocalNotification(`${i.from.name} invited you to a table`, `${variantLabel(i.variant)} · ${i.roomName}. Tap to join.`, `/#/training/live/${i.roomId}`, `invite-${i.id}`);
      for (const uid of requests) {
        const r = social.incoming.find((x) => x.uid === uid);
        if (r) void showLocalNotification(`${r.name} sent you a friend request`, "Tap to answer.", "/#/training", `friend-${uid}`);
      }
    }
  }, [social.fresh, social.incoming]);

  const hide = (key: string) => setHidden((h) => new Set(h).add(key));
  const here = path.split("?")[0];

  const items: { key: string; node: React.ReactNode }[] = [];
  for (const invite of social.invites) {
    const key = `i:${invite.id}`;
    if (hidden.has(key) || here === `/training/live/${invite.roomId}`) continue;
    items.push({ key, node: <InvitePopup invite={invite} busy={busy === key} onClose={() => hide(key)} onJoin={() => { hide(key); navigate(`/training/live/${invite.roomId}`); }} onDecline={async () => { setBusy(key); await dismissInviteById(invite.id).catch(() => undefined); setBusy(null); hide(key); }} /> });
  }
  for (const request of social.incoming) {
    const key = `r:${request.uid}`;
    if (hidden.has(key)) continue;
    const answer = async (accept: boolean) => {
      setBusy(key);
      await respondToFriend(request.uid, accept).catch(() => undefined);
      setBusy(null);
      hide(key);
    };
    items.push({ key, node: <RequestPopup name={request.name} busy={busy === key} onClose={() => hide(key)} onAnswer={answer} /> });
  }
  if (items.length === 0) return null;

  return (
    <div role="region" aria-label="Notifications" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-end gap-2 p-4 sm:inset-x-auto sm:right-0">
      {items.slice(0, 3).map((i) => <div key={i.key} className="pointer-events-auto w-full sm:w-[360px]">{i.node}</div>)}
      {items.length > 3 && <span className="badge pointer-events-auto">+{items.length - 3} more in the Training Center</span>}
    </div>
  );
}

function Popup({ icon, title, children, onClose }: { icon: React.ReactNode; title: string; children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="card rise flex flex-col gap-3 border-accent/50 p-4 shadow-2xl">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 text-accent">{icon}</span>
        <p className="min-w-0 flex-1 text-sm font-semibold">{title}</p>
        <button type="button" className="text-muted transition hover:text-foreground" onClick={onClose} aria-label="Close"><X size={16} aria-hidden /></button>
      </div>
      {children}
    </div>
  );
}

function InvitePopup({ invite, busy, onJoin, onDecline, onClose }: { invite: Invite; busy: boolean; onJoin: () => void; onDecline: () => void; onClose: () => void }) {
  return (
    <Popup icon={<Bell size={18} aria-hidden />} title={`${invite.from.name} invited you to a table`} onClose={onClose}>
      <div className="flex items-center gap-3">
        <Avatar name={invite.from.name} size={32} uid={invite.from.uid} />
        <p className="text-xs text-muted">{variantLabel(invite.variant)} · {invite.roomName}<br />Code <span className="font-mono text-foreground">{invite.code}</span></p>
      </div>
      <div className="flex gap-2">
        <button type="button" className="btn btn-primary btn-sm flex-1" onClick={onJoin}><Check size={14} aria-hidden />Join table</button>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onDecline}>Decline</button>
      </div>
    </Popup>
  );
}

function RequestPopup({ name, busy, onAnswer, onClose }: { name: string; busy: boolean; onAnswer: (accept: boolean) => void; onClose: () => void }) {
  return (
    <Popup icon={<UserPlus size={18} aria-hidden />} title={`${name} wants to be your friend`} onClose={onClose}>
      <div className="flex gap-2">
        <button type="button" className="btn btn-primary btn-sm flex-1" disabled={busy} onClick={() => onAnswer(true)}><Check size={14} aria-hidden />Accept</button>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onAnswer(false)}>Ignore</button>
      </div>
    </Popup>
  );
}
