"use client";

import { useState } from "react";
import type { LucideIcon } from "lucide-react";
import { memberOf, userName, type Group } from "@/lib/domain";
import { API_URL } from "@/lib/config";
import { avatarPath } from "@/lib/poker/avatar";
import { Link } from "@/lib/router";
import { useSession } from "@/lib/session";

export const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
export const formatDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

/** `<input type="datetime-local">` value (browser time zone) <-> absolute ISO timestamp. */
export const toLocalInput = (iso?: string) => {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
export const fromLocalInput = (value: string) => (value ? new Date(value).toISOString() : "");

/**
 * Round avatar: the profile picture when `uid` is given and the player has one, otherwise the first letter.
 * `version` is the picture's version when it is known (then the picture is cached for good); a missing picture
 * quietly falls back to the letter.
 */
export function Avatar({ name, size = 28, uid, version }: { name: string; size?: number; uid?: string; version?: string | null }) {
  const src = uid ? `${API_URL}${avatarPath(uid, version)}` : null;
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = src !== null && failed !== src;
  return (
    <span
      aria-hidden
      style={{ width: size, height: size, fontSize: Math.max(11, size * 0.4) }}
      className="grid shrink-0 place-items-center overflow-hidden rounded-full border border-accent/30 bg-accent-dim font-bold uppercase text-accent"
    >
      {showImage ? (
        // eslint-disable-next-line @next/next/no-img-element -- a tiny user picture from our own API; next/image needs a server
        <img src={src} alt="" width={size} height={size} loading="lazy" decoding="async" className="h-full w-full object-cover" onError={() => setFailed(src)} />
      ) : name.slice(0, 1)}
    </span>
  );
}

/** Resolves account ids to names using the data the server sent for this user. */
export function useUserLabel() {
  const { league } = useSession();
  return (userId: string) => userName(league, userId);
}

export function PlayerName({ group, userId }: { group?: Group; userId: string }) {
  const { league } = useSession();
  const user = league.users.find((u) => u.id === userId);
  const member = group ? memberOf(group, userId) : undefined;
  const name = user ? user.displayName || user.username : "Unknown";
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Avatar name={name} size={24} />
      <span className="font-semibold">{name}</span>
      {user?.displayName && <span className="text-xs text-muted">@{user.username}</span>}
      {member?.role === "admin" && !member.archived && <span className="badge badge-accent">Admin</span>}
      {member?.archived && <span className="badge">former</span>}
    </span>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function EmptyState({ title, children, action }: { title: string; children?: React.ReactNode; action?: { to: string; label: string } }) {
  return (
    <div className="rounded-xl border border-dashed border-line px-4 py-8 text-center">
      <p className="font-semibold">{title}</p>
      {children && <p className="mx-auto mt-1 max-w-sm text-sm text-muted">{children}</p>}
      {action && <Link to={action.to} className="btn btn-primary btn-sm mt-4">{action.label}</Link>}
    </div>
  );
}

const STATUS_STYLE: Record<string, string> = {
  scheduled: "badge badge-accent", completed: "badge", cancelled: "badge badge-danger",
  going: "badge badge-accent", maybe: "badge badge-warn", declined: "badge badge-danger", invited: "badge",
};

export function StatusBadge({ status }: { status: string }) {
  return <span className={STATUS_STYLE[status] ?? "badge"}>{status.charAt(0).toUpperCase() + status.slice(1)}</span>;
}

export function Stat({ label, value, icon: Icon }: { label: string; value: React.ReactNode; icon?: LucideIcon }) {
  return (
    <div className="tile">
      {Icon && <span className="tile-icon"><Icon size={34} aria-hidden /></span>}
      <div>
        <div className="text-xs font-semibold uppercase tracking-wide text-muted">{label}</div>
        <div className="text-3xl font-extrabold tabular-nums">{value}</div>
      </div>
    </div>
  );
}

export function Alert({ kind = "error", children }: { kind?: "error" | "success" | "warn"; children: React.ReactNode }) {
  const style = {
    error: "border-danger/40 bg-danger/10 text-danger",
    success: "border-accent/40 bg-accent-dim text-accent",
    warn: "border-warn/40 bg-warn/10 text-warn",
  }[kind];
  return <p role={kind === "error" ? "alert" : "status"} className={`rounded-lg border px-3 py-2 text-sm ${style}`}>{children}</p>;
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}
    </label>
  );
}

/** Runs an async action that may throw a user-facing Error, and shows its message. */
export function useAction() {
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<string | void> | string | void) => {
    setBusy(true);
    try {
      setMessage((await fn()) ?? null);
      setError(null);
    } catch (e) {
      setMessage(null);
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };
  const feedback = error ? <Alert>{error}</Alert> : message ? <Alert kind="success">{message}</Alert> : null;
  return { run, feedback, busy };
}
