/** All SQL for the sales schema. Every query names tenant_id too, on top of row-level security. */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import type { CompanyHit, ContactHit, Provenance } from "@/platform/integrations/prospects";

/** One buying signal on a company. */
export type Signal = { kind: string; text: string; when: string };
/** A cached company. */
export type CompanyRow = { id: string; ref: string; name: string; industry: string; city: string; staff: number; sizeBand: string; website: string | null;
  founded: number | null; revenueBand: string | null; locations: string | null; signals: Signal[]; peopleFound: number; refreshedAt: Date; peopleCheckedAt: Date | null };
type CompanyDb = { id: string; ref: string; name: string; industry: string; city: string; staff: number; size_band: string; website: string | null; founded: number | null;
  revenue_band: string | null; locations: string | null; signals: Signal[]; people_found: number; refreshed_at: Date; people_checked_at: Date | null };
const toCompany = (r: CompanyDb): CompanyRow => ({ id: r.id, ref: r.ref, name: r.name, industry: r.industry, city: r.city, staff: r.staff, sizeBand: r.size_band, website: r.website,
  founded: r.founded, revenueBand: r.revenue_band, locations: r.locations, signals: r.signals ?? [], peopleFound: r.people_found, refreshedAt: r.refreshed_at, peopleCheckedAt: r.people_checked_at });

/**
 * Stores the companies a search found, each with where it came from and when (Rulebook 2), in one query.
 * One round trip however many come back, because every query crosses the network to the database.
 * Rows come back in the order they were given; a ref repeated in one batch is stored once.
 */
export async function upsertCompanies(q: Queryable, tenantId: string, hits: (CompanyHit & Partial<Provenance>)[]): Promise<CompanyRow[]> {
  const byRef = new Map(hits.map((h) => [h.ref, h]));
  if (!byRef.size) return [];
  const now = new Date().toISOString();
  const rows = [...byRef.values()].map((h) => ({ ref: h.ref, name: h.name.slice(0, 300), industry: h.industry, city: h.city.slice(0, 120), staff: h.staff, size_band: h.sizeBand,
    website: h.website, founded: h.founded, revenue_band: h.revenueBand, locations: h.locations, signals: h.signals.slice(0, 10), people_found: h.peopleFound,
    source: h.source ?? "demo", retrieved_at: h.retrievedAt ?? now }));
  const r = await q.query<CompanyDb>(`insert into sales.companies(tenant_id, ref, name, industry, city, staff, size_band, website, founded, revenue_band, locations, signals, people_found, refreshed_at, source, retrieved_at)
    select $1, x.ref, x.name, x.industry, x.city, x.staff, x.size_band, x.website, x.founded, x.revenue_band, x.locations, coalesce(x.signals, '[]'::jsonb), x.people_found, now(), x.source, x.retrieved_at
    from jsonb_to_recordset($2::jsonb) as x(ref text, name text, industry text, city text, staff int, size_band text, website text, founded int, revenue_band text, locations text,
      signals jsonb, people_found int, source text, retrieved_at timestamptz)
    on conflict (tenant_id, ref) do update set name = excluded.name, industry = excluded.industry,
      -- A search may return less than a company lookup did (no head count, city or revenue): keep what we already know.
      city = coalesce(nullif(excluded.city, ''), sales.companies.city), staff = case when excluded.staff > 0 then excluded.staff else sales.companies.staff end,
      size_band = case when excluded.staff > 0 or sales.companies.staff = 0 then excluded.size_band else sales.companies.size_band end,
      website = coalesce(excluded.website, sales.companies.website), founded = coalesce(excluded.founded, sales.companies.founded),
      revenue_band = coalesce(excluded.revenue_band, sales.companies.revenue_band), locations = coalesce(excluded.locations, sales.companies.locations),
      signals = case when jsonb_array_length(excluded.signals) > 0 or excluded.source = 'demo' then excluded.signals else sales.companies.signals end,
      people_found = excluded.people_found, refreshed_at = now(), source = excluded.source, retrieved_at = excluded.retrieved_at
    returning *`, [tenantId, JSON.stringify(rows)]);
  const got = new Map(r.rows.map((x) => [x.ref, toCompany(x)]));
  return [...byRef.keys()].map((ref) => got.get(ref)!);
}
/** Drops server-only provenance before a record goes anywhere near a page. */
export function publicCompany<T extends CompanyRow & { source?: string }>(c: T): CompanyRow {
  const rest: CompanyRow & { source?: string } = { ...c };
  delete rest.source;
  return rest;
}
/** One cached company and where it came from. */
export async function getCompany(q: Queryable, tenantId: string, id: string): Promise<(CompanyRow & { source: string }) | null> {
  const r = await q.query<CompanyDb & { source: string }>("select * from sales.companies where tenant_id = $1 and id = $2", [tenantId, id]);
  return r.rows[0] ? { ...toCompany(r.rows[0]), source: r.rows[0].source } : null;
}
/** Records that a company's people were just fetched. */
export async function markPeopleChecked(q: Queryable, tenantId: string, id: string) {
  await q.query("update sales.companies set people_checked_at = now() where tenant_id = $1 and id = $2", [tenantId, id]);
}
/** Which of these companies are already in a list or a lead. */
export async function companyFlags(q: Queryable, tenantId: string, ids: string[]): Promise<{ listed: Set<string>; leads: Set<string> }> {
  if (!ids.length) return { listed: new Set(), leads: new Set() };
  const l = await q.query<{ company_id: string }>("select distinct company_id from sales.list_members where tenant_id = $1 and company_id = any($2::uuid[])", [tenantId, ids]);
  const d = await q.query<{ company_id: string }>("select distinct company_id from sales.leads where tenant_id = $1 and company_id = any($2::uuid[])", [tenantId, ids]);
  return { listed: new Set(l.rows.map((x) => x.company_id)), leads: new Set(d.rows.map((x) => x.company_id)) };
}

