"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronDown, Flag, History, Spade } from "lucide-react";
import { Avatar } from "@/components/ui";
import { RankBadge } from "@/components/views/training/ranked";
import { rankName } from "@/lib/poker/ranked";
import { HIDDEN, isRed, rankLabel, suitSymbol, type Card } from "@/lib/poker/cards";
import type { Action, LegalActions } from "@/lib/poker/engine";
import { ordinal, type Placing } from "@/lib/poker/tournament";
import { VARIANTS } from "@/lib/poker/variants";
import type { HandSummary, SeatView, TableView } from "@/lib/poker/view";

export const coins = (n: number) => n.toLocaleString("en-US");

// --- cards & chips ----------------------------------------------------------

const CARD_SIZES = {
  xs: "h-[30px] w-[22px] text-[10px]",
  sm: "h-[50px] w-9 text-sm sm:h-[68px] sm:w-12 sm:text-base",
  lg: "h-[68px] w-12 text-base sm:h-[84px] sm:w-[60px] sm:text-lg",
} as const;

export function PlayingCard({ card, size = "sm", selected, onClick, delay = 0, label }: {
  card: Card; size?: keyof typeof CARD_SIZES; selected?: boolean; onClick?: () => void; delay?: number; label?: string;
}) {
  const style = { animationDelay: `${delay}ms` };
  if (card === HIDDEN) {
    return (
      <span aria-label="Hidden card" style={style} className={`playing-card card-back deal ${CARD_SIZES[size]}`}>
        <Spade aria-hidden className="size-1/2 fill-accent/40" strokeWidth={1} />
      </span>
    );
  }
  const red = isRed(card);
  const body = (
    <>
      <span className={`flex flex-col items-center gap-0.5 ${red ? "text-danger" : "text-foreground"}`}>
        <span>{rankLabel(card)}</span>
        <span aria-hidden className={size === "xs" ? "text-[9px]" : ""}>{suitSymbol(card)}</span>
      </span>
    </>
  );
  const name = `${rankLabel(card)} of ${{ c: "clubs", d: "diamonds", h: "hearts", s: "spades" }[card[1]]}`;
  const classes = `playing-card card-face deal ${CARD_SIZES[size]} ${selected ? "-translate-y-2 border-accent ring-2 ring-accent/60" : ""} transition-transform`;
  if (onClick) {
    return (
      <button type="button" style={style} onClick={onClick} aria-pressed={selected} aria-label={label ?? name} className={`${classes} cursor-pointer hover:border-accent`}>
        {body}
      </button>
    );
  }
  return <span style={style} aria-label={name} className={classes}>{body}</span>;
}

export function Chips({ amount, className = "" }: { amount: number; className?: string }) {
  return <span className={`chip-stack chip-in ${className}`}><span aria-hidden className="chip-dot" />{coins(amount)}</span>;
}

// --- seat ---------------------------------------------------------------------

function TimerRing({ deadline, total, size }: { deadline: number; total: number; size: number }) {
  const r = size / 2 + 4;
  const circumference = 2 * Math.PI * r;
  // Elapsed time is applied as a negative delay so a re-render never restarts the ring.
  // eslint-disable-next-line react-hooks/purity -- the start offset is read once per deadline on purpose
  const elapsed = useMemo(() => Math.max(0, total * 1000 - (deadline - Date.now())), [deadline, total]);
  return (
    <svg aria-hidden className="pointer-events-none absolute -rotate-90" style={{ width: size + 12, height: size + 12, left: -6, top: -6 }} viewBox={`0 0 ${size + 12} ${size + 12}`}>
      <circle cx={(size + 12) / 2} cy={(size + 12) / 2} r={r} fill="none" stroke="var(--color-line)" strokeWidth={3} />
      <circle
        key={deadline}
        cx={(size + 12) / 2} cy={(size + 12) / 2} r={r} fill="none" strokeWidth={3} strokeLinecap="round"
        strokeDasharray={circumference}
        className="timer-ring"
        style={{ ["--ring" as string]: `${circumference}`, animationDuration: `${total}s`, animationDelay: `-${elapsed}ms` }}
      />
    </svg>
  );
}

