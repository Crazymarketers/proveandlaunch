/**
 * Emails sent on the platform's own sequence account, lent to a business by the super admin (pricing review
 * 2026-12-05). The platform pays the sequencer for every email, so the business is charged `sequence_emails` credits per
 * EMAILS_PER_CHARGE emails. A business that connected its own sequencer account pays the sequencer itself and is never
 * charged here.
 *
 * Emails are counted per business as they are reported (webhook or polling, each event once: callers count only after
 * claiming the event). Whole blocks of 10 are charged as soon as the balance allows; what can't be paid yet stays
 * counted and is charged with the next email after a top-up. Sending is never blocked here: the sequencer has already
 * sent the email by the time we hear about it.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import * as Ledger from "@/modules/billing/ledger";

/** Emails per `sequence_emails` charge on the lent platform account (pricing review 2026-12-05). */
export const EMAILS_PER_CHARGE = 10;
const DEFAULT_CREDITS = 1;

/** True when this business sends through the platform's lent account for this provider (not its own connection). */
export async function usesLentAccount(q: Queryable, providerKey: string, tenantId: string): Promise<boolean> {
  const r = await q.query<{ lent: boolean }>(`select exists (select 1 from integrations.outreach_platform_access where tenant_id = $1 and provider_key = $2)
      and not exists (select 1 from integrations.tenant_connections where tenant_id = $1 and provider_key = $2 and status = 'active') lent`, [tenantId, providerKey]);
  return !!r.rows[0]?.lent;
}

/** Counts one sent email for a business on the lent account and charges any whole blocks of 10. Returns credits charged. */
export async function countLentEmail(q: Queryable, providerKey: string, tenantId: string): Promise<number> {
  if (!(await usesLentAccount(q, providerKey, tenantId))) return 0;
  const row = (await q.query<{ emails_unbilled: number }>(`insert into integrations.outreach_usage(tenant_id, provider_key, emails_unbilled, emails_total) values ($1, $2, 1, 1)
    on conflict (tenant_id, provider_key) do update set emails_unbilled = integrations.outreach_usage.emails_unbilled + 1,
      emails_total = integrations.outreach_usage.emails_total + 1, updated_at = now()
    returning emails_unbilled`, [tenantId, providerKey])).rows[0];
  const blocks = Math.floor(row.emails_unbilled / EMAILS_PER_CHARGE);
  if (!blocks) return 0;
  const { priceBook } = await import("@/modules/admin/console"); // loaded when needed: the console reads the integrations registry
  const each = Math.max(0, Math.ceil((await priceBook(q)).ops.find((o) => o.key === "sequence_emails")?.credits ?? DEFAULT_CREDITS));
  const affordable = each ? Math.min(blocks, Math.floor((await Ledger.balance(q, tenantId)) / each)) : blocks;
  if (!affordable) return 0;
  const credits = affordable * each;
  if (credits) await Ledger.addEntry(q, { tenantId, delta: -credits, reason: `Sequence emails on the shared account: ${affordable * EMAILS_PER_CHARGE}`, kind: "usage",
    actorUserId: null, op: "sequence_emails", units: affordable });
  await q.query("update integrations.outreach_usage set emails_unbilled = emails_unbilled - $3 where tenant_id = $1 and provider_key = $2",
    [tenantId, providerKey, affordable * EMAILS_PER_CHARGE]);
  return credits;
}
