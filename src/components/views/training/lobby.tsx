"use client";

import { useEffect, useState } from "react";
import { Bot, Coins, Plus, Swords, Users } from "lucide-react";
import { coins } from "@/components/training/table";
import { Alert, EmptyState, PageHeader } from "@/components/ui";
import { PVP_BLINDS, PVP_STARTING_STACK, type RoomSummary } from "@/lib/poker/protocol";
import { VARIANT_LIST, VARIANTS, type VariantId } from "@/lib/poker/variants";
import { navigate } from "@/lib/router";
import { ApiError } from "@/lib/session";
import { createRoom, listRooms } from "@/lib/training-client";
import { FriendsSection, JoinByCode } from "./friends";
import { RankedSection } from "./ranked";

const SIZES = Array.from({ length: 9 }, (_, k) => k + 2);
// Each poll costs a few server requests, so: slow base rate, nothing while the tab is hidden, and slower still
// while the list does not change. Coming back to the tab refreshes immediately.
const POLL_MS = 10_000;
const POLL_IDLE_MS = 30_000;
const IDLE_AFTER_UNCHANGED = 6;

export function PracticeCoinsNote() {
  return (
    <p className="flex items-start gap-2 rounded-xl border border-line bg-surface-2 px-3 py-2 text-xs text-muted">
      <Coins size={14} aria-hidden className="mt-0.5 shrink-0 text-accent" />
      <span>
        <strong className="text-foreground">Practice Coins</strong> are free play money with no real-world value. They cannot be bought or paid out,
        reset when you leave a table, and never affect league results, points or leaderboards.
      </span>
    </p>
  );
}

export function TrainingLobby() {
  return (
    <div className="grid gap-8">
      <PageHeader title="Training Center" subtitle="Practice different poker variants with free Practice Coins — against bots or other players online." />
      <PracticeCoinsNote />
      <RankedSection />
      <BotsSection />
      <LiveSection />
      <FriendsSection />
    </div>
  );
}

