/**
 * What research may learn from a business's own sales history, as anonymised counts only: never a name, email, phone,
 * company or lead id. Read inside the caller's business transaction (row-level security), for the research persona
 * builder (products/prove/research), which never queries sales tables.
 *
 * Groups smaller than MIN_GROUP are left out, so a count can't point at one customer. Lost reasons are free text, so
 * they are cleaned of anything that looks like contact details and only kept when several deals share the same wording.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** Smallest count research may learn from, so no number points at one lead. */
export const MIN_GROUP = 2;
/** How far back audience facts look. */
export const WINDOW_DAYS = 365;

/** A label and how many leads have it. */
export type Count = { label: string; n: number };
/**
 * What the business's own sales data says about its buyers (industries, titles, outcomes), for research. Counts only,
 * no people.
 */
export type AudienceFacts = {
  leads: number;
  won: number;
  lost: number;
  wonBy: { industry: Count[]; sizeBand: Count[]; title: Count[] };
  lostBy: { industry: Count[]; sizeBand: Count[]; title: Count[] };
  /** Call and email outcome tags in the last year: interested, too_expensive, not_now, wrong_fit. */
  outcomes: Count[];
  lostReasons: Count[];
};

const scrub = (s: string) => s.replace(/[^\s@]+@[^\s@]+/g, "").replace(/https?:\/\/\S+|www\.\S+/gi, "").replace(/\+?\d[\d\s().-]{6,}\d/g, "")
  .replace(/\s+/g, " ").trim().toLowerCase().slice(0, 120);

/** Counts the business's leads by industry, title, city and outcome over the last year. */
export async function audienceFacts(q: Queryable): Promise<AudienceFacts> {
  const since = new Date(Date.now() - WINDOW_DAYS * 86400_000);
  const totals = (await q.query<{ leads: number; won: number; lost: number }>(`select count(*)::int leads, count(*) filter (where stage = 'won')::int won,
    count(*) filter (where stage = 'lost')::int lost from sales.leads where tenant_id = app.current_tenant() and updated_at >= $1`, [since])).rows[0];
  const by = async (stage: "won" | "lost", col: "c.industry" | "c.size_band" | "p.title") =>
    (await q.query<Count>(`select ${col} label, count(*)::int n from sales.leads l join sales.companies c on c.id = l.company_id and c.tenant_id = l.tenant_id
      join sales.contacts p on p.id = l.contact_id and p.tenant_id = l.tenant_id
      where l.tenant_id = app.current_tenant() and l.stage = $1 and l.updated_at >= $2 and coalesce(${col}, '') <> ''
      group by 1 having count(*) >= $3 order by 2 desc, 1 limit 8`, [stage, since, MIN_GROUP])).rows;
  const outcomes = (await q.query<Count>(`select outcome label, count(*)::int n from sales.activities where tenant_id = app.current_tenant() and outcome is not null
    and at >= $1 group by 1 order by 2 desc, 1`, [since])).rows;
  const reasons = (await q.query<{ r: string }>(`select lost_reason r from sales.leads where tenant_id = app.current_tenant() and stage = 'lost'
    and coalesce(lost_reason, '') <> '' and updated_at >= $1 limit 500`, [since])).rows;
  const grouped = new Map<string, number>();
  for (const { r } of reasons) { const k = scrub(r); if (k.length >= 3) grouped.set(k, (grouped.get(k) ?? 0) + 1); }
  const lostReasons = [...grouped].filter(([, n]) => n >= MIN_GROUP).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([label, n]) => ({ label, n }));
  return {
    ...totals,
    wonBy: { industry: await by("won", "c.industry"), sizeBand: await by("won", "c.size_band"), title: await by("won", "p.title") },
    lostBy: { industry: await by("lost", "c.industry"), sizeBand: await by("lost", "c.size_band"), title: await by("lost", "p.title") },
    outcomes,
    lostReasons,
  };
}
