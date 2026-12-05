/**
 * Page `/app/sales/setup/[section]`. Permission checked on the server: `business.settings` (`team.manage` for the continuity section), via ownerPage.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import * as S from "@/modules/sales";
import * as P from "@/modules/privacy";
import { fullDate, shortDate, when } from "@/shared/format";
import { ownerPage } from "../../../owner";
import { Continuity, DealsCsv, DeletionRequests, Suppressions } from "../Panels";
import { SETUP, sectionOf, withDefaults } from "../sections";
import { SetupForm } from "../SetupForm";
import { ActiveTab } from "../ActiveTab";
import { MailboxCard, MAILBOX_CONNECT_ERRORS } from "@/components/sales/MailboxCard";

type P = { params: Promise<{ section: string }>; searchParams?: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params }: P): Promise<Metadata> {
  return { title: sectionOf((await params).section)?.nav ?? "Sales setup" };
}

const must = <T,>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const money = (c: number) => "$" + Math.round(c / 100).toLocaleString("en-US");

/** Design: flows business steps 13–22. The owner's sales setup, one screen per section. */
export default async function SetupSection({ params, searchParams }: P) {
  const def = sectionOf((await params).section);
  if (!def) notFound();
  const actor = await ownerPage(def.key === "continuity" ? "team.manage" : "business.settings");
  if (!actor) return <OwnerOnly />;
  const setup = must(await S.getSetup(actor));
  const saved = setup[def.key as S.Section];
  const sp = (await searchParams) ?? {};

  return (
    <>
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">{def.eyebrow}</span><h1 className="display d-m">{def.title}</h1><p className="lede">{def.lede}</p></div>
        <div className="ph-r"><Link className="btn ghost" href="/app/sales">Back to Sales</Link></div>
      </div>
      <nav className="tabs" aria-label="Sales setup">
        {SETUP.map((s) => <Link key={s.key} href={`/app/sales/setup/${s.key}`} className={"tab" + (s.key === def.key ? " on" : "")} aria-current={s.key === def.key ? "page" : undefined} style={{ textDecoration: "none", whiteSpace: "nowrap" }}>{s.nav}</Link>)}
      </nav>
      <ActiveTab />
      {def.note && <p className="small" role="note" style={{ margin: 0, padding: "12px 16px", background: "#F7F6F1", border: "1px solid #E4E2DC", borderRadius: 4 }}>{def.note}</p>}
      {await body(def.key)}
      {def.fields.length > 0 && <SetupForm key={JSON.stringify(saved ?? {})} section={def.key} initial={withDefaults(def, saved)} savedAt={!!saved} />}
    </>
  );

  async function body(section: string) {
    if (section === "outcomes") {
      const o = withDefaults(def!, saved);
      const d = must(await S.dashboard(actor!));
      const done = o.metric === "won" ? d.won.count : o.metric === "interested" ? d.outcomes.interested : d.meetings;
      const goal = Number(o.goal) || 1;
      const pct = Math.min(100, Math.round((done / goal) * 100));
      const label = o.metric === "won" ? "Deals won" : o.metric === "interested" ? "Interested buyers" : "Meetings held";
      return (
        <>
          <div className="kpis">
            <div className="kpi"><span className="eyebrow">{label} this month</span><b className="num">{done}</b><span className="delta">{o.period === "quarter" ? `Target: ${goal} per quarter` : `${pct}% of ${goal} this month`}</span></div>
            <div className="kpi"><span className="eyebrow">Open leads</span><b className="num">{d.open}</b></div>
            <div className="kpi"><span className="eyebrow">Won this month</span><b className="num">{money(d.won.valueCents)}</b><span className="delta">{d.won.count} {d.won.count === 1 ? "deal" : "deals"}</span></div>
          </div>
          <section className="panel"><div className="panel-h"><h2 className="h2">What buyers say this month</h2></div>
            <div className="pad stack">{S.OUTCOMES.map((k) => { const n = d.outcomes[k]; const max = Math.max(1, ...Object.values(d.outcomes)); return <div className="hbar" key={k}><span>{S.OUTCOME_LABEL[k]}</span><div className="bar"><span style={{ width: `${Math.round((n / max) * 100)}%` }} /></div><span className="num">{n}</span></div>; })}</div></section>
        </>
      );
    }
    if (section === "signal") {
      const { signals } = must(await S.setupInsights(actor!));
      return (
        <section className="panel"><div className="panel-h"><h2 className="h2">Signals found in your prospects</h2><span className="small muted">From companies your team has searched</span></div>
          {signals.length ? <div className="list">{signals.map((c) => <Link key={c.id} className="li btnli" href={`/sales/prospects/${c.id}`} style={{ textDecoration: "none", color: "#111" }}>
            <span className="grow"><b>{c.name}</b><small>{c.signals.map((s) => s.text).join(" · ")}</small></span><span className="tiny muted">{c.city}</span></Link>)}</div>
            : <div className="panel empty" style={{ border: 0 }}><b>No signals yet</b><span className="small">When your team searches for prospects, companies that are hiring or expanding show up here.</span><Link className="btn ghost sm" href="/sales/prospects">Find prospects</Link></div>}
        </section>
      );
    }
    if (section === "enrichment") {
      const { verification: v } = must(await S.setupInsights(actor!));
      return (
        <>
          <div className="kpis">
            <div className="kpi"><span className="eyebrow">Verified</span><b className="num">{v.verified}</b><span className="delta">Can be emailed</span></div>
            <div className="kpi"><span className="eyebrow">Not verified</span><b className="num">{v.unverified}</b><span className="delta">Never emailed</span></div>
            <div className="kpi"><span className="eyebrow">Not revealed yet</span><b className="num">{v.hidden}</b><span className="delta">No credits spent</span></div>
          </div>
          <section className="panel pad stack"><h2 className="h2">Rules</h2>
            <ul className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6 }}>
              <li>Every email is verified before it can be used. This is always on.</li>
              <li>Catch-all or unknown results are never treated as verified. This is always on.</li>
              <li>Records are matched by email first, then name and company. Calls, notes and stage changes are always kept when records merge.</li>
              <li>We never generate a photograph of a prospect or scrape profiles; only fields our sources are permitted to supply are stored.</li>
            </ul></section>
        </>
      );
    }
    if (section === "email") {
      // The owner connects their own mailbox here (owners sell too) and sees who on the team has one. Reps connect theirs
      // in Your settings. Each mailbox belongs to one person; nobody can send from someone else's.
      const mb = must(await S.myMailboxStatus(actor!));
      const team = must(await S.teamMailboxes(actor!)).filter((t) => t.userId !== actor!.userId);
      const code = typeof sp.connect_error === "string" ? sp.connect_error : null;
      return (
        <>
          {mb.needsFooter && <div className="notice alert" role="alert">Add your compliance footer below before anyone emails a lead. Sending is refused until it has your postal address and an opt-out line.</div>}
          <MailboxCard frame="panel" mailbox={mb.mailbox} dailyLimit={mb.dailyLimit} returnTo="/app/sales/setup/email" error={code ? MAILBOX_CONNECT_ERRORS[code] ?? MAILBOX_CONNECT_ERRORS.failed : null}
            justConnected={typeof sp.connected === "string" && ["Gmail", "Outlook", "ImapSmtp"].includes(sp.connected)} />
          <section className="panel" aria-labelledby="team-mb"><div className="panel-h"><h2 className="h2" id="team-mb">Team mailboxes</h2><span className="small muted">Each salesperson connects their own in Your settings</span></div>
            {team.length ? <div className="list">{team.map((t) => <div className="li" key={t.userId}>
              <span className="grow"><b>{t.name}</b><small style={{ overflowWrap: "anywhere" }}>{t.label} · {t.address}</small></span>
              <span className="tiny muted num">{t.sentToday} sent today</span>
              <span className={t.status === "active" ? "tag lime" : "tag alert"}>{t.status === "active" ? "Connected" : "Sign in again"}</span></div>)}</div>
              : <div className="panel empty" style={{ border: 0 }}><b>No one on your team has connected a mailbox yet</b><span className="small" style={{ maxWidth: 460 }}>Salespeople connect Gmail, Outlook or another provider in Your settings. Emails then go out from their own address.</span></div>}
          </section>
        </>
      );
    }
    if (section === "compliance") {
      const rows = must(await S.suppressions(actor!));
      const asked = await P.myDeletionRequests(actor!);
      if (!asked.ok) throw new Error(asked.error);
      const STATUS = { open: "Waiting", done: "Deleted", cancelled: "Closed" } as const;
      return (
        <>
          <Suppressions rows={rows.map((r) => ({ id: r.id, value: r.value, reason: r.reason || "Opted out", when: shortDate(r.createdAt) }))} />
          <DeletionRequests rows={asked.data.map((r) => ({ id: r.id, masked: r.masked, status: STATUS[r.status],
            line: r.status === "open" ? `Sent ${shortDate(r.receivedAt)} · done by ${fullDate(r.dueAt)}` : `Sent ${shortDate(r.receivedAt)} · closed ${fullDate(r.closedAt ?? r.receivedAt)}` }))} />
          <section className="panel"><div className="panel-h"><h2 className="h2">Unclear opt-outs</h2></div>
            <div className="panel empty" style={{ border: 0 }}><span className="eyebrow">Queue empty</span><b>No unclear opt-outs to review.</b><span className="small">Replies that might mean “stop” will wait here once email replies are read in.</span></div></section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Rules by region</h2></div>
            <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Rules by region" tabIndex={0}><table className="tbl"><thead><tr><th>Region</th><th>Law</th><th>Email rule</th><th>Calling rule</th></tr></thead><tbody>
              <tr><td>United States</td><td>CAN-SPAM, TCPA</td><td className="small">Postal address and a working opt-out in every email</td><td className="small">Respect the do-not-call list</td></tr>
              <tr><td>Canada</td><td>CASL</td><td className="small">Consent or an existing business relationship</td><td className="small">National do-not-call list</td></tr>
              <tr><td>UK and EU</td><td>GDPR, PECR</td><td className="small">Legitimate interest for business contacts, easy opt-out</td><td className="small">Check the national opt-out registers</td></tr>
            </tbody></table></div></section>
        </>
      );
    }
    if (section === "review") {
      const { review } = must(await S.setupInsights(actor!));
      return (
        <>
          <section className="panel"><div className="panel-h"><h2 className="h2">Waiting for a person · {review.length}</h2><span className="small muted">Contacts where no verified email came back</span></div>
            {review.length ? <div className="list">{review.map((x) => <Link key={x.id} className="li btnli" href={`/sales/prospects/${x.companyId}`} style={{ textDecoration: "none", color: "#111" }}>
              <span className="tag alert">Check email</span><span className="grow"><b>{x.name}, {x.company}</b><small>{x.title}{x.at ? ` · checked ${when(x.at)}` : ""}</small></span><span className="btn ghost sm">Open</span></Link>)}</div>
              : <div className="panel empty" style={{ border: 0 }}><b>Nothing waiting here</b><span className="small">Every revealed contact came back verified.</span></div>}
          </section>
          <p className="small" style={{ margin: 0 }}>Always human: sending outreach, marking a deal won and changing a deal’s value are done by a person. Every action is labelled with who did it in <Link href="/app/activity">Activity</Link>.</p>
        </>
      );
    }
    if (section === "reports") {
      const t = must(await S.teamSales(actor!));
      const { activity } = must(await S.setupInsights(actor!));
      const by = new Map(activity.map((a) => [a.userId, a]));
      const csv = [["Deal", "Account", "Owner", "Stage", "Next follow-up", "Value"], ...t.deals.map((d) => [d.name, d.company, d.owner, d.stageLabel, d.next ? shortDate(d.next) : "", d.valueCents ? money(d.valueCents) : ""])];
      return (
        <>
          <section className="panel"><div className="panel-h"><h2 className="h2">Representatives · last 30 days</h2></div>
            {t.team.length ? <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Team report" tabIndex={0}><table className="tbl"><thead><tr><th>Representative</th><th className="r">Accounts</th><th className="r">Calls</th><th className="r">Meetings</th><th className="r">Interested</th><th className="r">Open deals</th><th className="r">Won</th></tr></thead>
              <tbody>{t.team.map((r) => { const a = by.get(r.id); return <tr key={r.id}><td className="nm">{r.name}</td><td className="r num">{r.accounts}</td><td className="r num">{a?.calls ?? 0}</td><td className="r num">{a?.meetings ?? 0}</td><td className="r num">{a?.interested ?? 0}</td><td className="r num">{r.open}</td><td className="r num">{r.won}</td></tr>; })}</tbody></table></div>
              : <div className="panel empty" style={{ border: 0 }}><b>No one on the sales team yet</b><Link className="btn ghost sm" href="/app/team?invite=1">Invite a salesperson</Link></div>}
          </section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Call outcomes · team</h2></div>
            <div className="pad stack">{t.tags.map((o) => { const max = Math.max(1, ...t.tags.map((x) => x.count)); return <div className="hbar" key={o.key}><span>{o.label}</span><div className="bar"><span style={{ width: `${Math.round((o.count / max) * 100)}%` }} /></div><span className="num">{o.count}</span></div>; })}</div></section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Downloads</h2></div>
            <div className="list"><div className="li"><span className="grow"><b>All deals</b><small>{t.deals.length} {t.deals.length === 1 ? "deal" : "deals"} · owner, stage, next follow-up and value. No contact details.</small></span><DealsCsv rows={csv} /></div></div></section>
        </>
      );
    }
    if (section === "continuity") {
      const c = must(await S.continuity(actor!));
      return <Continuity
        people={c.people.map((p) => ({ id: p.id, name: p.name, active: p.active, open: p.open, accounts: p.accounts, value: money(p.valueCents) }))}
        history={c.history.map((h) => ({ id: h.id, from: h.from, to: h.to, reason: S.REASON_LABEL[h.reason as keyof typeof S.REASON_LABEL] ?? h.reason, lastDay: h.lastDay ? shortDate(h.lastDay) : "",
          count: h.count, when: shortDate(h.createdAt), undone: !!h.undoneAt, canUndo: h.canUndo }))}
        reasons={S.TRANSFER_REASONS.map((r) => [r, S.REASON_LABEL[r]])} />;
    }
    return null;
  }
}