/** phoneState: null until a phone reveal is asked for; "pending" while the number is being found; "ok" or "none" after. */
export type PhoneState = "pending" | "ok" | "none" | null;
/** A cached contact. Email and phone stay masked until revealed. */
export type ContactRow = { id: string; ref: string; companyId: string; name: string; title: string; emailMasked: string | null; phoneMasked: string | null;
  email: string | null; phone: string | null; verified: boolean | null; revealedAt: Date | null; isLead: boolean; phoneState: PhoneState; phoneDnc: boolean };
type ContactDb = { id: string; ref: string; company_id: string; name: string; title: string; email_masked: string | null; phone_masked: string | null; email: string | null;
  phone: string | null; verified: boolean | null; revealed_at: Date | null; is_lead?: boolean; phone_state: PhoneState; phone_dnc: boolean | null };
const toContact = (r: ContactDb): ContactRow => ({ id: r.id, ref: r.ref, companyId: r.company_id, name: r.name, title: r.title, emailMasked: r.email_masked, phoneMasked: r.phone_masked,
  email: r.email, phone: r.phone, verified: r.verified, revealedAt: r.revealed_at, isLead: !!r.is_lead, phoneState: r.phone_state ?? null,
  phoneDnc: !!r.phone_dnc });

/** A revealed person keeps the full name the lookup returned; searches may only give a shortened one. */
export async function upsertContact(q: Queryable, tenantId: string, companyId: string, h: ContactHit & Partial<Provenance>) {
  await q.query(`insert into sales.contacts(tenant_id, company_id, ref, name, title, email_masked, phone_masked, source, retrieved_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    on conflict (tenant_id, ref) do update set name = case when sales.contacts.revealed_at is null then excluded.name else sales.contacts.name end, title = excluded.title,
      email_masked = excluded.email_masked, phone_masked = excluded.phone_masked, refreshed_at = now(), source = excluded.source, retrieved_at = excluded.retrieved_at`,
    [tenantId, companyId, h.ref, h.name.slice(0, 300), h.title.slice(0, 200), h.emailMasked, h.phoneMasked, h.source ?? "demo", h.retrievedAt ?? new Date().toISOString()]);
}
/** A company's cached contacts, with whether each is already a lead. */
export async function contactsFor(q: Queryable, tenantId: string, companyId: string): Promise<ContactRow[]> {
  return (await q.query<ContactDb>(`select c.*, exists (select 1 from sales.leads l where l.tenant_id = c.tenant_id and l.contact_id = c.id) is_lead
    from sales.contacts c where c.tenant_id = $1 and c.company_id = $2 order by length(c.ref), c.ref`, [tenantId, companyId])).rows.map(toContact);
}
/** One person, with where their details came from and when they were last verified (server use only, never sent to a page). */
export async function getContact(q: Queryable, tenantId: string, id: string, opts: { lock?: boolean } = {}): Promise<(ContactRow & { source: string; verifiedAt: Date | null }) | null> {
  const r = await q.query<ContactDb & { source: string; verified_at: Date | null }>(`select * from sales.contacts where tenant_id = $1 and id = $2${opts.lock ? " for update" : ""}`, [tenantId, id]);
  return r.rows[0] ? { ...toContact(r.rows[0]), source: r.rows[0].source, verifiedAt: r.rows[0].verified_at } : null;
}
/** Where a contact came from: "own" for the business's own import, otherwise the data source (never shown to businesses). */
export async function contactSource(q: Queryable, tenantId: string, contactId: string): Promise<string | null> {
  return (await q.query<{ source: string }>("select source from sales.contacts where tenant_id = $1 and id = $2", [tenantId, contactId])).rows[0]?.source ?? null;
}
/** Whether anyone here has emailed this lead before, by hand or in a sequence (the first contact is what counts for notices). */
export async function contactedByEmail(q: Queryable, tenantId: string, leadId: string): Promise<boolean> {
  return (await q.query("select 1 from sales.activities where tenant_id = $1 and lead_id = $2 and kind in ('email','sequence') limit 1", [tenantId, leadId])).rowCount! > 0;
}
/** Stores a revealed email or phone, with its source and when it was checked. */
export async function saveReveal(q: Queryable, tenantId: string, id: string, v: { email: string | null; phone: string | null; verified: boolean; by: string; name?: string | null;
  source?: string; retrievedAt?: string; verifiedAt?: string | null }) {
  await q.query(`update sales.contacts set email = $3, phone = $4, verified = $5, revealed_at = now(), revealed_by = $6, name = coalesce($7, name),
    source = coalesce($8, source), retrieved_at = coalesce($9::timestamptz, retrieved_at), verified_at = $10 where tenant_id = $1 and id = $2`,
    [tenantId, id, v.email, v.phone, v.verified, v.by, v.name ? v.name.slice(0, 300) : null, v.source ?? null, v.retrievedAt ?? null, v.verifiedAt ?? null]);
}

