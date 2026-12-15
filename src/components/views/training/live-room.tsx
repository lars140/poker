"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, Lock, MessageCircle, Send, WifiOff } from "lucide-react";
import { ActionBar, coins, HandHistory, PokerTable, ResultBanner } from "@/components/training/table";
import { Alert, EmptyState } from "@/components/ui";
import type { Action } from "@/lib/poker/engine";
import {
  CHAT_MAX, EMOTES, PVP_STARTING_STACK, TURN_SECONDS,
  type ChatLine, type ClientMessage, type ServerMessage,
} from "@/lib/poker/protocol";
import { VARIANTS } from "@/lib/poker/variants";
import { summarize, type HandSummary } from "@/lib/poker/view";
import { navigate } from "@/lib/router";
import { ApiError } from "@/lib/session";
import { reportAvatar } from "@/lib/avatar-client";
import { roomSocketUrl, roomTicket } from "@/lib/training-client";
import { InviteFriends } from "./friends";
import { TournamentHud, TournamentResultCard } from "./ranked";

type StateMessage = Extract<ServerMessage, { type: "state" }>;
type Status = "connecting" | "open" | "reconnecting" | "missing" | "forbidden";

export function LiveRoom({ roomId }: { roomId: string }) {
  const [state, setState] = useState<StateMessage | null>(null);
  const [skew, setSkew] = useState(0);
  const [chat, setChat] = useState<ChatLine[]>([]);
  const [status, setStatus] = useState<Status>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [history, setHistory] = useState<HandSummary[]>([]);
  const [recorded, setRecorded] = useState(0);
  const socket = useRef<WebSocket | null>(null);
  const autoSat = useRef(false);

  useEffect(() => {
    let stopped = false;
    let attempt = 0;
    autoSat.current = false; // per visit (also after React re-mounts the effect), not per reconnect
    let retry: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (stopped) return;
      setStatus("reconnecting");
      attempt += 1;
      retry = setTimeout(connect, Math.min(8000, 400 * 2 ** attempt));
    };
    async function connect() {
      let ticket: string;
      try {
        ({ ticket } = await roomTicket(roomId));
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return setStatus("missing");
        return schedule();
      }
      if (stopped) return;
      const ws = new WebSocket(roomSocketUrl(roomId, ticket));
      socket.current = ws;
      ws.onopen = () => {
        attempt = 0;
        setStatus("open");
      };
      ws.onmessage = (event) => {
        let message: ServerMessage;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message.type === "state") {
          setSkew(Date.now() - message.serverNow);
          setState(message);
          // Joining from the lobby takes the first free seat once; afterwards seating is up to the player.
          if (!autoSat.current && message.you.seat === null && message.view.seats.some((s) => !s)) {
            autoSat.current = true;
            ws.send(JSON.stringify({ type: "sit" } satisfies ClientMessage));
          } else autoSat.current = true;
        } else if (message.type === "chat") setChat((c) => [...c, ...message.lines].slice(-80));
        else if (message.type === "error") setError(message.message);
      };
      ws.onclose = (event) => {
        if (socket.current === ws) socket.current = null;
        if (event.code === 4404) return setStatus("missing");
        if (event.code === 4403) return setStatus("forbidden");
        schedule();
      };
    }
    void connect();
    // The server answers the literal "ping" without waking the table (see setWebSocketAutoResponse).
    const ping = setInterval(() => {
      if (socket.current?.readyState === WebSocket.OPEN) socket.current.send("ping");
    }, 55_000);
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(ping);
      socket.current?.close(1000, "left");
    };
  }, [roomId]);

  const reportPicture = (uid: string, name: string) => {
    if (!window.confirm(`Report ${name}'s profile picture as inappropriate?`)) return;
    reportAvatar(uid).then(
      () => setNotice("Thanks, the picture was reported. It is hidden automatically once several players report it."),
      (e) => setError(e instanceof Error ? e.message : "Could not send the report."),
    );
  };

  const send = (message: ClientMessage) => {
    if (socket.current?.readyState !== WebSocket.OPEN) return setError("Not connected — reconnecting…");
    setError(null);
    socket.current.send(JSON.stringify(message));
  };

  const view = state?.view;
  if (view?.hand?.phase === "complete" && view.hand.number !== recorded) {
    setRecorded(view.hand.number);
    const summary = summarize(view);
    if (summary) setHistory((h) => [summary, ...h].slice(0, 30));
  }

  if (status === "forbidden") {
    return <EmptyState title="This table is private" action={{ to: "/training", label: "Back to the lobby" }}>Ask for the table code or an invitation from someone sitting there.</EmptyState>;
  }
  if (status === "missing") {
    return <EmptyState title="Table not found" action={{ to: "/training", label: "Back to the lobby" }}>This table was closed because everyone left.</EmptyState>;
  }
  if (!state || !view) {
    return <p className="text-sm text-muted">{status === "reconnecting" ? "Connection lost — reconnecting…" : "Connecting to the table…"}</p>;
  }

  const heroSeat = state.you.seat;
  const hero = heroSeat !== null ? view.seats[heroSeat] : null;
  const deadline = state.deadline ? state.deadline + skew : null;
  const handRunning = !!view.hand && view.hand.phase !== "complete";
  const tournament = state.tournament;
  const canRebuy = !tournament && hero && hero.stack === 0 && !(handRunning && hero.inHand);

  const leave = () => {
    // Leaving a running tournament forfeits it: the player finishes in the lowest place still open.
    if (tournament && !tournament.finished && hero && !tournament.places.some((p) => p.uid === state.you.userId)
      && !window.confirm("Leave the tournament? You will finish in the lowest place still open.")) return;
    send({ type: "leave" });
    navigate("/training");
  };

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-sm" onClick={leave}><ArrowLeft size={14} aria-hidden />{tournament && !tournament.finished ? "Forfeit" : "Leave table"}</button>
        <h1 className="text-lg font-bold sm:text-xl">{state.roomName}</h1>
        <span className="badge badge-accent">{VARIANTS[view.config.variant].short}</span>
        {!tournament && <span className="badge">{view.seats.filter(Boolean).length}/{view.seats.length} seated</span>}
        <span className="badge">Blinds {view.config.smallBlind}/{view.config.bigBlind}</span>
        <span className="badge badge-accent">Practice Coins</span>
        {state.code && !tournament && <TableCode code={state.code} />}
        {status !== "open" && <span className="badge badge-warn"><WifiOff size={12} aria-hidden className="mr-1" />Reconnecting…</span>}
        {hero && !tournament && (
          <button type="button" className="btn btn-sm ml-auto" aria-pressed={hero.sittingOut} onClick={() => send({ type: "sitOut", value: !hero.sittingOut })}>
            {hero.sittingOut ? "I'm back" : "Sit out next hand"}
          </button>
        )}
      </div>

      {tournament && <TournamentHud t={tournament} />}
      {notice && <Alert kind="success">{notice}</Alert>}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="grid min-w-0 gap-3">
          <PokerTable
            view={view} deadline={deadline} turnSeconds={tournament ? 25 : TURN_SECONDS} disconnected={state.disconnected}
            onSit={tournament ? undefined : (seat) => send({ type: "sit", seat })} places={tournament?.places}
            onReportPicture={reportPicture}
            idleMessage={tournament ? (tournament.finished ? "The tournament is over." : <NextHand at={state.nextHandAt ? state.nextHandAt + skew : null} players={tournament.alive} />) : <NextHand at={state.nextHandAt ? state.nextHandAt + skew : null} players={view.seats.filter((s) => s && !s.sittingOut && s.stack > 0).length} />}
          />
          <ResultBanner view={view} />
          {tournament?.finished && hero && <TournamentResultCard t={tournament} me={state.you.userId} onLobby={() => navigate("/training")} />}
          {tournament?.finished && !hero ? null : canRebuy ? (
            <div className="card flex flex-wrap items-center gap-3">
              <p className="flex-1 text-sm">You are out of Practice Coins.</p>
              <button type="button" className="btn btn-primary" onClick={() => send({ type: "rebuy" })}>Rebuy {coins(PVP_STARTING_STACK)}</button>
            </div>
          ) : (
            <ActionBar view={view} deadline={deadline} onAction={(action: Action) => send({ type: "action", action, hand: view.hand?.number ?? 0 })} />
          )}
          {error && <Alert>{error}</Alert>}
        </div>
        <aside className="grid content-start gap-4">
          {!tournament && <InviteFriends roomId={roomId} />}
          <Chat lines={chat} onSend={(text) => send({ type: "chat", text })} onEmote={(emote) => send({ type: "emote", emote })} />
          <HandHistory hands={history} heroSeat={heroSeat} />
        </aside>
      </div>
    </div>
  );
}

