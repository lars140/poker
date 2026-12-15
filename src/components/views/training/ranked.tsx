"use client";

import { useEffect, useState } from "react";
import { Bot, ChevronDown, Crown, Loader2, Swords, Trophy, Users, X } from "lucide-react";
import { Alert, Avatar, useAction } from "@/components/ui";
import { rememberMyAvatar } from "@/lib/avatar-client";
import { MAX_PLAYERS, MIN_PLAYERS, RANKS, RANK_START, rankName, type Change, type LeaderboardRow } from "@/lib/poker/ranked";
import type { TournamentView } from "@/lib/poker/tournament";
import { ordinal } from "@/lib/poker/tournament";
import { VARIANT_LIST, VARIANTS, type VariantId } from "@/lib/poker/variants";
import { navigate } from "@/lib/router";
import { useSession } from "@/lib/session";
import { setQueue, useSocial } from "@/lib/social-store";
import { getLeaderboard, getRankedProfile, joinRankedQueue, leaveRankedQueue, startTrainingTournament, type RankedProfileResponse } from "@/lib/training-client";

/** Rank pill. Higher ranks glow stronger, using only the app's accent colour. */
export function RankBadge({ rank, compact = false }: { rank: number; compact?: boolean }) {
  const strength = rank / 10;
  return (
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-bold text-accent"
      style={{
        borderColor: `rgb(227 180 90 / ${0.25 + strength * 0.6})`,
        background: `rgb(227 180 90 / ${0.04 + strength * 0.16})`,
        boxShadow: rank >= 8 ? `0 0 ${6 + rank}px rgb(227 180 90 / 0.35)` : undefined,
      }}
      title={`Rank ${rank}: ${rankName(rank)}`}
    >
      {rank === 10 ? <Crown size={12} aria-hidden /> : <span className="font-mono">{rank}</span>}
      {!compact && rankName(rank)}
    </span>
  );
}

function useNow(everyMs: number, active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs, active]);
  return now;
}

