"use client";

import { useEffect, useRef } from "react";
import { Camera, Trash2 } from "lucide-react";
import { Avatar, Field, PageHeader, useAction } from "@/components/ui";
import { deleteAvatar, rememberMyAvatar, uploadAvatar, useMyAvatarVersion } from "@/lib/avatar-client";
import { act, logout, useSession } from "@/lib/session";
import { getRankedProfile } from "@/lib/training-client";

/** Profile picture: shown to other players at live tables, on the leaderboard and in friend lists. */
function PictureSection({ uid, name }: { uid: string; name: string }) {
  const version = useMyAvatarVersion(uid);
  const { run, feedback, busy } = useAction();
  const input = useRef<HTMLInputElement>(null);

  // The picture version lives with the ranking service; ask once so the page shows the current picture.
  useEffect(() => {
    let alive = true;
    getRankedProfile().then((p) => alive && rememberMyAvatar(uid, p.avatar), () => undefined);
    return () => { alive = false; };
  }, [uid]);

  return (
    <section className="card grid gap-4">
      <h2 className="card-title">Profile picture</h2>
      <div className="flex flex-wrap items-center gap-4">
        <Avatar name={name} size={72} uid={version ? uid : undefined} version={version} />
        <div className="grid gap-2">
          <p className="max-w-sm text-sm text-muted">Other players see it at live tables and on the leaderboard. Pick any JPEG, PNG or WebP image: it is cropped to a square and shrunk in your browser before it is uploaded.</p>
          <div className="flex flex-wrap gap-2">
            <input
              ref={input} type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" aria-label="Choose a profile picture"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void run(() => uploadAvatar(file, uid).then(() => "Picture saved."));
              }}
            />
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => input.current?.click()}><Camera size={14} aria-hidden />{version ? "Change picture" : "Upload picture"}</button>
            {version && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run(() => deleteAvatar(uid).then(() => "Picture removed."))}><Trash2 size={14} aria-hidden />Remove</button>}
          </div>
        </div>
      </div>
      {feedback}
    </section>
  );
}

export function Account() {
  const { me, league } = useSession();
  const { run, feedback, busy } = useAction();
  if (!me) return null;

  const download = () => {
    const blob = new Blob([JSON.stringify({ me, league }, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `felt-data-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  return (
    <div className="rise mx-auto grid max-w-xl gap-6">
      <PageHeader title="Your account" subtitle={`Signed in as @${me.username}`} />
      <section className="card">
        <h2 className="card-title">Profile</h2>
        <form className="grid gap-4" onSubmit={(e) => {
          e.preventDefault();
          const displayName = String(new FormData(e.currentTarget).get("displayName") ?? "");
          void run(() => act("updateProfile", { displayName }).then(() => "Saved."));
        }}>
          <Field label="Username" hint="Group admins add you by this name. It cannot be changed."><input className="input" value={me.username} readOnly /></Field>
          <Field label="Display name (optional)"><input name="displayName" className="input" defaultValue={me.displayName} /></Field>
          {feedback}
          <div><button className="btn btn-primary" type="submit" disabled={busy}>Save profile</button></div>
        </form>
      </section>
      <PictureSection uid={me.id} name={me.displayName || me.username} />
      <section className="card grid gap-3">
        <h2 className="card-title">Your data</h2>
        <p className="text-sm text-muted">Everything is stored on the server and shared with the members of your groups. Download a copy of what you can see.</p>
        <div className="flex flex-wrap gap-2">
          <button className="btn" type="button" onClick={download}>Download my data (.json)</button>
          <button className="btn btn-danger" type="button" onClick={() => void logout()}>Log out</button>
        </div>
      </section>
    </div>
  );
}
