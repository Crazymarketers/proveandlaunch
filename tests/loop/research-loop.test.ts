import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import * as Sales from "@/products/launch/sales";
import * as Ads from "@/products/launch/ads";
import * as Learning from "@/products/prove/learning";
import * as Marketing from "@/products/launch/marketing";
import { setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { dispatchEvents } from "@/shared/events/consume";
import { publish } from "@/shared/events/outbox";
import { withPlatform, withSystem } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, acceptDisclaimer, makeTenant, makeUser, seedPriceBook } from "../helpers/fixtures";
import { runToComplete } from "../helpers/research";

/**
 * The research → sales → learning loop, end to end with the mock engine and the demo prospect data:
 * send buyer profile → draft list and playbook → approve → rep sells → learning aggregates → calibration → grounding.
 */
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = (r: { ok: boolean; error?: string }): string => { if (r.ok) throw new Error("expected a refusal"); return r.error!; };

const INPUT = {
  modelType: "buyer_panel" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.",
  audience: { description: "Owners and office managers of independent dental clinics", industries: ["Dental clinics"], locations: ["Texas"], jobTitles: ["Owner", "Practice manager"], companySizes: ["11-50"] },
  inputs: { options: ["$99 a month", "$899 a year"], segments: ["Dental clinics 11–50 staff", "Dental clinics 1–10 staff"], personaCount: 10, rounds: 2 },
};

let t: string, o: string;
let owner: Actor, mlead: Actor, rep: Actor, rep2: Actor, otherOwner: Actor, otherLead: Actor, admin: Actor;
let clock: { t: number };

async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason) values ($1, 5000, 'seed')", [id]);
  return id;
}
async function drain() {
  for (let i = 0; i < 20; i++) { const r = await dispatchEvents(500); if (!r.applied && !r.failed) return; }
}
async function completedExperiment(actor: Actor = mlead, input: Record<string, unknown> = INPUT) {
  const id = ok(await Research.createExperiment(actor, meta, input as never)).experimentId;
  await runToComplete(actor, meta, id, clock, actor.role === "marketing_member" ? mlead : actor);
  expect(ok(await Research.getStatus(actor, id)).status).toBe("complete");
  await drain();
  return id;
}
async function draftFor(experimentId: string, actor: Actor = mlead) {
  ok(await Research.sendBuyerProfile(actor, meta, experimentId));
  await drain();
  const pending = ok(await Sales.pendingResearchLists(actor));
  const l = pending.find((p) => p.experimentId === experimentId);
  expect(l).toBeTruthy();
  return l!;
}
/** A rep makes leads from the approved list's people (each lead owned by that rep). */
async function leadsFrom(listId: string, who: Actor, n: number) {
  const m = ok(await Sales.listMembers(who, listId))!;
  const people = m.members.filter((x) => x.contactId && !x.leadId).slice(0, n);
  const ids: string[] = [];
  for (const p of people) ids.push(ok(await Sales.createLead(who, meta, { contactId: p.contactId! })).leadId);
  return ids;
}

/**
 * The demo data has only ten dental-clinic people in Texas, so bigger samples are added straight to the database: a company,
 * a person and a lead from the research list, owned by `who`, as if the rep had made them.
 */
async function extraLeads(experimentId: string, who: Actor, n: number) {
  const ids: string[] = [];
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    for (let i = 0; i < n; i++) {
      const tag = randomUUID().slice(0, 8);
      const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry, city, staff, size_band) values ($1, $2, $3, 'Dental clinics', 'Austin, TX', 20, '11–50') returning id", [who.tenantId, "x-" + tag, "Clinic " + tag])).rows[0].id;
      const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title) values ($1, $2, $3, $4, 'Owner') returning id", [who.tenantId, co, "xp-" + tag, "Person " + tag])).rows[0].id;
      ids.push((await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, source, experiment_id) values ($1, $2, $3, $4, 'research', $5) returning id", [who.tenantId, ct, co, who.userId, experimentId])).rows[0].id);
    }
  });
  await withSystem(who.tenantId!, async (q) => { for (const leadId of ids) await publish(q, { type: "lead.created", payload: { leadId, source: "research" } }); });
  return ids;
}

