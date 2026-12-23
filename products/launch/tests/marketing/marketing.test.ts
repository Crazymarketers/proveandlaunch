import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as M from "@/products/launch/marketing";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { dispatchEvents } from "@/shared/events/consume";
import { publish } from "@/shared/events/outbox";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const audits = (t: string, action: string) => db<{ actor_user_id: string; target_id: string; metadata: Record<string, string> }>(
  "select actor_user_id, target_id, metadata from platform.audit_log where tenant_id = $1 and action = $2 order by id", [t, action]);
const events = (t: string, type: string) => db<{ payload: Record<string, unknown> }>("select payload from platform.events_outbox where tenant_id = $1 and type = $2 order by id", [t, type]);
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const ctx = (a: Actor) => ({ tenantId: a.tenantId!, userId: a.userId, role: a.role as Exclude<Actor["role"], "super_admin"> });

let t: string, owner: Actor, lead: Actor, lead2: Actor, member: Actor, member2: Actor, rep: Actor, outsiderLead: Actor, admin: Actor;

beforeAll(async () => {
  t = await makeTenant("Northwind " + randomUUID().slice(0, 4));
  const mk = async (role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(t, role), tenantId: t, role });
  owner = await mk("owner");
  lead = await mk("marketing_lead");
  lead2 = await mk("marketing_lead");
  member = await mk("marketing_member");
  member2 = await mk("marketing_member");
  rep = await mk("sales");
  const o = await makeTenant("Elsewhere " + randomUUID().slice(0, 4));
  outsiderLead = { userId: await makeUser(o, "marketing_lead"), tenantId: o, role: "marketing_lead" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});

const submitCopy = (who: Actor, title = "Spring ad copy") => M.submit(who, meta, { kind: "ad_copy", title, payload: { headline: "Fix your books in a day", body: "Real accountants." } });

