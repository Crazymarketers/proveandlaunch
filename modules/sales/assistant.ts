/**
 * What the assistant (modules/ai) may read about leads, always inside the caller's business transaction (RLS) and
 * only for leads this person may work: their own, or anyone's for the owner. The ai module never queries sales tables.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { UserError } from "./common";
import { isOptedOut } from "@/modules/privacy/optouts";
import { ownLead } from "./leads";
import * as R from "./repo";
import type { ActivityRow, CompanyRow, LeadRow, Signal } from "./repo";
import { meetingsForLead, type Meeting } from "./meetings";

/** Who is asking, and what they may see: their own leads, the team's, or everyone's for the owner. */
export type Who = { q: Queryable; tenantId: string; userId: string; isOwner: boolean; seesTeam: boolean };
/**
 * The approved playbook for a lead that came from a research list: the objections with their approved answers and the
 * approved messaging lines. Only what marketing approved for sales; nothing about the research itself.
 */
export type LeadPlaybook = { title: string; objections: { objection: string; answer: string }[]; messaging: string[] };
/** One lead with its company, activity, meetings, whether they opted out and its approved playbook: what the AI assistant may read. */
export type LeadFacts = { lead: LeadRow; company: CompanyRow | null; activity: ActivityRow[]; optedOut: boolean; meetings?: Meeting[]; playbook?: LeadPlaybook | null };
/** What hot-lead scoring reads for one lead: the lead, company signals and recent activity. */
export type HotInput = { lead: LeadRow; signals: Signal[]; recent: { kind: string; outcome: string | null; at: Date }[] };

/** One lead with its company and latest activity, or the reason it can't be used. */
export async function leadFacts(c: Who, leadId: string): Promise<LeadFacts | { error: string }> {
  try {
    const lead = (await ownLead(c, leadId, { forWrite: true }))!;
    const found = await R.getCompany(c.q, c.tenantId, lead.companyId);
    return { lead, company: found && R.publicCompany(found), activity: await R.activityFor(c.q, c.tenantId, lead.id, 12), optedOut: await isOptedOut(c.q, { email: lead.email, phone: lead.phone }),
      meetings: await meetingsForLead(c.q, c.tenantId, lead.id), playbook: await playbookForLead(c.q, c.tenantId, lead.id) };
  } catch (e) {
    if (e instanceof UserError) return { error: e.message };
    throw e;
  }
}

/**
 * Research reaches the sales AI (docs/ai-layer-map.md R5): the newest approved playbook of the research list this lead
 * came from, so drafts use the objections and messaging marketing approved. Draft playbooks and lists never count,
 * because only an approved list reaches sales (marketing approves it first).
 */
async function playbookForLead(q: Queryable, tenantId: string, leadId: string): Promise<LeadPlaybook | null> {
  const r = (await q.query<{ title: string; objections: { objection: string; answer: string }[]; messaging: string[] }>(`
    select p.title, p.objections, p.messaging from sales.leads l
    join sales.playbooks p on p.tenant_id = l.tenant_id and p.experiment_id = l.experiment_id
    join sales.lists li on li.id = p.list_id
    where l.tenant_id = $1 and l.id = $2 and l.experiment_id is not null and p.status = 'approved' and li.status = 'approved'
    order by p.approved_at desc nulls last limit 1`, [tenantId, leadId])).rows[0];
  return r ? { title: r.title, objections: r.objections.slice(0, 6), messaging: r.messaging.slice(0, 6) } : null;
}

/** Open leads this person works, with their company signals and the last 14 days of activity, for hot-lead flags. */
export async function openLeadSignals(c: Who): Promise<HotInput[]> {
  const leads = (await R.leads(c.q, c.tenantId, c.seesTeam ? null : c.userId)).filter((l) => l.stage !== "won" && l.stage !== "lost");
  if (!leads.length) return [];
  const since = new Date(Date.now() - 14 * 86400000);
  const ids = leads.map((l) => l.id);
  const acts = (await c.q.query<{ lead_id: string; kind: string; outcome: string | null; at: Date }>(
    "select lead_id, kind, outcome, at from sales.activities where tenant_id = $1 and lead_id = any($2::uuid[]) and at >= $3 order by at desc", [c.tenantId, ids, since])).rows;
  const sig = (await c.q.query<{ id: string; signals: Signal[] }>(
    "select l.id, co.signals from sales.leads l join sales.companies co on co.id = l.company_id where l.tenant_id = $1 and l.id = any($2::uuid[])", [c.tenantId, ids])).rows;
  const signals = new Map(sig.map((r) => [r.id, r.signals ?? []]));
  return leads.map((lead) => ({ lead, signals: signals.get(lead.id) ?? [], recent: acts.filter((a) => a.lead_id === lead.id).map((a) => ({ kind: a.kind, outcome: a.outcome, at: a.at })) }));
}
