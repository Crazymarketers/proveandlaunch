/**
 * Page `/sales`. Permission checked on the server: `sales.workspace` (via salesPage; others see the restricted state).
 */

import type { Metadata } from "next";
import Link from "next/link";
import * as S from "@/modules/sales";
import * as AI from "@/modules/ai";
import { ago, dayLong, time } from "@/shared/format";
import { data, salesPage } from "./page-guard";

export const metadata: Metadata = { title: "My day" };

const money = (cents: number) => "$" + Math.round(cents / 100).toLocaleString("en-US");
const KIND_TAG: Record<string, string> = { call: "tag ink", meeting: "tag lime", email: "tag", text: "tag", note: "tag ghost", stage: "tag ok" };

/** Design: Home-xtw7, salesperson view. The owner opening the sales app sees the same page for the whole team. */
export default async function MyDay() {
  const actor = (await salesPage())!;
  const d = data(await S.dashboard(actor));
  const [hot, drafts] = await Promise.all([AI.hotLeads(actor).then(data), AI.waiting(actor).then(data)]);
  const team = actor.role === "owner";
  const now = new Date();
  const overdue = d.dueToday.filter((l) => l.nextAt! < now).length;
  const empty = d.open === 0 && d.won.count === 0;

  return (
    <div className="stack s28">
      <section className="band" style={{ minHeight: 0, gridTemplateColumns: "minmax(0,1fr)" }}>
        <div className="band-copy">
          <span className="eyebrow">{dayLong(now)}{team ? " · Whole team" : ""}</span>
          <h1 className="display d-l" style={{ whiteSpace: "pre-line" }}>
            {empty ? "Your day starts\nwith a list." : d.dueToday.length ? `${d.dueToday.length} ${d.dueToday.length === 1 ? "person is" : "people are"}\nwaiting on you.` : `${d.untouched.length || d.open} ${(d.untouched.length || d.open) === 1 ? "person is" : "people are"}\nready to talk.`}
          </h1>
          <p className="lead-p">{empty ? "Pick people from a prospect list and add them as leads. Each one comes with the reason to call." : "Follow-ups first, then the newest leads. Every call gets an outcome tag so the team learns what works."}</p>
          <div className="row">
            {empty ? <Link className="btn lime" href="/sales/lists">Open prospect lists</Link>
              : <Link className="btn lime" href={d.dueToday[0] ? `/sales/leads/${d.dueToday[0].id}` : d.untouched[0] ? `/sales/leads/${d.untouched[0].id}` : "/sales/pipeline"}>Start with the first one</Link>}
            <Link className="btn ghost" href="/sales/pipeline">Open pipeline</Link>
          </div>
        </div>
      </section>

      <div className="kpis k4">
        <Link className="kpi btnk" href="/sales/pipeline" style={{ textDecoration: "none" }}><span className="eyebrow">Open leads</span><b>{d.open}</b><span className="delta">{d.byStage.find((s) => s.key === "new")!.count} not contacted yet</span></Link>
        <Link className="kpi btnk" href="/sales/pipeline?view=follow" style={{ textDecoration: "none" }}><span className="eyebrow">Follow-ups due</span><b>{d.dueToday.length}</b><span className={"delta" + (overdue ? " down" : "")}>{overdue ? `${overdue} overdue` : "today"}</span></Link>
        <div className="kpi"><span className="eyebrow">Calls this month</span><b>{d.calls}</b><span className="delta">{d.meetingsBooked} {d.meetingsBooked === 1 ? "meeting" : "meetings"} booked</span></div>
        <div className="kpi"><span className="eyebrow">Won this month</span><b>{money(d.won.valueCents)}</b><span className="delta">{d.won.count} {d.won.count === 1 ? "deal" : "deals"}</span></div>
      </div>

      {(!empty || d.upcomingMeetings.length > 0) && (
        <section className="panel" aria-labelledby="p-meet">
          <div className="panel-h"><h2 className="h2" id="p-meet">Upcoming meetings</h2><span className="small muted">{team ? "Everyone on the team, next 7 days" : "Your next 7 days"}</span></div>
          {d.upcomingMeetings.length ? (
            <div className="list">{d.upcomingMeetings.map((m) => (
              <Link key={m.id} className="li btnli" href={`/sales/leads/${m.leadId}`} style={{ textDecoration: "none", color: "#111" }}>
                <b className="num" style={{ minWidth: 56 }}>{S.meetingTime(m.startsAt, m.timeZone).replace(/^\w+ /, "")}</b>
                <span className="grow"><b>{m.lead} · {m.company}</b><small>{m.title} · {S.RESPONSE_LABEL[m.response]}</small></span>
                <span className="tag lime">Meeting</span>
              </Link>))}
            </div>
          ) : <div className="panel empty" style={{ border: 0 }}><b>No meetings in the next 7 days</b><span className="small muted">Open a lead and pick one of your free times. The invitation goes out with a video link.</span></div>}
        </section>
      )}

      {(hot.length > 0 || drafts.length > 0 || !empty) && (
        <div className="split">
          <section className="panel" aria-labelledby="p-hot">
            <div className="panel-h"><h2 className="h2" id="p-hot">Hot leads</h2><span className="small muted">Recent buying signals, with the reason</span></div>
            {hot.length ? (
              <div className="list">{hot.map((h) => (
                <Link key={h.leadId} className="li btnli" href={`/sales/leads/${h.leadId}`} style={{ textDecoration: "none", color: "#111" }}>
                  <span className="tag ink">Hot</span>
                  <span className="grow"><b>{h.name} · {h.company}</b><small>{h.reasons.join(" · ")}</small></span>
                </Link>))}
              </div>
            ) : <div className="panel empty" style={{ border: 0 }}><b>No hot leads right now</b><span className="small muted">Leads tagged Interested, with a meeting or a fresh company signal show up here.</span></div>}
          </section>
          <section className="panel" aria-labelledby="p-wait">
            <div className="panel-h"><h2 className="h2" id="p-wait">Waiting for your approval</h2><span className="small muted">Nothing is sent until you approve it</span></div>
            {drafts.length ? (
              <div className="list">{drafts.map((w) => (
                <Link key={w.id} className="li btnli" href={`/sales/leads/${w.leadId}`} style={{ textDecoration: "none", color: "#111" }}>
                  <span className="tag lime">{w.kind === "follow_up" ? "Email" : "Summary"}</span>
                  <span className="grow"><b>{w.title}</b><small>{w.lead} · drafted {ago(w.createdAt)}</small></span>
                </Link>))}
              </div>
            ) : <div className="panel empty" style={{ border: 0 }}><b>Inbox zero for approvals.</b><span className="small muted">Ask the assistant for a follow-up or meeting summary on any lead.</span></div>}
          </section>
        </div>
      )}

      <div className="split">
        <section className="panel">
          <div className="panel-h"><h2 className="h2">Follow-ups due</h2><Link className="btn quiet sm" href="/sales/pipeline?view=follow">All</Link></div>
          {d.dueToday.length ? (
            <div className="list">{d.dueToday.map((l) => (
              <Link key={l.id} className="li btnli" href={`/sales/leads/${l.id}`} style={{ textDecoration: "none", color: "#111" }}>
                <b className="num" style={{ width: 56 }}>{time(l.nextAt!)}</b>
                <span className="grow"><b>{l.name} · {l.company}</b><small>{l.nextStep || "Follow up"}</small></span>
                <span className={l.nextAt! < now ? "tag alert" : "tag lime"}>{l.nextAt! < now ? "Overdue" : "Today"}</span>
              </Link>))}
            </div>
          ) : <div className="panel empty" style={{ border: 0 }}><b>Nothing due today</b><span className="small muted">When you log a call with a next step, it shows up here on the day.</span></div>}
        </section>
        <section className="panel">
          <div className="panel-h"><h2 className="h2">Not contacted yet</h2><Link className="btn quiet sm" href="/sales/pipeline">Pipeline</Link></div>
          {d.untouched.length ? (
            <div className="list">{d.untouched.map((l) => (
              <Link key={l.id} className="li btnli" href={`/sales/leads/${l.id}`} style={{ textDecoration: "none", color: "#111" }}>
                <span className="ini" aria-hidden="true">{l.name.replace(/^Dr\.\s*/, "").split(" ").map((w) => w[0]).join("").slice(0, 2)}</span>
                <span className="grow"><b>{l.name} · {l.company}</b><small>{l.why || l.title} · added {ago(l.createdAt)}</small></span>
              </Link>))}
            </div>
          ) : <div className="panel empty" style={{ border: 0 }}><b>Everyone has been contacted</b><Link className="btn sm" href="/sales/lists">Add people from a list</Link></div>}
        </section>
      </div>

      <section className="panel">
        <div className="panel-h"><h2 className="h2">Outcome tags this month</h2><span className="small muted">What buyers said on calls, messages and meetings</span></div>
        <div className="kpis k4" style={{ border: 0 }}>
          {S.OUTCOMES.map((o) => <div className="kpi" key={o}><span className="eyebrow">{S.OUTCOME_LABEL[o]}</span><b>{d.outcomes[o]}</b></div>)}
        </div>
      </section>

      <section className="panel">
        <div className="panel-h"><h2 className="h2">Recent activity</h2><span className="small muted">{team ? "Everyone on the team" : "Your calls, emails, meetings and notes"}</span></div>
        {d.recent.length ? (
          <div className="list">{d.recent.map((a) => (
            <Link key={a.id} className="li btnli" href={`/sales/leads/${a.leadId}`} style={{ textDecoration: "none", color: "#111" }}>
              <span className={KIND_TAG[a.kind] ?? "tag"}>{S.KIND_LABEL[a.kind] ?? a.kind}</span>
              <span className="grow"><b>{a.lead} · {a.company}</b><small>{[a.outcome ? S.OUTCOME_LABEL[a.outcome] : "", a.notes].filter(Boolean).join(" · ") || "Logged"}</small></span>
              <span className="tiny muted">{ago(a.at)}</span>
            </Link>))}
          </div>
        ) : <div className="panel empty" style={{ border: 0 }}><b>No activity yet</b><span className="small muted">Calls, emails and meetings you log show up here.</span></div>}
      </section>
    </div>
  );
}