/** Records where a phone reveal stands for one person. The number is only kept once found (state "ok"). */
export async function savePhone(q: Queryable, tenantId: string, id: string, v: { state: Exclude<PhoneState, null>; phone?: string | null; dnc?: boolean }) {
  await q.query(`update sales.contacts set phone_state = $3, phone = case when $3 = 'ok' then $4 else phone end, phone_dnc = $5,
    phone_revealed_at = case when $3 = 'ok' then now() else phone_revealed_at end where tenant_id = $1 and id = $2`,
    [tenantId, id, v.state, v.phone ?? null, v.dnc ?? null]);
}

// ---------- Suppression ----------

/** Leads with a revealed phone number, for matching an incoming text to its lead. */
export async function leadPhones(q: Queryable, tenantId: string): Promise<{ leadId: string; phone: string }[]> {
  return (await q.query<{ id: string; phone: string }>(`select l.id, ct.phone from sales.leads l join sales.contacts ct on ct.id = l.contact_id and ct.tenant_id = l.tenant_id
    where l.tenant_id = $1 and ct.phone is not null order by l.updated_at desc limit 5000`, [tenantId])).rows.map((r) => ({ leadId: r.id, phone: r.phone }));
}
/** The business's suppressed emails and domains, lower-cased. */
export async function suppressedValues(q: Queryable, tenantId: string): Promise<Set<string>> {
  return new Set((await q.query<{ v: string }>("select lower(value::text) v from sales.suppressions where tenant_id = $1", [tenantId])).rows.map((r) => r.v));
}
/** The business's suppression list. */
export async function suppressions(q: Queryable, tenantId: string) {
  return (await q.query<{ id: string; value: string; reason: string; created_at: Date }>("select id, value::text, reason, created_at from sales.suppressions where tenant_id = $1 order by created_at desc", [tenantId])).rows
    .map((r) => ({ id: r.id, value: r.value, reason: r.reason, createdAt: r.created_at }));
}
/** Adds to the suppression list. False if it was already there. */
export async function addSuppression(q: Queryable, tenantId: string, value: string, reason: string, by: string | null): Promise<boolean> {
  return ((await q.query("insert into sales.suppressions(tenant_id, value, reason, added_by) values ($1,$2,$3,$4) on conflict do nothing", [tenantId, value, reason, by])).rowCount ?? 0) > 0;
}
/** Removes from the suppression list and returns the value. */
export async function removeSuppression(q: Queryable, tenantId: string, id: string): Promise<string | null> {
  return (await q.query<{ value: string }>("delete from sales.suppressions where tenant_id = $1 and id = $2 returning value::text", [tenantId, id])).rows[0]?.value ?? null;
}

// ---------- Lists ----------

/** A prospect list with counts. */
export type ListRow = { id: string; name: string; why: string; source: string; createdAt: Date; people: number; companies: number; thisWeek: boolean };
/** One approved list. */
export async function getList(q: Queryable, tenantId: string, id: string): Promise<{ id: string; name: string; why: string; source: string } | null> {
  return (await q.query<{ id: string; name: string; why: string; source: string }>("select id, name, why, source from sales.lists where tenant_id = $1 and id = $2 and status = 'approved'", [tenantId, id])).rows[0] ?? null;
}
/** Whether the business already has a list with this name. */
export async function listNameTaken(q: Queryable, tenantId: string, name: string): Promise<boolean> {
  return (await q.query("select 1 from sales.lists where tenant_id = $1 and lower(name) = lower($2)", [tenantId, name.trim()])).rows.length > 0;
}
/** Stores a new list. */
export async function createList(q: Queryable, tenantId: string, l: { name: string; why: string; source: string; by: string }): Promise<string> {
  return (await q.query<{ id: string }>("insert into sales.lists(tenant_id, name, why, source, created_by) values ($1,$2,$3,$4,$5) returning id", [tenantId, l.name.trim(), l.why, l.source, l.by])).rows[0].id;
}
/** Adds a company (and optionally a person) to a list. False if already there. */
export async function addMember(q: Queryable, tenantId: string, listId: string, companyId: string, contactId: string | null, by: string): Promise<boolean> {
  return ((await q.query("insert into sales.list_members(tenant_id, list_id, company_id, contact_id, added_by) values ($1,$2,$3,$4,$5) on conflict do nothing",
    [tenantId, listId, companyId, contactId, by])).rowCount ?? 0) > 0;
}
/** Lists with people and company counts, newest first. */
export async function listsWithCounts(q: Queryable, tenantId: string): Promise<ListRow[]> {
  return (await q.query<{ id: string; name: string; why: string; source: string; created_at: Date; people: number; companies: number; this_week: boolean }>(`
    select l.id, l.name, l.why, l.source, l.created_at, l.created_at > now() - interval '7 days' this_week,
      (select count(*) from sales.list_members m where m.list_id = l.id and m.contact_id is not null)::int people,
      (select count(distinct m.company_id) from sales.list_members m where m.list_id = l.id)::int companies
    from sales.lists l where l.tenant_id = $1 and l.status = 'approved' order by l.created_at desc`, [tenantId])).rows
    .map((r) => ({ id: r.id, name: r.name, why: r.why, source: r.source, createdAt: r.created_at, people: r.people, companies: r.companies, thisWeek: r.this_week }));
}
/** One row of a list. */
export type MemberRow = { companyId: string; company: string; city: string; why: string; contactId: string | null; name: string | null; title: string | null;
  email: string | null; emailMasked: string | null; verified: boolean | null; leadId: string | null; addedAt: Date };
