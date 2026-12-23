/**
 * The living table (2026-12-11): while a focus group is built and while it runs, the page shows the simulated people
 * meeting around a table. Seats fill as each person is written; when the run starts they think alone first (their own
 * judgement before anyone else's), then talk in turn: whoever holds the floor turns lime, a thread runs from them to the
 * middle of the table, and what they say is their own objection or need. A critic then pushes back on the leading view,
 * and finally everything is pulled together in the middle.
 *
 * Everything shown is real: seats come from the preparation log or the focus group, words from each person's own needs
 * and objections, steps from the run's status. Nothing is invented to look busy. People who ask for less motion get the
 * same table, still (the global reduced-motion rule stops the CSS, and the turn-taking timer doesn't start).
 */
"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Activity, FocusGroupView, Status } from "@/products/prove/research";
import { experimentActivity, focusGroup } from "../research/actions";

/** What the table is doing, from the experiment's status. */
export type TableMode = "gathering" | "seating" | "ready" | "thinking" | "discussing" | "challenging" | "concluding" | "still";
/** One person at the table: initials on the seat, a short name, and the things they might say. */
export type Guest = { initials: string; name: string; lines: string[] };

const POLL_MS = 3000;
const TURN_MS = 2600;
const MAX_SEATS = 12;

const MODE_TEXT: Record<TableMode, { eyebrow: string; say: string }> = {
  gathering: { eyebrow: "Reading the room", say: "We’re reading your business, the local news and what people say online before anyone sits down." },
  seating: { eyebrow: "Taking their seats", say: "Each simulated person joins the table as they’re written." },
  ready: { eyebrow: "Everyone’s here", say: "The focus group is seated and waiting for approval." },
  thinking: { eyebrow: "Thinking alone first", say: "Each person judges it on their own, so early voices can’t sway the rest." },
  discussing: { eyebrow: "In discussion", say: "They’re talking it through, one at a time." },
  challenging: { eyebrow: "A critic pushes back", say: "A critic challenges the leading view and looks for weak evidence." },
  concluding: { eyebrow: "Pulling it together", say: "Everything said is being pulled into one result." },
  still: { eyebrow: "Focus group", say: "The people in this focus group." },
};

/** The table's mode for an experiment status (and whether anyone has been written yet while preparing). */
export function modeFor(status: Status, seated: number): TableMode {
  if (status === "preparing") return seated > 0 ? "seating" : "gathering";
  if (status === "awaiting_approval") return "ready";
  if (status === "queued" || status === "building_personas" || status === "individual_evaluation") return "thinking";
  if (status === "group_discussion" || status === "interviews") return "discussing";
  if (status === "adversarial_review") return "challenging";
  if (status === "synthesising") return "concluding";
  return "still";
}

/** Two letters for a seat, from a role or group name ("Finance or budget holder" → "FB", "CEO" → "CE"). */
export function initialsOf(name: string): string {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter((w) => w && !/^(or|and|of|the|a|an|with|to|for|in)$/i.test(w));
  if (!words.length) return "··";
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0]).toUpperCase();
}

