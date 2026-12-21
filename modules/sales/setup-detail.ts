/**
 * The owner's sales setup tabs from the 62-screen handoff (2.13 to 2.22) that go beyond the settings forms: the outcome
 * ledger and return on spend, the signal detail, data quality (fields, phones, duplicates), mailbox health and domain
 * checks, review queues, the executive funnel, speed to lead, results by industry, usage by kind of work, and rep
 * coverage. Everything is counted from the business's own records. Owner only ("business.settings"), checked here.
 *
 * Provider names never appear: usage is labelled by the kind of work ("Contact lookups"), never by who served it.
 */

import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { getAccount } from "@/modules/billing/accounts";
import { getTenant } from "@/modules/identity/directory";
import { usageByOp } from "@/modules/billing/ledger";
import { outreach } from "@/modules/integrations";
import { log, ok, refuse, run, writable, type Ctx, type Meta, type Result } from "./common";
import * as R from "./repo";
import { teamSellers } from "./workspace";

const DAY = 86_400_000;
const owner = <T>(actor: Actor, fn: (c: Ctx) => Promise<T>): Promise<Result<T>> => run(actor, "business.settings", async (c) => ok(await fn(c)));

// ---------- 2.13 Outcomes: the ledger and return on spend ----------

/** One counted result. */
export type LedgerRow = { at: Date; kind: "Meeting held" | "Deal won" | "Interested buyer"; lead: string; company: string; owner: string; valueCents: number; leadId: string };

/** Every result counted in the last 90 days, newest first: meetings with an outcome, deals won and buyers tagged Interested. */
export function outcomeLedger(actor: Actor): Promise<Result<LedgerRow[]>> {
  return owner(actor, async (c) => {
    const names = new Map((await teamSellers(c)).map((s) => [s.id, s.name]));
    const rows = (await c.q.query<{ at: Date; kind: LedgerRow["kind"]; lead: string; company: string; owner_id: string; value_cents: number; lead_id: string }>(`
      select m.outcome_at at, 'Meeting held' kind, ct.name lead, co.name company, m.owner_id, 0 value_cents, l.id lead_id
        from sales.meetings m join sales.leads l on l.id = m.lead_id join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id
        where m.tenant_id = $1 and m.outcome is not null and m.outcome <> 'no_show' and m.outcome_at > now() - interval '90 days'
      union all
      select l.updated_at, 'Deal won', ct.name, co.name, l.owner_id, l.value_cents, l.id
        from sales.leads l join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id
        where l.tenant_id = $1 and l.stage = 'won' and l.updated_at > now() - interval '90 days'
      union all
      select a.at, 'Interested buyer', ct.name, co.name, l.owner_id, 0, l.id
        from sales.activities a join sales.leads l on l.id = a.lead_id join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id
        where a.tenant_id = $1 and a.outcome = 'interested' and a.at > now() - interval '90 days'
      order by 1 desc limit 300`, [c.tenantId])).rows;
    return rows.map((r) => ({ at: r.at, kind: r.kind, lead: r.lead, company: r.company, owner: names.get(r.owner_id) ?? "Someone who left", valueCents: Number(r.value_cents), leadId: r.lead_id }));
  });
}

/** Won value against units spent, for 30 and 90 days, plus the plan. Units are the platform's own billing units. */
export type Roi = { won30: number; won90: number; units30: number; units90: number; plan: string; status: string; trialEndsAt: Date | null };
/**
 * Return on spend for the owner (2.13): won value against platform units spent over 30 and 90 days, from the
 * business's own records.
 */
export function roi(actor: Actor): Promise<Result<Roi>> {
  return owner(actor, async (c) => {
    const won = async (days: number) => Number((await c.q.query<{ v: string }>("select coalesce(sum(value_cents),0) v from sales.leads where tenant_id = $1 and stage = 'won' and updated_at > now() - make_interval(days => $2)", [c.tenantId, days])).rows[0].v);
    const units = async (days: number) => (await usageByOp(c.q, c.tenantId, new Date(Date.now() - days * DAY), new Date())).reduce((a, u) => a + u.credits, 0);
    const acct = await getAccount(c.q, c.tenantId).catch(() => null);
    const t = await getTenant(c.q, c.tenantId);
    return { won30: await won(30), won90: await won(90), units30: await units(30), units90: await units(90), plan: t?.planKey ?? "—", status: acct?.subscriptionStatus ?? "trial", trialEndsAt: acct?.trialEndsAt ?? null };
  });
}

