/**
 * The sales half of "Export everything" (Settings → Your data): what a business keeps if it leaves. Separate from the
 * screens' reads because it returns every row, never a page of them.
 */

import "server-only";
import type { Queryable } from "@/shared/db/client";
import { userNames } from "@/platform/identity";
import { optedOutPeople } from "@/platform/privacy";
import { CALL_RESULT_LABEL, KIND_LABEL, OUTCOME_LABEL, STAGE_LABEL, type CallResult, type Outcome, type Stage } from "./leads";

/** One person the business works with or paid to reveal, with their deal if they have one. */
export type ExportContact = { account: string; contact: string; email: string; phone: string; deal: string; stage: string; value: string; doNotContact: string };
/** One call, note, email, meeting or text on a lead's timeline. */
export type ExportActivity = { at: Date; contact: string; account: string; what: string; callResult: string; outcome: string; notes: string; by: string };

/**
 * Every lead and revealed contact, and every timeline entry, for the caller's business. People only seen in a search
 * are left out: they were never bought, so all we hold is a partner's masked record. The caller has checked that this
 * person may export (business.settings) and audits it.
 */
export async function exportBook(q: Queryable, tenantId: string): Promise<{ contacts: ExportContact[]; activity: ExportActivity[] }> {
  const people = (await q.query<{ account: string; contact: string; email: string | null; phone: string | null; stage: Stage | null; value_cents: string | null }>(`
    select co.name account, ct.name contact, ct.email, ct.phone, l.stage, l.value_cents
    from sales.contacts ct join sales.companies co on co.id = ct.company_id left join sales.leads l on l.contact_id = ct.id and l.tenant_id = ct.tenant_id
    where ct.tenant_id = $1 and (l.id is not null or ct.revealed_at is not null) order by co.name, ct.name, ct.id`, [tenantId])).rows;
  const acts = (await q.query<{ at: Date; contact: string; account: string; kind: string; call_result: CallResult | null; outcome: Outcome | null; notes: string; user_id: string | null }>(`
    select a.at, ct.name contact, co.name account, a.kind, a.call_result, a.outcome, a.notes, a.user_id
    from sales.activities a join sales.leads l on l.id = a.lead_id join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id
    where a.tenant_id = $1 order by a.at desc, a.id desc`, [tenantId])).rows;
  // Marked in the file, because whatever the business loads it into won't know who asked not to be contacted.
  const stopped = await optedOutPeople(q, people);
  const names = await userNames(q, [...new Set(acts.flatMap((a) => (a.user_id ? [a.user_id] : [])))]);
  return {
    contacts: people.map((p, i) => ({ account: p.account, contact: p.contact, email: p.email ?? "", phone: p.phone ?? "", deal: p.stage ? `${p.contact} · ${p.account}` : "",
      stage: p.stage ? STAGE_LABEL[p.stage] : "", value: p.stage ? (Number(p.value_cents) / 100).toFixed(2) : "", doNotContact: stopped.has(i) ? "Yes" : "" })),
    activity: acts.map((a) => ({ at: a.at, contact: a.contact, account: a.account, what: KIND_LABEL[a.kind] ?? a.kind, callResult: a.call_result ? CALL_RESULT_LABEL[a.call_result] : "",
      outcome: a.outcome ? OUTCOME_LABEL[a.outcome] : "", notes: a.notes, by: a.user_id ? names.get(a.user_id) ?? "Former team member" : "Automatic" })),
  };
}