beforeAll(async () => {
  await seedPriceBook();
  t = await business("Loop Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  mlead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  o = await business("Other Loop Co");
  otherOwner = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
  otherLead = { userId: await makeUser(o, "marketing_lead"), tenantId: o, role: "marketing_lead" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await acceptDisclaimer(owner, mlead, otherOwner, otherLead);
});
beforeEach(() => {
  clock = { t: Date.now() };
  setEngineForTests(mockEngine({ now: () => clock.t, durationMs: 60_000 }));
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
});
afterEach(() => { setEngineForTests(null); Research.setJobTimingForTests(null); });

describe("1. research → buyer list and playbook", () => {
  it("a marketing member can't send a buyer profile directly; it reaches sales once a lead approves their submission", async () => {
    const member: Actor = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member" };
    await acceptDisclaimer(member);
    const id = await completedExperiment(member);
    await expect(Research.sendBuyerProfile(member, meta, id)).rejects.toBeInstanceOf(ForbiddenError);
    const { id: approvalId } = ok(await Marketing.submit(member, meta, { kind: "buyer_profile", title: "Dental clinic owners", payload: {}, experimentId: id }));
    const sent = () => db("select 1 from platform.events_outbox where tenant_id = $1 and type = 'research.buyer_profile.approved' and payload->>'experimentId' = $2", [t, id]);
    expect(await sent()).toHaveLength(0);
    ok(await Marketing.decide(mlead, meta, { approvalId, decision: "approve" }));
    expect(await sent()).toHaveLength(1);
  });
  it("sending the buyer profile publishes research.buyer_profile.approved with the profile and the experiment id, audited", async () => {
    const id = await completedExperiment();
    ok(await Research.sendBuyerProfile(mlead, meta, id));
    const ev = await db<{ payload: Record<string, unknown> }>("select payload from platform.events_outbox where tenant_id = $1 and type = 'research.buyer_profile.approved' and payload->>'experimentId' = $2", [t, id]);
    expect(ev).toHaveLength(1);
    const p = ev[0].payload as { profile: { industries: string[]; jobTitles: string[]; locations: string[]; signals: unknown[]; companySize: unknown }; playbook: { objections: unknown[] } };
    expect(p.profile.industries).toContain("Dental clinics");
    expect(p.profile.jobTitles.length).toBeGreaterThan(0);
    expect(p.profile.locations).toContain("Texas");
    expect(p.playbook.objections.length).toBeGreaterThan(0);
    const a = await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'research.buyer_profile_sent' and target_id = $2", [t, id]);
    expect(a).toHaveLength(1);
  });

  it("sales builds a draft list (cache-first, nothing revealed or charged) and a draft playbook tagged with the experiment", async () => {
    const id = await completedExperiment();
    const before = await db<{ s: string }>("select coalesce(sum(delta),0)::text s from billing.credit_ledger where tenant_id = $1", [t]);
    const l = await draftFor(id);
    expect(l.companies).toBeGreaterThan(0);
    expect(l.people).toBeGreaterThan(0);
    const d = ok(await Sales.researchListDetail(mlead, l.listId))!;
    expect(d.list.status).toBe("draft");
    expect(d.list.experimentId).toBe(id);
    // Names and titles only: no email or phone on a draft.
    for (const m of d.members) expect(Object.keys(m)).not.toContain("email");
    expect(d.members.every((m) => m.company && (m.name === null || typeof m.name === "string"))).toBe(true);
    // Every company is in Texas and in the profile's industry.
    expect(d.members.every((m) => /, TX$/.test(m.city))).toBe(true);
    // The cost of revealing everyone is shown before anything is spent.
    expect(d.revealCredits).toBe(d.members.filter((m) => m.contactId).length * 2); // the price book charges 2 credits a lookup
    expect(d.playbook.status).toBe("draft");
    expect(d.playbook.objections.length).toBeGreaterThan(0);
    expect(d.playbook.objections[0].answer.length).toBeGreaterThan(0);
    const after = await db<{ s: string }>("select coalesce(sum(delta),0)::text s from billing.credit_ledger where tenant_id = $1", [t]);
    expect(after[0].s).toBe(before[0].s);
    const ev = await db("select 1 from platform.events_outbox where tenant_id = $1 and type = 'prospect_list.drafted' and payload->>'experimentId' = $2", [t, id]);
    expect(ev).toHaveLength(1);
  });

  it("sending twice while a draft is open is refused; an experiment without a buyer profile can't be sent", async () => {
    const id = await completedExperiment();
    await draftFor(id);
    expect(err(await Research.sendBuyerProfile(mlead, meta, id))).toMatch(/already/i);
    const fake = randomUUID();
    expect(err(await Research.sendBuyerProfile(mlead, meta, fake))).toMatch(/doesn’t exist|no buyers/i);
  });

  it("a rep never sees a draft list or draft playbook, even through the database", async () => {
    const id = await completedExperiment();
    const l = await draftFor(id);
    const repLists = ok(await Sales.lists(rep));
    expect(repLists.find((x) => x.id === l.listId)).toBeUndefined();
    expect(ok(await Sales.listMembers(rep, l.listId))).toBeNull();
    expect(ok(await Sales.approvedPlaybooks(rep)).find((p) => p.listId === l.listId)).toBeUndefined();
    // Owner's sales workspace shows only approved lists too: drafts live in marketing approvals.
    expect(ok(await Sales.lists(owner)).find((x) => x.id === l.listId)).toBeUndefined();
  });

  it("the marketing lead edits the playbook, removes a company, approves; then sales sees the list and the playbook", async () => {
    const id = await completedExperiment();
    const l = await draftFor(id);
    const d = ok(await Sales.researchListDetail(mlead, l.listId))!;
    ok(await Sales.updatePlaybook(mlead, meta, { playbookId: d.playbook.id, objections: [{ objection: "Price feels high", answer: "It costs less than one missed booking a week." }], messaging: ["Never miss a new patient call again."] }));
    const drop = d.members[0].companyId;
    ok(await Sales.removeFromResearchList(mlead, meta, { listId: l.listId, companyId: drop }));
    ok(await Sales.approveResearchList(mlead, meta, l.listId));
    const ev = await db("select 1 from platform.events_outbox where tenant_id = $1 and type = 'prospect_list.approved' and payload->>'listId' = $2", [t, l.listId]);
    expect(ev).toHaveLength(1);
    const audits = await db<{ action: string }>("select action from platform.audit_log where tenant_id = $1 and target_id = $2 order by id", [t, l.listId]);
    expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(["prospect_list.research_removed", "prospect_list.research_approved"]));
    const repLists = ok(await Sales.lists(rep));
    expect(repLists.find((x) => x.id === l.listId)).toBeTruthy();
    const m = ok(await Sales.listMembers(rep, l.listId))!;
    expect(m.members.find((x) => x.companyId === drop)).toBeUndefined();
    const books = ok(await Sales.approvedPlaybooks(rep));
    const book = books.find((p) => p.listId === l.listId)!;
    expect(book.objections[0]).toEqual({ objection: "Price feels high", answer: "It costs less than one missed booking a week." });
    expect(book.messaging).toEqual(["Never miss a new patient call again."]);
    // Sales sees no research data: no experiment id, model or scores on what it reads.
    expect(JSON.stringify(book)).not.toContain(id);
    expect(JSON.stringify(m)).not.toContain(id);
    // Approved lists can't be edited through the research-list commands.
    expect(err(await Sales.updatePlaybook(mlead, meta, { playbookId: d.playbook.id, objections: [], messaging: [] }))).toMatch(/approved/i);
  });

  it("only the marketing lead or owner can send or approve; a rep and another business are refused", async () => {
    const id = await completedExperiment();
    await expect(Research.sendBuyerProfile(rep, meta, id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(err(await Research.sendBuyerProfile(otherLead, meta, id))).toMatch(/doesn’t exist/);
    const l = await draftFor(id);
    await expect(Sales.approveResearchList(rep, meta, l.listId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Sales.researchListDetail(rep, l.listId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Sales.pendingResearchLists(rep)).rejects.toBeInstanceOf(ForbiddenError);
    expect(ok(await Sales.researchListDetail(otherLead, l.listId))).toBeNull();
    expect(err(await Sales.approveResearchList(otherLead, meta, l.listId))).toMatch(/no longer exists/);
    expect(ok(await Sales.pendingResearchLists(otherLead)).find((x) => x.listId === l.listId)).toBeUndefined();
  });
});

describe("2. research → ads (stub)", () => {
  it("the winning option becomes a campaign draft awaiting approval; approval comes from the approvals inbox event; publishing waits", async () => {
    const id = await completedExperiment();
    const res = ok(await Research.getResults(mlead, id));
    const winner = res.scores.filter((s) => s.kind === "option").sort((a, b) => b.score - a.score)[0];
    const d = ok(await Ads.createDraftFromExperiment(mlead, meta, { experimentId: id, optionLabel: winner.label }));
    const ev = await db<{ payload: { submittedBy: string; optionLabel: string } }>("select payload from platform.events_outbox where tenant_id = $1 and type = 'ad.draft_created' and payload->>'draftId' = $2", [t, d.draftId]);
    expect(ev[0].payload).toMatchObject({ submittedBy: mlead.userId, optionLabel: winner.label });
    expect(err(await Ads.publishDraft(mlead, meta, d.draftId))).toMatch(/Meta and Google/);
    expect(err(await Ads.createDraftFromExperiment(mlead, meta, { experimentId: id, optionLabel: "Not an option" }))).toMatch(/option/i);
    // The approvals inbox decides with edited copy.
    await withSystem(t, (q) => publish(q, { type: "marketing.approval_decided", payload: { approvalId: randomUUID(), kind: "ad_copy", sourceRef: { module: "ads", id: d.draftId },
      decision: "edited_approved", experimentId: id, note: null, editedPayload: { headline: "Answer every call", body: "Book more patients without hiring." } } }));
    await drain();
    const drafts = ok(await Ads.drafts(mlead));
    const mine = drafts.find((x) => x.id === d.draftId)!;
    expect(mine).toMatchObject({ status: "approved", headline: "Answer every call", body: "Book more patients without hiring.", canPublish: false });
    await expect(Ads.drafts(rep)).rejects.toBeInstanceOf(ForbiddenError);
    expect(ok(await Ads.drafts(otherLead)).find((x) => x.id === d.draftId)).toBeUndefined();
  });
});

describe("2b. ad copy through the real approvals inbox", () => {
  it("a member's ad draft lands in the inbox; the lead edits and approves; the ad draft takes the edited copy", async () => {
    const member: Actor = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member" };
    await acceptDisclaimer(member);
    const id = await completedExperiment();
    const res = ok(await Research.getResults(mlead, id));
    const opt = res.scores.filter((s) => s.kind === "option")[0];
    const d = ok(await Ads.createDraftFromExperiment(member, meta, { experimentId: id, optionLabel: opt.label }));
    await drain();
    const item = ok(await Marketing.inbox(mlead)).find((x) => x.sourceRef?.id === d.draftId)!;
    expect(item).toMatchObject({ kind: "ad_copy", experimentId: id });
    ok(await Marketing.decide(mlead, meta, { approvalId: item.id, decision: "edit_approve", editedPayload: { headline: "Never miss a call", body: "Your AI receptionist books patients while you work." } }));
    await drain();
    const mine = ok(await Ads.drafts(mlead)).find((x) => x.id === d.draftId)!;
    expect(mine).toMatchObject({ status: "approved", headline: "Never miss a call", body: "Your AI receptionist books patients while you work." });
  });
  it("an owner's ad draft also goes to the inbox, for a marketing lead to decide", async () => {
    const id = await completedExperiment();
    const res = ok(await Research.getResults(owner, id));
    const opt = res.scores.filter((s) => s.kind === "option")[0];
    const d = ok(await Ads.createDraftFromExperiment(owner, meta, { experimentId: id, optionLabel: opt.label }));
    await drain();
    const item = ok(await Marketing.inbox(mlead)).find((x) => x.sourceRef?.id === d.draftId);
    expect(item).toBeTruthy();
    ok(await Marketing.decide(mlead, meta, { approvalId: item!.id, decision: "reject", note: "Too vague" }));
    await drain();
    expect(ok(await Ads.drafts(owner)).find((x) => x.id === d.draftId)).toMatchObject({ status: "rejected", note: "Too vague" });
  });
});

describe("3–5. sales → learning → research", () => {
  let id: string, listId: string, leads: string[], leads2: string[];
  beforeAll(async () => {
    clock = { t: Date.now() };
    setEngineForTests(mockEngine({ now: () => clock.t, durationMs: 60_000 }));
    Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
    id = await completedExperiment();
    const l = await draftFor(id);
    listId = l.listId;
    ok(await Sales.approveResearchList(mlead, meta, listId));
    await drain();
    leads = await leadsFrom(listId, rep, 6);
    expect(leads).toHaveLength(6);
    leads2 = await extraLeads(id, rep2, 6);
  });

  it("a lead made from an approved research list carries the experiment; other leads don't", async () => {
    const r = await db<{ experiment_id: string | null; source: string }>("select experiment_id, source from sales.leads where id = any($1)", [leads]);
    expect(r).toHaveLength(6);
    expect(r.every((x) => x.experiment_id === id && x.source === "research")).toBe(true);
    const plain = await db<{ experiment_id: string | null }>("select experiment_id from sales.leads where tenant_id = $1 and experiment_id is null limit 1", [t]);
    expect(plain.every((x) => x.experiment_id === null)).toBe(true);
  });

  it("every call, email, reply, meeting, outcome tag and stage change publishes sales.lead_signal with the experiment id", async () => {
    const [a, b, c, d, e, f] = leads;
    ok(await Sales.logActivity(rep, meta, { leadId: a, kind: "call", outcome: "too_expensive", notes: "Said it's too pricey for us right now, call me at 512 555 0142 or maria@brightsmile.example" }));
    ok(await Sales.logActivity(rep, meta, { leadId: b, kind: "call", outcome: "too_expensive", notes: "We can't justify the monthly cost" }));
    ok(await Sales.logActivity(rep, meta, { leadId: c, kind: "email", outcome: "not_now", notes: "Maybe next quarter, budget is spent" }));
    ok(await Sales.logActivity(rep, meta, { leadId: d, kind: "call", outcome: "interested", notes: "Loves the idea, wants a demo" }));
    ok(await Sales.logActivity(rep, meta, { leadId: d, kind: "meeting", nextAt: new Date(Date.now() + 86400000).toISOString() }));
    ok(await Sales.logActivity(rep, meta, { leadId: e, kind: "call", outcome: "too_expensive", notes: "Too expensive compared to our receptionist" }));
    ok(await Sales.logActivity(rep, meta, { leadId: f, kind: "call", outcome: "wrong_fit", notes: "We already use another tool for calls" }));
    ok(await Sales.moveStage(rep, meta, { leadId: d, stage: "won", value: 1200 }));
    for (const x of leads2.slice(0, 5)) ok(await Sales.logActivity(rep2, meta, { leadId: x, kind: "call", outcome: "too_expensive", notes: "Price is the problem" }));
    // Events from other modules (integrations) on an attributed lead are picked up too.
    await withSystem(t, (q) => publish(q, { type: "email.replied", payload: { leadId: c, threadId: "th-1" } }));
    await withSystem(t, (q) => publish(q, { type: "email.sent", payload: { leadId: c, step: 1 } }));
    await drain();
    const s = await db<{ kind: string; n: number }>("select payload->>'kind' kind, count(*)::int n from platform.events_outbox where tenant_id = $1 and type = 'sales.lead_signal' and payload->>'experimentId' = $2 group by 1", [t, id]);
    const by = Object.fromEntries(s.map((r) => [r.kind, r.n]));
    expect(by.outcome_tagged).toBe(11);
    expect(by.call_connected).toBeGreaterThanOrEqual(10);
    expect(by.meeting_booked).toBe(1);
    expect(by.deal_won).toBe(1);
    expect(by.email_replied).toBe(1);
    expect(by.email_sent).toBe(1);
    expect(by.stage_changed).toBeGreaterThanOrEqual(1);
  });

  it("phrases reach learning cleaned: no phone, email or the lead's own name", async () => {
    const ev = await db<{ phrase: string }>("select payload->>'phrase' phrase from platform.events_outbox where tenant_id = $1 and type = 'sales.objection_heard' and payload->>'experimentId' = $2", [t, id]);
    expect(ev.length).toBe(11);
    const all = ev.map((e) => e.phrase).join(" | ");
    expect(all).not.toMatch(/555|@|brightsmile/i);
    expect(all).toMatch(/too pricey/);
  });

  it("learning aggregates per experiment: contact rate, positive reply rate, meetings, win rate, revenue, top objections", async () => {
    const f = ok(await Learning.experimentFunnel(mlead)).find((x) => x.experimentId === id)!;
    expect(f).toMatchObject({ leads: 12, contacted: 11, meetings: 1, dealsWon: 1, revenueCents: 120000 });
    expect(f.contactRate).toBeCloseTo(11 / 12, 2);
    expect(f.winRate).toBeCloseTo(1 / 11, 2);
    expect(f.positiveReplyRate).toBeGreaterThan(0);
    const ins = ok(await Learning.insight(mlead, id));
    expect(ins.hidden).toBe(false);
    const tooExp = ins.outcomes.find((x) => x.tag === "too_expensive")!;
    expect(tooExp.share).toBeCloseTo(8 / 11, 2);
    expect(tooExp.label).toBe("Too expensive");
    expect(ins.headline).toMatch(/73% said too expensive/);
    expect(ins.topObjections[0].category).toBe("price");
    expect(ins.topObjections[0].phrases.length).toBeLessThanOrEqual(3);
    // Summaries only: never a lead, a rep or an activity.
    const text = JSON.stringify(ins);
    for (const l of [...leads, rep.userId, rep2.userId]) expect(text).not.toContain(l);
  });

  it("calibration: predicted vs real top objection and best segment, scored after the threshold, with a track record", async () => {
    const pvr = ok(await Learning.predictionVsReality(mlead, id));
    const obj = pvr.find((x) => x.dimension === "top_objection")!;
    expect(obj.actual).toBe("Price");
    expect(["match", "partial", "miss", "waiting"]).toContain(obj.label);
    // 11 contacted < 20: shown, but not scored yet.
    expect(obj.label).toBe("waiting");
    expect(obj.basedOn).toEqual(expect.arrayContaining([expect.objectContaining({ source: "outcome_tags", count: 11 })]));
    // More results arrive: now it's scored.
    const more = await extraLeads(id, rep2, 20);
    for (const x of more) ok(await Sales.logActivity(rep2, meta, { leadId: x, kind: "call", outcome: "too_expensive", notes: "Costs too much" }));
    await drain();
    const after = ok(await Learning.predictionVsReality(mlead, id)).find((x) => x.dimension === "top_objection")!;
    {
      expect(["match", "partial", "miss"]).toContain(after.label);
      const tr = ok(await Learning.trackRecord(mlead)).find((x) => x.modelType === "buyer_panel")!;
      expect(tr.total).toBeGreaterThanOrEqual(1);
      expect(tr.series.length).toBeGreaterThanOrEqual(1);
      const ev = await db("select 1 from platform.events_outbox where tenant_id = $1 and type = 'learning.accuracy_updated' and payload->>'experimentId' = $2", [t, id]);
      expect(ev.length).toBeGreaterThan(0);
    }
  });

  it("real phrases are fed back to that business's personas (learning.grounding_updated), never to another business", async () => {
    // Other test files share the event cursors and may be mid-way through the same events in their own transaction: wait for them.
    for (let i = 0; i < 20 && !(await db("select 1 from platform.events_outbox where type = 'learning.grounding_updated' and tenant_id = $1", [t])).length; i++) {
      await drain();
      await new Promise((r) => setTimeout(r, 250));
    }
    const g = await db<{ tenant_id: string; payload: { modelType: string; phrases: { text: string; category: string }[] } }>("select tenant_id, payload from platform.events_outbox where type = 'learning.grounding_updated' and tenant_id = $1", [t]);
    expect(g.length).toBeGreaterThan(0);
    expect(g[0].payload.modelType).toBe("buyer_panel");
    expect(g[0].payload.phrases.length).toBeGreaterThan(0);
    expect(g[0].payload.phrases.length).toBeLessThanOrEqual(20);
    expect(JSON.stringify(g.map((r) => r.payload))).not.toMatch(/555|@/); // payload only: a random tenant id can contain 555
    const changes = ok(await Learning.learnedChanges(mlead, { experimentId: id }));
    expect(changes.length).toBeGreaterThan(0);
    // The other business sees none of it.
    expect(ok(await Learning.experimentFunnel(otherLead)).find((x) => x.experimentId === id)).toBeUndefined();
    expect(ok(await Learning.learnedChanges(otherLead, {}))).toEqual([]);
    expect(err(await Learning.insight(otherLead, id))).toMatch(/doesn’t exist/);
  });

  it("a refreshed persona set is noted on what sales heard, only for that business (F-035: the database refused it)", async () => {
    const segment = `Clinics ${randomUUID().slice(0, 6)}`;
    for (const b of [t, o]) await db("insert into learning.changes(tenant_id, model_type, segment, text) values ($1, 'buyer_panel', $2, 'Heard on calls')", [b, segment]);
    await withPlatform(PLATFORM_ACTOR, (q) => publish(q, { type: "research.personas_refreshed", tenantId: t, payload: { segment, personaIds: [randomUUID(), randomUUID()], groundingVersion: 3 } } as never));
    await drain();
    const set = async (b: string) => (await db<{ p: string | null }>("select persona_set p from learning.changes where tenant_id = $1 and segment = $2", [b, segment]))[0].p;
    expect(await set(t)).toBe("v3 · 2 personas");
    expect(await set(o)).toBeNull();
    // Only that column opened up: the words themselves stay fixed.
    await expect(withPlatform(PLATFORM_ACTOR, (q) => q.query("update learning.changes set text = 'x' where tenant_id = $1", [t]))).rejects.toThrow(/permission denied/);
  });

  it("dashboards: owner sees revenue influenced and return; loop stages and signal sources; reps get nothing", async () => {
    const s = ok(await Learning.ownerSummary(owner));
    expect(s.revenueInfluencedCents).toBeGreaterThanOrEqual(120000);
    expect(s.experimentsRun).toBeGreaterThanOrEqual(1);
    expect(typeof s.creditsSpent).toBe("number");
    expect(s).toHaveProperty("returnMultiple");
    await expect(Learning.ownerSummary(mlead)).rejects.toBeInstanceOf(ForbiddenError);
    const loop = ok(await Learning.loopFor(mlead, id));
    expect(loop[0].stages).toMatchObject({ test: "has_data", buyers: "has_data", outreach: "has_data", results: "has_data" });
    const src = ok(await Learning.signalSources(mlead));
    expect(src.find((x) => x.source === "calls")!.count).toBeGreaterThan(0);
    for (const fn of [() => Learning.experimentFunnel(rep), () => Learning.insight(rep, id), () => Learning.predictionVsReality(rep, id), () => Learning.trackRecord(rep),
      () => Learning.learnedChanges(rep, {}), () => Learning.signalSources(rep), () => Learning.loopFor(rep), () => Learning.ownerSummary(rep)])
      await expect(fn()).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("a redelivered signal changes nothing", async () => {
    const before = ok(await Learning.experimentFunnel(mlead)).find((x) => x.experimentId === id)!;
    await db("update platform.event_cursors set last_id = 0 where consumer like 'learning.%'");
    await drain();
    const after = ok(await Learning.experimentFunnel(mlead)).find((x) => x.experimentId === id)!;
    expect(after).toEqual(before);
  });

  it("ad results feed learning once ads are live", async () => {
    const res = ok(await Research.getResults(mlead, id));
    const opts = res.scores.filter((s) => s.kind === "option").sort((a, b) => b.score - a.score);
    const d1 = ok(await Ads.createDraftFromExperiment(mlead, meta, { experimentId: id, optionLabel: opts[0].label }));
    const d2 = ok(await Ads.createDraftFromExperiment(mlead, meta, { experimentId: id, optionLabel: opts[1].label }));
    await drain();
    await withSystem(t, async (q) => {
      await publish(q, { type: "ad.results_reported", payload: { campaignId: d1.draftId, experimentId: id, impressions: 2000, clicks: 60, conversions: 4, spendCents: 5000, periodEnd: new Date().toISOString() } });
      await publish(q, { type: "ad.results_reported", payload: { campaignId: d2.draftId, experimentId: id, impressions: 2000, clicks: 20, conversions: 1, spendCents: 5000, periodEnd: new Date().toISOString() } });
    });
    await drain();
    const ad = ok(await Learning.predictionVsReality(mlead, id)).find((x) => x.dimension === "winning_ad")!;
    expect(ad.actual).toBe(opts[0].label);
    expect(ad.label).toBe("match");
    expect(ok(await Learning.signalSources(mlead)).find((x) => x.source === "ad_results")!.count).toBe(2);
  });

  it("super admin sees accuracy per engine with small groups hidden, and no phrases", async () => {
    const rows = await Learning.engineAccuracy(admin);
    expect(Array.isArray(rows)).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/pricey|Costs too much/);
    for (const r of rows) if (r.tenants < 3) expect(r.matchRate).toBeNull();
    await expect(Learning.engineAccuracy(owner)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("summaries need five", () => {
  it("insight is hidden below five tagged leads", async () => {
    const id = await completedExperiment(otherLead);
    ok(await Research.sendBuyerProfile(otherLead, meta, id));
    await drain();
    const l = ok(await Sales.pendingResearchLists(otherLead)).find((x) => x.experimentId === id)!;
    ok(await Sales.approveResearchList(otherLead, meta, l.listId));
    const leads = await leadsFrom(l.listId, otherOwner, 2);
    for (const x of leads) ok(await Sales.logActivity(otherOwner, meta, { leadId: x, kind: "call", outcome: "not_now", notes: "Later" }));
    await drain();
    const ins = ok(await Learning.insight(otherLead, id));
    expect(ins.hidden).toBe(true);
    expect(ins.outcomes).toEqual([]);
    expect(ins.topObjections).toEqual([]);
    const pvr = ok(await Learning.predictionVsReality(otherLead, id)).find((x) => x.dimension === "top_objection")!;
    expect(pvr.actual).toBeNull();
  });
});

describe("the database keeps research data from sales", () => {
  it("a salesperson reads nothing from ads or learning, and no draft list, list member or playbook", async () => {
    const id = await completedExperiment();
    const l = await draftFor(id);
    const asRep = { tenantId: t, userId: rep.userId, role: "sales" as const };
    const { withTenant } = await import("@/shared/db/tenant");
    for (const table of ["ads.campaign_drafts", "learning.experiments", "learning.signals", "learning.phrases", "learning.accuracy", "learning.changes", "learning.ad_results"]) {
      const r = await withTenant(asRep, (q) => q.query(`select 1 from ${table}`));
      expect(r.rowCount, table).toBe(0);
    }
    const lists = await withTenant(asRep, (q) => q.query("select 1 from sales.lists where id = $1", [l.listId]));
    const members = await withTenant(asRep, (q) => q.query("select 1 from sales.list_members where list_id = $1", [l.listId]));
    const books = await withTenant(asRep, (q) => q.query("select 1 from sales.playbooks where list_id = $1", [l.listId]));
    expect([lists.rowCount, members.rowCount, books.rowCount]).toEqual([0, 0, 0]);
    // And can't approve one by writing to the table.
    const upd = await withTenant(asRep, (q) => q.query("update sales.lists set status = 'approved' where id = $1", [l.listId]));
    expect(upd.rowCount).toBe(0);
  });
});

describe("no personal data in the loop's events", () => {
  const TYPES = ["research.buyer_profile.approved", "prospect_list.drafted", "prospect_list.approved", "lead.stage_changed", "sales.lead_signal", "sales.objection_heard",
    "ad.draft_created", "ad.copy_approved", "learning.grounding_updated", "learning.accuracy_updated"];
  it("payloads carry ids, numbers and cleaned phrases only: no emails, phone numbers, names or links", async () => {
    const rows = await db<{ type: string; payload: Record<string, unknown> }>("select type, payload from platform.events_outbox where tenant_id = $1 and type = any($2)", [t, TYPES]);
    expect(new Set(rows.map((r) => r.type)).size).toBeGreaterThanOrEqual(8);
    const banned = /("(email|phone|name|firstName|lastName|address|notes)":)|[^\s@"]+@[^\s@"]+\.[a-z]{2,}|\+?\d[\d ().-]{8,}\d|https?:\/\//i;
    // Ids and timestamps are digits and dashes too: take them out before looking for phone numbers.
    const scrub = (p: unknown) => JSON.stringify(p).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>").replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, "<at>");
    const bad = rows.filter((r) => banned.test(scrub(r.payload)));
    expect(bad.map((b) => `${b.type}: ${JSON.stringify(b.payload).slice(0, 160)}`)).toEqual([]);
  });
});
