/**
 * Page `/app`. Permission checked on the server: `business.settings` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import { partOn } from "@/platform/identity/parts";
import type { Metadata } from "next";
import { PartLink as Link } from "@/components/parts/PartLink";
import { dashboard } from "@/platform/business/overview";
import { pipelineSummary, type PipelineSummary, type Stage } from "@/products/launch/sales";
import { dayLong, dayMonth, money, num, when } from "@/shared/format";
import { asOwner, ownerPage } from "./owner";
import { redirect } from "next/navigation";
import { isOnly, ownerHome } from "@/platform/identity/entitlements";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { OwnerLearningCard } from "@/components/learning/OwnerLearningCard";
import { ownerCard } from "@/products/prove/learning/view";
import { notEntitled, roleLabel } from "@/platform/identity/permissions";

export const metadata: Metadata = { title: "Dashboard" };
/** The stages as drawn, which are shorter than the sales app's own labels. Lost deals aren't in the design. */
const STAGES: [Stage, string][] = [["new", "New"], ["contacted", "Contacted"], ["meeting", "Meeting"], ["proposal", "Proposal"], ["won", "Won"]];
const dollars = (cents: number) => money(cents / 100);
const deals = (n: number) => `${num(n)} ${n === 1 ? "deal" : "deals"}`;

/**
 * Design: flow-biz-04-home. Deals, calls and the pipeline come from the sales module. While setup steps are left the
 * checklist sits on top, and the figures show under it as soon as there is a deal.
 */
