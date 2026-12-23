import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as Ads from "@/products/launch/ads";
import { submitForApproval } from "@/products/launch/marketing";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor, BusinessRole } from "@/platform/identity/permissions";
import { withTenant, withPlatform } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";

/**
 * Hardening from the security review of the extended roles (migration 0073, findings S-005 to S-008):
 * research roles stay out of marketing's ads and approvals, only the owner moves a lead to someone else,
 * and prospects are sales data that research and front desk don't read.
 */
let t: string, exp: string, lead: string, draft: string, leadApproval: string;
const u: Partial<Record<BusinessRole, string>> = {};
const actor = (role: BusinessRole): Actor => ({ tenantId: t, userId: u[role]!, role });
const as = <T>(role: BusinessRole, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: t, userId: u[role]!, role: role as "owner" }, fn);
const count = (role: BusinessRole, sql: string, args: unknown[] = []) => as(role, async (q) => (await q.query(sql, [t, ...args])).rowCount ?? 0);
const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const RESEARCH = ["research", "co_admin_research"] as const;

beforeAll(async () => {
  t = await makeTenant();
  for (const r of ["owner", "sales", "sales_manager", "co_admin_sales", "marketing_lead", "marketing_member", ...RESEARCH, "front_desk"] as const) u[r] = await makeUser(t, r);
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    const tag = randomUUID().slice(0, 8);
    const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1, $2, 'Hard Co', 'Software') returning id", [t, "h-" + tag])).rows[0].id;
    const c = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, email) values ($1, $2, $3, 'Lee', 'lee@hard.example') returning id", [t, co, "c-" + tag])).rows[0].id;
    lead = (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4) returning id", [t, c, co, u.sales])).rows[0].id;
    exp = (await q.query<{ id: string }>("insert into research.experiments(tenant_id, created_by, model_type, brief, audience) values ($1, $2, 'buyer_panel', 'Which ad headline do dentists prefer?', '{}') returning id", [t, u.marketing_lead])).rows[0].id;
    draft = (await q.query<{ id: string }>("insert into ads.campaign_drafts(tenant_id, experiment_id, option_label, headline, body, created_by) values ($1, $2, 'A', 'Headline', 'Body', $3) returning id", [t, exp, u.marketing_lead])).rows[0].id;
    leadApproval = (await q.query<{ id: string }>("insert into marketing.approvals(tenant_id, kind, title, submitted_by) values ($1, 'ad_copy', 'Ad copy', $2) returning id", [t, u.marketing_member])).rows[0].id;
    await q.query("insert into marketing.approval_events(tenant_id, approval_id, actor_user_id, action) values ($1, $2, $3, 'submitted')", [t, leadApproval, u.marketing_member]);
  });
});

describe("S-005: ads are marketing work, in the app", () => {
  it.each(RESEARCH)("%s can't list or create ad drafts", async (role) => {
    await expect(Ads.drafts(actor(role))).rejects.toThrow(ForbiddenError);
    await expect(Ads.createDraftFromExperiment(actor(role), meta, { experimentId: randomUUID(), optionLabel: "A" })).rejects.toThrow(ForbiddenError);
    await expect(Ads.publishDraft(actor(role), meta, draft)).rejects.toThrow(ForbiddenError);
  });
  it.each(["owner", "marketing_lead", "marketing_member"] as const)("%s still lists ad drafts", async (role) => {
    const r = await Ads.drafts(actor(role));
    expect(r.ok && r.data.some((d) => d.id === draft)).toBe(true);
  });
});