/** The code others can type into "Join with a code" to sit down here. */
function TableCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button" className="badge badge-accent cursor-pointer gap-1.5 font-mono tracking-[0.2em]" title="Table code — click to copy"
      onClick={() => {
        void navigator.clipboard?.writeText(code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => undefined);
      }}
    >
      <Lock size={11} aria-hidden />{code}{copied ? <Check size={12} aria-label="Copied" /> : <Copy size={12} aria-hidden />}
    </button>
  );
}

function NextHand({ at, players }: { at: number | null; players: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, []);
  if (players < 2) return <>Waiting for a second player…</>;
  if (!at) return <>Starting soon…</>;
  return <>Next hand in {Math.max(0, Math.ceil((at - now) / 1000))}s</>;
}

function Chat({ lines, onSend, onEmote }: { lines: ChatLine[]; onSend: (text: string) => void; onEmote: (e: (typeof EMOTES)[number]) => void }) {
  const [text, setText] = useState("");
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [lines]);
  return (
    <section className="card grid gap-3 p-4">
      <h2 className="card-title mb-0"><MessageCircle size={16} aria-hidden />Table chat</h2>
      <ol ref={list} aria-live="polite" className="grid max-h-56 min-h-24 content-start gap-1 overflow-y-auto text-sm">
        {lines.length === 0 && <li className="text-muted">Say hi to the table.</li>}
        {lines.map((l) => (
          <li key={l.id} className={l.system ? "text-xs text-muted" : ""}>
            {!l.system && <span className="font-semibold text-accent">{l.name}: </span>}
            <span className={l.emote ? "text-lg" : ""}>{l.text}</span>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-1">
        {EMOTES.map((e) => <button key={e} type="button" className="btn btn-sm min-w-9 px-2" onClick={() => onEmote(e)} aria-label={`Send ${e}`}>{e}</button>)}
      </div>
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (text.trim()) { onSend(text.trim()); setText(""); } }}>
        <input className="input" maxLength={CHAT_MAX} value={text} onChange={(e) => setText(e.target.value)} placeholder="Message" aria-label="Chat message" />
        <button type="submit" className="btn" aria-label="Send"><Send size={14} aria-hidden /></button>
      </form>
    </section>
  );
}