// ---------- 2.15/2.16 Listening and the signal detail ----------

/** One company's signal, with who was found there and whether the owner set it aside. */
export type SignalDetail = { id: string; name: string; industry: string; city: string; staff: number; website: string | null; signals: R.Signal[];
  people: { id: string; name: string; title: string; revealed: boolean; verified: boolean | null; leadId: string | null }[]; dismissed: boolean };

/**
 * One company's signals in full (2.16), for the owner to send to the Sales Floor or mark not relevant. Returns null
 * for an unknown or malformed id rather than an error, so a stale link shows the empty state.
 */
export function signalDetail(actor: Actor, companyId: string): Promise<Result<SignalDetail | null>> {
  return owner(actor, async (c) => {
    if (!z.string().uuid().safeParse(companyId).success) return null;
    const co = (await c.q.query<{ id: string; name: string; industry: string; city: string; staff: number; website: string | null; signals: R.Signal[] }>(
      "select id, name, industry, city, staff, website, signals from sales.companies where tenant_id = $1 and id = $2", [c.tenantId, companyId])).rows[0];
    if (!co) return null;
    const people = (await c.q.query<{ id: string; name: string; title: string; revealed_at: Date | null; verified: boolean | null; lead_id: string | null }>(
      `select ct.id, ct.name, ct.title, ct.revealed_at, ct.verified, (select l.id from sales.leads l where l.contact_id = ct.id limit 1) lead_id
       from sales.contacts ct where ct.tenant_id = $1 and ct.company_id = $2 order by ct.revealed_at desc nulls last, ct.name limit 25`, [c.tenantId, companyId])).rows;
    const setup = (await R.getSetup(c.q, c.tenantId)) as Record<string, Record<string, unknown> | undefined>;
    const dismissed = ((setup.signal?.dismissed as string[] | undefined) ?? []).includes(companyId);
    return { ...co, signals: Array.isArray(co.signals) ? co.signals : [], dismissed,
      people: people.map((p) => ({ id: p.id, name: p.name, title: p.title, revealed: !!p.revealed_at, verified: p.verified, leadId: p.lead_id })) };
  });
}

/** "Not relevant": sets a company's signal aside (or brings it back). Audited. */
export function setSignalRelevant(actor: Actor, meta: Meta, input: { companyId: string; relevant: boolean }): Promise<Result<undefined>> {
  return run(actor, "business.settings", async (c) => {
    await writable(c);
    const id = z.string().uuid("That company no longer exists.").parse(input?.companyId);
    const co = (await c.q.query<{ name: string }>("select name from sales.companies where tenant_id = $1 and id = $2", [c.tenantId, id])).rows[0];
    if (!co) refuse("That company no longer exists.");
    const all = (await R.getSetup(c.q, c.tenantId)) as Record<string, Record<string, unknown> | undefined>;
    const cur = new Set((all.signal?.dismissed as string[] | undefined) ?? []);
    if (input.relevant) cur.delete(id); else cur.add(id);
    await R.saveSetupSection(c.q, c.tenantId, "signal", { ...(all.signal ?? {}), dismissed: [...cur].slice(-500) }, c.userId);
    await log(c, meta, { action: input.relevant ? "signal.restored" : "signal.dismissed", targetType: "company", targetId: id, label: `${input.relevant ? "Brought back" : "Set aside"} the signal at ${co.name}` });
    return ok(undefined, input.relevant ? "Signal brought back" : "Set aside as not relevant");
  });
}

// ---------- 2.17 Enrichment: fields, phones, duplicates, AI ----------

/** Data quality numbers for the owner's Enrichment setup screen (fields, phones, duplicates). */
export type DataQuality = {
  contacts: number; fields: { label: string; filled: number }[];
  phones: { found: number; none: number; pending: number; dnc: number };
  duplicates: { key: string; names: string[]; companies: string[]; count: number }[];
};
/**
 * Data quality (2.17): how complete contact fields are, phone states, and likely duplicates, so the owner knows what
 * to clean before spending on outreach.
 */
