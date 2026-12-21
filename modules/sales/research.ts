/**
 * Research → sales. When the marketing lead sends an experiment's buyer profile (research.buyer_profile.approved), this
 * module builds a draft buyer list from it (searches through the integrations contract, cache-first, nothing revealed)
 * and a draft playbook (the experiment's objections, a suggested answer for each, messaging lines). The lead reviews,
 * edits and approves both; only then do they reach salespeople. Draft lists and playbooks are hidden from the sales
 * role by row-level security as well as here.
 *
 * Sales → learning. For every lead that came from a research list, what happens on it (calls, emails, replies, meetings,
 * outcome tags, stage changes, wins and losses) is published as sales.lead_signal with the experiment id, and what the
 * customer said when a rep tagged an outcome as sales.objection_heard, cleaned. Learning never reads sales tables.
 */
import "server-only";
import { z } from "zod";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import * as Data from "@/modules/integrations/prospects";
import { priceBook } from "@/modules/admin/price-book";
import { registerConsumer } from "@/shared/events/consume";
import type { DeliveredEvent } from "@/shared/events/contracts";
import { publish } from "@/shared/events/outbox";
import type { Queryable } from "@/shared/db/client";
import { Id, log, ok, refuse, run, writable, type Ctx, type Meta, type Result } from "./common";
import * as R from "./repo";
import { cleanPhrase } from "./phrases";

/** Outbox consumer name for turning research buyer profiles into prospect lists. */
export const RESEARCH_LIST_CONSUMER = "sales.research-profiles";
/** Consumer name for attributing sales signals to the experiment a lead came from. */
export const SIGNAL_CONSUMER = "sales.experiment-signals";
/** Companies on a draft list, and how many of them get their people looked up (a free search, never a reveal). */
export const DRAFT_COMPANIES = 40;
/** How many companies on a draft list get their people looked up. */
export const DRAFT_PEOPLE_COMPANIES = 25;

// ---------- Building the draft (event consumer) ----------

const words = (s: string) => s.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3);
/** A person fits the profile when their title shares a word with one of its job titles ("Practice manager" ~ "Office manager"). */
const titleFits = (title: string, titles: string[]) => {
  const t = new Set(words(title));
  return titles.some((x) => words(x).some((w) => t.has(w)));
};

async function receipt(q: Queryable, tenantId: string, eventId: number, consumer: string): Promise<boolean> {
  return ((await q.query("insert into sales.event_receipts(tenant_id, event_id, consumer) values ($1,$2,$3) on conflict do nothing", [tenantId, eventId, consumer])).rowCount ?? 0) > 0;
}