export function RankedSection() {
  const social = useSocial();
  const [data, setData] = useState<RankedProfileResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const action = useAction();
  const queue = social.queue;
  const now = useNow(1000, !!queue);
  const meId = useSession().me?.id;

  // Load on arrival, when the tab comes back, and again when a queue ends (a match may have changed the ratings).
  const hadQueue = !!queue;
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const profile = await getRankedProfile();
        if (!alive) return;
        setData(profile);
        if (meId) rememberMyAvatar(meId, profile.avatar);
        setLoadError(null);
      } catch (e) {
        if (alive) setLoadError(e instanceof Error ? e.message : "Could not load your ranks.");
      }
    };
    void load();
    const onVisible = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [hadQueue, meId]);

  return (
    <section aria-labelledby="ranked-heading" className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Trophy size={20} aria-hidden className="text-accent" />
        <h2 id="ranked-heading" className="text-xl font-bold">Ranked Tournaments</h2>
        <span className="badge">Sit &amp; Go · 10 ranks per variant</span>
      </div>
      <p className="max-w-3xl text-sm text-muted">
        Your finishing place in a tournament decides your rating. Start in <strong className="text-foreground">Training</strong> against bots to learn the basics,
        then climb through nine ranks against real players. Every poker variant has its own rank.
      </p>

      {loadError && <Alert kind="warn">{loadError}</Alert>}
      {action.feedback}
      {queue && (
        <div role="status" className="card flex flex-wrap items-center gap-3 border-accent/50">
          <Loader2 size={18} aria-hidden className="animate-spin text-accent motion-reduce:animate-none" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">Searching a {VARIANTS[queue.variant].name} tournament…</p>
            <p className="text-sm text-muted">
              <Users size={12} aria-hidden className="mr-1 inline" />{queue.size}/{queue.max} players
              {queue.startsAt
                ? ` · starts in ${Math.max(0, Math.ceil((queue.startsAt - now) / 1000))} s with whoever is here`
                : ` · starts when ${queue.max} players are here, or ${MIN_PLAYERS - queue.size} more join to begin a countdown`}
            </p>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => void action.run(async () => { await leaveRankedQueue(); setQueue(null); })}><X size={14} aria-hidden />Cancel</button>
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {VARIANT_LIST.map((v) => {
          const s = data?.variants[v.id];
          const waiting = queue?.variant === v.id;
          return (
            <article key={v.id} className="card flex flex-col gap-3">
              <div className="flex items-start justify-between gap-2">
                <h3 className="font-bold">{v.name}</h3>
                {s ? <RankBadge rank={s.rank} /> : <span className="badge">…</span>}
              </div>
              {s && (
                <>
                  <div>
                    <div className="mb-1 flex items-baseline justify-between text-xs text-muted">
                      <span className="font-mono text-foreground">{s.rating}</span>
                      <span>{s.to === null ? "Top rank" : `${s.to - s.rating} to ${rankName(s.rank + 1)}`}</span>
                    </div>
                    <div role="progressbar" aria-label={`Progress to ${s.to === null ? "the top" : rankName(s.rank + 1)}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(s.progress * 100)} className="h-2 overflow-hidden rounded-full bg-line">
                      <div className="h-full rounded-full transition-[width] duration-700" style={{ width: `${Math.max(3, s.progress * 100)}%`, background: "linear-gradient(90deg, #cf9d41, #f0c970)" }} />
                    </div>
                  </div>
                  <p className="text-xs text-muted">
                    {s.games === 0 ? "No tournaments played yet." : (
                      <>
                        {s.games} played · {s.wins} won
                        {s.lastDelta !== 0 && <> · last <span className={s.lastDelta > 0 ? "font-semibold text-accent" : "font-semibold text-danger"}>{s.lastDelta > 0 ? "+" : ""}{s.lastDelta}</span></>}
                        {s.shield > 0 && <> · protected for {s.shield} more</>}
                      </>
                    )}
                  </p>
                  {s.training ? (
                    <div className="mt-auto grid gap-2">
                      <p className="text-xs text-muted"><Bot size={12} aria-hidden className="mr-1 inline" />Training: you and five friendly bots. A couple of good finishes and you are through.</p>
                      <button type="button" className="btn btn-primary" disabled={action.busy || !!queue}
                        onClick={() => void action.run(async () => { const { roomId } = await startTrainingTournament(v.id); navigate(`/training/live/${roomId}`); })}>
                        <Bot size={14} aria-hidden />Play Training
                      </button>
                    </div>
                  ) : (
                    <div className="mt-auto grid gap-2">
                      <button type="button" className="btn btn-primary" disabled={action.busy || (!!queue && !waiting)} onClick={() => void action.run(async () => { if (waiting) return; const { queue: q } = await joinRankedQueue(v.id); setQueue(q); })}>
                        <Swords size={14} aria-hidden />{waiting ? "In the queue…" : "Find a match"}
                      </button>
                      <p className="text-xs text-muted">{MIN_PLAYERS}–{MAX_PLAYERS} real players · 2,000 chips each · blinds rise</p>
                    </div>
                  )}
                </>
              )}
            </article>
          );
        })}
      </div>

      <Leaderboard />
      <HowRanksWork />
    </section>
  );
}

function Leaderboard() {
  const [variant, setVariant] = useState<VariantId>("nlhe");
  const [open, setOpen] = useState(false);
  type Board = { top: LeaderboardRow[]; me: LeaderboardRow | null; players: number };
  const [loaded, setLoaded] = useState<{ variant: VariantId; board?: Board; error?: string } | null>(null);
  // The board of another variant is simply "not loaded yet": no need to reset state inside the effect.
  const board = loaded?.variant === variant ? loaded.board : undefined;
  const error = loaded?.variant === variant ? loaded.error : undefined;
  useEffect(() => {
    if (!open) return;
    let alive = true;
    getLeaderboard(variant).then(
      (b) => alive && setLoaded({ variant, board: b }),
      (e) => alive && setLoaded({ variant, error: e instanceof Error ? e.message : "Could not load the leaderboard." }),
    );
    return () => { alive = false; };
  }, [open, variant]);

  return (
    <div className="card p-0">
      <button type="button" className="flex w-full items-center gap-2 px-4 py-3 text-left" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Crown size={16} aria-hidden className="text-accent" />
        <span className="text-sm font-bold uppercase tracking-wide text-accent">Leaderboard</span>
        <ChevronDown size={16} aria-hidden className={`ml-auto text-muted transition ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="border-t border-line p-4">
          <select aria-label="Variant" className="input mb-3 w-auto" value={variant} onChange={(e) => setVariant(e.target.value as VariantId)}>
            {VARIANT_LIST.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
          {error && <Alert kind="warn">{error}</Alert>}
          {!error && !board && <p className="text-sm text-muted">Loading…</p>}
          {board && board.top.length === 0 && <p className="text-sm text-muted">Nobody has played a tournament in this variant yet. Be the first.</p>}
          {board && board.top.length > 0 && (
            <div className="overflow-x-auto">
              <table className="table">
                <thead><tr><th>#</th><th>Player</th><th>Rank</th><th className="text-right">Rating</th><th className="hidden text-right sm:table-cell">Played</th><th className="hidden text-right sm:table-cell">Won</th></tr></thead>
                <tbody>
                  {[...board.top, ...(board.me && board.me.position > board.top.length ? [board.me] : [])].map((r) => (
                    <tr key={r.uid} className={board.me?.uid === r.uid ? "bg-accent-dim/50" : ""}>
                      <td className="font-mono">{r.position}</td>
                      <td className="font-semibold"><span className="flex items-center gap-2"><Avatar name={r.name} size={24} uid={r.av ? r.uid : undefined} version={r.av} />{r.name}{board.me?.uid === r.uid && <span className="text-xs text-accent">you</span>}</span></td>
                      <td><RankBadge rank={r.rank} /></td>
                      <td className="text-right font-mono">{r.rating}</td>
                      <td className="hidden text-right font-mono sm:table-cell">{r.games}</td>
                      <td className="hidden text-right font-mono sm:table-cell">{r.wins}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function HowRanksWork() {
  return (
    <details className="card p-0 [&_summary::-webkit-details-marker]:hidden">
      <summary className="flex cursor-pointer items-center gap-2 px-4 py-3">
        <Trophy size={16} aria-hidden className="text-accent" />
        <span className="text-sm font-bold uppercase tracking-wide text-accent">How ranks work</span>
      </summary>
      <div className="grid gap-4 border-t border-line p-4 text-sm text-muted">
        <ul className="grid gap-1.5">
          <li><strong className="text-foreground">Training (rank 1):</strong> you against five bots. Every finish earns points, so you cannot lose any. Two or three good tournaments and you are through.</li>
          <li><strong className="text-foreground">Ranks 2–10:</strong> {MIN_PLAYERS}–{MAX_PLAYERS} real players, same start stack, rising blinds. The winner gains the most; finishing last costs points. Beating higher-rated players earns more.</li>
          <li><strong className="text-foreground">No see-saw:</strong> after a promotion you are protected for three tournaments, and you are only demoted when you fall clearly below the rank limit.</li>
          <li><strong className="text-foreground">Practice Coins:</strong> tournament chips are play money and reset every tournament. Ratings never affect league results.</li>
        </ul>
        <ol className="grid gap-1 sm:grid-cols-2" aria-label="All ranks">
          {RANKS.map((r) => (
            <li key={r.rank} className="flex items-center justify-between gap-2 rounded-lg border border-line px-3 py-1.5">
              <RankBadge rank={r.rank} />
              <span className="font-mono text-xs">{r.rank === 1 ? "bots only" : `from ${RANK_START[r.rank - 1]}`}</span>
            </li>
          ))}
        </ol>
      </div>
    </details>
  );
}

// --- inside a tournament table ------------------------------------------------------------------------------

/** Level, blinds and who is left — shown above the table. */
export function TournamentHud({ t }: { t: TournamentView }) {
  return (
    <div className="flex flex-wrap items-center gap-2" aria-label="Tournament status">
      <span className="badge badge-accent">{t.kind === "training" ? "Training" : "Ranked"}</span>
      <span className="badge">Level {t.level}</span>
      {!t.finished && <span className="badge" title="Blinds rise after this many hands">Next level in {t.handsLeftInLevel} {t.handsLeftInLevel === 1 ? "hand" : "hands"} → {t.nextBigBlind / 2}/{t.nextBigBlind}</span>}
      <span className="badge"><Users size={12} aria-hidden className="mr-1" />{t.finished ? "Finished" : `${t.alive} of ${t.total} left`}</span>
    </div>
  );
}

/** Final standing and the rating change of the viewer. */
export function TournamentResultCard({ t, me, onLobby }: { t: TournamentView; me: string; onLobby: () => void }) {
  const mine = t.places.find((p) => p.uid === me);
  const change: Change | undefined = t.outcome?.find((c) => c.uid === me);
  return (
    <section className="card rise grid gap-4 border-accent/50" aria-live="polite">
      <div className="flex flex-wrap items-center gap-3">
        <Trophy size={28} aria-hidden className="text-accent" />
        <div>
          <h2 className="text-lg font-bold">{mine ? `You finished ${ordinal(mine.place)} of ${t.total}` : "Tournament finished"}</h2>
          <p className="text-sm text-muted">{t.places[0] ? `${t.places[0].name} won.` : ""}</p>
        </div>
      </div>
      {mine && !change && <p className="text-sm text-muted"><Loader2 size={14} aria-hidden className="mr-1 inline animate-spin motion-reduce:animate-none" />Updating your rating…</p>}
      {change && (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className={`font-mono text-3xl font-extrabold ${change.delta >= 0 ? "text-accent" : "text-danger"}`}>{change.delta >= 0 ? "+" : ""}{change.delta}</span>
            <span className="text-sm text-muted">{change.ratingBefore} → <span className="font-mono text-foreground">{change.ratingAfter}</span></span>
            <RankBadge rank={change.rankAfter} />
          </div>
          {change.mastered && (
            <p className="rounded-xl border border-accent/50 bg-accent-dim px-4 py-3 text-sm font-semibold text-accent shadow-[0_0_24px_rgb(227_180_90/0.25)]">
              Training complete! You can now play ranked tournaments against real players.
            </p>
          )}
          {change.promoted && !change.mastered && (
            <p className="rounded-xl border border-accent/50 bg-accent-dim px-4 py-3 text-sm font-semibold text-accent shadow-[0_0_24px_rgb(227_180_90/0.25)]">
              Promoted to {rankName(change.rankAfter)}! You are protected for the next three tournaments.
            </p>
          )}
          {change.demoted && <p className="text-sm text-muted">Moved down to {rankName(change.rankAfter)}. Win it back — you have done it before.</p>}
        </div>
      )}
      <ol className="grid gap-1 text-sm">
        {t.places.map((p) => (
          <li key={p.uid} className={`flex items-center gap-3 rounded-lg px-2 py-1 ${p.uid === me ? "bg-accent-dim/50 font-semibold" : ""}`}>
            <span className="w-8 font-mono text-muted">{ordinal(p.place)}</span>
            <span className="min-w-0 flex-1 truncate">{p.name}</span>
            {p.bot && <span className="badge">bot</span>}
          </li>
        ))}
      </ol>
      <div className="flex justify-end"><button type="button" className="btn btn-primary" onClick={onLobby}>Back to the Training Center</button></div>
    </section>
  );
}