/** A list's rows. */
export async function members(q: Queryable, tenantId: string, listId: string): Promise<MemberRow[]> {
  return (await q.query<{ company_id: string; company: string; city: string; signals: Signal[]; contact_id: string | null; name: string | null; title: string | null; email: string | null;
    email_masked: string | null; verified: boolean | null; lead_id: string | null; added_at: Date }>(`
    select m.company_id, co.name company, co.city, co.signals, m.contact_id, ct.name, ct.title, ct.email, ct.email_masked, ct.verified,
      (select l.id from sales.leads l where l.tenant_id = m.tenant_id and l.contact_id = m.contact_id) lead_id, m.added_at
    from sales.list_members m join sales.companies co on co.id = m.company_id left join sales.contacts ct on ct.id = m.contact_id
    where m.tenant_id = $1 and m.list_id = $2 order by m.added_at desc, m.id desc`, [tenantId, listId])).rows
    .map((r) => ({ companyId: r.company_id, company: r.company, city: r.city, why: r.signals?.[0]?.text ?? "", contactId: r.contact_id, name: r.name, title: r.title,
      email: r.email, emailMasked: r.email_masked, verified: r.verified, leadId: r.lead_id, addedAt: r.added_at }));
}

// ---------- Leads ----------

/** Pipeline stages in order. */
export const STAGES = ["new", "contacted", "meeting", "proposal", "won", "lost"] as const;
/** A pipeline stage. */
export type Stage = (typeof STAGES)[number];
/** The four outcome tags from the brief. */
export const OUTCOMES = ["interested", "too_expensive", "not_now", "wrong_fit"] as const;
/** An outcome tag. */
export type Outcome = (typeof OUTCOMES)[number];
/**
 * What happened on a call, separate from what the buyer said (finding IND-008): the result codes sales teams use to
 * measure connect rate and to stop dialling dead or unwanted numbers. Kept in step with migration 0110's check.
 */
export const CALL_RESULTS = ["reached", "voicemail", "no_answer", "gatekeeper", "wrong_person", "bad_number", "do_not_call"] as const;
/** One call result code. */
export type CallResult = (typeof CALL_RESULTS)[number];
/** Forecast categories sales teams use for open deals (finding IND-009). Kept in step with migration 0111's check. */
export const FORECASTS = ["pipeline", "best_case", "commit", "omitted"] as const;
/** One forecast category. */
export type Forecast = (typeof FORECASTS)[number];

/** A lead with its contact and company. */
export type LeadRow = { id: string; contactId: string; companyId: string; ownerId: string; name: string; title: string; company: string; city: string; email: string | null;
  phone: string | null; phoneDnc: boolean; stage: Stage; valueCents: number; nextStep: string; nextAt: Date | null; lastOutcome: Outcome | null; lostReason: string | null; source: string;
  createdAt: Date; updatedAt: Date; why: string; forecast: Forecast | null; closeOn: string | null };
type LeadDb = { id: string; contact_id: string; company_id: string; owner_id: string; name: string; title: string; company: string; city: string; email: string | null; phone: string | null; phone_dnc: boolean | null;
  stage: Stage; value_cents: string; next_step: string; next_at: Date | null; last_outcome: Outcome | null; lost_reason: string | null; source: string; created_at: Date; updated_at: Date; signals: Signal[];
  forecast: Forecast | null; close_on: string | null };
const toLead = (r: LeadDb): LeadRow => ({ id: r.id, contactId: r.contact_id, companyId: r.company_id, ownerId: r.owner_id, name: r.name, title: r.title, company: r.company, city: r.city,
  email: r.email, phone: r.phone, phoneDnc: !!r.phone_dnc, stage: r.stage, valueCents: Number(r.value_cents), nextStep: r.next_step, nextAt: r.next_at, lastOutcome: r.last_outcome, lostReason: r.lost_reason,
  source: r.source, createdAt: r.created_at, updatedAt: r.updated_at, why: r.signals?.[0]?.text ?? "", forecast: r.forecast ?? null, closeOn: r.close_on ?? null });
