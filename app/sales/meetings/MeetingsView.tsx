/**
 * Design: Meetings (3.12), client part. The week's numbers, meetings by tab (upcoming, needs action, booking, outcomes)
 * and the prep for the selected one: why they said yes, last touch, agenda, what to watch for, and the actions.
 */
"use client";
import { PartLink as Link } from "@/components/parts/PartLink";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { AutoFollowUpDialog, type AfuPreset } from "@/components/sales/AutoFollowUpDialog";
import { TextDialog } from "@/components/sales/TextDialog";
import { RemindDialog } from "@/components/sales/RemindDialog";
import { logMeetingOutcome, sendMeetingReminder } from "../workspace-actions";
import type { MeetingSel } from "./detail";
import { OutcomeForm } from "./OutcomeForm";

type Item = { id: string; lead: string; company: string; when: string; owner: string; title: string; tag: string; tagCls: string; on: boolean };
type Props = {
  tab: string; isOwner: boolean; me: string; business: string; readOnly: boolean; calendar: string;
  stats: { bookedWeek: number; heldWeek: number; showRate: number | null; noShows: number; daysToBook: number | null };
  counts: { upcoming: number; needs: number; outcomes: number }; list: Item[]; sel: MeetingSel | null;
  afu: { presets: AfuPreset[]; maxTouches: number; canManage: boolean; running: number };
};
const initials = (n: string) => n.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();