export function dataQuality(actor: Actor): Promise<Result<DataQuality>> {
  return owner(actor, async (c) => {
    const f = (await c.q.query<Record<string, number>>(`select count(*)::int total, count(*) filter (where title <> '')::int title, count(*) filter (where email is not null)::int email,
        count(*) filter (where verified)::int verified, count(*) filter (where phone is not null)::int phone, count(*) filter (where phone_state = 'ok')::int ph_ok,
        count(*) filter (where phone_state = 'none')::int ph_none, count(*) filter (where phone_state = 'pending')::int ph_pending, count(*) filter (where phone_dnc)::int dnc
      from sales.contacts where tenant_id = $1`, [c.tenantId])).rows[0];
    const dup = (await c.q.query<{ key: string; names: string[]; companies: string[]; n: number }>(`
      select k key, array_agg(distinct ct.name) names, array_agg(distinct co.name) companies, count(*)::int n from (
        select id, lower(email) k from sales.contacts where tenant_id = $1 and email is not null
        union all select id, lower(name) || ' @ ' || company_id::text from sales.contacts where tenant_id = $1) x
      join sales.contacts ct on ct.id = x.id join sales.companies co on co.id = ct.company_id
      group by k having count(*) > 1 order by count(*) desc limit 50`, [c.tenantId])).rows;
    return {
      contacts: f.total,
      fields: [["Name", f.total], ["Job title", f.title], ["Email (revealed)", f.email], ["Email verified", f.verified], ["Phone (revealed)", f.phone]].map(([label, filled]) => ({ label: String(label), filled: Number(filled) })),
      phones: { found: f.ph_ok, none: f.ph_none, pending: f.ph_pending, dnc: f.dnc },
      duplicates: dup.map((d) => ({ key: d.key.includes(" @ ") ? "Same name at the same company" : "Same email", names: d.names, companies: d.companies, count: d.n })),
    };
  });
}

// ---------- 2.18 Email: domain checks and mailbox health ----------