/** Seats from the preparation log: "Writing 3 people for Finance…" and "Writing person 4 of 8: CEO" lines name the groups being seated. */
export function guestsFromLog(log: Activity["log"]): { guests: Guest[]; total: number } {
  const guests: Guest[] = [];
  let total = 0;
  for (const l of log) {
    if (l.total) total = Math.max(total, l.total);
    let m = /^Writing (\d+) people for (.+?) \(/.exec(l.text);
    if (m) { for (let k = 0; k < Number(m[1]); k++) guests.push({ initials: initialsOf(m[2]), name: m[2], lines: [`Joined as ${m[2]}`] }); continue; }
    m = /^Writing person \d+ of \d+: (.+)$/.exec(l.text);
    if (m) { guests.push({ initials: initialsOf(m[1]), name: m[1], lines: [`Joined as ${m[1]}`] }); continue; }
    m = /^Bringing back person \d+ of \d+ from your library: (.+)$/.exec(l.text);
    if (m) guests.push({ initials: initialsOf(m[1]), name: m[1], lines: ["Back from your library"] });
  }
  return { guests, total: Math.max(total, guests.length) };
}

/** Guests from a focus group: each person's own objections and needs are what they say. */
export function guestsFromGroup(g: FocusGroupView): Guest[] {
  return g.personas.map((p) => ({
    initials: initialsOf(p.role || p.groupName), name: p.label,
    lines: [...p.objections.slice(0, 3), ...p.needs.slice(0, 2)].filter(Boolean),
  }));
}

/** Where seat k of n sits around the table, in percent of the box (an ellipse, the head of the table at the top). */
export function seatAt(k: number, n: number): { left: number; top: number } {
  const a = -Math.PI / 2 + (2 * Math.PI * k) / Math.max(1, n);
  return { left: 50 + 41 * Math.cos(a), top: 50 + 36 * Math.sin(a) };
}

const reduced = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The table itself, from props: no fetching, so it renders on the server and in tests. `lines` are what the room says
 * while nobody is seated (preparation steps); once people are seated, they speak in turn.
 */
export function Table({ mode, guests, total, lines }: { mode: TableMode; guests: Guest[]; total: number; lines: string[] }) {
  const seats = Math.min(MAX_SEATS, Math.max(total, guests.length, mode === "gathering" ? 6 : 0));
  const shown = guests.slice(0, seats);
  const more = guests.length - shown.length;
  const [turn, setTurn] = useState(0);
  const talking = mode === "discussing" || mode === "challenging" || mode === "ready";
  useEffect(() => {
    if (reduced()) return;
    const t = setInterval(() => { if (!document.hidden) setTurn((x) => x + 1); }, TURN_MS);
    return () => clearInterval(t);
  }, []);
  const speaker = talking && shown.length ? turn % shown.length : -1;
  const who = speaker >= 0 ? shown[speaker] : null;
  const said = who?.lines.length ? who.lines[Math.floor(turn / Math.max(1, shown.length)) % who.lines.length] : null;
  const floor = mode === "challenging" && who
    ? { by: "Critic", text: `Is “${(said ?? "this").replace(/[.]$/, "")}” really true for most people here?` }
    : mode === "ready" && who ? { by: who.name, text: who.lines[0] ?? "Ready when you are" }
      : talking && who ? { by: who.name, text: said ?? "…" }
        : mode === "concluding" ? { by: null, text: "Pulling it together" }
          : mode === "thinking" ? { by: null, text: "Everyone is thinking on their own" }
            : { by: null, text: lines.length ? lines[turn % lines.length] : MODE_TEXT[mode].say };
  const pos = speaker >= 0 ? seatAt(speaker, seats) : null;
  const m = MODE_TEXT[mode];

  return (
    <figure className={`lt lt-${mode}`} aria-label={`${m.eyebrow}. ${shown.length} of ${seats} seats taken.`} role="img" style={{ margin: 0 }}>
      <div className="lt-box">
        <div className="lt-table" aria-hidden="true" />
        {pos && <svg className="lt-thread" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" key={`t${speaker}-${turn}`}>
          <path d={`M ${pos.left} ${pos.top} Q ${(pos.left + 50) / 2 + (pos.top - 50) * 0.3} ${(pos.top + 50) / 2 - (pos.left - 50) * 0.3} 50 50`} />
        </svg>}
        {Array.from({ length: seats }, (_, k) => {
          const g = shown[k], at = seatAt(k, seats);
          return (
            <span key={k} className={`lt-seat${g ? " in" : ""}${k === speaker ? " on" : ""}`} style={{ left: `${at.left}%`, top: `${at.top}%`, animationDelay: `${(k % 6) * 0.12}s` }} aria-hidden="true" title={g?.name}>
              {g ? g.initials : ""}
              {g && mode === "thinking" && <i className="lt-dots" style={{ animationDelay: `${(k % 5) * 0.3}s` }}>•••</i>}
            </span>
          );
        })}
        {mode === "challenging" && <span className="lt-critic" aria-hidden="true">Critic</span>}
        <div className="lt-floor" key={`f${floor.text}`} aria-hidden="true">
          {floor.by && <b>{floor.by}</b>}
          <span>{floor.text.length > 140 ? floor.text.slice(0, 139) + "…" : floor.text}</span>
        </div>
      </div>
      <figcaption className="row between" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        <span className="eyebrow">{m.eyebrow}</span>
        <span className="small muted">{shown.length ? `${guests.length} ${guests.length === 1 ? "person" : "people"}${more > 0 ? ` (${shown.length} shown)` : ""}` : ""}</span>
      </figcaption>
      {/* Said once per change of step, not per turn, so screen readers aren't flooded. */}
      <p className="sr-only" aria-live="polite">{m.say}</p>
    </figure>
  );
}

/**
 * The living table for one experiment: reads the preparation log while the group is built (every 3 seconds, paused
 * while the tab is hidden), then the focus group itself once there is one.
 */
export function LivingTable({ id, status }: { id: string; status: Status }) {
  const [log, setLog] = useState<Activity["log"]>([]);
  const [group, setGroup] = useState<FocusGroupView | null>(null);
  const loaded = useRef<string | null>(null);
  const preparing = status === "preparing";

  useEffect(() => {
    if (!preparing) return;
    let live = true;
    const tick = async () => {
      if (document.hidden) return;
      const r = await experimentActivity(id).catch(() => null);
      if (live && r?.ok) setLog(r.data.log);
    };
    void tick();
    const t = setInterval(tick, POLL_MS);
    return () => { live = false; clearInterval(t); };
  }, [preparing, id]);

  useEffect(() => {
    if (preparing || loaded.current === `${id}:${status === "awaiting_approval" ? "a" : "r"}`) return;
    loaded.current = `${id}:${status === "awaiting_approval" ? "a" : "r"}`;
    let live = true;
    focusGroup(id).then((r) => { if (live && r?.ok) setGroup(r.data); }).catch(() => {});
    return () => { live = false; };
  }, [preparing, id, status]);

  const fromLog = useMemo(() => guestsFromLog(log), [log]);
  const guests = preparing ? fromLog.guests : group ? guestsFromGroup(group) : [];
  const total = preparing ? fromLog.total : guests.length;
  const lines = log.slice(-4).map((l) => l.text);
  return <Table mode={modeFor(status, guests.length)} guests={guests} total={total} lines={lines} />;
}