// close_on is read as text (YYYY-MM-DD): a date has no time zone, and a JS Date would shift it.
const LEAD_SELECT = `select l.*, l.close_on::text close_on, ct.name, ct.title, ct.email, ct.phone, ct.phone_dnc, co.name company, co.city, co.signals
  from sales.leads l join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id`;

/** Whether anyone in the business already has this person as a lead. Answered by the database, because a salesperson can't see colleagues' leads. */
export async function contactHasLead(q: Queryable, contactId: string): Promise<boolean> {
  return (await q.query<{ t: boolean }>("select sales.contact_has_lead($1) t", [contactId])).rows[0].t;
}
/** Stores a new lead. */
export async function createLead(q: Queryable, tenantId: string, l: { contactId: string; companyId: string; ownerId: string; source: string; experimentId?: string | null }): Promise<string> {
  return (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, source, experiment_id) values ($1,$2,$3,$4,$5,$6) returning id",
    [tenantId, l.contactId, l.companyId, l.ownerId, l.source, l.experimentId ?? null])).rows[0].id;
}
/** The research experiment behind a person, if they are on an approved research list (newest list wins). */
export async function experimentForContact(q: Queryable, tenantId: string, contactId: string, companyId: string): Promise<string | null> {
  return (await q.query<{ e: string }>(`select l.experiment_id e from sales.list_members m join sales.lists l on l.id = m.list_id
    where m.tenant_id = $1 and l.status = 'approved' and l.experiment_id is not null and (m.contact_id = $2 or (m.contact_id is null and m.company_id = $3))
    order by l.approved_at desc nulls last limit 1`, [tenantId, contactId, companyId])).rows[0]?.e ?? null;
}
/** One lead, or null. */
export async function getLead(q: Queryable, tenantId: string, id: string): Promise<LeadRow | null> {
  const r = await q.query<LeadDb>(`${LEAD_SELECT} where l.tenant_id = $1 and l.id = $2`, [tenantId, id]);
  return r.rows[0] ? toLead(r.rows[0]) : null;
}
/** Leads for one person (ownerId) or, with null, everyone in the business. */
export async function leads(q: Queryable, tenantId: string, ownerId: string | null, limit = 500): Promise<LeadRow[]> {
  return (await q.query<LeadDb>(`${LEAD_SELECT} where l.tenant_id = $1 and ($2::uuid is null or l.owner_id = $2) order by l.updated_at desc limit $3`, [tenantId, ownerId, limit])).rows.map(toLead);
}
/** A number of deals and what they add up to. */
export type Sum = { count: number; valueCents: number };
const OPEN = "stage not in ('won','lost')";
/**
 * Pipeline totals over every lead of one person (ownerId) or, with null, the whole business: each stage, everything
 * open, open deals by forecast category, and deals won since a date. One grouped query, so a big business isn't
 * counted from a shortened list. Won deals are dated by closed_at (migration 0127), never by their last edit.
 */
