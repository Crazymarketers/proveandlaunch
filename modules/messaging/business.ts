import "server-only";
import type { Actor } from "@/modules/identity/permissions";
import { asBusiness } from "./access";

/**
 * What the Marketing department's SMS screens read for the signed-in business (owner, 13 Dec 2026: build the screens).
 * Every read runs inside the business's own row-level security (asBusiness), checks sms.send, and never names a
 * partner, a route or a cost: the business sees only its own messages, prices and sender names.
 */

/** The business's SMS at a glance. Message counts stop at 1,000,001 so a big day can't slow the page. */
export type SmsOverview = {
  balanceUcr: number; transactional: boolean;
  last24h: { accepted: number; delivered: number; failed: number; waiting: number };
  campaigns: { running: number; drafts: number; scheduled: number };
};

/** Reads the business's overview figures. */
export function smsOverview(actor: Actor): Promise<SmsOverview> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const m = (await q.query<{ accepted: number; delivered: number; failed: number; waiting: number }>(`
      select count(*)::int accepted, count(*) filter (where status = 'delivered')::int delivered,
             count(*) filter (where status in ('failed','expired','rejected'))::int failed,
             count(*) filter (where status in ('held','scheduled','queued','submitting','submitted'))::int waiting
      from (select status from messaging.messages where tenant_id = $1 and accepted_at > now() - interval '24 hours' limit 1000001) x`, [tenantId])).rows[0];
    const c = (await q.query<{ running: number; drafts: number; scheduled: number }>(`
      select count(*) filter (where status = 'running' and (start_at is null or start_at <= now()))::int running,
             count(*) filter (where status = 'draft')::int drafts,
             count(*) filter (where status = 'running' and start_at > now())::int scheduled
      from messaging.campaigns where tenant_id = $1`, [tenantId])).rows[0];
    const b = (await q.query<{ b: string | null; t: boolean }>("select messaging.my_sms_balance()::text b, messaging.my_transactional() t")).rows[0];
    return { balanceUcr: Number(b.b ?? 0), transactional: b.t, last24h: m, campaigns: c };
  });
}

/** One of the business's sender names, as it sees it (the super admin's note included, never who decided). */
export type MySender = { id: string; sender: string; country: string; status: "requested" | "approved" | "refused";
  wantsTransactional: boolean; transactional: boolean; note: string | null; createdAt: Date };

/** The business's sender names, approved first, then waiting, then refused. */
export function mySenderIds(actor: Actor): Promise<MySender[]> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => (await q.query<{ id: string; sender: string; country: string; status: MySender["status"];
    wants_transactional: boolean; transactional: boolean; note: string | null; created_at: Date }>(`
    select id::text, sender, country, status, wants_transactional, transactional, note, created_at from messaging.sender_ids
    where tenant_id = $1 order by case status when 'approved' then 0 when 'requested' then 1 else 2 end, sender limit 500`, [tenantId])).rows
    .map((r) => ({ id: r.id, sender: r.sender, country: r.country, status: r.status, wantsTransactional: r.wants_transactional,
      transactional: r.transactional, note: r.note, createdAt: r.created_at })));
}