/** Meetings (3.12): the board by tab and week, with reminders and no-shows. */
export function MeetingsView(p: Props) {
  const router = useRouter();
  const path = usePathname();
  const confirm = useConfirm();
  const { fire, pending } = useRun();
  const [dlg, setDlg] = useState<"" | "afu" | "text" | "rem" | "log">("");
  const s = p.sel;
  const tabs: [string, string][] = [["upcoming", `Upcoming (${p.counts.upcoming})`], ["needs", `Needs action (${p.counts.needs})`], ["routing", "Booking & routing"], ["outcomes", "Outcomes"]];

  function remind() {
    if (!s) return;
    confirm.ask({ title: `Email ${s.lead} a reminder?`, description: `A short reminder about “${s.title}” goes from your own mailbox, with your business’s footer.`, verb: "Send reminder" },
      async () => { await fire(sendMeetingReminder({ meetingId: s.id })); });
  }

  return (
    <div className="stack s20">
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">Meetings · {p.isOwner ? "Team" : "Yours"}</span><h1 className="h1">Upcoming meetings</h1></div>
        <div className="ph-r"><span className="tag ok">{p.stats.heldWeek} held this week</span>
          <Link className="btn" href={`${path}?tab=outcomes`}>Outcome ledger</Link>
          {s && <Link className="btn" href={`/sales/meetings/${s.id}`}>Meeting detail →</Link>}</div>
      </div>
      <div className="kpis k5">
        <div className="kpi"><span className="eyebrow">Booked this week</span><b>{p.stats.bookedWeek}</b><span className="delta">new meetings</span></div>
        <div className="kpi"><span className="eyebrow">Held this week</span><b>{p.stats.heldWeek}</b><span className="delta">outcome logged</span></div>
        <div className="kpi"><span className="eyebrow">Show rate</span><b>{p.stats.showRate === null ? "—" : `${p.stats.showRate}%`}</b><span className="delta">last 30 days</span></div>
        <div className="kpi"><span className="eyebrow">No-shows</span><b>{p.stats.noShows}</b><span className="delta">last 30 days</span></div>
        <div className="kpi"><span className="eyebrow">Avg time to book</span><b>{p.stats.daysToBook === null ? "—" : `${p.stats.daysToBook} days`}</b><span className="delta">from lead added</span></div>
      </div>
      <div className="tabs" role="tablist">{tabs.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={p.tab === k} className={"tab" + (p.tab === k ? " on" : "")} onClick={() => router.push(`${path}?tab=${k}`)}>{l}</button>)}</div>
      {p.tab === "routing" ? (
        <div className="panel pad stack s8" style={{ maxWidth: 720 }}>
          <b>Booking & routing</b>
          <span className="small">Your calendar: <b>{p.calendar}</b></span>
          <span className="small muted">Meetings are booked on each person’s own calendar from a lead, with free times read live, and the invitation goes from that calendar. A meeting goes to whoever owns the lead.</span>
          <span className="row" style={{ gap: 8 }}><Link className="btn sm" href="/sales/settings">Calendar settings</Link><Link className="btn ghost sm" href="/sales/pipeline">Book from a lead</Link></span>
        </div>
      ) : (
        <div className="split" style={{ alignItems: "start" }}>
          <div className="panel">
            <div className="list">
              {p.list.map((m) => (
                <button key={m.id} type="button" className="li btnli" aria-current={m.on ? "true" : undefined} onClick={() => router.push(`${path}?tab=${p.tab}&m=${m.id}`, { scroll: false })}
                  style={{ width: "100%", textAlign: "left", background: m.on ? "#F6F8EE" : "transparent", border: 0, borderLeft: m.on ? "3px solid #111" : "3px solid transparent", font: "inherit", padding: "14px 18px", display: "flex", gap: 12, alignItems: "center" }}>
                  <span className="ini s" aria-hidden="true">{initials(m.lead)}</span>
                  <span className="grow"><b className="small">{m.lead} · {m.company}</b><br /><span className="small muted">{m.when} · {m.owner} · {m.title}</span></span>
                  <span className={m.tagCls}>{m.tag}</span>
                </button>
              ))}
              {!p.list.length && <div className="empty"><b>{p.tab === "needs" ? "Nothing needs you" : p.tab === "outcomes" ? "No outcomes yet" : "No meetings coming up"}</b>
                <span className="small">{p.tab === "upcoming" ? "Book a meeting from a lead and it shows here." : p.tab === "needs" ? "Meetings that need an outcome or a reminder show here." : "Log how a meeting went and it shows here."}</span>
                {p.tab === "upcoming" && <Link className="btn lime sm" href="/sales/floor">Open the Sales Floor</Link>}</div>}
            </div>
          </div>
          {s ? (
            <div className="panel pad stack s8">
              <div className="row between"><span className="eyebrow">Prep brief{s.brief ? " · AI" : ""}</span>{s.demo && <span className="tag">Demo meeting</span>}</div>
              <b className="h2">{s.title}</b>
              <span className="small muted">{s.when} · {s.length} min · {s.response}{s.joinUrl ? " · video link in the invite" : ""}</span>
              {s.why && <><span className="eyebrow">Why they said yes</span><span className="small">{s.why}</span></>}
              {s.lastTouch && <><span className="eyebrow">Last touch</span><span className="small">{s.lastTouch}</span></>}
              <span className="eyebrow">Who’s attending</span>{s.attending.map((a) => <span key={a} className="small">• {a}</span>)}
              <span className="eyebrow">Suggested agenda</span>
              {s.brief?.agenda.length ? <ol className="small" style={{ margin: 0, paddingLeft: 18 }}>{s.brief.agenda.map((a) => <li key={a}>{a}</li>)}</ol>
                : <span className="small muted">No AI brief for this lead yet. Prepare one on the <Link href={`/sales/floor?lead=${s.leadId}`}>Sales Floor</Link>.</span>}
              {s.objections[0] && <div className="notice"><span><b>Watch for:</b> “{s.objections[0].q}” {s.objections[0].a}</span></div>}
              {s.needs && <div className="notice lime"><span><b>Needs you:</b> {s.needs}</span></div>}
              {s.outcome && <span className="tag ok" style={{ alignSelf: "flex-start" }}>Outcome: {s.outcome}</span>}
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="btn" aria-expanded={dlg === "log"} onClick={() => setDlg(dlg === "log" ? "" : "log")}>Log outcome</button>
                <button type="button" className="btn lime sm" onClick={() => setDlg("afu")}>✦ AI auto follow-up</button>
                <button type="button" className="btn ghost sm" onClick={() => setDlg("text")}>Text</button>
                <button type="button" className="btn ghost sm" onClick={() => setDlg("rem")}>Remind me</button>
                {!s.started && <button type="button" className="btn ghost sm" disabled={pending || p.readOnly} onClick={remind}>Send reminder</button>}
                <Link className="btn ghost sm" href={`/sales/leads/${s.leadId}#meetings`}>Propose new times</Link>
                {s.started && !s.outcome && <button type="button" className="btn ghost sm" disabled={pending || p.readOnly} onClick={() => fire(logMeetingOutcome({ meetingId: s.id, outcome: "no_show" }))}>Mark no-show</button>}
              </div>
              {s.remindedAt && <span className="tiny muted">Reminder sent {s.remindedAt}.</span>}
              {dlg === "log" && <div className="panel pad-s"><OutcomeForm meetingId={s.id} started={s.started} readOnly={p.readOnly} onSaved={() => setDlg("")} /></div>}
            </div>
          ) : <div className="panel pad small muted">Pick a meeting to see its prep.</div>}
        </div>
      )}
      {confirm.dialog}
      <AutoFollowUpDialog open={dlg === "afu"} onClose={() => setDlg("")} lead={s && { id: s.leadId, name: s.lead, company: s.company }} presets={p.afu.presets} maxTouches={p.afu.maxTouches} canManage={p.afu.canManage} running={p.afu.running} me={p.me} />
      <TextDialog open={dlg === "text"} onClose={() => setDlg("")} lead={s && { id: s.leadId, name: s.lead, company: s.company }} consent={!!s?.smsConsent} me={p.me} business={p.business} />
      <RemindDialog open={dlg === "rem"} onClose={() => setDlg("")} lead={s && { id: s.leadId, name: s.lead }} />
    </div>
  );
}
