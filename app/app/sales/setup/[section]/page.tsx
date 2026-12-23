/**
 * Page `/app/sales/setup/[section]`. Permission checked on the server: `business.settings` (`team.manage` for the continuity section), via ownerPage.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import * as S from "@/products/launch/sales";
import { ownerPage } from "../../../owner";
import { SETUP, sectionOf, withDefaults } from "../sections";
import * as T from "../Tabs";
import { SetupForm } from "../SetupForm";
import { ActiveTab } from "../ActiveTab";
import { MailboxCard, MAILBOX_CONNECT_ERRORS } from "@/components/sales/MailboxCard";
import { CompanyMailCard, COMPANY_CONNECT_ERRORS } from "@/components/sales/CompanyMailCard";

type P = { params: Promise<{ section: string }>; searchParams?: Promise<Record<string, string | string[] | undefined>> };

/** The browser tab title for each sales setup section. */
export async function generateMetadata({ params }: P): Promise<Metadata> {
  return { title: sectionOf((await params).section)?.nav ?? "Sales setup" };
}

const must = <T,>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const money = (c: number) => "$" + Math.round(c / 100).toLocaleString("en-US");

/** Design: flows business steps 13–22. The owner's sales setup, one screen per section. */
export default async function SetupSection({ params, searchParams }: P) {
  const def = sectionOf((await params).section);
  if (!def) notFound();
  const actor = await ownerPage(def.key === "continuity" ? "team.manage" : "business.settings", "launch");
  if (!actor) return <OwnerOnly />;
  const setup = must(await S.getSetup(actor));
  const saved = setup[def.key as S.Section];
  const sp = (await searchParams) ?? {};
  const tab = T.tabOf(def.key, sp.t);
  const company = def.key === "signal" && typeof sp.company === "string" ? sp.company : null;
  const wizard = def.key === "listening";
  const showForm = def.fields.length > 0 && !wizard && !company && T.formOn(def.key, tab);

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
      <T.SectionTabs section={def.key} tab={tab} />
      {await body(def.key)}
      {showForm && <SetupForm key={JSON.stringify(saved ?? {})} section={def.key} initial={withDefaults(def, saved)} savedAt={!!saved} />}
    </>
  );

  async function body(section: string) {
    if (section === "outcomes") {
      if (tab === "ledger") return <T.Ledger actor={actor!} />;
      if (tab === "contract") return <T.Contract actor={actor!} />;
      if (tab === "roi") return <T.Roi actor={actor!} />;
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
          <T.Levers />
        </>
      );
    }
    if (section === "campaigns") return tab === "knowledge" ? <T.Knowledge saved={saved ?? {}} /> : <T.Sources saved={saved ?? {}} />;
    if (section === "listening") {
      const step = Number(typeof sp.step === "string" ? sp.step : 1) || 1;
      return <T.ListeningWizard saved={saved} step={step} campaign={setup.campaigns as Record<string, unknown> | undefined} />;
    }
    if (section === "signal") {
      if (company) return <T.SignalDetail actor={actor!} companyId={company} />;
      return <T.SignalList actor={actor!} dismissed={(saved?.dismissed as string[] | undefined) ?? []} />;
    }
    if (section === "enrichment") {
      if (tab !== "verification") return <T.EnrichmentTab actor={actor!} tab={tab} />;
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
      if (tab === "domain") return <T.DomainTab saved={saved} check={sp.check === "1"} />;
      if (tab === "health") return <T.HealthTab actor={actor!} />;
      if (tab === "policy") {
        const mb = must(await S.myMailboxStatus(actor!));
        return mb.needsFooter ? <div className="notice alert" role="alert">Add your compliance footer below before anyone emails a lead. Sending is refused until it has your postal address and an opt-out line.</div> : null;
      }
      // The owner connects their own mailbox here (owners sell too) and sees who on the team has one. Reps connect theirs
      // in Your settings. Each mailbox belongs to one person; nobody can send from someone else's.
      const mb = must(await S.myMailboxStatus(actor!));
      const team = must(await S.teamMailboxes(actor!)).filter((t) => t.userId !== actor!.userId);
      const code = typeof sp.connect_error === "string" ? sp.connect_error : null;
      // The company's own Google Workspace or Microsoft 365, connected once here, sends for everyone without a mailbox of their own.
      const company = must(await S.companyMailStatus(actor!));
      const companyCode = typeof sp.company_error === "string" ? sp.company_error : null;
      return (
        <>
          {mb.needsFooter && <div className="notice alert" role="alert">Add your compliance footer in <Link href="/app/sales/setup/email?t=policy">Sending policy</Link> before anyone emails a lead. Sending is refused until it has your postal address and an opt-out line.</div>}
          <CompanyMailCard company={company} error={companyCode ? COMPANY_CONNECT_ERRORS[companyCode] ?? COMPANY_CONNECT_ERRORS.failed : null}
            justConnected={sp.company === "active" || sp.company === "pending" ? sp.company : null} />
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
    if (section === "compliance") return <T.ComplianceTab actor={actor!} tab={tab} />;
    if (section === "review") return <T.ReviewTab actor={actor!} tab={tab} />;
    if (section === "reports") {
      if (tab !== "sellers") return <T.ReportsTab actor={actor!} tab={tab} />;
      const t = must(await S.teamSales(actor!));
      const { activity } = must(await S.setupInsights(actor!));
      const by = new Map(activity.map((a) => [a.userId, a]));
      return (
        <>
          <section className="panel"><div className="panel-h"><h2 className="h2">Representatives · last 30 days</h2></div>
            {t.team.length ? <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Team report" tabIndex={0}><table className="tbl"><thead><tr><th>Representative</th><th className="r">Accounts</th><th className="r">Calls</th><th className="r">Meetings</th><th className="r">Interested</th><th className="r">Open deals</th><th className="r">Won</th></tr></thead>
              <tbody>{t.team.map((r) => { const a = by.get(r.id); return <tr key={r.id}><td className="nm" style={{ whiteSpace: "nowrap" }}>{r.name}</td><td className="r num">{r.accounts}</td><td className="r num">{a?.calls ?? 0}</td><td className="r num">{a?.meetings ?? 0}</td><td className="r num">{a?.interested ?? 0}</td><td className="r num">{r.open}</td><td className="r num">{r.won}</td></tr>; })}</tbody></table></div>
              : <div className="panel empty" style={{ border: 0 }}><b>No one on the sales team yet</b><Link className="btn ghost sm" href="/app/team?invite=1">Invite a salesperson</Link></div>}
          </section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Call outcomes · team</h2></div>
            <div className="pad stack">{t.tags.map((o) => { const max = Math.max(1, ...t.tags.map((x) => x.count)); return <div className="hbar" key={o.key}><span>{o.label}</span><div className="bar"><span style={{ width: `${Math.round((o.count / max) * 100)}%` }} /></div><span className="num">{o.count}</span></div>; })}</div></section>
        </>
      );
    }
    if (section === "continuity") return <T.ContinuityTab actor={actor!} tab={tab} />;
    return null;
  }
}