export async function pipelineTotals(q: Queryable, tenantId: string, ownerId: string | null, wonSince: Date): Promise<{ stages: ({ key: Stage } & Sum)[]; open: Sum; won: Sum; forecast: Record<Forecast, Sum> }> {
  const rows = (await q.query<{ stage: Stage; forecast: Forecast; n: number; v: string; won_n: number; won_v: string }>(`
    select stage, coalesce(forecast, 'pipeline') forecast, count(*)::int n, coalesce(sum(value_cents), 0) v,
      count(*) filter (where stage = 'won' and closed_at >= $3)::int won_n, coalesce(sum(value_cents) filter (where stage = 'won' and closed_at >= $3), 0) won_v
    from sales.leads where tenant_id = $1 and ($2::uuid is null or owner_id = $2) group by 1, 2`, [tenantId, ownerId, wonSince])).rows;
  const sum = (rs: typeof rows): Sum => ({ count: rs.reduce((a, r) => a + r.n, 0), valueCents: rs.reduce((a, r) => a + Number(r.v), 0) });
  const open = rows.filter((r) => r.stage !== "won" && r.stage !== "lost");
  return {
    stages: STAGES.map((key) => ({ key, ...sum(rows.filter((r) => r.stage === key)) })),
    open: sum(open),
    won: { count: rows.reduce((a, r) => a + r.won_n, 0), valueCents: rows.reduce((a, r) => a + Number(r.won_v), 0) },
    // A deal nobody has forecast yet counts as pipeline, as in most CRMs.
    forecast: Object.fromEntries(FORECASTS.map((k) => [k, sum(open.filter((r) => r.forecast === k))])) as Record<Forecast, Sum>,
  };
}
/** Each seller's accounts, open deals and wins, over every lead in the business. Keyed by the lead owner's id. */
export async function sellerTotals(q: Queryable, tenantId: string): Promise<Map<string, { accounts: number; open: number; openValueCents: number; won: number }>> {
  const rows = (await q.query<{ owner_id: string; accounts: number; open: number; v: string; won: number }>(`select owner_id, count(distinct company_id)::int accounts,
    count(*) filter (where ${OPEN})::int open, coalesce(sum(value_cents) filter (where ${OPEN}), 0) v, count(*) filter (where stage = 'won')::int won
    from sales.leads where tenant_id = $1 group by owner_id`, [tenantId])).rows;
  return new Map(rows.map((r) => [r.owner_id, { accounts: r.accounts, open: r.open, openValueCents: Number(r.v), won: r.won }]));
}
/** Open leads whose next step is due before a time, soonest first. */
export async function dueLeads(q: Queryable, tenantId: string, ownerId: string | null, before: Date, limit: number): Promise<LeadRow[]> {
  return (await q.query<LeadDb>(`${LEAD_SELECT} where l.tenant_id = $1 and ($2::uuid is null or l.owner_id = $2) and l.${OPEN} and l.next_at < $3 order by l.next_at limit $4`, [tenantId, ownerId, before, limit])).rows.map(toLead);
}
/** How many open leads have a next step due before a time, and how many of those are already late. */
export async function dueCounts(q: Queryable, tenantId: string, ownerId: string | null, before: Date): Promise<{ total: number; overdue: number }> {
  return (await q.query<{ total: number; overdue: number }>(`select count(*)::int total, count(*) filter (where next_at < now())::int overdue
    from sales.leads where tenant_id = $1 and ($2::uuid is null or owner_id = $2) and ${OPEN} and next_at < $3`, [tenantId, ownerId, before])).rows[0];
}
/** Leads nobody has worked yet, most recently added or changed first. */
export async function newLeads(q: Queryable, tenantId: string, ownerId: string | null, limit: number): Promise<LeadRow[]> {
  return (await q.query<LeadDb>(`${LEAD_SELECT} where l.tenant_id = $1 and ($2::uuid is null or l.owner_id = $2) and l.stage = 'new' order by l.updated_at desc limit $3`, [tenantId, ownerId, limit])).rows.map(toLead);
}
/** Updates the given lead fields. Column names come from a fixed map. */
export async function updateLead(q: Queryable, tenantId: string, id: string, p: { stage?: Stage; valueCents?: number; nextStep?: string; nextAt?: Date | null; lastOutcome?: Outcome; lostReason?: string | null; ownerId?: string; forecast?: Forecast | null; closeOn?: string | null }) {
  const cols: Record<string, string> = { stage: "stage", valueCents: "value_cents", nextStep: "next_step", nextAt: "next_at", lastOutcome: "last_outcome", lostReason: "lost_reason", ownerId: "owner_id", forecast: "forecast", closeOn: "close_on" };
  const keys = (Object.keys(p) as (keyof typeof p)[]).filter((k) => p[k] !== undefined);
  if (!keys.length) return;
  await q.query(`update sales.leads set ${keys.map((k, i) => `${cols[k]} = $${i + 3}`).join(", ")}, updated_at = now() where tenant_id = $1 and id = $2`, [tenantId, id, ...keys.map((k) => p[k])]);
}
/** Moves every open lead from one person to another (rep continuity). Returns how many moved. */
export async function reassignOpenLeads(q: Queryable, tenantId: string, from: string, to: string): Promise<number> {
  return (await q.query("update sales.leads set owner_id = $3, updated_at = now() where tenant_id = $1 and owner_id = $2 and stage not in ('won','lost')", [tenantId, from, to])).rowCount ?? 0;
}

// ---------- Activity ----------

/** One logged activity. */
export type ActivityRow = { id: number; leadId: string; userId: string | null; kind: string; outcome: Outcome | null; callResult?: CallResult | null; notes: string; at: Date; lead?: string; company?: string };
/** Logs an activity on a lead. A call result is only ever set on a call (the database checks it too, migration 0110). */
export async function addActivity(q: Queryable, tenantId: string, a: { leadId: string; userId: string | null; kind: string; outcome: Outcome | null; notes: string; callResult?: CallResult | null }) {
  await q.query("insert into sales.activities(tenant_id, lead_id, user_id, kind, outcome, notes, call_result) values ($1,$2,$3,$4,$5,$6,$7)", [tenantId, a.leadId, a.userId, a.kind, a.outcome, a.notes, a.callResult ?? null]);
}
/**
 * Inbound leads (from ads) that nobody has called, emailed, texted or met since they came in, older than the given
 * time: the speed-to-lead list. One rep's (ownerId) or, with null, everyone's. Oldest first, because they're the most urgent.
 */