describe("S-006: research stays out of marketing in the database", () => {
  it.each(RESEARCH)("%s reads no ads tables and can't write a draft", async (role) => {
    for (const tbl of ["ads.campaign_drafts", "ads.launches", "ads.results", "ads.receipts"]) expect(await count(role, `select 1 from ${tbl} where tenant_id = $1`)).toBe(0);
    await expect(as(role, (q) => q.query("insert into ads.campaign_drafts(tenant_id, experiment_id, option_label, headline, body, created_by) values ($1, $2, 'B', 'H', 'B', $3)", [t, exp, u[role]]))).rejects.toThrow(/row-level security/);
  });
  it.each(RESEARCH)("%s doesn't see marketing's approvals or their history", async (role) => {
    expect(await count(role, "select 1 from marketing.approvals where tenant_id = $1")).toBe(0);
    expect(await count(role, "select 1 from marketing.approval_events where tenant_id = $1")).toBe(0);
    await expect(as(role, (q) => q.query("insert into marketing.approvals(tenant_id, kind, title, submitted_by) values ($1, 'ad_copy', 'Sneaky', $2)", [t, u[role]]))).rejects.toThrow(/row-level security/);
  });
  it.each(RESEARCH)("%s can still ask for an over-budget run and see their own request", async (role) => {
    const id = await as(role, (q) => submitForApproval(q, actor(role), { kind: "over_budget_run", title: "Run over budget (90 credits)", payload: { credits: 90 }, credits: 90 }));
    expect(id).toBeTruthy();
    expect(await count(role, "select 1 from marketing.approvals where tenant_id = $1 and id = $2", [id])).toBe(1);
    expect(await count(role, "select 1 from marketing.approval_events where tenant_id = $1 and approval_id = $2", [id])).toBe(1);
    // The marketing lead sees it in the inbox.
    expect(await count("marketing_lead", "select 1 from marketing.approvals where tenant_id = $1 and id = $2", [id])).toBe(1);
  });
  it.each(RESEARCH)("%s can't file a request that is already decided, or fake a decision in the history (S-012)", async (role) => {
    await expect(as(role, (q) => q.query(`insert into marketing.approvals(tenant_id, kind, title, submitted_by, credits, status, decided_by, decided_at)
      values ($1, 'over_budget_run', 'Pre-approved', $2, 1000000, 'approved', $3, now())`, [t, u[role], u.owner]))).rejects.toThrow(/row-level security/);
    const id = await as(role, (q) => submitForApproval(q, actor(role), { kind: "over_budget_run", title: "Run over budget (40 credits)", payload: {}, credits: 40 }));
    await expect(as(role, (q) => q.query("insert into marketing.approval_events(tenant_id, approval_id, actor_user_id, action) values ($1, $2, $3, 'approved')", [t, id, u[role]])))
      .rejects.toThrow(/row-level security/);
  });
  it("marketing still sees its own approvals and history", async () => {
    expect(await count("marketing_lead", "select 1 from marketing.approvals where tenant_id = $1 and id = $2", [leadApproval])).toBe(1);
    expect(await count("marketing_member", "select 1 from marketing.approval_events where tenant_id = $1 and approval_id = $2", [leadApproval])).toBe(1);
  });
});

describe("S-007: only the owner moves a lead to someone else", () => {
  it.each(["sales_manager", "co_admin_sales"] as const)("%s can't take or hand off a rep's lead", async (role) => {
    await expect(as(role, (q) => q.query("update sales.leads set owner_id = $2 where id = $1", [lead, u[role]]))).rejects.toThrow(/Only the owner/);
  });
  it("a manager can still work the lead (stage, notes)", async () => {
    expect(await as("sales_manager", async (q) => (await q.query("update sales.leads set stage = 'contacted' where id = $1", [lead])).rowCount)).toBe(1);
  });
  it("the owner can move it and move it back", async () => {
    expect(await as("owner", async (q) => (await q.query("update sales.leads set owner_id = $2 where id = $1", [lead, u.sales_manager])).rowCount)).toBe(1);
    expect(await as("owner", async (q) => (await q.query("update sales.leads set owner_id = $2 where id = $1", [lead, u.sales])).rowCount)).toBe(1);
  });
});

describe("S-008: prospects are sales data", () => {
  it.each([...RESEARCH, "front_desk"] as const)("%s reads no prospect contacts or companies", async (role) => {
    expect(await count(role, "select 1 from sales.contacts where tenant_id = $1")).toBe(0);
    expect(await count(role, "select 1 from sales.companies where tenant_id = $1")).toBe(0);
  });
  it.each(["owner", "sales", "sales_manager", "co_admin_sales"] as const)("%s still reads them", async (role) => {
    expect(await count(role, "select 1 from sales.contacts where tenant_id = $1")).toBeGreaterThan(0);
    expect(await count(role, "select 1 from sales.companies where tenant_id = $1")).toBeGreaterThan(0);
  });
});

