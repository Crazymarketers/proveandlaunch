import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as AI from "@/platform/ai";
import * as Autopilot from "@/platform/ai/autopilot";
import * as Learning from "@/products/prove/learning";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { dispatchEvents } from "@/shared/events/consume";
import { publish } from "@/shared/events/outbox";
import { withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../helpers/fixtures";

/**
 * The AI layer's feedback loop (docs/ai-layer-map.md R6): every time a person approves, edits or rejects AI work, in
 * sales (assistant and Autopilot), marketing or Run, learning counts it per purpose. Ids and counts only: no lead,
 * person or wording ever reaches learning. Owner only, per business.
 */
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };

let t: string, other: string, owner: Actor, rep: Actor, mkt: Actor, otherOwner: Actor;

async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 50, 'seed', 'opening')", [id]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  return id;
}
async function makeLead(tenant: string, ownerId: string) {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Feedback Dental','Dental clinics') returning id", [tenant, "c-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified) values ($1,$2,$3,'Ada Obi','Owner','ada@feedback.example', true) returning id", [tenant, co, "p-" + tag]))[0].id;
  const id = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage) values ($1,$2,$3,$4,'contacted') returning id", [tenant, ct, co, ownerId]))[0].id;
  await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, outcome, notes) values ($1,$2,$3,'call','interested','Wants a quote')", [tenant, id, ownerId]);
  return id;
}
/**
 * Delivers every waiting event, not just the next batch. In a full run earlier test files can leave more than one
 * batch (1000 per consumer) waiting, and a single dispatchEvents call then never reached this file's events, so these
 * tests failed only in the full suite.
 */
async function drain() {
  for (let i = 0; i < 100; i++) {
    const r = await dispatchEvents(1000);
    if (!r.applied && !r.failed && !r.skipped) return;
  }
}
const row = (rows: Learning.AiFeedbackRow[], source: string, purpose: string) => rows.find((r) => r.source === source && r.purpose === purpose);

beforeAll(async () => {
  await seedPriceBook();
  t = await business("Feedback Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  other = await business("Other Feedback");
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner" };
  await drain(); // start from a clean cursor for this file's events

  const lead = await makeLead(t, rep.userId);
  // Assistant: one approved as written, one edited before approval, one rejected.
  const a = ok(await AI.draftFollowUp(rep, meta, { leadId: lead }));
  const draft = a.content as AI.FollowUp;
  ok(await AI.approveFollowUp(rep, meta, { suggestionId: a.id, subject: draft.subject, body: draft.body }));
  const b = ok(await AI.draftFollowUp(rep, meta, { leadId: lead }));
  ok(await AI.approveFollowUp(rep, meta, { suggestionId: b.id, subject: "My own subject", body: "My own words" }));
  const c = ok(await AI.draftFollowUp(rep, meta, { leadId: lead }));
  ok(await AI.rejectSuggestion(rep, meta, { suggestionId: c.id }));
  // Autopilot: a queued SMS draft the rep throws away.
  const sms = (await db<{ id: string }>("insert into ai.suggestions(tenant_id, lead_id, user_id, kind, status, content, engine, why) values ($1,$2,$3,'sms','draft','{\"body\":\"Hi\"}','demo','Autopilot test') returning id", [t, lead, rep.userId]))[0].id;
  ok(await Autopilot.reject(rep, meta, { suggestionId: sms }));
  // Marketing and Run decide through their own events.
  await withSystem(t, async (q) => {
    await publish(q, { type: "marketing.approval_decided", payload: { approvalId: randomUUID(), kind: "ad_copy", sourceRef: null, decision: "edited_approved", experimentId: null, note: null, editedPayload: null } });
    await publish(q, { type: "marketing.approval_decided", payload: { approvalId: randomUUID(), kind: "over_budget_run", sourceRef: null, decision: "approved", experimentId: null, note: null, editedPayload: null } });
    await publish(q, { type: "approval.decided", payload: { module: "agents", handoffId: randomUUID(), agentId: randomUUID(), decision: "declined" } });
  });
  await drain();
  await dispatchEvents(1000); // a second run must change nothing (receipts per event)
});

describe("learning hears every decision on AI work", () => {
  it("counts approved, edited and rejected assistant drafts", async () => {
    const rows = ok(await Learning.aiFeedback(owner));
    const r = row(rows, "assistant", "follow_up");
    expect(r).toMatchObject({ approved: 1, edited: 1, rejected: 1 });
    expect(r!.acceptRate).toBeCloseTo(2 / 3);
  });

  it("tells Autopilot apart from the assistant", async () => {
    expect(row(ok(await Learning.aiFeedback(owner)), "autopilot", "sms")).toMatchObject({ approved: 0, edited: 0, rejected: 1 });
  });

  it("counts marketing's decisions on AI drafts, but not on budgets", async () => {
    const rows = ok(await Learning.aiFeedback(owner));
    expect(row(rows, "marketing", "ad_copy")).toMatchObject({ approved: 0, edited: 1, rejected: 0 });
    expect(row(rows, "marketing", "over_budget_run")).toBeUndefined();
  });

  it("counts agents' hand-offs a person decided", async () => {
    expect(row(ok(await Learning.aiFeedback(owner)), "agents", "handoff")).toMatchObject({ approved: 0, edited: 0, rejected: 1 });
  });

  it("stores ids and counts only, never a lead, a person or any wording", async () => {
    const cols = await db<{ column_name: string }>("select column_name from information_schema.columns where table_schema = 'learning' and table_name = 'ai_decisions'");
    expect(cols.map((c) => c.column_name).sort()).toEqual(["at", "decision", "event_id", "id", "purpose", "source", "tenant_id"]);
  });

  it("is the owner's only, checked on the server and in the database", async () => {
    await expect(Learning.aiFeedback(rep)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Learning.aiFeedback(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    const seen = await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, async (q) => (await q.query("select * from learning.ai_decisions")).rowCount);
    expect(seen).toBe(0);
  });

  it("works for an owner with any product, not only research (it covers sales, marketing and agents)", async () => {
    const salesOnly: Actor = { ...otherOwner, products: { prove: false, launch: true, run: false, sms: false } };
    expect(ok(await Learning.aiFeedback(salesOnly))).toEqual([]);
  });

  it("keeps each business's counts to itself", async () => {
    expect(ok(await Learning.aiFeedback(otherOwner))).toEqual([]);
  });
});