export async function untouchedInbound(q: Queryable, tenantId: string, ownerId: string | null, olderThan: Date, limit = 10): Promise<{ id: string; name: string; company: string; ownerId: string; createdAt: Date }[]> {
  return (await q.query<{ id: string; name: string; company: string; owner_id: string; created_at: Date }>(`
    select l.id, ct.name, co.name company, l.owner_id, l.created_at from sales.leads l join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id
    where l.tenant_id = $1 and ($2::uuid is null or l.owner_id = $2) and l.source = 'ads' and l.stage not in ('won','lost') and l.created_at < $3
      and not exists (select 1 from sales.activities a where a.tenant_id = l.tenant_id and a.lead_id = l.id and a.kind in ('call','email','text','meeting'))
    order by l.created_at limit $4`, [tenantId, ownerId, olderThan, limit])).rows
    .map((r) => ({ id: r.id, name: r.name, company: r.company, ownerId: r.owner_id, createdAt: r.created_at }));
}
/** A lead's activity, newest first. */
export async function activityFor(q: Queryable, tenantId: string, leadId: string, limit = 100): Promise<ActivityRow[]> {
  return (await q.query<{ id: string; lead_id: string; user_id: string; kind: string; outcome: Outcome | null; call_result: CallResult | null; notes: string; at: Date }>(
    "select * from sales.activities where tenant_id = $1 and lead_id = $2 order by at desc, id desc limit $3", [tenantId, leadId, limit])).rows
    .map((r) => ({ id: Number(r.id), leadId: r.lead_id, userId: r.user_id, kind: r.kind, outcome: r.outcome, callResult: r.call_result, notes: r.notes, at: r.at }));
}
/** Recent activity across leads (one rep's, or everyone's). */
export async function recentActivity(q: Queryable, tenantId: string, userId: string | null, limit = 10): Promise<ActivityRow[]> {
  return (await q.query<{ id: string; lead_id: string; user_id: string; kind: string; outcome: Outcome | null; notes: string; at: Date; lead: string; company: string }>(`
    select a.*, ct.name lead, co.name company from sales.activities a join sales.leads l on l.id = a.lead_id join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id
    where a.tenant_id = $1 and ($2::uuid is null or a.user_id = $2) order by a.at desc, a.id desc limit $3`, [tenantId, userId, limit])).rows
    .map((r) => ({ id: Number(r.id), leadId: r.lead_id, userId: r.user_id, kind: r.kind, outcome: r.outcome, notes: r.notes, at: r.at, lead: r.lead, company: r.company }));
}
/** Activity counts since a time, by kind and by outcome. */
export async function activityCounts(q: Queryable, tenantId: string, userId: string | null, since: Date) {
  const r = await q.query<{ kind: string; outcome: string | null; n: number }>(`select kind, outcome, count(*)::int n from sales.activities
    where tenant_id = $1 and ($2::uuid is null or user_id = $2) and at >= $3 group by kind, outcome`, [tenantId, userId, since]);
  return r.rows;
}

// ---------- Setup ----------

/** The owner's saved sales setup. */
export async function getSetup(q: Queryable, tenantId: string): Promise<Record<string, unknown>> {
  return (await q.query<{ data: Record<string, unknown> }>("select data from sales.setup where tenant_id = $1", [tenantId])).rows[0]?.data ?? {};
}
/** Saves one setup section. */
export async function saveSetupSection(q: Queryable, tenantId: string, section: string, data: unknown, by: string) {
  await q.query(`insert into sales.setup(tenant_id, data, updated_by) values ($1, jsonb_build_object($2::text, $3::jsonb), $4)
    on conflict (tenant_id) do update set data = sales.setup.data || jsonb_build_object($2::text, $3::jsonb), updated_at = now(), updated_by = $4`, [tenantId, section, JSON.stringify(data), by]);
}

// ---------- Rep continuity ----------

/** A lead transfer between reps. */
export type TransferRow = { id: string; fromUser: string; toUser: string; reason: string; lastDay: string | null; count: number; createdAt: Date; undoneAt: Date | null };
type TransferDb = { id: string; from_user: string; to_user: string; reason: string; last_day: string | null; n: number; created_at: Date; undone_at: Date | null };
const transferRow = (r: TransferDb): TransferRow =>
  ({ id: r.id, fromUser: r.from_user, toUser: r.to_user, reason: r.reason, lastDay: r.last_day, count: r.n, createdAt: r.created_at, undoneAt: r.undone_at });
const TRANSFER_COLS = "id, from_user, to_user, reason, to_char(last_day, 'YYYY-MM-DD') last_day, cardinality(lead_ids)::int n, created_at, undone_at";