function SeatBox({ seat, view, isHero, deadline, turnSeconds, disconnected, winner, handName, compact, place, onReportPicture }: {
  seat: SeatView; view: TableView; isHero: boolean; deadline: number | null; turnSeconds: number;
  disconnected: boolean; winner: number | null; handName?: string; compact: boolean; place?: number;
  onReportPicture?: (uid: string, name: string) => void;
}) {
  const hand = view.hand;
  const turn = !!hand && hand.phase !== "complete" && hand.toAct === seat.index;
  const avatar = compact ? 34 : 42;
  let status: string | null = null;
  if (place !== undefined) status = place === 1 ? "Winner" : `Out · ${ordinal(place)}`; // tournament standing
  else if (seat.sittingOut) status = "Sitting out";
  else if (disconnected) status = "Reconnecting…";
  else if (seat.folded) status = "Fold";
  else if (seat.allIn) status = "All-in";
  const showCards = !isHero && seat.inHand && !seat.folded && seat.cards.length > 0;
  const many = seat.cards.length > 2;

  return (
    <div className={`flex w-[78px] flex-col items-center gap-1 sm:w-[104px] ${seat.folded || seat.sittingOut || (place !== undefined && place > 1) ? "opacity-55" : ""}`}>
      {showCards && (
        <div className={`flex ${many ? "-space-x-3" : "-space-x-1.5"}`}>
          {seat.cards.map((c, k) => <PlayingCard key={`${hand?.number}-${k}-${c}`} card={c} size="xs" delay={k * 60} />)}
        </div>
      )}
      <div className="relative">
        <div className="seat-ring" data-turn={turn} data-winner={winner !== null}>
          <Avatar name={seat.name} size={avatar} uid={seat.av ? seat.id : undefined} version={seat.av} />
        </div>
        {turn && deadline && <TimerRing deadline={deadline} total={turnSeconds} size={avatar} />}
        {onReportPicture && (
          <button
            type="button" className="absolute -right-1 -top-1 grid size-4 place-items-center rounded-full border border-line bg-background text-muted opacity-60 transition hover:text-warn hover:opacity-100 focus-visible:opacity-100"
            title="Report this profile picture" aria-label={`Report the profile picture of ${seat.name}`} onClick={() => onReportPicture(seat.id, seat.name)}
          ><Flag size={9} aria-hidden /></button>
        )}
      </div>
      <div className={`w-full rounded-lg border px-1.5 py-1 text-center ${turn ? "border-accent/70 bg-accent-dim" : "border-line bg-background/85"}`}>
        <div className="truncate text-[11px] font-semibold sm:text-xs" title={seat.name}>
          {seat.name}{isHero && <span className="text-accent"> (you)</span>}{seat.isBot && <span className="text-muted"> · bot</span>}
        </div>
        {seat.rank !== undefined && (
          <div className="flex items-center justify-center gap-1 text-[10px] text-muted" title={`${rankName(seat.rank)} · rating ${seat.rating ?? ""}`}>
            <RankBadge rank={seat.rank} compact />
            {seat.rating !== undefined && <span className="font-mono tabular-nums">{seat.rating}</span>}
          </div>
        )}
        <div className="font-mono text-[11px] font-semibold tabular-nums text-accent sm:text-xs">{seat.allIn && seat.stack === 0 ? "All-in" : coins(seat.stack)}</div>
      </div>
      {(status || seat.lastAction || handName || winner !== null) && (
        <div className="max-w-full truncate text-center text-[10px] font-semibold uppercase tracking-wide sm:text-[11px]">
          {winner !== null ? <span className="text-accent">+{coins(winner)}</span>
            : handName ? <span className="normal-case tracking-normal text-foreground">{handName}</span>
            : <span className={status === "All-in" ? "text-warn" : "text-muted"}>{status ?? seat.lastAction}</span>}
        </div>
      )}
      {winner !== null && handName && <div className="max-w-[140px] text-center text-[10px] text-foreground sm:text-[11px]">{handName}</div>}
    </div>
  );
}

// --- table --------------------------------------------------------------------

