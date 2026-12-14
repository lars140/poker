"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bot, Eye, RefreshCw } from "lucide-react";
import { ActionBar, coins, HandHistory, InsightPanel, PokerTable, ResultBanner } from "@/components/training/table";
import { Alert, Field, PageHeader } from "@/components/ui";
import { botDecide, DIFFICULTIES, insight, thinkingTime, type Difficulty } from "@/lib/poker/bot";
import { secureRng, seededRng } from "@/lib/poker/cards";
import {
  applyAction, canStartHand, createTable, PokerError, setStack, sitDown, startHand, type Action, type TableState,
} from "@/lib/poker/engine";
import { blindsFor, isVariantId, VARIANTS, type VariantId } from "@/lib/poker/variants";
import { summarize, viewFor, type HandSummary } from "@/lib/poker/view";
import { Link, navigate } from "@/lib/router";
import { useSession } from "@/lib/session";
import { PracticeCoinsNote } from "./lobby";

export const STACK_MIN = 1000;
export const STACK_MAX = 10000;
export const STACK_STEP = 500;
export const STACK_DEFAULT = 5000;

const BOT_NAMES = ["Ava", "Leo", "Mia", "Noah", "Zoe", "Finn", "Ida", "Max", "Lou", "Kai"];
const HERO = 0;
const NEXT_HAND_MS = 3500;

interface Setup {
  variant: VariantId;
  seats: number;
  stack: number;
  difficulty: Difficulty;
  training: boolean;
}

export function BotRoom({ variant, query }: { variant: string; query: URLSearchParams }) {
  const seats = Math.min(10, Math.max(2, Number(query.get("seats")) || 6));
  const [setup, setSetup] = useState<Setup | null>(null);
  if (!isVariantId(variant)) {
    return <Alert>Unknown poker variant. <Link to="/training" className="underline">Back to the Training Center</Link></Alert>;
  }
  if (!setup) return <BotSetup variant={variant} seats={seats} onStart={setSetup} />;
  return <BotGame key={JSON.stringify(setup)} setup={setup} onChangeSetup={() => setSetup(null)} />;
}

