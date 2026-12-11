/**
 * The Sales Floor queue (handoff screen 3.5): the open leads a person can work now, sorted by a rule-based priority, and
 * fresh companies from their saved signal searches that aren't leads yet. A salesperson sees their own leads and searches;
 * the owner sees the whole team's leads and their own searches. Read-only; the screen's actions use the existing commands.
 */

import "server-only";
import { isSeller, type Actor } from "@/modules/identity/permissions";
import { ok, run, type Result } from "./common";
import { teamSellers, workLeads, type WorkLead } from "./workspace";

/** Which queue tab a lead belongs to (a lead can be in several). */
export type FloorTab = "ready" | "new" | "enriching" | "review" | "follow" | "mine" | "unassigned";
/** The Sales Floor's tabs, in the order drawn. */
export const FLOOR_TABS: [FloorTab, string][] = [["ready", "Ready to Call"], ["new", "New Signals"], ["enriching", "Enriching"], ["review", "Needs Review"], ["follow", "Follow-ups Due"], ["mine", "My Leads"], ["unassigned", "Unassigned"]];

/** One lead in the queue, with its score and the reasons for it. */
export type FloorLead = WorkLead & { score: number; why: string; tabs: FloorTab[] };
/** A company from a saved signal search that nobody has turned into a lead yet. */
export type FloorSignal = { companyId: string; company: string; industry: string; city: string; why: string; foundAt: Date; search: string };

const DAY = 86_400_000;

/**
 * Priority 0–99, explained in words: a fresh signal, a good last outcome, a reply waiting, a follow-up due and a phone
 * number we can call raise it; an old untouched lead or a "wrong fit" lowers it. Illustrative weights, the same for everyone.
 */
export function priority(l: WorkLead, now = Date.now()): { score: number; why: string } {
  let s = 40;
  const why: string[] = [];
  const sig = l.signals[0];
  const sigAt = sig?.when ? Date.parse(sig.when) : NaN;
  if (sig && Number.isFinite(sigAt) && now - sigAt < 3 * DAY) { s += 20; why.push("fresh signal"); } else if (sig) { s += 8; why.push("signal on file"); }
  if (l.lastReplyAt && (!l.lastTouchAt || +l.lastReplyAt > +l.lastTouchAt)) { s += 18; why.push("reply waiting"); }
  if (l.lastOutcome === "interested") { s += 15; why.push("said they’re interested"); }
  if (l.lastOutcome === "not_now") { s -= 5; }
  if (l.lastOutcome === "wrong_fit") { s -= 30; why.push("last outcome wrong fit"); }
  if (l.nextAt && +l.nextAt <= now + DAY) { s += 10; why.push("follow-up due"); }
  if (l.phone && !l.phoneDnc) s += 5; else why.push("no callable number yet");
  if (!l.lastTouchAt && now - +l.createdAt > 7 * DAY) { s -= 10; why.push("untouched for a week"); }
  return { score: Math.max(1, Math.min(99, s)), why: why.length ? `Ranked for: ${why.join(" · ")}` : "Ranked for: open lead" };
}

/** The queue and the signal companies for this person. */
export function floor(actor: Actor): Promise<Result<{ leads: FloorLead[]; signals: FloorSignal[]; ownerId: string | null; sellers: { id: string; name: string }[] }>> {
  return run(actor, "sales.workspace", async (c) => {
    const who = { q: c.q, tenantId: c.tenantId, userId: c.userId, isOwner: c.isOwner, seesTeam: c.seesTeam };
    const leads = await workLeads(who);
    const sellers = await teamSellers(who);
    const ownerId = sellers.find((s) => s.role === "owner")?.id ?? null;
    const hasReps = sellers.some((s) => isSeller(s.role));
    const endOfDay = new Date(); endOfDay.setHours(23, 59, 59, 999);
    const out: FloorLead[] = leads.map((l) => {
      const tabs: FloorTab[] = [];
      const callable = !!l.phone && !l.phoneDnc && !l.optedOut;
      if (l.optedOut || l.phoneDnc || l.lastOutcome === "wrong_fit") tabs.push("review");
      else if (!l.phone) tabs.push("enriching");
      else tabs.push("ready");
      if (l.signals.length && (l.stage === "new" || Date.now() - +l.createdAt < 7 * DAY)) tabs.push("new");
      if (l.nextAt && +l.nextAt <= +endOfDay) tabs.push("follow");
      if (l.ownerId === c.userId) tabs.push("mine");
      if (c.isOwner && hasReps && l.ownerId === ownerId) tabs.push("unassigned");
      const p = priority(l);
      return { ...l, score: callable ? p.score : Math.min(p.score, 30), why: p.why, tabs };
    }).sort((a, b) => b.score - a.score);
    const known = new Set(leads.map((l) => l.companyId));
    const sig = (await c.q.query<{ company_id: string; name: string; industry: string; city: string; why: string; found_at: Date; search: string }>(`
      select m.company_id, co.name, co.industry, co.city, m.why, m.found_at, s.name search
      from sales.saved_search_matches m join sales.saved_searches s on s.id = m.search_id join sales.companies co on co.id = m.company_id
      where m.tenant_id = $1 and s.created_by = $2 and not m.baseline and m.found_at > now() - interval '14 days'
      order by m.found_at desc limit 40`, [c.tenantId, c.userId])).rows;
    const signals = sig.filter((r) => !known.has(r.company_id)).map((r) => ({ companyId: r.company_id, company: r.name, industry: r.industry, city: r.city, why: r.why, foundAt: r.found_at, search: r.search }));
    return ok({ leads: out, signals, ownerId, sellers: sellers.map((s) => ({ id: s.id, name: s.name })) });
  });
}
