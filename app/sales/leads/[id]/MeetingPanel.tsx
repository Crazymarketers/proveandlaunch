/**
 * "Book a meeting" on the lead page: the rep's free times from their own calendar, one tap to book with a video link,
 * and the invitation goes to the contact. Upcoming meetings can be moved or cancelled here; changes made in the
 * calendar app come back on their own (two-way sync). Uses the existing card, segmented control and chip styles.
 */
"use client";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { bookMeeting, cancelMeeting, disconnectCalendar, freeTimes, moveMeeting } from "../../actions";

/** One meeting as the lead page shows it. */
export type MeetingView = { id: string; title: string; when: string; startsAt: string; durationMin: number; joinUrl: string | null; status: "scheduled" | "cancelled"; response: string; mine: boolean; demo: boolean; upcoming: boolean };
/** The rep's calendar connection as the meeting panel needs it: demo, not connected, or connected. */
export type CalendarView =
  | { state: "demo" }
  | { state: "connected"; account: string; label: string; key: string }
  | { state: "needs_reconnect"; account: string; label: string; choices: { key: string; label: string }[] }
  | { state: "not_connected"; choices: { key: string; label: string }[] };
type Slot = { start: string; end: string };

const LENGTHS = [15, 30, 45, 60];
const zone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };
const dayKey = (iso: string, tz: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(new Date(iso));
const hhmm = (iso: string, tz: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
const connectHref = (key: string, leadId: string) => `/api/oauth/${encodeURIComponent(key)}/start?returnTo=${encodeURIComponent(`/sales/leads/${leadId}`)}`;
const CONNECT_ERROR: Record<string, string> = {
  denied: "You didn’t allow access, so nothing was connected.",
  expired: "That took too long. Start connecting again.",
  mismatch: "That sign-in didn’t match this session. Start connecting again.",
  scopes: "Booking needs permission to see when you’re free and to add events. Connect again and leave both boxes ticked.",
  failed: "We couldn’t finish connecting your calendar. Try again.",
  unavailable: "Calendar connections aren’t switched on yet. Ask Prove and Launch support.",
};

/** The meetings panel on a lead: book, move or cancel a meeting on the rep's own calendar. */
export function MeetingPanel({ leadId, leadName, contactEmail, calendar, meetings, blocked, connectError }: {
  leadId: string; leadName: string; contactEmail: string | null; calendar: CalendarView; meetings: MeetingView[]; blocked: string | null; connectError: string | null;
}) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const tz = useMemo(() => zone(), []);
  const [len, setLen] = useState(30);
  const [res, setRes] = useState<{ k: string; slots?: Slot[]; error?: string } | null>(null);
  const [chosenDay, setDay] = useState<string | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [title, setTitle] = useState(`Intro call with ${leadName}`.slice(0, 120));
  const [moving, setMoving] = useState<string | null>(null);
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const [reload, setReload] = useState(0);
  const upcoming = meetings.filter((m) => m.upcoming);
  const canBook = !blocked && (calendar.state === "connected" || calendar.state === "demo");

  // Free times load after the page (they come live from the calendar); a result only counts for the request it answers.
  const k = `${leadId}|${len}|${tz}|${reload}|${meetings.length}`;
  useEffect(() => {
    if (!canBook) return;
    let live = true;
    freeTimes({ leadId, durationMin: len, timeZone: tz })
      .then((r) => { if (live) setRes(r.ok ? { k, slots: r.slots } : { k, error: r.error }); })
      .catch(() => { if (live) setRes({ k, error: "We couldn’t reach your calendar just now. Try again." }); });
    return () => { live = false; };
  }, [k, leadId, len, tz, canBook]);
  const slots = res?.k === k ? res.slots ?? null : null;
  const loadErr = res?.k === k ? res.error ?? null : null;

  const days = useMemo(() => [...new Set((slots ?? []).map((s) => dayKey(s.start, tz)))].slice(0, 7), [slots, tz]);
  const day = chosenDay && days.includes(chosenDay) ? chosenDay : days[0] ?? null;
  const shown = (slots ?? []).filter((s) => dayKey(s.start, tz) === day);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!pick) { setErr({ field: "start", msg: "Pick a time." }); return; }
    if (!title.trim()) { setErr({ field: "title", msg: "Give the meeting a title." }); return; }
    if (moving) {
      await run(moveMeeting({ meetingId: moving, start: pick, timeZone: tz }), { onOk: () => { setMoving(null); setPick(null); setReload((n) => n + 1); }, onFail: (r) => setErr({ field: r.field, msg: r.error }) });
      return;
    }
    await run(bookMeeting({ leadId, start: pick, durationMin: len, timeZone: tz, title: title.trim() }), {
      onOk: () => { setPick(null); setReload((n) => n + 1); },
      onFail: (r) => { setErr({ field: r.field, msg: r.error }); if (r.field === "start") setReload((n) => n + 1); },
    });
  }
  const cancel = (m: MeetingView) => ask({ title: `Cancel the meeting on ${m.when}?`, danger: true, verb: "Cancel meeting",
    description: `${leadName} gets a cancellation from your calendar. The meeting stays in this lead’s history.` }, () => run(cancelMeeting({ meetingId: m.id })));
  const disconnect = (key: string, label: string) => ask({ title: `Disconnect ${label}?`, verb: "Disconnect calendar",
    description: "You won’t see free times or be able to book from leads until you connect a calendar again. Meetings already booked stay on your calendar." },
    () => run(disconnectCalendar({ providerKey: key })));

  return (
    <section className="card" aria-labelledby="c-meet">
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}>
        <h2 id="c-meet">Meetings</h2>
        {calendar.state === "demo" && <span className="tag ghost">Demo calendar</span>}
      </div>

      {connectError && <p className="ferr" role="alert" style={{ margin: 0 }}>{CONNECT_ERROR[connectError] ?? CONNECT_ERROR.failed}</p>}

      {upcoming.length > 0 && (
        <ul className="tl">{upcoming.map((m) => (
          <li key={m.id}>
            <span className="w">{m.when}</span>
            <span className="stack" style={{ gap: 6 }}>
              <span className="small"><b>{m.title}</b> · {m.durationMin} min · {m.response}</span>
              <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                {m.joinUrl && <a className="btn sm" href={m.joinUrl} target="_blank" rel="noopener noreferrer">Join video call<span className="sr-only"> (opens in a new tab)</span></a>}
                {m.mine && canBook && <button type="button" className="btn ghost sm" aria-pressed={moving === m.id} onClick={() => { setMoving(moving === m.id ? null : m.id); setPick(null); setErr(null); }}>{moving === m.id ? "Keep this time" : "Move"}</button>}
                {m.mine && <button type="button" className="btn ghost sm" onClick={() => cancel(m)} disabled={pending}>Cancel</button>}
              </span>
            </span>
          </li>))}
        </ul>
      )}

      {blocked ? (
        <p className="small muted" style={{ margin: 0 }}>{blocked}</p>
      ) : calendar.state === "not_connected" || calendar.state === "needs_reconnect" ? (
        <div className="stack" style={{ gap: 10 }}>
          <p className="small" style={{ margin: 0 }}>{calendar.state === "needs_reconnect"
            ? `Your ${calendar.label} sign-in (${calendar.account}) expired. Connect it again to see your free times.`
            : "Connect your calendar to see your free times and send invitations with a video link."}</p>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            {calendar.choices.map((c, i) => <a key={c.key} className={i === 0 ? "btn lime" : "btn"} href={connectHref(c.key, leadId)}>Connect {c.label}</a>)}
          </div>
          <span className="tiny muted">We only ask to see when you’re busy and to add events to your own calendar.</span>
        </div>
      ) : (
        <form className="stack" onSubmit={submit} noValidate style={{ gap: 12 }}>
          {moving && <p className="small" style={{ margin: 0 }}>Pick a new time. {leadName} gets the update from your calendar.</p>}
          {!moving && (
            <div className="seg" role="group" aria-label="Meeting length" style={{ alignSelf: "flex-start", flexWrap: "wrap" }}>
              {LENGTHS.map((n) => <button key={n} type="button" className={len === n ? "on" : undefined} aria-pressed={len === n} onClick={() => { setLen(n); setPick(null); }}>{n} min</button>)}
            </div>
          )}
          {loadErr ? (
            <div className="stack" style={{ gap: 8 }}>
              <p className="ferr" role="alert" style={{ margin: 0 }}>{loadErr}</p>
              <button type="button" className="btn sm" style={{ alignSelf: "flex-start" }} onClick={() => setReload((n) => n + 1)}>Try again</button>
            </div>
          ) : slots === null ? (
            <p className="small muted" role="status" aria-live="polite" style={{ margin: 0 }}>Finding your free times…</p>
          ) : !slots.length ? (
            <p className="small muted" style={{ margin: 0 }}>No free {len}-minute times in the next week during working hours. Try a shorter meeting, or free up time in your calendar.</p>
          ) : (
            <>
              <div className="chips" role="group" aria-label="Day">
                {days.map((d) => <button key={d} type="button" className="chipx" aria-pressed={day === d} onClick={() => { setDay(d); setPick(null); }}>{d}</button>)}
              </div>
              <fieldset className="chips" aria-invalid={err?.field === "start"} aria-describedby={err?.field === "start" ? "slot-e" : undefined} style={{ border: 0, padding: 0, margin: 0 }}>
                <legend className="eyebrow" style={{ marginBottom: 8 }}>Free times ({tz.replace(/_/g, " ")})</legend>
                {shown.map((s) => <button key={s.start} type="button" className="chipx" aria-pressed={pick === s.start} onClick={() => setPick(s.start)}>{hhmm(s.start, tz)}</button>)}
              </fieldset>
              {err?.field === "start" && <p className="ferr" id="slot-e" role="alert" style={{ margin: 0 }}>{err.msg}</p>}
            </>
          )}
          {!moving && (
            <div className="field">
              <label htmlFor="m-title">Title</label>
              <input id="m-title" className="input" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)}
                aria-invalid={err?.field === "title"} aria-describedby={err?.field === "title" ? "m-title-e" : "m-to"} />
              {err?.field === "title" && <p className="ferr" id="m-title-e" role="alert">{err.msg}</p>}
              <span className="tiny muted" id="m-to">Invitation goes to {contactEmail}{calendar.state === "demo" ? " (demo: nothing is sent)" : ", with a video link"}.</span>
            </div>
          )}
          {err && !err.field && <p className="ferr" role="alert" style={{ margin: 0 }}>{err.msg}</p>}
          <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button type="submit" className="btn lime" disabled={pending || !slots?.length}>{pending ? "Saving…" : moving ? "Move meeting" : "Book meeting"}</button>
            {calendar.state === "connected" && (
              <span className="tiny muted">{calendar.label} · {calendar.account} · <button type="button" className="btn quiet sm" style={{ minHeight: 0, padding: 0 }} onClick={() => disconnect(calendar.key, calendar.label)}>Disconnect</button></span>
            )}
          </div>
        </form>
      )}
      {dialog}
    </section>
  );
}