describe("S-012: every new approval is undecided, and only deciders write decisions (0075)", () => {
  it.each(["marketing_member", "marketing_lead"] as const)("%s can't file a request that is already approved", async (role) => {
    await expect(as(role, (q) => q.query(`insert into marketing.approvals(tenant_id, kind, title, submitted_by, status, decided_by, decided_at)
      values ($1, 'ad_copy', 'Pre-approved', $2, 'approved', $3, now())`, [t, u[role], u.owner]))).rejects.toThrow(/row-level security/);
  });
  it("a marketing member still files a normal request", async () => {
    const id = await as("marketing_member", (q) => submitForApproval(q, actor("marketing_member"), { kind: "ad_copy", title: "New ad copy", payload: {} }));
    expect(id).toBeTruthy();
  });
  it("a marketing member can't write a decision into the history; the lead can", async () => {
    const ev = "insert into marketing.approval_events(tenant_id, approval_id, actor_user_id, action) values ($1, $2, $3, 'approved')";
    await expect(as("marketing_member", (q) => q.query(ev, [t, leadApproval, u.marketing_member]))).rejects.toThrow(/row-level security/);
    expect(await as("marketing_lead", async (q) => (await q.query(ev, [t, leadApproval, u.marketing_lead])).rowCount)).toBe(1);
  });
  it.each(RESEARCH)("%s can't file under another module's reference", async (role) => {
    await expect(as(role, (q) => q.query(`insert into marketing.approvals(tenant_id, kind, title, submitted_by, credits, source_module, source_id)
      values ($1, 'over_budget_run', 'Squat', $2, 10, 'ads', $3)`, [t, u[role], randomUUID()]))).rejects.toThrow(/row-level security/);
    const ref = `${exp}:${randomUUID()}`;
    expect(await as(role, async (q) => (await q.query(`insert into marketing.approvals(tenant_id, kind, title, submitted_by, credits, experiment_id, source_module, source_id)
      values ($1, 'over_budget_run', 'Own run', $2, 10, $3, 'research', $4)`, [t, u[role], exp, ref])).rowCount)).toBe(1);
  });
});

describe("S-011: only ProveAndLaunch invites an owner (0075)", () => {
  const invite = (role: string) => "insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, '" + role + "', $3, $4, now() + interval '7 days') returning id";
  it("an owner can't invite another owner, or turn an invitation into one", async () => {
    await expect(as("owner", (q) => q.query(invite("owner"), [t, `o-${randomUUID()}@hard.example`, randomUUID(), u.owner]))).rejects.toThrow(/Only ProveAndLaunch can invite an owner/);
    const id = await as("owner", async (q) => (await q.query<{ id: string }>(invite("sales"), [t, `s-${randomUUID()}@hard.example`, randomUUID(), u.owner])).rows[0].id);
    await expect(as("owner", (q) => q.query("update identity.invitations set role = 'owner' where id = $1", [id]))).rejects.toThrow(/Only ProveAndLaunch can invite an owner/);
  });
  it("an owner can't refresh the link of an owner invitation", async () => {
    const id = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query<{ id: string }>(invite("owner"), [t, `p-${randomUUID()}@hard.example`, randomUUID(), u.owner])).rows[0].id);
    await expect(as("owner", (q) => q.query("update identity.invitations set token_hash = $2 where id = $1", [id, randomUUID()]))).rejects.toThrow(/Only ProveAndLaunch can invite an owner/);
  });
});

describe("S-013: spend can't lift the budget cap (0075)", () => {
  const spend = "insert into marketing.spend(tenant_id, experiment_id, credits, actor_user_id) values ($1, $2, $3, $4)";
  it.each(["marketing_member", ...RESEARCH] as const)("%s can't record a refund bigger than what was spent", async (role) => {
    await expect(as(role, (q) => q.query(spend, [t, null, -1000000, u[role]]))).rejects.toThrow(/belongs to an experiment/);
    const e = randomUUID();
    expect(await as(role, async (q) => (await q.query(spend, [t, e, 30, u[role]])).rowCount)).toBe(1);
    await expect(as(role, (q) => q.query(spend, [t, e, -31, u[role]]))).rejects.toThrow(/more than was spent/);
    expect(await as(role, async (q) => (await q.query(spend, [t, e, -30, u[role]])).rowCount)).toBe(1);
  });
  it("spend is recorded in your own name", async () => {
    await expect(as("marketing_member", (q) => q.query(spend, [t, null, 5, u.marketing_lead]))).rejects.toThrow(/your own name/);
  });
});