function BotSetup({ variant, seats: initialSeats, onStart }: { variant: VariantId; seats: number; onStart: (s: Setup) => void }) {
  const rules = VARIANTS[variant];
  const [seats, setSeats] = useState(initialSeats);
  const [stack, setStackValue] = useState(STACK_DEFAULT);
  const [stackText, setStackText] = useState(String(STACK_DEFAULT));
  const [difficulty, setDifficulty] = useState<Difficulty>("medium");
  const [training, setTraining] = useState(false);
  const blinds = blindsFor(stack);
  const commit = (value: number) => {
    const v = Math.min(STACK_MAX, Math.max(STACK_MIN, Math.round(value / STACK_STEP) * STACK_STEP || STACK_DEFAULT));
    setStackValue(v);
    setStackText(String(v));
  };

  return (
    <div className="mx-auto grid max-w-2xl gap-5">
      <Link to="/training" className="inline-flex items-center gap-2 text-sm font-semibold text-muted hover:text-foreground"><ArrowLeft size={16} aria-hidden />Training Center</Link>
      <PageHeader title={rules.name} subtitle={rules.description} />
      <form
        className="card grid gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          onStart({ variant, seats, stack, difficulty, training });
        }}
      >
        <h2 className="card-title"><Bot size={16} aria-hidden />Practice table</h2>
        <Field label="Table size" hint={`You and ${seats - 1} ${seats === 2 ? "bot" : "bots"}.`}>
          <select className="input" value={seats} onChange={(e) => setSeats(Number(e.target.value))}>
            {Array.from({ length: 9 }, (_, k) => k + 2).map((n) => <option key={n} value={n}>{n} players{n === 2 ? " (heads-up)" : ""}</option>)}
          </select>
        </Field>
        <div>
          <span className="label" id="stack-label">Starting stack (Practice Coins)</span>
          <div className="flex items-center gap-3">
            <input
              type="range" aria-labelledby="stack-label" className="h-2 flex-1 cursor-pointer accent-[var(--color-accent)]"
              min={STACK_MIN} max={STACK_MAX} step={STACK_STEP} value={stack} onChange={(e) => commit(Number(e.target.value))}
            />
            <input
              type="number" inputMode="numeric" aria-labelledby="stack-label" className="input w-28 font-mono"
              min={STACK_MIN} max={STACK_MAX} step={STACK_STEP} value={stackText}
              onChange={(e) => setStackText(e.target.value)} onBlur={() => commit(Number(stackText))}
            />
          </div>
          <span className="mt-1 block text-xs text-muted">
            {coins(STACK_MIN)}–{coins(STACK_MAX)} in steps of {STACK_STEP}. Bots start with the same amount. Blinds {coins(blinds.smallBlind)}/{coins(blinds.bigBlind)}
            {rules.ante ? `, button ante ${coins(blinds.bigBlind)}` : ""}.
          </span>
        </div>
        <fieldset>
          <legend className="label">Bot difficulty</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {DIFFICULTIES.map((d) => (
              <label key={d.id} className={`cursor-pointer rounded-xl border px-3 py-2.5 transition ${difficulty === d.id ? "border-accent bg-accent-dim" : "border-line hover:border-accent/50"}`}>
                <input type="radio" name="difficulty" className="sr-only" checked={difficulty === d.id} onChange={() => setDifficulty(d.id)} />
                <span className="block text-sm font-semibold">{d.label}</span>
                <span className="block text-xs text-muted">{d.description}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="flex cursor-pointer items-start gap-3">
          <input type="checkbox" className="mt-1 size-4 accent-[var(--color-accent)]" checked={training} onChange={(e) => setTraining(e.target.checked)} />
          <span>
            <span className="block text-sm font-semibold">Training mode</span>
            <span className="block text-xs text-muted">Shows your current hand, equity and pot odds while you play. You can switch it at the table too.</span>
          </span>
        </label>
        <PracticeCoinsNote />
        <div className="flex justify-end"><button type="submit" className="btn btn-primary">Take a seat</button></div>
      </form>
    </div>
  );
}

function newTable(setup: Setup, heroName: string): TableState {
  let t = createTable({ variant: setup.variant, maxSeats: setup.seats, ...blindsFor(setup.stack) });
  t = sitDown(t, HERO, { id: "hero", name: heroName, stack: setup.stack });
  const names = shuffleNames();
  for (let i = 1; i < setup.seats; i++) t = sitDown(t, i, { id: `bot-${i}`, name: names[i - 1], stack: setup.stack, isBot: true });
  return t;
}

function shuffleNames() {
  const names = BOT_NAMES.slice();
  for (let i = names.length - 1; i > 0; i--) {
    const j = secureRng(i + 1);
    [names[i], names[j]] = [names[j], names[i]];
  }
  return names;
}

function BotGame({ setup, onChangeSetup }: { setup: Setup; onChangeSetup: () => void }) {
  const { me } = useSession();
  const heroName = me?.displayName || me?.username || "You";
  const [table, setTable] = useState(() => newTable(setup, heroName));
  const [history, setHistory] = useState<HandSummary[]>([]);
  const [training, setTraining] = useState(setup.training);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const rngRef = useRef(seededRng(secureRng(2 ** 31)));
  const hand = table.hand;
  const heroBusted = table.seats[HERO]!.stack === 0 && (!hand || hand.phase === "complete");

  // Bots act after a short "thinking" pause; new hands start automatically.
  useEffect(() => {
    if (paused) return;
    if (hand && hand.phase !== "complete") {
      const seat = table.seats[hand.toAct];
      if (!seat?.isBot) return;
      const delay = thinkingTime(table, hand.toAct, rngRef.current);
      const id = setTimeout(() => {
        setTable((t) => {
          if (t.hand?.toAct !== hand.toAct || t.hand.phase === "complete") return t;
          return applyAction(t, hand.toAct, botDecide(t, hand.toAct, setup.difficulty, rngRef.current));
        });
      }, delay);
      return () => clearTimeout(id);
    }
    if (heroBusted) return;
    const id = setTimeout(() => {
      setTable((t) => {
        let next = t;
        // Busted bots buy back in so the table stays full.
        next.seats.forEach((s, i) => {
          if (s?.isBot && s.stack === 0) next = setStack(next, i, setup.stack);
        });
        return canStartHand(next) ? startHand(next) : next;
      });
    }, hand ? NEXT_HAND_MS : 600);
    return () => clearTimeout(id);
  }, [table, hand, paused, heroBusted, setup]);

  // Record finished hands for the history panel.
  const view = useMemo(() => viewFor(table, HERO), [table]);
  const [recorded, setRecorded] = useState(0);
  if (hand?.phase === "complete" && hand.number !== recorded) {
    setRecorded(hand.number);
    const summary = summarize(view);
    if (summary) setHistory((h) => [summary, ...h].slice(0, 30));
  }

  // Recompute the (Monte Carlo) insight only when the hero's situation changes, not on every bot action.
  const heroSeat = table.seats[HERO]!;
  const situation = `${training}|${hand?.number}|${hand?.phase}|${hand?.stageIndex}|${hand?.currentBet}|${heroSeat.folded}|${heroSeat.cards.join()}`;
  const [insightState, setInsightState] = useState<{ key: string; data: ReturnType<typeof insight> }>({ key: "", data: null });
  if (insightState.key !== situation) {
    setInsightState({ key: situation, data: training && hand && hand.phase !== "complete" ? insight(table, HERO, seededRng(hand.number)) : null });
  }
  const insightData = insightState.data;

  const act = (action: Action) => {
    try {
      setTable(applyAction(table, HERO, action));
      setError(null);
    } catch (e) {
      setError(e instanceof PokerError ? e.message : "That action is not possible.");
    }
  };

  const rebuy = () => setTable((t) => setStack(t, HERO, setup.stack));
  const restart = () => {
    setTable(newTable(setup, heroName));
    setHistory([]);
    setRecorded(0);
  };

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-sm" onClick={() => navigate("/training")}><ArrowLeft size={14} aria-hidden />Leave table</button>
        <h1 className="text-lg font-bold sm:text-xl">{VARIANTS[setup.variant].name}</h1>
        <span className="badge">{setup.seats} players</span>
        <span className="badge">{DIFFICULTIES.find((d) => d.id === setup.difficulty)!.label} bots</span>
        <span className="badge badge-accent">Practice Coins</span>
        <span className="badge">Blinds {coins(table.config.smallBlind)}/{coins(table.config.bigBlind)}</span>
        <div className="ml-auto flex flex-wrap gap-2">
          <button type="button" className="btn btn-sm" aria-pressed={training} onClick={() => setTraining((v) => !v)}>
            <Eye size={14} aria-hidden />Training mode {training ? "on" : "off"}
          </button>
          <button type="button" className="btn btn-sm" aria-pressed={paused} onClick={() => setPaused((p) => !p)}>{paused ? "Resume" : "Pause"}</button>
          <button type="button" className="btn btn-sm" onClick={onChangeSetup}>Change setup</button>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="grid min-w-0 gap-3">
          <PokerTable view={view} idleMessage={paused ? "Paused" : "Shuffling up…"} />
          <ResultBanner view={view} />
          {heroBusted ? (
            <div className="card flex flex-wrap items-center gap-3">
              <div className="flex-1">
                <p className="font-semibold">You are out of Practice Coins.</p>
                <p className="text-sm text-muted">Buy back in for {coins(setup.stack)} and keep playing, or restart the table with fresh stacks for everyone.</p>
              </div>
              <button type="button" className="btn btn-primary" onClick={rebuy}>Rebuy {coins(setup.stack)}</button>
              <button type="button" className="btn" onClick={restart}><RefreshCw size={14} aria-hidden />Restart</button>
            </div>
          ) : (
            <ActionBar view={view} onAction={act} />
          )}
          {error && <Alert>{error}</Alert>}
        </div>
        <aside className="grid content-start gap-4">
          {training && <InsightPanel data={insightData} />}
          <HandHistory hands={history} heroSeat={HERO} />
        </aside>
      </div>
    </div>
  );
}