/** What a domain's DNS says about sending: SPF, DMARC and where its mail goes. DKIM depends on the provider's selector. */
export type DomainCheck = { domain: string; spf: string | null; dmarc: string | null; mx: string[]; error: string | null };
type Fetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
const DOMAIN = /^(?=.{3,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** Reads public DNS over HTTPS (no keys, nothing about the business is sent but the domain name). */
export async function checkDomain(domain: string, fetcher: Fetcher = fetch as unknown as Fetcher): Promise<DomainCheck> {
  const d = domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!DOMAIN.test(d)) return { domain: d, spf: null, dmarc: null, mx: [], error: "That doesn’t look like a domain, like yourbusiness.com." };
  const ask = async (name: string, type: "TXT" | "MX") => {
    const r = await fetcher(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error("dns");
    const j = (await r.json()) as { Answer?: { data: string }[] };
    return (j.Answer ?? []).map((a) => String(a.data).replace(/^"|"$/g, "").replace(/"\s*"/g, ""));
  };
  try {
    const [txt, dmarc, mx] = await Promise.all([ask(d, "TXT"), ask(`_dmarc.${d}`, "TXT"), ask(d, "MX")]);
    return { domain: d, spf: txt.find((t) => /^v=spf1/i.test(t)) ?? null, dmarc: dmarc.find((t) => /^v=DMARC1/i.test(t)) ?? null, mx: mx.map((m) => m.split(" ").pop()!.replace(/\.$/, "")).slice(0, 5), error: null };
  } catch {
    return { domain: d, spf: null, dmarc: null, mx: [], error: "We couldn’t read this domain’s DNS just now. Try again in a minute." };
  }
}

/** Sending health for 30 days: one-to-one emails, replies, and sequence bounces and unsubscribes. */
export type EmailHealth = { sent: number; replies: number; bounced: number; unsubscribed: number; enrolled: number };
/**
 * Mailbox health (2.18) over the last 30 days: emails sent, replies, sequence enrolments, bounces and unsubscribes.
 * High bounces hurt every rep's deliverability, so the owner sees them early.
 */
export function emailHealth(actor: Actor): Promise<Result<EmailHealth>> {
  return owner(actor, async (c) => {
    const a = (await c.q.query<{ sent: number; replies: number }>(`select count(*) filter (where kind = 'email' and user_id is not null)::int sent,
      count(*) filter (where user_id is null and notes like 'Replied%')::int replies from sales.activities where tenant_id = $1 and at > now() - interval '30 days'`, [c.tenantId])).rows[0];
    const e = (await outreach.allEnrolments(c.q, 2000)).filter((x) => +x.startedAt > Date.now() - 30 * DAY);
    return { sent: a.sent, replies: a.replies, enrolled: e.length, bounced: e.filter((x) => x.status === "bounced").length, unsubscribed: e.filter((x) => x.status === "unsubscribed").length };
  });
}

// ---------- 2.21 Reports ----------

/** The sales funnel counts for the owner's reports. */
export type Funnel = { signals: number; companies: number; revealed: number; leads: number; contacted: number; meetings: number; won: number; wonCents: number };
/** One rep's speed to lead: median hours to first touch and how many new leads are still waiting. */
export type SpeedRow = { name: string; leads: number; medianHours: number | null; waiting: number };
/** Results by industry: leads, interested buyers, meetings and deals won. */
export type IndustryRow = { industry: string; leads: number; interested: number; meetings: number; won: number };
/** Units used for one kind of work, labelled by the kind of work, never by the provider. */
export type UsageLine = { label: string; units: number; credits: number };
/** Everything the owner's reports tab (2.21) shows. */
export type Reports = { funnel: Funnel; speed: SpeedRow[]; industries: IndustryRow[]; usage: UsageLine[] };

/** Neutral names for each kind of billed work (never the provider). */
export const USAGE_LABEL: Record<string, string> = { lookup: "Contact lookups", phone_lookup: "Phone lookups", signals: "Company signals", sms: "Text messages", minute: "Call minutes",
  number: "Phone numbers", ai: "AI assistant", research: "Research", other: "Other" };

/**
 * The owner's reports (2.21): executive funnel, speed to lead per rep, results by industry and usage by kind of
 * work, over the last 30 days.
 */
export function salesReports(actor: Actor): Promise<Result<Reports>> {
  return owner(actor, async (c) => {
    const since = new Date(Date.now() - 30 * DAY);
    const f = (await c.q.query<Record<string, string>>(`select
        (select coalesce(sum(jsonb_array_length(signals)),0) from sales.companies where tenant_id = $1) signals,
        (select count(*) from sales.companies where tenant_id = $1) companies,
        (select count(*) from sales.contacts where tenant_id = $1 and revealed_at is not null) revealed,
        (select count(*) from sales.leads where tenant_id = $1) leads,
        (select count(*) from sales.leads where tenant_id = $1 and stage <> 'new') contacted,
        (select count(distinct lead_id) from sales.meetings where tenant_id = $1 and status = 'scheduled') meetings,
        (select count(*) from sales.leads where tenant_id = $1 and stage = 'won') won,
        (select coalesce(sum(value_cents),0) from sales.leads where tenant_id = $1 and stage = 'won') won_cents`, [c.tenantId])).rows[0];
    const sellers = await teamSellers(c);
    const sp = (await c.q.query<{ owner_id: string; leads: number; median_h: number | null; waiting: number }>(`
      select l.owner_id, count(*)::int leads,
        percentile_cont(0.5) within group (order by extract(epoch from (fa.first - l.created_at)) / 3600) filter (where fa.first is not null) median_h,
        count(*) filter (where fa.first is null and l.stage = 'new')::int waiting
      from sales.leads l left join lateral (select min(at) first from sales.activities a where a.lead_id = l.id and a.user_id is not null) fa on true
      where l.tenant_id = $1 and l.created_at > $2 group by l.owner_id`, [c.tenantId, since])).rows;
    const byOwner = new Map(sp.map((r) => [r.owner_id, r]));
    const ind = (await c.q.query<{ industry: string; leads: number; interested: number; meetings: number; won: number }>(`
      select co.industry, count(distinct l.id)::int leads, count(distinct l.id) filter (where l.last_outcome = 'interested')::int interested,
        count(distinct m.lead_id)::int meetings, count(distinct l.id) filter (where l.stage = 'won')::int won
      from sales.leads l join sales.companies co on co.id = l.company_id left join sales.meetings m on m.lead_id = l.id and m.status = 'scheduled'
      where l.tenant_id = $1 group by co.industry order by 2 desc limit 20`, [c.tenantId])).rows;
    const usage = (await usageByOp(c.q, c.tenantId, since, new Date())).map((u) => ({ label: USAGE_LABEL[u.op] ?? "Other", units: u.units, credits: u.credits }));
    return {
      funnel: { signals: +f.signals, companies: +f.companies, revealed: +f.revealed, leads: +f.leads, contacted: +f.contacted, meetings: +f.meetings, won: +f.won, wonCents: +f.won_cents },
      speed: sellers.map((s) => { const r = byOwner.get(s.id); return { name: s.name, leads: r?.leads ?? 0, medianHours: r?.median_h == null ? null : Math.round(Number(r.median_h) * 10) / 10, waiting: r?.waiting ?? 0 }; }),
      industries: ind, usage,
    };
  });
}

// ---------- 2.20 Review queues ----------

/** One review queue on the owner's review screen. */
export type ReviewQueue = { key: string; label: string; count: number; href: string; items: { label: string; detail: string; href: string }[] };
/** The queues a person decides on, each with its first items and where to act. Only queues the platform really fills. */
export function reviewQueues(actor: Actor, extra: { drafts: { id: string; title: string; lead: string; leadId: string; kind: string }[] }): Promise<Result<ReviewQueue[]>> {
  return owner(actor, async (c) => {
    const unverified = await R.unverifiedContacts(c.q, c.tenantId, 20);
    const noPhone = (await c.q.query<{ name: string; company: string; company_id: string }>(`select ct.name, co.name company, co.id company_id from sales.contacts ct join sales.companies co on co.id = ct.company_id
      where ct.tenant_id = $1 and ct.phone_state = 'none' order by ct.revealed_at desc nulls last limit 20`, [c.tenantId])).rows;
    const noPeople = (await c.q.query<{ id: string; name: string; n: number }>(`select co.id, co.name, jsonb_array_length(co.signals) n from sales.companies co
      where co.tenant_id = $1 and jsonb_array_length(co.signals) > 0 and not exists (select 1 from sales.contacts ct where ct.company_id = co.id) order by co.refreshed_at desc limit 20`, [c.tenantId])).rows;
    const dq = await dataQualityIn(c);
    const summaries = extra.drafts.filter((d) => d.kind !== "follow_up" && d.kind !== "reply");
    const emails = extra.drafts.filter((d) => d.kind === "follow_up" || d.kind === "reply");
    const q: ReviewQueue[] = [
      { key: "unverified", label: "Unverified emails", count: unverified.length, href: "/app/sales/setup/review", items: unverified.map((x) => ({ label: `${x.name}, ${x.company}`, detail: x.title, href: `/sales/prospects/${x.companyId}` })) },
      { key: "phones", label: "Missing phone numbers", count: noPhone.length, href: "/sales/prospects", items: noPhone.map((x) => ({ label: `${x.name}, ${x.company}`, detail: "No phone came back", href: `/sales/prospects/${x.company_id}` })) },
      { key: "people", label: "Missing decision-makers", count: noPeople.length, href: "/app/sales/setup/signal", items: noPeople.map((x) => ({ label: x.name, detail: `${x.n} signal${x.n === 1 ? "" : "s"}, nobody found yet`, href: `/app/sales/setup/signal?company=${x.id}` })) },
      { key: "dupes", label: "Possible duplicate records", count: dq.length, href: "/app/sales/setup/enrichment?t=duplicates", items: dq.slice(0, 20).map((d) => ({ label: d.names.join(" / "), detail: d.companies.join(", "), href: "/app/sales/setup/enrichment?t=duplicates" })) },
      { key: "summaries", label: "Call summary approvals", count: summaries.length, href: "/sales/conversations?tab=review", items: summaries.map((d) => ({ label: d.title, detail: d.lead, href: `/sales/leads/${d.leadId}` })) },
      { key: "drafts", label: "Email drafts waiting", count: emails.length, href: "/sales/autopilot", items: emails.map((d) => ({ label: d.title, detail: d.lead, href: "/sales/autopilot" })) },
    ];
    return q;
  });
}
async function dataQualityIn(c: Ctx) {
  return (await c.q.query<{ names: string[]; companies: string[] }>(`select array_agg(distinct ct.name) names, array_agg(distinct co.name) companies from sales.contacts ct join sales.companies co on co.id = ct.company_id
    where ct.tenant_id = $1 group by lower(coalesce(ct.email, ct.name || '@' || ct.company_id::text)) having count(*) > 1 limit 50`, [c.tenantId])).rows;
}

// ---------- 2.22 Rep continuity: relationship memory and coverage risk ----------

/** lastNote: the latest note a person logged. Reply text from a mailbox is never shown here (it belongs to the mailbox's owner). */
export type MemoryRow = { leadId: string; lead: string; company: string; owner: string; touches: number; lastTouch: Date | null; lastNote: string };
/**
 * One rep's coverage risk: open and overdue leads and days since they last worked, so a lead isn't lost when someone
 * is away or leaves.
 */
export type RiskRow = { id: string; name: string; active: boolean; open: number; overdue: number; quietDays: number | null; risk: "high" | "medium" | "low"; why: string };
/**
 * Rep continuity (2.22): what the team knows about each lead (relationship memory) and which reps' leads are at
 * risk. Needs team.manage, so sales managers see it too.
 */
export function continuityInsights(actor: Actor): Promise<Result<{ memory: MemoryRow[]; risk: RiskRow[] }>> {
  return run(actor, "team.manage", async (c) => ok(await (async () => {
    const people = await teamSellers(c);
    const names = new Map(people.map((p) => [p.id, p.name]));
    const mem = (await c.q.query<{ lead_id: string; lead: string; company: string; owner_id: string; n: number; last: Date | null; note: string | null }>(`
      select l.id lead_id, ct.name lead, co.name company, l.owner_id, count(a.id)::int n, max(a.at) last,
        (select notes from sales.activities x where x.lead_id = l.id and x.user_id is not null and x.notes <> '' order by x.at desc limit 1) note
      from sales.leads l join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id left join sales.activities a on a.lead_id = l.id
      where l.tenant_id = $1 and l.stage not in ('won','lost') group by l.id, ct.name, co.name order by count(a.id) desc limit 25`, [c.tenantId])).rows;
    const stats = new Map((await c.q.query<{ owner_id: string; overdue: number; last: Date | null }>(`select l.owner_id, count(*) filter (where l.next_at < now() and l.stage not in ('won','lost'))::int overdue,
      (select max(at) from sales.activities a where a.user_id = l.owner_id) last from sales.leads l where l.tenant_id = $1 group by l.owner_id`, [c.tenantId])).rows.map((r) => [r.owner_id, r]));
    const risk = people.map((p) => {
      const s = stats.get(p.id);
      const quiet = s?.last ? Math.floor((Date.now() - +s.last) / DAY) : null;
      const active = true; // teamSellers lists active people only
      const level: RiskRow["risk"] = p.open > 0 && (quiet === null || quiet >= 14 || (s?.overdue ?? 0) >= 5) ? "high" : (s?.overdue ?? 0) > 0 || (quiet ?? 0) >= 7 ? "medium" : "low";
      const why = level === "low" ? (p.open ? "Working their leads" : "No open leads") : quiet === null ? "No activity logged yet" : quiet >= 7 ? `Quiet for ${quiet} days` : `${s?.overdue} overdue follow-ups`;
      return { id: p.id, name: p.name, active, open: p.open, overdue: s?.overdue ?? 0, quietDays: quiet, risk: level, why };
    }).sort((a, b) => ["high", "medium", "low"].indexOf(a.risk) - ["high", "medium", "low"].indexOf(b.risk));
    return { memory: mem.map((m) => ({ leadId: m.lead_id, lead: m.lead, company: m.company, owner: names.get(m.owner_id) ?? "Someone who left", touches: m.n, lastTouch: m.last, lastNote: (m.note ?? "").slice(0, 160) })), risk };
  })()));
}