async function buildDraft(q: Queryable, e: DeliveredEvent<"research.buyer_profile.approved">): Promise<void> {
  const tenantId = e.tenantId!;
  if (!(await receipt(q, tenantId, e.id, RESEARCH_LIST_CONSUMER))) return;
  const { experimentId, profile, playbook } = e.payload;
  // Sent twice for one experiment: the open draft stays as it is.
  const open = await q.query("select 1 from sales.lists where tenant_id = $1 and experiment_id = $2 and status = 'draft'", [tenantId, experimentId]);
  if (open.rowCount) return;
  const by = e.actorUserId;
  const found = await Data.searchForProfile(q, profile, { maxCompanies: DRAFT_COMPANIES });
  const blocked = await R.suppressedValues(q, tenantId);
  const keep = found.companies.filter((h) => !h.website || !blocked.has(h.website.toLowerCase()));
  const rows = await R.upsertCompanies(q, tenantId, keep);
  const day = e.occurredAt.toISOString().slice(0, 10);
  let name = `Research buyers ${day}`;
  for (let i = 2; await R.listNameTaken(q, tenantId, name); i++) name = `Research buyers ${day} (${i})`;
  const why = [`Built from a research buyer profile: ${profile.jobTitles.slice(0, 3).join(", ")}`,
    found.unmatched.length ? `Not matched: ${found.unmatched.slice(0, 4).join(", ")}` : "",
    found.signals === "not_available" ? "Hiring signals not available for this business" : ""].filter(Boolean).join(". ").slice(0, 300);
  const listId = (await q.query<{ id: string }>(`insert into sales.lists(tenant_id, name, why, source, created_by, status, experiment_id)
    values ($1,$2,$3,'research',$4,'draft',$5) returning id`, [tenantId, name, why, by, experimentId])).rows[0].id;
  let people = 0;
  for (const [i, co] of rows.entries()) {
    let added = 0;
    if (i < DRAFT_PEOPLE_COMPANIES) {
      try {
        const hits = await Data.findContacts(q, co.ref);
        const fit = hits.filter((p) => titleFits(p.title, profile.jobTitles));
        for (const h of fit) await R.upsertContact(q, tenantId, co.id, h);
        await R.markPeopleChecked(q, tenantId, co.id);
        const refs = new Set(fit.map((h) => h.ref));
        for (const p of (await R.contactsFor(q, tenantId, co.id)).filter((x) => refs.has(x.ref)))
          if (await R.addMember(q, tenantId, listId, co.id, p.id, by as string)) { added++; people++; }
      } catch (err) { if (!(err instanceof Data.ProviderUnavailable)) throw err; }
    }
    if (!added) await R.addMember(q, tenantId, listId, co.id, null, by as string);
  }
  // The playbook starts from what the research found: each objection with the advice that answers it best.
  const recs = playbook.recommendations;
  const objections = playbook.objections.slice(0, 6).map((o, i) => ({
    objection: o.label.slice(0, 200),
    answer: (recs.find((r) => r.change.toLowerCase().includes(o.label.toLowerCase().slice(0, 12)))?.change ?? recs[i]?.change ?? o.detail).slice(0, 600),
  }));
  const messaging = recs.slice(0, 4).map((r) => r.change.slice(0, 300));
  // Who to target, for the sales Playbook panel: plain words only (no signals, scores or anything about the research run).
  const buyer: BuyerProfile = { industries: profile.industries.slice(0, 10), companySize: profile.companySize.label.slice(0, 40),
    locations: profile.locations.slice(0, 10), jobTitles: profile.jobTitles.slice(0, 15) };
  await q.query(`insert into sales.playbooks(tenant_id, experiment_id, list_id, title, objections, messaging, buyer_profile) values ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, experimentId, listId, `Playbook for ${name}`.slice(0, 120), JSON.stringify(objections), JSON.stringify(messaging), JSON.stringify(buyer)]);
  await publish(q, { type: "prospect_list.drafted", payload: { listId, experimentId, companies: rows.length, people } });
}

// ---------- The marketing lead's review ----------

/** Runs a review command for someone with `perm`, inside their business. Reuses the sales command wrapper. */
const review = <T>(actor: Actor, fn: (c: Ctx) => Promise<Result<T>>) => run(actor, "marketing.approve", fn);

/** A draft list built from an approved buyer profile. */
export type ResearchListSummary = { listId: string; experimentId: string; name: string; companies: number; people: number; createdAt: Date };
/** Draft research lists waiting for the marketing lead (the approvals inbox reads this). */
export function pendingResearchLists(actor: Actor): Promise<Result<ResearchListSummary[]>> {
  return review(actor, async (c) => ok((await c.q.query<{ id: string; experiment_id: string; name: string; created_at: Date; companies: number; people: number }>(`
    select l.id, l.experiment_id, l.name, l.created_at,
      (select count(distinct m.company_id) from sales.list_members m where m.list_id = l.id)::int companies,
      (select count(*) from sales.list_members m where m.list_id = l.id and m.contact_id is not null)::int people
    from sales.lists l where l.tenant_id = $1 and l.status = 'draft' order by l.created_at desc`, [c.tenantId])).rows
    .map((r) => ({ listId: r.id, experimentId: r.experiment_id, name: r.name, companies: r.companies, people: r.people, createdAt: r.created_at }))));
}

/** An objection and the suggested answer. */
export type PlaybookEntry = { objection: string; answer: string };
/** A draft research list for the marketing lead to review: companies, people and the draft playbook. */
export type ResearchListDetail = {
  list: { id: string; name: string; why: string; status: "draft" | "approved"; experimentId: string };
  /** Names and titles only: emails and phones stay hidden until someone reveals them, cost shown first. */
  members: { companyId: string; company: string; city: string; sizeBand: string; why: string; contactId: string | null; name: string | null; title: string | null }[];
  playbook: { id: string; status: "draft" | "approved"; objections: PlaybookEntry[]; messaging: string[] };
  /** Credits it would cost to reveal every email on the list, from the price book. Nothing is spent by approving. */
  revealCredits: number;
};

async function researchList(c: Ctx, listId: string) {
  const id = Id("That list no longer exists.").safeParse(listId);
  if (!id.success) return null;
  return (await c.q.query<{ id: string; name: string; why: string; status: "draft" | "approved"; experiment_id: string }>(
    "select id, name, why, status, experiment_id from sales.lists where tenant_id = $1 and id = $2 and experiment_id is not null", [c.tenantId, id.data])).rows[0] ?? null;
}
type PlaybookDb = { id: string; status: "draft" | "approved"; objections: PlaybookEntry[]; messaging: string[]; list_id: string; title: string; approved_at: Date | null };
const playbookOf = async (c: Ctx, listId: string) =>
  (await c.q.query<PlaybookDb>("select id, status, objections, messaging, list_id, title, approved_at from sales.playbooks where tenant_id = $1 and list_id = $2", [c.tenantId, listId])).rows[0] ?? null;

/** One draft research list (marketing.approve). */
export function researchListDetail(actor: Actor, listId: string): Promise<Result<ResearchListDetail | null>> {
  return review(actor, async (c) => {
    const l = await researchList(c, listId);
    if (!l) return ok(null);
    const members = (await c.q.query<{ company_id: string; company: string; city: string; size_band: string; signals: R.Signal[]; contact_id: string | null; name: string | null; title: string | null }>(`
      select m.company_id, co.name company, co.city, co.size_band, co.signals, m.contact_id, ct.name, ct.title
      from sales.list_members m join sales.companies co on co.id = m.company_id left join sales.contacts ct on ct.id = m.contact_id
      where m.tenant_id = $1 and m.list_id = $2 order by co.name, ct.name nulls last`, [c.tenantId, l.id])).rows
      .map((r) => ({ companyId: r.company_id, company: r.company, city: r.city, sizeBand: r.size_band, why: r.signals?.[0]?.text ?? "", contactId: r.contact_id, name: r.name, title: r.title }));
    const pb = (await playbookOf(c, l.id))!;
    const price = (await priceBook(c.q)).ops.find((o) => o.key === "lookup")?.credits ?? 1;
    return ok({
      list: { id: l.id, name: l.name, why: l.why, status: l.status, experimentId: l.experiment_id },
      members, playbook: { id: pb.id, status: pb.status, objections: pb.objections, messaging: pb.messaging },
      revealCredits: members.filter((m) => m.contactId).length * price,
    });
  });
}

const Line = (max: number, what: string) => z.string().trim().min(1, `${what} can’t be empty.`).max(max, `Keep ${what.toLowerCase()} under ${max} characters.`);
const PlaybookInput = z.object({
  playbookId: z.string().uuid("That playbook no longer exists."),
  objections: z.array(z.object({ objection: Line(200, "The objection"), answer: Line(600, "The answer") }).strict()).max(10, "Up to 10 objections."),
  messaging: z.array(Line(300, "A message")).max(10, "Up to 10 messages."),
}).strict();

/** The marketing lead edits the draft playbook's answers and approved messaging. Approved playbooks are final here. */
export function updatePlaybook(actor: Actor, meta: Meta, input: z.input<typeof PlaybookInput>): Promise<Result<undefined>> {
  return review(actor, async (c) => {
    await writable(c);
    const i = PlaybookInput.parse(input);
    const pb = (await c.q.query<{ id: string; status: string; list_id: string }>("select id, status, list_id from sales.playbooks where tenant_id = $1 and id = $2 for update", [c.tenantId, i.playbookId])).rows[0];
    if (!pb) return refuse("That playbook no longer exists.");
    if (pb.status === "approved") refuse("This playbook is already approved and with sales.");
    await c.q.query("update sales.playbooks set objections = $3, messaging = $4, updated_at = now() where tenant_id = $1 and id = $2",
      [c.tenantId, pb.id, JSON.stringify(i.objections), JSON.stringify(i.messaging)]);
    await log(c, meta, { action: "playbook.edited", targetType: "playbook", targetId: pb.id, label: "Edited a research playbook", after: `${i.objections.length} objections, ${i.messaging.length} messages` });
    return ok(undefined, "Playbook saved");
  });
}

/** Takes a company (and its people) off a draft research list. */
export function removeFromResearchList(actor: Actor, meta: Meta, input: { listId: string; companyId: string }): Promise<Result<undefined>> {
  return review(actor, async (c) => {
    await writable(c);
    const l = await researchList(c, input.listId);
    if (!l) return refuse("That list no longer exists.");
    if (l.status !== "draft") refuse("This list is already approved and with sales.");
    const co = Id("That company isn’t on the list.").parse(input.companyId);
    const r = await c.q.query("delete from sales.list_members where tenant_id = $1 and list_id = $2 and company_id = $3", [c.tenantId, l.id, co]);
    if (!r.rowCount) refuse("That company isn’t on the list.");
    await log(c, meta, { action: "prospect_list.research_removed", targetType: "list", targetId: l.id, label: `Removed a company from “${l.name}”`, after: `${r.rowCount} removed` });
    return ok(undefined, "Removed from the list");
  });
}

/** The marketing lead approves a draft research list and its playbook: both reach sales. Nothing is revealed or charged. */
export function approveResearchList(actor: Actor, meta: Meta, listId: string): Promise<Result<undefined>> {
  return review(actor, async (c) => {
    await writable(c);
    const l = await researchList(c, listId);
    if (!l) return refuse("That list no longer exists.");
    if (l.status !== "draft") refuse("This list is already approved.");
    const empty = !(await c.q.query("select 1 from sales.list_members where tenant_id = $1 and list_id = $2 limit 1", [c.tenantId, l.id])).rowCount;
    if (empty) refuse("This list has no companies left. Send the buyer profile again from the experiment, or remove the list.");
    await c.q.query("update sales.lists set status = 'approved', approved_by = $3, approved_at = now() where tenant_id = $1 and id = $2", [c.tenantId, l.id, c.userId]);
    await c.q.query("update sales.playbooks set status = 'approved', approved_by = $3, approved_at = now(), updated_at = now() where tenant_id = $1 and list_id = $2", [c.tenantId, l.id, c.userId]);
    await publish(c.q, { type: "prospect_list.approved", payload: { listId: l.id, experimentId: l.experiment_id } });
    await log(c, meta, { action: "prospect_list.research_approved", targetType: "list", targetId: l.id, label: `Approved “${l.name}” and its playbook for sales` });
    return ok(undefined, `“${l.name}” and its playbook are now with sales`);
  });
}

/** A playbook sales can use. No experiment, model or score. */
export type ApprovedPlaybook = { id: string; listId: string; listName: string; title: string; objections: PlaybookEntry[]; messaging: string[]; approvedAt: Date | null };
/** Approved playbooks for everyone in the business. No experiment, model or score: sales gets no research data. */
export function approvedPlaybooks(actor: Actor): Promise<Result<ApprovedPlaybook[]>> {
  return run(actor, "playbooks.read", async (c) => ok((await c.q.query<PlaybookDb & { list_name: string }>(`
    select p.id, p.status, p.objections, p.messaging, p.list_id, p.title, p.approved_at, l.name list_name
    from sales.playbooks p join sales.lists l on l.id = p.list_id
    where p.tenant_id = $1 and p.status = 'approved' and l.status = 'approved' order by p.approved_at desc nulls last`, [c.tenantId])).rows
    .map((r) => ({ id: r.id, listId: r.list_id, listName: r.list_name, title: r.title, objections: r.objections, messaging: r.messaging, approvedAt: r.approved_at }))));
}

/** The buyer profile a research run produced. */
export type BuyerProfile = { industries: string[]; companySize: string; locations: string[]; jobTitles: string[] };
/** A playbook with its buyer profile, for the research panel. */
export type PanelPlaybook = { id: string; listId: string; listName: string; title: string; buyerProfile: BuyerProfile; objections: PlaybookEntry[]; messaging: string[]; approvedAt: Date | null };
const EMPTY_PROFILE: BuyerProfile = { industries: [], companySize: "", locations: [], jobTitles: [] };

/**
 * The Playbook panel on a lead and on the lists page: who to target, top objections with suggested answers, and approved
 * messaging, from approved playbooks only. A lead or list that came from research shows its own playbook; otherwise every
 * approved playbook. Nothing about the research itself (experiment, model, scores) is returned. Salespeople see only their
 * own leads (row-level security), so a lead id they don't own finds nothing.
 */
export function playbookPanel(actor: Actor, at: { leadId?: string; listId?: string }): Promise<Result<PanelPlaybook[]>> {
  return run(actor, "playbooks.read", async (c) => {
    const isId = (x?: string) => !!x && /^[0-9a-f-]{36}$/i.test(x);
    if ((at.leadId && !isId(at.leadId)) || (at.listId && !isId(at.listId))) return ok([]);
    let filter = "", args: unknown[] = [c.tenantId];
    if (at.listId) { filter = "and p.list_id = $2"; args = [c.tenantId, at.listId]; }
    else if (at.leadId) {
      const e = (await c.q.query<{ e: string | null }>("select experiment_id e from sales.leads where tenant_id = $1 and id = $2", [c.tenantId, at.leadId])).rows[0];
      if (!e) return ok([]);
      if (e.e) { filter = "and p.experiment_id = $2"; args = [c.tenantId, e.e]; }
    }
    const rows = (await c.q.query<PlaybookDb & { list_name: string; buyer_profile: Partial<BuyerProfile> }>(`
      select p.id, p.status, p.objections, p.messaging, p.list_id, p.title, p.approved_at, p.buyer_profile, l.name list_name
      from sales.playbooks p join sales.lists l on l.id = p.list_id
      where p.tenant_id = $1 and p.status = 'approved' and l.status = 'approved' ${filter} order by p.approved_at desc nulls last limit 20`, args)).rows;
    return ok(rows.map((r) => ({ id: r.id, listId: r.list_id, listName: r.list_name, title: r.title, buyerProfile: { ...EMPTY_PROFILE, ...r.buyer_profile },
      objections: r.objections, messaging: r.messaging, approvedAt: r.approved_at })));
  });
}

// ---------- Sales → learning (event consumer) ----------

type SignalKind = DeliveredEvent<"sales.lead_signal">["payload"]["kind"];
const SIGNAL_TYPES = ["lead.created", "call.logged", "call.completed", "email.sent", "email.replied", "meeting.booked", "outcome.tagged", "lead.stage_changed", "deal.won", "deal.lost"] as const;

function kindsOf(e: DeliveredEvent): { kind: SignalKind; outcome?: string | null; stage?: string | null; valueCents?: number | null }[] {
  const p = e.payload as Record<string, unknown>;
  switch (e.type) {
    case "lead.created": return [{ kind: "lead_added" }];
    // A result code says plainly whether anyone was reached; without one, an outcome tag means a conversation happened.
    case "call.logged": return [{ kind: "call_made" }, ...(p.result === "reached" || (!p.result && p.outcome && p.outcome !== "none") ? [{ kind: "call_connected" as const }] : [])];
    case "call.completed": return [{ kind: "call_made" }, ...((p.durationSec as number) > 0 ? [{ kind: "call_connected" as const }] : [])];
    case "email.sent": return [{ kind: "email_sent" }];
    case "email.replied": return [{ kind: "email_replied" }];
    case "meeting.booked": return [{ kind: "meeting_booked" }];
    case "outcome.tagged": return [{ kind: "outcome_tagged", outcome: p.tag as string }];
    case "lead.stage_changed": return [{ kind: "stage_changed", stage: p.to as string }];
    case "deal.won": return [{ kind: "deal_won", valueCents: Math.round(Number(p.value ?? 0) * 100) }];
    case "deal.lost": return [{ kind: "deal_lost" }];
    default: return [];
  }
}
const leadIdOf = (e: DeliveredEvent) => {
  const p = e.payload as Record<string, unknown>;
  return (e.type === "deal.won" || e.type === "deal.lost" ? p.dealId : p.leadId) as string | null;
};

async function attribute(q: Queryable, e: DeliveredEvent): Promise<void> {
  const tenantId = e.tenantId!;
  const leadId = leadIdOf(e);
  if (!leadId || !/^[0-9a-f-]{36}$/i.test(leadId)) return;
  const l = (await q.query<{ experiment_id: string | null; industry: string; size_band: string; name: string; company: string }>(`
    select l.experiment_id, co.industry, co.size_band, ct.name, co.name company from sales.leads l
    join sales.companies co on co.id = l.company_id join sales.contacts ct on ct.id = l.contact_id
    where l.tenant_id = $1 and l.id = $2`, [tenantId, leadId])).rows[0];
  if (!l?.experiment_id) return;
  if (!(await receipt(q, tenantId, e.id, SIGNAL_CONSUMER))) return;
  const segment = [l.industry, l.size_band].filter(Boolean).join(" · ").slice(0, 160);
  const at = e.occurredAt.toISOString();
  for (const k of kindsOf(e)) {
    await publish(q, { type: "sales.lead_signal", payload: { experimentId: l.experiment_id, leadId, kind: k.kind, outcome: (k.outcome ?? null) as never, stage: k.stage ?? null, valueCents: k.valueCents ?? null, segment, at } });
  }
  if (e.type === "outcome.tagged") {
    const tag = (e.payload as { tag: string }).tag;
    // The rep's note on the activity they tagged: what the customer said. Cleaned before it leaves sales.
    const note = (await q.query<{ notes: string }>("select notes from sales.activities where tenant_id = $1 and lead_id = $2 and outcome = $3 order by at desc, id desc limit 1",
      [tenantId, leadId, tag])).rows[0]?.notes ?? "";
    const phrase = cleanPhrase(note, [l.name, l.company]);
    if (phrase) await publish(q, { type: "sales.objection_heard", payload: { experimentId: l.experiment_id, leadId, outcome: tag as never, phrase, segment, at } });
  }
}

registerConsumer({ name: RESEARCH_LIST_CONSUMER, types: ["research.buyer_profile.approved"], handle: (q, e) => buildDraft(q, e as DeliveredEvent<"research.buyer_profile.approved">) });
registerConsumer({ name: SIGNAL_CONSUMER, types: [...SIGNAL_TYPES], handle: attribute });

/** For the marketing approvals inbox: the same permission check, for screens that need to know before showing a button. */
export const canReviewResearchLists = (actor: Actor) => { try { assertCan(actor, "marketing.approve", { tenantId: actor.tenantId }); return true; } catch { return false; } };