/** Positions around an ellipse, the hero (or seat 0) at the bottom, clockwise. */
function seatPosition(index: number, count: number, anchor: number) {
  const k = (index - anchor + count) % count;
  const angle = Math.PI / 2 + (k * 2 * Math.PI) / count;
  return { x: Math.cos(angle), y: Math.sin(angle) };
}

export interface TableProps {
  view: TableView;
  deadline?: number | null;
  turnSeconds?: number;
  disconnected?: number[];
  onSit?: (seat: number) => void;
  /** Tournament standings: eliminated players are shown as "Out · 4th". */
  places?: Placing[];
  /** Rendered in the centre when there is no hand (e.g. "Waiting for players…"). */
  idleMessage?: React.ReactNode;
  /** Lets a player report another player's profile picture (live tables only). */
  onReportPicture?: (uid: string, name: string) => void;
}

export function PokerTable({ view, deadline = null, turnSeconds = 30, disconnected = [], onSit, idleMessage, places, onReportPicture }: TableProps) {
  const hero = view.viewerSeat;
  const n = view.seats.length;
  const anchor = hero ?? 0;
  const hand = view.hand;
  const compact = n > 6;
  const result = hand?.phase === "complete" ? hand.result : undefined;
  const wonBy = new Map(result?.winnings.map((w) => [w.seat, w.amount]) ?? []);
  const handNames = new Map(result?.hands.map((h) => [h.seat, h.name]) ?? []);

  return (
    <div className="relative mx-auto aspect-[3/4] w-full max-w-[1100px] sm:aspect-[16/9]">
      <div className="felt absolute inset-x-[9%] inset-y-[11%] sm:inset-x-[8%] sm:inset-y-[14%]" />

      {/* Centre: stage, board, pots */}
      <div className="absolute left-1/2 top-1/2 flex w-[64%] -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-2 text-center sm:gap-3">
        {hand ? (
          <>
            <div className="text-[10px] font-bold uppercase tracking-[0.2em] text-muted sm:text-xs">
              {VARIANTS[view.config.variant].short} · Hand #{hand.number} · {hand.phase === "complete" ? "Showdown" : hand.stage}
            </div>
            {hand.board.length > 0 && (
              <div className="flex gap-1 sm:gap-1.5">
                {hand.board.map((c, k) => <PlayingCard key={`${hand.number}-${c}`} card={c} delay={k < 3 ? k * 90 : 0} />)}
              </div>
            )}
            <Pots view={view} />
          </>
        ) : (
          <div className="text-sm text-muted">{idleMessage ?? "Waiting for the first hand…"}</div>
        )}
      </div>

      {view.seats.map((seat, i) => {
        const { x, y } = seatPosition(i, n, anchor);
        const pos = { left: `${50 + x * 46}%`, top: `${50 + y * 44}%` };
        const betPos = { left: `${50 + x * 27}%`, top: `${50 + y * 24}%` };
        const isButton = hand?.button === i;
        const blind = hand && hand.phase !== "complete" && hand.stage === VARIANTS[view.config.variant].stages[0].name
          ? hand.smallBlindSeat === i ? "SB" : hand.bigBlindSeat === i ? "BB" : null
          : null;
        return (
          <div key={i}>
            <div className="absolute z-10 -translate-x-1/2 -translate-y-1/2" style={pos}>
              {seat ? (
                <SeatBox
                  seat={seat} view={view} isHero={i === hero} deadline={deadline} turnSeconds={turnSeconds}
                  disconnected={disconnected.includes(i)} winner={wonBy.has(i) ? wonBy.get(i)! : null}
                  handName={handNames.get(i)} compact={compact} place={places?.find((p) => p.uid === seat.id)?.place}
                  onReportPicture={i !== hero && seat.av ? onReportPicture : undefined}
                />
              ) : onSit && hero === null ? (
                <button type="button" className="btn btn-sm border-dashed" onClick={() => onSit(i)}>Sit here</button>
              ) : (
                <span className="grid size-9 place-items-center rounded-full border border-dashed border-line text-[10px] text-muted sm:size-11">{i + 1}</span>
              )}
            </div>
            {(seat?.bet || isButton || blind) ? (
              <div className="absolute z-0 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1" style={betPos}>
                {isButton && <span className="dealer-btn" title="Dealer button">D</span>}
                {blind && <span className="badge badge-accent px-1.5 py-0 text-[10px]">{blind}</span>}
                {seat && seat.bet > 0 && <Chips key={`${hand?.number}-${hand?.stage}-${seat.bet}`} amount={seat.bet} />}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function Pots({ view }: { view: TableView }) {
  const hand = view.hand!;
  // Bets of the current round are shown in front of the seats; the pots show what was collected before.
  const roundBets = view.seats.reduce((sum, s) => sum + (s?.bet ?? 0), 0);
  const complete = hand.phase === "complete";
  // An "uncalled" layer with a single contributor is returned, not contested: hide it.
  const pots = hand.pots.filter((p) => p.eligible.length > 1 || complete);
  const collected = complete ? hand.totalPot : hand.totalPot - roundBets;
  if (hand.totalPot === 0) return null;
  return (
    <div className="flex flex-col items-center gap-1">
      <div className="text-xs font-semibold text-muted sm:text-sm">
        Pot <span className="font-mono text-foreground">{coins(complete ? hand.totalPot : collected)}</span>
        {!complete && roundBets > 0 && <span className="text-muted"> · total {coins(hand.totalPot)}</span>}
      </div>
      {pots.length > 1 && (
        <div className="flex flex-wrap justify-center gap-1">
          {pots.map((p, k) => (
            <span key={k} className="badge px-2 py-0 text-[10px]">{k === 0 ? "Main" : `Side ${k}`} {coins(p.amount)}</span>
          ))}
        </div>
      )}
    </div>
  );
}

// --- result banner ------------------------------------------------------------

export function ResultBanner({ view }: { view: TableView }) {
  const result = view.hand?.phase === "complete" ? view.hand.result : undefined;
  if (!result) return null;
  const lines = result.winnings.map((w) => {
    const name = w.seat === view.viewerSeat ? "You" : view.seats[w.seat]?.name ?? `Seat ${w.seat + 1}`;
    const handName = result.hands.find((h) => h.seat === w.seat)?.name;
    return `${name} ${w.seat === view.viewerSeat ? "win" : "wins"} ${coins(w.amount)}${handName ? ` with ${handName}` : ""}`;
  });
  return (
    <div role="status" className="rise rounded-xl border border-accent/40 bg-accent-dim px-4 py-2 text-center text-sm font-semibold text-accent">
      {lines.join(" · ")}
    </div>
  );
}

// --- actions ------------------------------------------------------------------

export function ActionBar({ view, onAction, deadline, busy }: {
  view: TableView; onAction: (action: Action) => void; deadline?: number | null; busy?: boolean;
}) {
  const legal = view.legal;
  const hero = view.viewerSeat !== null ? view.seats[view.viewerSeat] : null;
  const hand = view.hand;
  const [selected, setSelected] = useState<number[]>([]);
  const handKey = `${hand?.number}-${hand?.phase}`;
  const [lastKey, setLastKey] = useState(handKey);
  if (lastKey !== handKey) {
    setLastKey(handKey);
    setSelected([]);
  }

  const heroCards = hero && hero.inHand ? hero.cards : [];
  const drawing = !!legal && hand?.phase === "draw";

  return (
    <div className="card flex flex-col gap-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 sm:gap-2" aria-label="Your cards">
          {heroCards.length ? heroCards.map((c, k) => (
            <PlayingCard
              key={`${hand?.number}-${k}-${c}`} card={c} size="lg" delay={k * 70}
              selected={selected.includes(k)}
              onClick={drawing ? () => setSelected((s) => (s.includes(k) ? s.filter((x) => x !== k) : [...s, k])) : undefined}
              label={drawing ? `Discard card ${k + 1}` : undefined}
            />
          )) : <span className="text-sm text-muted">{hero ? (hero.sittingOut ? "You are sitting out." : "Waiting for the next hand…") : "You are watching."}</span>}
        </div>
        {legal && deadline ? <Countdown deadline={deadline} /> : null}
        {!legal && hand && hand.phase !== "complete" && hero?.inHand && !hero.folded && (
          <span className="text-sm text-muted">Waiting for {view.seats[hand.toAct]?.name ?? "…"}</span>
        )}
      </div>
      {legal && drawing && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted">Tap the cards you want to exchange.</span>
          <button type="button" className="btn btn-primary ml-auto" disabled={busy} onClick={() => onAction({ type: "draw", discard: selected })}>
            {selected.length ? `Draw ${selected.length}` : "Stand pat"}
          </button>
        </div>
      )}
      {legal && !drawing && <BetControls view={view} legal={legal} onAction={onAction} busy={busy} />}
    </div>
  );
}

function Countdown({ deadline }: { deadline: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Math.ceil((deadline - now) / 1000));
  return (
    <span role="timer" aria-live="off" className={`badge font-mono ${left <= 5 ? "badge-danger" : "badge-accent"}`}>{left}s</span>
  );
}

function BetControls({ view, legal, onAction, busy }: { view: TableView; legal: LegalActions; onAction: (a: Action) => void; busy?: boolean }) {
  const variant = VARIANTS[view.config.variant];
  const hand = view.hand!;
  const raise = legal.raise;
  const step = view.config.smallBlind;
  const [amount, setAmount] = useState(raise?.min ?? 0);
  const key = `${hand.number}-${hand.stage}-${hand.currentBet}-${raise?.min}-${raise?.max}`;
  const [lastKey, setLastKey] = useState(key);
  if (key !== lastKey) {
    setLastKey(key);
    setAmount(raise?.min ?? 0);
  }
  const clamp = (v: number) => (raise ? Math.min(raise.max, Math.max(raise.min, Math.round(v))) : 0);
  const potSized = (fraction: number) => clamp(hand.currentBet + fraction * (legal.pot + legal.toCall));
  const hero = view.seats[view.viewerSeat!]!;
  const callIsAllIn = legal.canCall && legal.toCall >= hero.stack;
  const allInAllowed = !!raise && raise.max === legal.allInTo;
  const fixed = variant.betting === "fixed-limit" || (raise && raise.min === raise.max);
  const verb = raise?.isBet ? "Bet" : "Raise to";

  return (
    <div className="flex flex-col gap-3">
      {raise && !fixed && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-1.5">
            {[["½ Pot", 0.5], ["¾ Pot", 0.75], ["Pot", 1]].map(([label, f]) => (
              <button key={label} type="button" className="btn btn-sm" onClick={() => setAmount(potSized(f as number))}>{label}</button>
            ))}
            {allInAllowed && <button type="button" className="btn btn-sm" onClick={() => setAmount(raise.max)}>Max</button>}
          </div>
          <div className="flex items-center gap-3">
            <input
              type="range" aria-label={`${verb} amount`} className="h-2 flex-1 cursor-pointer accent-[var(--color-accent)]"
              min={raise.min} max={raise.max} step={step} value={amount}
              onChange={(e) => setAmount(clamp(Number(e.target.value)))}
            />
            <input
              type="number" inputMode="numeric" aria-label={`${verb} amount in coins`} className="input w-28 py-2 font-mono"
              min={raise.min} max={raise.max} step={step} value={amount}
              onChange={(e) => setAmount(Number(e.target.value))} onBlur={() => setAmount(clamp(amount))}
            />
          </div>
        </div>
      )}
      <div className="grid grid-cols-3 gap-2">
        {legal.canCall ? (
          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => onAction({ type: "fold" })}>Fold</button>
        ) : <span />}
        {legal.canCheck ? (
          <button type="button" className="btn" disabled={busy} onClick={() => onAction({ type: "check" })}>Check</button>
        ) : (
          <button type="button" className="btn" disabled={busy} onClick={() => onAction({ type: "call" })}>
            {callIsAllIn ? "Call all-in" : "Call"} <span className="font-mono">{coins(legal.toCall)}</span>
          </button>
        )}
        {raise ? (
          <button
            type="button" className="btn btn-primary" disabled={busy}
            onClick={() => {
              const to = fixed ? raise.max : clamp(amount);
              onAction(to === legal.allInTo && allInAllowed ? { type: "allin" } : { type: raise.isBet ? "bet" : "raise", to });
            }}
          >
            {(fixed ? raise.max : clamp(amount)) === legal.allInTo ? "All-in" : verb} <span className="font-mono">{coins(fixed ? raise.max : clamp(amount))}</span>
          </button>
        ) : <span />}
      </div>
    </div>
  );
}

// --- history & training --------------------------------------------------------

export function HandHistory({ hands, heroSeat }: { hands: HandSummary[]; heroSeat: number | null }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="card p-0">
      <button type="button" className="flex w-full items-center gap-2 px-4 py-3 text-left" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <History size={16} aria-hidden className="text-accent" />
        <span className="text-sm font-bold uppercase tracking-wide text-accent">Hand history</span>
        <span className="badge ml-1">{hands.length}</span>
        <ChevronDown size={16} aria-hidden className={`ml-auto text-muted transition ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="max-h-[420px] overflow-y-auto border-t border-line px-4 py-2">
          {hands.length === 0 && <p className="py-3 text-sm text-muted">Finished hands appear here.</p>}
          {hands.map((h) => {
            const heroWin = h.winners.find((w) => w.seat === heroSeat);
            return (
              <details key={h.number} className="border-b border-line/60 py-2 last:border-b-0">
                <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm">
                  <span className="font-mono text-muted">#{h.number}</span>
                  <span className="flex gap-0.5">{h.board.map((c) => <PlayingCard key={c} card={c} size="xs" />)}</span>
                  <span className="min-w-0 flex-1 truncate">
                    {h.winners.map((w) => `${w.seat === heroSeat ? "You" : w.name} +${coins(w.amount)}${w.hand ? ` (${w.hand})` : ""}`).join(", ")}
                  </span>
                  {heroWin && <span className="badge badge-accent">Won</span>}
                </summary>
                <div className="mt-2 grid gap-1 pl-1 text-xs text-muted">
                  {h.shown.map((s) => (
                    <div key={s.seat} className="flex items-center gap-2">
                      <span className="w-24 truncate font-semibold text-foreground">{s.seat === heroSeat ? "You" : s.name}</span>
                      <span className="flex gap-0.5">{s.cards.map((c) => <PlayingCard key={c} card={c} size="xs" />)}</span>
                      {s.hand && <span>{s.hand}</span>}
                    </div>
                  ))}
                  <ol className="mt-1 grid gap-0.5">
                    {h.log.map((l, k) => (
                      <li key={k}><span className="text-muted/70">{l.stage}:</span> <span className="text-foreground">{l.seat === heroSeat ? "You" : l.name}</span> {l.action}{l.amount !== undefined && !/\d/.test(l.action) ? ` ${coins(l.amount)}` : ""}</li>
                    ))}
                  </ol>
                </div>
              </details>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function InsightPanel({ data }: { data: { handName: string | null; equity: number; opponents: number; toCall: number; potOdds: number } | null }) {
  if (!data) return <div className="card text-sm text-muted">Hand strength appears when you are in a hand.</div>;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const verdict = data.toCall === 0 ? null : data.equity >= data.potOdds ? "Calling is profitable on pure equity." : "Equity is below the pot odds: folding is cheaper unless you plan to bluff.";
  return (
    <div className="card grid gap-3 text-sm">
      <div className="grid grid-cols-3 gap-2 text-center">
        <div><div className="label mb-0.5">Hand</div><div className="font-semibold">{data.handName ?? "—"}</div></div>
        <div><div className="label mb-0.5">Equity</div><div className="font-mono text-lg font-bold text-accent">{pct(data.equity)}</div></div>
        <div><div className="label mb-0.5">Pot odds</div><div className="font-mono text-lg font-bold">{data.toCall ? pct(data.potOdds) : "—"}</div></div>
      </div>
      <p className="text-xs text-muted">
        Equity vs. {data.opponents} random {data.opponents === 1 ? "hand" : "hands"} (Monte Carlo estimate).{verdict ? ` ${verdict}` : ""}
      </p>
    </div>
  );
}