/** Moves every open lead from one person to another and records which ones moved. */
export async function transferOpenLeads(q: Queryable, tenantId: string, t: { from: string; to: string; reason: string; lastDay: string | null; by: string }) {
  const moved = (await q.query<{ id: string }>("update sales.leads set owner_id = $3, updated_at = now() where tenant_id = $1 and owner_id = $2 and stage not in ('won','lost') returning id",
    [tenantId, t.from, t.to])).rows.map((r) => r.id);
  const id = (await q.query<{ id: string }>("insert into sales.transfers(tenant_id, from_user, to_user, reason, last_day, lead_ids, created_by) values ($1,$2,$3,$4,$5,$6,$7) returning id",
    [tenantId, t.from, t.to, t.reason, t.lastDay, moved, t.by])).rows[0].id;
  return { id, count: moved.length };
}
/** One transfer with its lead ids, locked for update. */
export async function getTransfer(q: Queryable, tenantId: string, id: string): Promise<(TransferRow & { leadIds: string[] }) | null> {
  const r = (await q.query<TransferDb & { lead_ids: string[] }>(`select ${TRANSFER_COLS}, lead_ids from sales.transfers where tenant_id = $1 and id = $2 for update`, [tenantId, id])).rows[0];
  return r ? { ...transferRow(r), leadIds: r.lead_ids } : null;
}
/** Moves back the leads from a transfer that the new owner still holds and that are still open. */
export async function undoTransfer(q: Queryable, tenantId: string, t: { id: string; fromUser: string; toUser: string; leadIds: string[] }): Promise<number> {
  const n = (await q.query("update sales.leads set owner_id = $3, updated_at = now() where tenant_id = $1 and id = any($4::uuid[]) and owner_id = $2 and stage not in ('won','lost')",
    [tenantId, t.toUser, t.fromUser, t.leadIds])).rowCount ?? 0;
  await q.query("update sales.transfers set undone_at = now() where tenant_id = $1 and id = $2", [tenantId, t.id]);
  return n;
}
/** Recent transfers, newest first. */
export async function transfers(q: Queryable, tenantId: string, limit = 20): Promise<TransferRow[]> {
  return (await q.query<TransferDb>(`select ${TRANSFER_COLS} from sales.transfers where tenant_id = $1 order by created_at desc limit $2`, [tenantId, limit])).rows.map(transferRow);
}

// ---------- Owner setup panels ----------

/** Revealed contacts where nothing verified came back: a person should look before anyone calls. */
export async function unverifiedContacts(q: Queryable, tenantId: string, limit = 50) {
  return (await q.query<{ id: string; name: string; title: string; company_id: string; company: string; revealed_at: Date }>(`
    select ct.id, ct.name, ct.title, ct.company_id, co.name company, ct.revealed_at from sales.contacts ct join sales.companies co on co.id = ct.company_id
    where ct.tenant_id = $1 and ct.verified = false order by ct.revealed_at desc nulls last limit $2`, [tenantId, limit])).rows
    .map((r) => ({ id: r.id, name: r.name, title: r.title, companyId: r.company_id, company: r.company, at: r.revealed_at }));
}
/** How many contacts are verified, unverified or hidden. */
export async function verificationCounts(q: Queryable, tenantId: string) {
  const r = (await q.query<{ verified: number; unverified: number; hidden: number }>(`select count(*) filter (where verified)::int verified,
    count(*) filter (where verified = false)::int unverified, count(*) filter (where verified is null)::int hidden from sales.contacts where tenant_id = $1`, [tenantId])).rows[0];
  return r;
}
/** Companies in the cache with at least one buying signal, newest first. */
export async function companiesWithSignals(q: Queryable, tenantId: string, limit = 20) {
  return (await q.query<{ id: string; name: string; city: string; industry: string; signals: Signal[]; refreshed_at: Date }>(`
    select id, name, city, industry, signals, refreshed_at from sales.companies where tenant_id = $1 and jsonb_array_length(signals) > 0
    order by refreshed_at desc limit $2`, [tenantId, limit])).rows
    .map((r) => ({ id: r.id, name: r.name, city: r.city, industry: r.industry, signals: r.signals, at: r.refreshed_at }));
}
/** Calls, meetings and outcome tags per person since a time. */
export async function activityByUser(q: Queryable, tenantId: string, since: Date) {
  return (await q.query<{ user_id: string; calls: number; meetings: number; tagged: number; interested: number }>(`select user_id,
    count(*) filter (where kind = 'call')::int calls, count(*) filter (where kind = 'meeting')::int meetings,
    count(*) filter (where outcome is not null)::int tagged, count(*) filter (where outcome = 'interested')::int interested
    from sales.activities where tenant_id = $1 and at >= $2 group by user_id`, [tenantId, since])).rows
    .map((r) => ({ userId: r.user_id, calls: r.calls, meetings: r.meetings, tagged: r.tagged, interested: r.interested }));
}

/**
 * The lead a phone number belongs to, for matching a call. Compares the last 10 digits of the revealed number.
 * The rep's own leads come first, then open leads, then the most recently touched.
 */
export async function leadByPhone(q: Queryable, tenantId: string, phone: string, repUserId: string | null): Promise<{ id: string; ownerId: string } | null> {
  const digits = phone.replace(/\D/g, "").slice(-10);
  if (digits.length < 7) return null;
  const r = await q.query<{ id: string; owner_id: string }>(`select l.id, l.owner_id from sales.leads l join sales.contacts c on c.tenant_id = l.tenant_id and c.id = l.contact_id
    where l.tenant_id = $1 and c.phone is not null and right(regexp_replace(c.phone, '\\D', '', 'g'), 10) = $2
    order by (l.owner_id = $3) desc nulls last, (l.stage not in ('won','lost')) desc, l.updated_at desc limit 1`, [tenantId, digits, repUserId]);
  return r.rows[0] ? { id: r.rows[0].id, ownerId: r.rows[0].owner_id } : null;
}