describe("submitting work for approval", () => {
  it("a member submits; it waits for a decision, is logged, and every lead and the owner is told", async () => {
    const { id } = ok(await submitCopy(member));
    const a = ok(await M.approvalDetail(lead, id));
    expect(a.status).toBe("pending");
    expect(a.submittedBy).toBe(member.userId);
    expect(a.history.map((h) => h.action)).toEqual(["submitted"]);
    expect((await audits(t, "marketing.submitted")).some((x) => x.target_id === id && x.actor_user_id === member.userId)).toBe(true);
    for (const who of [lead, lead2, owner]) {
      const n = ok(await M.notifications(who));
      expect(n.some((x) => x.approvalId === id && x.kind === "approval_waiting")).toBe(true);
    }
    expect(ok(await M.notifications(member)).some((x) => x.approvalId === id)).toBe(false);
  });
  it("salespeople, the owner and platform staff can't submit", async () => {
    await expect(submitCopy(rep)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(submitCopy(owner)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(submitCopy(admin)).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("checks the kind, title and size", async () => {
    expect((await M.submit(member, meta, { kind: "nope" as never, title: "x", payload: {} })).ok).toBe(false);
    expect((await M.submit(member, meta, { kind: "ad_copy", title: " ", payload: {} })).ok).toBe(false);
    expect((await M.submit(member, meta, { kind: "ad_copy", title: "Big", payload: { body: "x".repeat(40000) } })).ok).toBe(false);
  });
  it("the database refuses a submission in someone else's name", async () => {
    await expect(withTenant(ctx(member), (q) => q.query("insert into marketing.approvals(tenant_id, kind, title, submitted_by) values ($1,'ad_copy','x',$2)", [t, member2.userId])))
      .rejects.toThrow();
  });
});

describe("deciding", () => {
  it("a lead approves a member's work; the member is told; history, audit and event are written", async () => {
    const { id } = ok(await submitCopy(member, "Approve me"));
    ok(await M.decide(lead, meta, { approvalId: id, decision: "approve" }));
    const a = ok(await M.approvalDetail(member, id));
    expect(a.status).toBe("approved");
    expect(a.decidedBy).toBe(lead.userId);
    expect(a.history.map((h) => h.action)).toEqual(["submitted", "approved"]);
    expect(ok(await M.notifications(member)).some((x) => x.approvalId === id && x.kind === "approved")).toBe(true);
    expect((await audits(t, "marketing.approved")).some((x) => x.target_id === id && x.actor_user_id === lead.userId)).toBe(true);
    const ev = (await events(t, "marketing.approval_decided")).map((e) => e.payload).find((p) => p.approvalId === id)!;
    expect(ev).toMatchObject({ kind: "ad_copy", decision: "approved", note: null, editedPayload: null, sourceRef: null, experimentId: null });
    expect(await withTenant(ctx(lead), (q) => M.isApproved(q, id))).toBe(true);
  });
  it("reject needs a note, and the member is told with it", async () => {
    const { id } = ok(await submitCopy(member, "Reject me"));
    const r = await M.decide(lead, meta, { approvalId: id, decision: "reject", note: "  " });
    expect(r.ok).toBe(false);
    ok(await M.decide(lead, meta, { approvalId: id, decision: "reject", note: "Too pushy for our buyers." }));
    const a = ok(await M.approvalDetail(member, id));
    expect(a.status).toBe("rejected");
    expect(a.note).toBe("Too pushy for our buyers.");
    expect(ok(await M.notifications(member)).some((x) => x.approvalId === id && x.kind === "rejected")).toBe(true);
  });
  it("edit and approve keeps the original and records the edit", async () => {
    const { id } = ok(await submitCopy(member, "Edit me"));
    ok(await M.decide(lead, meta, { approvalId: id, decision: "edit_approve", editedPayload: { headline: "Books done in a day", body: "Real accountants." }, note: "Shorter headline" }));
    const a = ok(await M.approvalDetail(member, id));
    expect(a.status).toBe("approved");
    expect(a.payload).toEqual({ headline: "Fix your books in a day", body: "Real accountants." });
    expect(a.editedPayload).toEqual({ headline: "Books done in a day", body: "Real accountants." });
    expect(a.history.map((h) => h.action)).toEqual(["submitted", "edited_approved"]);
    expect(ok(await M.notifications(member)).some((x) => x.approvalId === id && x.kind === "edited_approved")).toBe(true);
    const ev = (await events(t, "marketing.approval_decided")).map((e) => e.payload).find((p) => p.approvalId === id)!;
    expect(ev).toMatchObject({ decision: "edited_approved", note: "Shorter headline", editedPayload: { headline: "Books done in a day" } });
  });
  it("the owner can approve", async () => {
    const { id } = ok(await submitCopy(member, "Owner approves"));
    ok(await M.decide(owner, meta, { approvalId: id, decision: "approve" }));
    expect(ok(await M.approvalDetail(owner, id)).status).toBe("approved");
  });
  it("a member can't approve anything", async () => {
    const { id } = ok(await submitCopy(member2, "Peer"));
    await expect(M.decide(member, meta, { approvalId: id, decision: "approve" })).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("a member trying to approve their own work is blocked", async () => {
    const { id } = ok(await submitCopy(member, "My own"));
    await expect(M.decide(member, meta, { approvalId: id, decision: "approve" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(ok(await M.approvalDetail(lead, id)).status).toBe("pending");
  });
  it("a lead can't decide their own work; another lead or the owner can", async () => {
    const { id } = ok(await submitCopy(lead, "Lead's own"));
    const self = await M.decide(lead, meta, { approvalId: id, decision: "approve" });
    expect(self).toEqual({ ok: false, error: "You can’t decide your own work. Another marketing lead or the owner needs to." });
    ok(await M.decide(lead2, meta, { approvalId: id, decision: "approve" }));
    expect(ok(await M.approvalDetail(lead, id)).decidedBy).toBe(lead2.userId);
  });
  it("leads aren't shown their own work in the inbox", async () => {
    const { id } = ok(await submitCopy(lead, "Not in my inbox"));
    expect(ok(await M.inbox(lead)).some((x) => x.id === id)).toBe(false);
    expect(ok(await M.inbox(lead2)).some((x) => x.id === id)).toBe(true);
  });
  it("the database blocks deciding your own work even if app code is bypassed", async () => {
    const { id } = ok(await submitCopy(lead, "Bypass"));
    await expect(withTenant(ctx(lead), (q) => q.query("update marketing.approvals set status='approved', decided_by=$2, decided_at=now() where id=$1", [id, lead.userId])))
      .rejects.toThrow(/own work/);
  });
  it("the database blocks a member deciding even if app code is bypassed", async () => {
    const { id } = ok(await submitCopy(member2, "Bypass member"));
    await expect(withTenant(ctx(member), (q) => q.query("update marketing.approvals set status='approved', decided_by=$2, decided_at=now() where id=$1", [id, member.userId])))
      .rejects.toThrow(/marketing lead or the owner/);
  });
  it("the submitted payload can never be changed", async () => {
    const { id } = ok(await submitCopy(member, "Frozen"));
    await expect(withTenant(ctx(member), (q) => q.query("update marketing.approvals set payload='{}' where id=$1", [id]))).rejects.toThrow();
  });
  it("can't be decided twice", async () => {
    const { id } = ok(await submitCopy(member, "Twice"));
    ok(await M.decide(lead, meta, { approvalId: id, decision: "approve" }));
    expect((await M.decide(lead2, meta, { approvalId: id, decision: "reject", note: "No" })).ok).toBe(false);
  });
  it("the submitter can withdraw a pending item; nobody else can", async () => {
    const { id } = ok(await submitCopy(member, "Withdraw"));
    expect((await M.withdraw(member2, meta, { approvalId: id })).ok).toBe(false);
    ok(await M.withdraw(member, meta, { approvalId: id }));
    expect(ok(await M.approvalDetail(member, id)).status).toBe("withdrawn");
    expect((await M.decide(lead, meta, { approvalId: id, decision: "approve" })).ok).toBe(false);
  });
  it("another business can't see or decide it, and salespeople can't see approvals at all", async () => {
    const { id } = ok(await submitCopy(member, "Private"));
    expect((await M.approvalDetail(outsiderLead, id)).ok).toBe(false);
    expect((await M.decide(outsiderLead, meta, { approvalId: id, decision: "approve" })).ok).toBe(false);
    expect(ok(await M.inbox(outsiderLead)).some((x) => x.id === id)).toBe(false);
    await expect(M.inbox(rep)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.approvalDetail(rep, id)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await withTenant(ctx(rep), (q) => q.query("select * from marketing.approvals"))).rows).toEqual([]);
  });
  it("members see their own submissions; leads see the department's", async () => {
    const { id } = ok(await submitCopy(member2, "Member two"));
    expect(ok(await M.mySubmissions(member2)).some((x) => x.id === id)).toBe(true);
    expect(ok(await M.mySubmissions(member)).some((x) => x.id === id)).toBe(false);
  });
});

describe("decision hooks for other modules", () => {
  it("runs the registered hook for a kind inside the decision", async () => {
    const seen: string[] = [];
    M.onApproved("buyer_profile", async (_q, a) => { seen.push(a.experimentId ?? ""); });
    const exp = randomUUID();
    const { id } = ok(await M.submit(member, meta, { kind: "buyer_profile", title: "Dental practice owners", payload: { roles: ["Owner"] }, experimentId: exp }));
    ok(await M.decide(lead, meta, { approvalId: id, decision: "approve" }));
    expect(seen).toEqual([exp]);
  });
  it("a failing hook rolls the decision back", async () => {
    M.onApproved("campaign_draft", async () => { throw new Error("downstream failed"); });
    const { id } = ok(await M.submit(member, meta, { kind: "campaign_draft", title: "Q1 campaign", payload: {} }));
    await expect(M.decide(lead, meta, { approvalId: id, decision: "approve" })).rejects.toThrow("downstream failed");
    expect(ok(await M.approvalDetail(lead, id)).status).toBe("pending");
  });
});

describe("ad copy from the ads module (events)", () => {
  it("an ad.draft_created event files an ad_copy approval in the drafter's name, once", async () => {
    const draftId = randomUUID();
    const exp = randomUUID();
    M.registerApprovalSource("ads", { load: async (_q, id) => (id === draftId ? { headline: "Loaded copy" } : null) });
    for (let i = 0; i < 2; i++) await withTenant(ctx(member), (q) => publish(q, { type: "ad.draft_created", payload: { draftId, experimentId: exp, optionLabel: "Option B", submittedBy: member.userId } }));
    M.registerMarketingConsumers();
    await dispatchEvents();
    const mine = ok(await M.mySubmissions(member)).filter((x) => x.sourceRef?.id === draftId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "ad_copy", title: "Ad copy · Option B", experimentId: exp });
    const d = ok(await M.approvalDetail(lead, mine[0].id));
    expect(d.payload).toEqual({ headline: "Loaded copy" });
    // The drafter still can't approve it.
    await expect(M.decide(member, meta, { approvalId: mine[0].id, decision: "approve" })).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("files it for someone whose marketing job is their second one (S-428)", async () => {
    const draftId = randomUUID(), seller = await makeUser(member.tenantId, "sales");
    await withPlatform(PLATFORM_ACTOR, (q) => q.query("update identity.users set also_roles = '{marketing_member}' where id = $1", [seller]));
    await withTenant(ctx(member), (q) => publish(q, { type: "ad.draft_created", payload: { draftId, experimentId: randomUUID(), optionLabel: "Second job", submittedBy: seller } }));
    M.registerMarketingConsumers();
    await dispatchEvents();
    expect(ok(await M.inbox(lead)).some((x) => x.sourceRef?.id === draftId)).toBe(true);
  });
  it("ignores a drafter who isn't in the Marketing department", async () => {
    const draftId = randomUUID();
    await withTenant(ctx(owner), (q) => publish(q, { type: "ad.draft_created", payload: { draftId, experimentId: randomUUID(), optionLabel: "X", submittedBy: rep.userId } }));
    M.registerMarketingConsumers();
    await dispatchEvents();
    expect(ok(await M.inbox(lead)).some((x) => x.sourceRef?.id === draftId)).toBe(false);
  });
});

describe("department budget", () => {
  it("the owner sets the monthly research budget; nobody else can", async () => {
    await expect(M.setBudget(lead, meta, { monthlyCredits: 999 })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.setBudget(member, meta, { monthlyCredits: 999 })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.setBudget(rep, meta, { monthlyCredits: 999 })).rejects.toBeInstanceOf(ForbiddenError);
    ok(await M.setBudget(owner, meta, { monthlyCredits: 100 }));
    expect((await audits(t, "marketing.budget_set")).at(-1)?.metadata).toMatchObject({ after: "100 credits a month" });
    await expect(withTenant(ctx(lead), (q) => q.query("update marketing.budgets set monthly_credits = 5000 where tenant_id = $1", [t]))).rejects.toThrow();
  });
  it("the owner can remove the limit and set it again (F-034: emptying the field used to crash)", async () => {
    expect(ok(await M.setBudget(owner, meta, { monthlyCredits: null }))).toEqual({ monthlyCredits: null });
    expect((await audits(t, "marketing.budget_set")).at(-1)?.metadata).toMatchObject({ before: "100 credits a month", after: "No limit" });
    expect(ok(await M.budget(lead))).toMatchObject({ limit: null, left: null });
    // Removing the limit gave nobody a right to delete the row, and a lead still can't change it in the database.
    await expect(withTenant(ctx(owner), (q) => q.query("delete from marketing.budgets where tenant_id = $1", [t]))).rejects.toThrow(/permission denied/);
    await expect(withTenant(ctx(lead), (q) => q.query("update marketing.budgets set monthly_credits = 5000 where tenant_id = $1", [t]))).rejects.toThrow();
    ok(await M.setBudget(owner, meta, { monthlyCredits: 100 }));
  });
  it("members see what's left", async () => {
    await withTenant(ctx(member), (q) => M.recordResearchSpend(q, member, { experimentId: randomUUID(), credits: 30 }));
    const b = ok(await M.budget(member));
    expect(b).toMatchObject({ limit: 100, spent: 30, left: 70 });
    await expect(M.budget(rep)).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("a run within budget goes ahead; one over it needs a lead's approval", async () => {
    expect(await withTenant(ctx(member), (q) => M.checkRunBudget(q, member, 50))).toEqual({ ok: true });
    expect(await withTenant(ctx(member), (q) => M.checkRunBudget(q, member, 71))).toEqual({ ok: false, needsApproval: true, left: 70 });
  });
  it("an approved over-budget run goes ahead, only for that run", async () => {
    const exp = randomUUID();
    const { id } = ok(await M.submit(member, meta, { kind: "over_budget_run", title: "Extra panel", payload: {}, experimentId: exp, credits: 80 }));
    expect(await withTenant(ctx(member), (q) => M.checkRunBudget(q, member, 80, { approvalId: id }))).toMatchObject({ ok: false, needsApproval: true });
    ok(await M.decide(lead, meta, { approvalId: id, decision: "approve" }));
    expect(await withTenant(ctx(member), (q) => M.checkRunBudget(q, member, 80, { approvalId: id }))).toEqual({ ok: true });
    expect(await withTenant(ctx(member), (q) => M.checkRunBudget(q, member, 200, { approvalId: id }))).toMatchObject({ ok: false });
  });
  it("a lead's own over-budget run also needs another lead or the owner", async () => {
    expect(await withTenant(ctx(lead), (q) => M.checkRunBudget(q, lead, 500))).toMatchObject({ ok: false, needsApproval: true });
  });
  it("the owner is never stopped by the department budget they set", async () => {
    expect(await withTenant(ctx(owner), (q) => M.checkRunBudget(q, owner, 500))).toEqual({ ok: true });
  });
  it("no budget means no department cap", async () => {
    const t2 = await makeTenant("NoBudget " + randomUUID().slice(0, 4));
    const m2: Actor = { userId: await makeUser(t2, "marketing_member"), tenantId: t2, role: "marketing_member" };
    expect(await withTenant(ctx(m2), (q) => M.checkRunBudget(q, m2, 10_000))).toEqual({ ok: true });
    expect(ok(await M.budget(m2))).toMatchObject({ limit: null, left: null });
  });
});

describe("notifications", () => {
  it("you read and clear only your own", async () => {
    const mine = ok(await M.notifications(member));
    expect(mine.length).toBeGreaterThan(0);
    const others = (await withTenant(ctx(member), (q) => q.query<{ user_id: string }>("select user_id from marketing.notifications"))).rows;
    expect(others.every((r) => r.user_id === member.userId)).toBe(true);
    ok(await M.markNotificationsRead(member));
    expect(ok(await M.notifications(member)).filter((n) => !n.read)).toEqual([]);
    expect(ok(await M.notifications(lead)).filter((n) => !n.read).length).toBeGreaterThan(0);
  });
  it("the inbox count is what's waiting for you", async () => {
    const n = ok(await M.inboxCount(lead2));
    expect(n).toBe(ok(await M.inbox(lead2)).length);
    expect(ok(await M.inboxCount(member))).toBe(0);
  });
});

describe("database guards on history and notifications", () => {
  it("history can't be written in someone else's name", async () => {
    const { id } = ok(await submitCopy(member, "History guard"));
    await expect(withTenant(ctx(member), (q) => q.query("insert into marketing.approval_events(tenant_id, approval_id, actor_user_id, action) values ($1,$2,$3,'approved')", [t, id, lead.userId])))
      .rejects.toThrow();
  });
  it("nobody can drop notifications on colleagues about work that isn't theirs", async () => {
    const { id } = ok(await submitCopy(member2, "Not mine"));
    await expect(withTenant(ctx(member), (q) => q.query("insert into marketing.notifications(tenant_id, user_id, kind, approval_id) values ($1,$2,'approved',$3)", [t, lead.userId, id])))
      .rejects.toThrow();
  });
  it("submissions record where they came from", async () => {
    const { id } = ok(await submitCopy(member, "With meta"));
    const a = await db<{ ip: string }>("select ip from platform.audit_log where tenant_id = $1 and action = 'marketing.submitted' and target_id = $2", [t, id]);
    expect(a[0].ip).toBe(meta.ip);
  });
});