export default async function Dashboard() {
  const actor = await ownerPage("business.settings");
  if (!actor) return <OwnerOnly />;
  // A Run-only business has no dashboard: its home is Today.
  if (actor.products && isOnly(actor.products, "run") && partOn(actor.partsOff, "run")) redirect(ownerHome(actor.products));
  const d = await asOwner(actor, (q, t) => dashboard(q, t, actor.userId));
  const first = d.me.split(" ")[0] || "there";
  const chk: [string, string, boolean, string, string][] = [
    ["Create your business", "Done", true, "", ""],
    ["Invite a salesperson", d.invitedCount ? `${d.invitedCount} invited` : "They find buyers and make the calls", d.invitedCount > 0, "/app/team?invite=1", "Send an invite"],
    ["Add your logo and colour", "Emails and proposals look like you", d.hasLogo, "/app/settings?tab=branding", "Open branding"],
    ["Choose a plan", d.trialEndsAt && d.trialEndsAt > new Date() ? `You’re on a 14-day trial of ${d.planName}` : `You’re on ${d.planName}`, d.planChosen, "/app/billing/plan", "Compare plans"],
  ];
  const fresh = chk.some((c) => !c[2]);
  const todo: { k: string; t: string; s: string; h: string; l: string; c: string }[] = [
    ...d.invites.map((i) => ({ k: "Team", t: `${i.name} hasn’t joined yet`, s: `Invited as ${roleLabel(i.role)}`, h: "/app/team", l: "Open team", c: "st warn" })),
    ...(d.credits < 3000 ? [{ k: "Credits", t: `${num(d.credits)} credits left`, s: `About ${Math.max(1, Math.round(d.credits / Math.max(1, d.used / 30)))} days`, h: "/app/billing/credits", l: "Buy credits", c: "st bad" }] : []),
    ...d.noMfa.map((u) => ({ k: "Security", t: `${u.name} hasn’t turned on two-step sign-in`, s: d.requireMfa ? "Your policy asks for it" : "It keeps their account safe", h: `/app/team/${u.id}`, l: "Open person", c: "st warn" })),
  ].slice(0, 5);
  // Sales figures only for a business that has sales; zeros would read as "you sold nothing".
  const sells = !notEntitled(actor, "sales.workspace") && partOn(actor.partsOff, "launch.sales");
  // Like the learning card, figures that can't load don't take the page down; they say so instead of showing zeros.
  const sales: PipelineSummary | "failed" | null = !sells ? null
    : await pipelineSummary(actor).then((r) => (r.ok ? r.data : "failed" as const)).catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "owner pipeline summary failed", error: e.message.slice(0, 200) })); return "failed" as const; });
  const hasDeals = sales === "failed" || !!sales?.total;
  const left = chk.filter((c) => !c[2]).length;
  const lede = fresh && !hasDeals ? "Four things and you’re selling." : fresh ? `${left} setup ${left === 1 ? "step" : "steps"} left.` : todo.length ? `${todo.length} ${todo.length === 1 ? "thing needs" : "things need"} you.` : "Everything is on track.";
  const graceEnds = d.standing.state === "grace" ? d.standing.graceEndsAt : null;
  // The learning card is a summary; if it can't load, the rest of the dashboard still shows.
  const learning = await ownerCard(actor).catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "owner learning card failed", error: e.message.slice(0, 200) })); return null; });

  return (
    <>
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">{dayLong(new Date())}</span><h1 className="display d-m">{fresh && !hasDeals ? `Welcome, ${first}.` : `Good ${greeting()}, ${first}.`}</h1><p className="lede">{lede}</p></div>
        <div className="ph-r"><Link className="btn lime" href="/app/team?invite=1">Invite a salesperson</Link></div>
      </div>
      {d.standing.state === "read_only" && (
        <div className="notice alert" role="status"><span className="grow"><b>Your account is read-only.</b> A payment is overdue, so selling is paused. Everything is still here. Update the card to start again.</span><Link className="btn sm" href="/app/billing">Update payment</Link></div>
      )}
      {graceEnds && (
        <div className="notice alert" role="status"><span className="grow"><b>Your last payment didn’t go through.</b> Selling continues until {dayMonth(graceEnds)}. Update the card to keep it going.</span><Link className="btn sm" href="/app/billing">Update payment</Link></div>
      )}
      {fresh && (
        <section className="panel">
          <div className="panel-h"><h2 className="h2">Get your first sale moving</h2><span className="tag">{chk.filter((c) => c[2]).length} of 4 done</span></div>
          {chk.map(([t, s, done, h, l]) => (
            <div key={t} className={"chk" + (done ? " dn" : "")}><i aria-hidden="true">{done ? "✓" : ""}</i><span className="grow"><b>{t}</b>{done && <span className="sr-only"> (done)</span>}<br /><span className="small muted">{s}</span></span>{!done && <Link className="btn ghost sm" href={h}>{l}</Link>}</div>
          ))}
        </section>
      )}
      {fresh && !hasDeals ? (
        <>
          {sells && <NoDeals />}
          {learning?.ok && <OwnerLearningCard c={learning.data} />}
        </>
      ) : (
        <>
          <div className="kpis k4">
            {[...(sales === "failed" ? [["Open pipeline", "—", "couldn’t load just now"], ["Won this month", "—", "couldn’t load just now"], ["Calls logged", "—", "couldn’t load just now"]]
              : sales ? [["Open pipeline", dollars(sales.open.valueCents), deals(sales.open.count)], ["Won this month", dollars(sales.wonThisMonth.valueCents), deals(sales.wonThisMonth.count)],
                ["Calls logged", num(sales.callsThisMonth), "by your team this month"]] : []), ["Credits used", num(d.used), `${num(d.credits)} left`]].map(([l, v, s]) => (
              <div key={l} className="kpi"><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{s}</span></div>
            ))}
          </div>
          <div className={sales ? "split" : "stack"}>
            <section className="panel">
              <div className="panel-h"><h2 className="h2">What to do next</h2></div>
              <div className="list">
                {todo.map((t) => (
                  <div key={t.k + t.t} className="li"><span className={t.c} style={{ width: 96 }}>{t.k}</span><span className="grow"><b>{t.t}</b><small>{t.s}</small></span><Link className="btn ghost sm" href={t.h} aria-label={`${t.l}: ${t.t}`}>{t.l}</Link></div>
                ))}
                {!todo.length && <div className="empty"><h3 className="h2">You’re all set</h3><span className="small">New invites, low credits and stuck deals appear here.</span><Link className="btn ghost sm" href="/app/sales">View sales</Link></div>}
              </div>
            </section>
            {sales && <section className="panel">
              <div className="panel-h"><h2 className="h2">Pipeline by stage</h2><Link className="btn ghost sm" href="/app/sales">View sales</Link></div>
              {sales === "failed" ? <div className="empty"><h3 className="h2">Your pipeline didn’t load</h3><span className="small">Your deals are safe. Reload the page to try again.</span></div>
                : <div className="pad stack">{STAGES.map(([key, label]) => { const st = sales.stages.find((x) => x.key === key)!; return (
                  <div key={key} className="hbar"><span>{label}</span><div className="bar"><span style={{ width: `${share(st.valueCents, sales)}%` }} /></div><span className="num" title={deals(st.count)}>{dollars(st.valueCents)}</span></div>); })}</div>}
            </section>}
          </div>
          {learning?.ok && <OwnerLearningCard c={learning.data} />}
          <section className="panel">
            <div className="panel-h"><h2 className="h2">Team activity</h2><Link className="btn ghost sm" href="/app/activity">View activity</Link></div>
            <div className="list">
              {d.activity.map((a) => <div key={a.id} className="li"><span className="grow"><b>{a.action}</b><small>{a.who}{a.detail ? ` · ${a.detail}` : ""}</small></span><span className="tiny muted">{when(a.at)}</span></div>)}
              {!d.activity.length && <div className="empty"><h3 className="h2">Nothing yet</h3><span className="small">Invites, sign-ins and changes your team makes appear here.</span><Link className="btn ghost sm" href="/app/team">Open team</Link></div>}
            </div>
          </section>
        </>
      )}
    </>
  );
}

/** A stage's bar, against the biggest stage shown, so the fullest one fills the track. */
const share = (cents: number, s: PipelineSummary) => Math.round((cents / Math.max(1, ...s.stages.filter((x) => x.key !== "lost").map((x) => x.valueCents))) * 100);

function NoDeals() {
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Pipeline</h2></div>
      <div className="empty"><h3 className="h2">No deals yet</h3><span className="small" style={{ maxWidth: 420 }}>When your team finds a buyer, deals and their value appear here.</span><Link className="btn ghost sm" href="/app/team?invite=1">Invite a salesperson</Link></div>
    </section>
  );
}
const greeting = () => { const h = new Date().getHours(); return h < 12 ? "morning" : h < 18 ? "afternoon" : "evening"; };