function BotsSection() {
  const [sizes, setSizes] = useState<Record<string, number>>({});
  return (
    <section aria-labelledby="bots-heading" className="grid gap-4">
      <div className="flex items-center gap-2">
        <Bot size={20} aria-hidden className="text-accent" />
        <h2 id="bots-heading" className="text-xl font-bold">Practice vs. Bots</h2>
        <span className="badge">Offline · instant</span>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {VARIANT_LIST.map((v) => {
          const size = sizes[v.id] ?? 6;
          return (
            <article key={v.id} className="card flex flex-col gap-3">
              <div className="flex items-start justify-between gap-2">
                <h3 className="font-bold">{v.name}</h3>
                <span className="badge badge-accent shrink-0">{v.short}</span>
              </div>
              <p className="flex-1 text-sm text-muted">{v.description}</p>
              <div className="flex items-end gap-2">
                <label className="flex-1">
                  <span className="label">Table size</span>
                  <select className="input" value={size} onChange={(e) => setSizes((s) => ({ ...s, [v.id]: Number(e.target.value) }))}>
                    {SIZES.map((n) => <option key={n} value={n}>{n} players</option>)}
                  </select>
                </label>
                <button type="button" className="btn btn-primary" onClick={() => navigate(`/training/bots/${v.id}?seats=${size}`)}>Enter</button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function LiveSection() {
  const [rooms, setRooms] = useState<RoomSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [variant, setVariant] = useState<VariantId>("nlhe");
  const [size, setSize] = useState(6);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<VariantId | "all">("all");
  const [isPrivate, setPrivate] = useState(false);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unchanged = 0;
    let last = "";
    const load = async () => {
      clearTimeout(timer);
      if (document.visibilityState === "visible") {
        try {
          const data = await listRooms();
          if (!alive) return;
          setRooms(data.rooms);
          setError(null);
          const key = JSON.stringify(data.rooms.map((r) => [r.id, r.seated, r.playing]));
          unchanged = key === last ? unchanged + 1 : 0;
          last = key;
        } catch (e) {
          if (!alive) return;
          setError(e instanceof ApiError && e.status !== 0 ? e.message : "Live tables are not reachable right now.");
          unchanged = IDLE_AFTER_UNCHANGED; // do not hammer a server that is down
        }
      }
      if (alive) timer = setTimeout(load, unchanged >= IDLE_AFTER_UNCHANGED ? POLL_IDLE_MS : POLL_MS);
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      unchanged = 0;
      void load();
    };
    void load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const create = async () => {
    setBusy(true);
    try {
      const { roomId } = await createRoom(variant, size, isPrivate);
      navigate(`/training/live/${roomId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the table.");
      setBusy(false);
    }
  };

  const shown = (rooms ?? []).filter((r) => filter === "all" || r.variant === filter);

  return (
    <section aria-labelledby="live-heading" className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Swords size={20} aria-hidden className="text-accent" />
        <h2 id="live-heading" className="text-xl font-bold">Live PvP</h2>
        <span className="badge">Real players · real time</span>
        <span className="badge badge-accent">{coins(PVP_STARTING_STACK)} coins · blinds {PVP_BLINDS.smallBlind}/{PVP_BLINDS.bigBlind}</span>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="card overflow-hidden p-0">
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
            <span className="text-sm font-bold uppercase tracking-wide text-accent">Open tables</span>
            <span className="relative ml-1 flex size-2"><span className="absolute inline-flex size-full animate-ping rounded-full bg-accent opacity-60 motion-reduce:hidden" /><span className="relative inline-flex size-2 rounded-full bg-accent" /></span>
            <select aria-label="Filter by variant" className="input ml-auto w-auto py-1.5" value={filter} onChange={(e) => setFilter(e.target.value as VariantId | "all")}>
              <option value="all">All variants</option>
              {VARIANT_LIST.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </div>
          {error && <div className="p-4"><Alert kind="warn">{error}</Alert></div>}
          {!error && rooms === null && <p className="p-4 text-sm text-muted">Loading tables…</p>}
          {rooms && shown.length === 0 && (
            <div className="p-4"><EmptyState title="No open tables">Create one — it starts automatically as soon as a second player joins.</EmptyState></div>
          )}
          {shown.length > 0 && (
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr><th>Table</th><th>Variant</th><th>Seats</th><th className="hidden sm:table-cell">Blinds</th><th /></tr>
                </thead>
                <tbody>
                  {shown.map((r) => {
                    const full = r.seated >= r.maxSeats;
                    return (
                      <tr key={r.id}>
                        <td>
                          <div className="font-semibold">{r.name}</div>
                          <div className="text-xs text-muted">{r.playing ? "Playing" : "Waiting for players"}</div>
                        </td>
                        <td><span className="badge badge-accent" title={VARIANTS[r.variant].name}>{VARIANTS[r.variant].short}</span></td>
                        <td>
                          <div className="flex items-center gap-2">
                            <Users size={14} aria-hidden className="text-muted" />
                            <span className="font-mono tabular-nums">{r.seated}/{r.maxSeats}</span>
                          </div>
                          <div aria-hidden className="mt-1 flex gap-0.5">
                            {Array.from({ length: r.maxSeats }, (_, k) => <span key={k} className={`size-1.5 rounded-full ${k < r.seated ? "bg-accent" : "bg-line"}`} />)}
                          </div>
                        </td>
                        <td className="hidden font-mono sm:table-cell">{r.smallBlind}/{r.bigBlind}</td>
                        <td className="text-right">
                          <button type="button" className={`btn btn-sm ${full ? "" : "btn-primary"}`} onClick={() => navigate(`/training/live/${r.id}`)}>
                            {full ? "Watch" : "Join"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <form className="card grid content-start gap-4" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <h3 className="card-title"><Plus size={16} aria-hidden />New table</h3>
          <label>
            <span className="label">Variant</span>
            <select className="input" value={variant} onChange={(e) => setVariant(e.target.value as VariantId)}>
              {VARIANT_LIST.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </label>
          <label>
            <span className="label">Table size</span>
            <select className="input" value={size} onChange={(e) => setSize(Number(e.target.value))}>
              {SIZES.map((n) => <option key={n} value={n}>{n} players</option>)}
            </select>
          </label>
          <label className="flex cursor-pointer items-start gap-3">
            <input type="checkbox" className="mt-1 size-4 accent-[var(--color-accent)]" checked={isPrivate} onChange={(e) => setPrivate(e.target.checked)} />
            <span>
              <span className="block text-sm font-semibold">Private table</span>
              <span className="block text-xs text-muted">Hidden from this list. Only people with the table code or an invitation can join.</span>
            </span>
          </label>
          <p className="text-xs text-muted">Everyone starts with {coins(PVP_STARTING_STACK)} Practice Coins. 30 seconds per decision.</p>
          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Creating…" : "Create table"}</button>
        </form>
        <div className="card lg:col-start-2"><JoinByCode /></div>
      </div>
    </section>
  );
}
