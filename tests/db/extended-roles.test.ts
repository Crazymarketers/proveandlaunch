import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { withTenant, withPlatform } from "@/shared/db/tenant";
import type { BusinessRole } from "@/platform/identity/permissions";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";

/**
 * Extended roles (migration 0072). The database keeps departments apart with deny-lists (no_sales, no_marketing), so
 * every new role must land on the right side of them, or it would see everything by default:
 * - sales side (sales manager, sales co-admin): sees the whole team's selling work, never research or marketing;
 * - research side (research, research co-admin): never individual sales work;
 * - front desk: neither, until its workspace exists;
 * - a rep still sees only their own work, and personal items (phone login, notifications) stay personal for everyone.
 */
let t: string, owner: string, rep: string, lead: string, call: string;
const u: Partial<Record<BusinessRole, string>> = {};
const NEW_ROLES = ["co_admin_sales", "co_admin_research", "research", "sales_manager", "front_desk"] as const;

beforeAll(async () => {
  t = await makeTenant();
  owner = await makeUser(t, "owner");
  rep = await makeUser(t, "sales");
  for (const r of [...NEW_ROLES, "marketing_lead", "marketing_member"] as const) u[r] = await makeUser(t, r);
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    const tag = randomUUID().slice(0, 8);
    const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1, $2, 'Role Co', 'Software') returning id", [t, "r-" + tag])).rows[0].id;
    const c = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name) values ($1, $2, $3, 'Pat') returning id", [t, co, "c-" + tag])).rows[0].id;
    lead = (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4) returning id", [t, c, co, rep])).rows[0].id;
    await q.query("insert into sales.activities(tenant_id, lead_id, user_id, kind) values ($1, $2, $3, 'note')", [t, lead, rep]);
    const num = (await q.query<{ id: string }>("insert into integrations.phone_numbers(tenant_id, provider_key, e164, status, monthly_credits, ordered_by) values ($1, 'Telnyx', $2, 'active', 20, $3) returning id",
      [t, "+1737" + String(Math.floor(Math.random() * 9e6) + 1e6), owner])).rows[0].id;
    call = (await q.query<{ id: string }>("insert into integrations.calls(tenant_id, lead_id, user_id, provider_key, external_id, number_id) values ($1, $2, $3, 'Telnyx', $4, $5) returning id",
      [t, lead, rep, "leg-" + tag, num])).rows[0].id;
    await q.query("insert into integrations.call_recordings(tenant_id, call_id, content_type, ciphertext) values ($1, $2, 'audio/mpeg', '\\x00')", [t, call]);
    await q.query("insert into integrations.agent_credentials(tenant_id, user_id, provider_key, credential_id, sip_username) values ($1, $2, 'Telnyx', $3, $4)", [t, rep, "cred-" + tag, "sip" + tag]);
    await q.query("insert into sales.notifications(tenant_id, user_id, kind, title) values ($1, $2, 'signal_matches', 'For the rep')", [t, rep]);
    await q.query("insert into marketing.budgets(tenant_id, monthly_credits) values ($1, 500)", [t]);
  });
});

const as = (role: BusinessRole, userId = role === "owner" ? owner : role === "sales" ? rep : u[role]!) => ({ tenantId: t, userId, role } as const);
const count = (role: BusinessRole, sql: string, args: unknown[] = []) =>
  withTenant(as(role), async (q) => (await q.query(sql, args)).rowCount);

describe("every new role can be held inside a business, never on the platform", () => {
  it.each(NEW_ROLES)("%s needs a business", async (role) => {
    await expect(makeUser(null, role)).rejects.toThrow();
  });
});

describe("the sales side sees the team's selling work (ASVS 4.1.3)", () => {
  const TEAM_WORK = [
    ["sales.leads", "id = $1", () => lead], ["sales.activities", "lead_id = $1", () => lead],
    ["integrations.calls", "id = $1", () => call], ["integrations.call_recordings", "call_id = $1", () => call],
  ] as const;
  it.each(["sales_manager", "co_admin_sales"] as const)("%s sees a rep's lead, activity, call and recording", async (role) => {
    for (const [table, where, arg] of TEAM_WORK) expect(await count(role, `select 1 from ${table} where ${where}`, [arg()]), table).toBe(1);
  });
  it.each(["sales_manager", "co_admin_sales"] as const)("%s can reassign a rep's lead", async (role) => {
    const r = await withTenant(as(role), (q) => q.query("update sales.leads set stage = stage where id = $1", [lead]));
    expect(r.rowCount).toBe(1);
  });
  it.each(["sales_manager", "co_admin_sales"] as const)("%s never sees a rep's phone login or notifications", async (role) => {
    expect(await count(role, "select 1 from integrations.agent_credentials where user_id = $1", [rep])).toBe(0);
    expect(await count(role, "select 1 from sales.notifications where user_id = $1", [rep])).toBe(0);
  });
  it.each(["sales_manager", "co_admin_sales"] as const)("%s never sees marketing or research data", async (role) => {
    expect(await count(role, "select 1 from marketing.budgets where tenant_id = $1", [t])).toBe(0);
    expect(await count("owner", "select 1 from marketing.budgets where tenant_id = $1", [t])).toBe(1);
  });
  it("a rep still sees only their own leads", async () => {
    const other = await makeUser(t, "sales");
    expect(await withTenant(as("sales", other), async (q) => (await q.query("select 1 from sales.leads where id = $1", [lead])).rowCount)).toBe(0);
    expect(await count("sales", "select 1 from sales.leads where id = $1", [lead])).toBe(1);
  });
});

describe("the research side never sees individual sales work", () => {
  it.each(["research", "co_admin_research", "marketing_lead", "marketing_member"] as const)("%s sees no leads, calls or recordings", async (role) => {
    expect(await count(role, "select 1 from sales.leads where id = $1", [lead])).toBe(0);
    expect(await count(role, "select 1 from integrations.calls where id = $1", [call])).toBe(0);
    expect(await count(role, "select 1 from integrations.call_recordings where call_id = $1", [call])).toBe(0);
  });
  it.each(["research", "co_admin_research"] as const)("%s can read marketing data", async (role) => {
    expect(await count(role, "select 1 from marketing.budgets where tenant_id = $1", [t])).toBe(1);
  });
});

describe("front desk sees neither department until its workspace exists", () => {
  it("front desk sees no leads, calls or marketing data", async () => {
    expect(await count("front_desk", "select 1 from sales.leads where id = $1", [lead])).toBe(0);
    expect(await count("front_desk", "select 1 from integrations.calls where id = $1", [call])).toBe(0);
    expect(await count("front_desk", "select 1 from marketing.budgets where tenant_id = $1", [t])).toBe(0);
  });
});

describe("who can give someone a role, enforced by the database", () => {
  it.each(NEW_ROLES)("an owner can create a %s login", async (role) => {
    const id = await withTenant(as("owner"), async (q) => (await q.query<{ id: string }>(
      "insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1, $2, 'New', $3, 'x', 'active') returning id",
      [t, `${role}-${randomUUID().slice(0, 6)}@example.test`, role])).rows[0].id);
    expect(id).toBeTruthy();
  });
  it("an owner can move a rep to sales manager and back", async () => {
    const r = await makeUser(t, "sales");
    await withTenant(as("owner"), (q) => q.query("update identity.users set role = 'sales_manager' where id = $1", [r]));
    await withTenant(as("owner"), (q) => q.query("update identity.users set role = 'sales' where id = $1", [r]));
  });
  it.each(["co_admin_sales", "sales_manager", "co_admin_research"] as const)("a %s can't change anyone's role or create logins", async (role) => {
    const r = await makeUser(t, "sales");
    await expect(withTenant(as(role), (q) => q.query("update identity.users set role = 'sales_manager' where id = $1", [r]))).rejects.toThrow(/owner/i);
    await expect(withTenant(as(role), (q) => q.query(
      "insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1, $2, 'X', 'sales', 'x', 'active')",
      [t, `x-${randomUUID().slice(0, 6)}@example.test`]))).rejects.toThrow();
  });
  it("an owner still can't make an owner", async () => {
    const r = await makeUser(t, "sales_manager");
    await expect(withTenant(as("owner"), (q) => q.query("update identity.users set role = 'owner' where id = $1", [r]))).rejects.toThrow(/owner/i);
  });
});

describe("sellers who aren't reps can still invoice", () => {
  it.each(["sales_manager", "co_admin_sales"] as const)("%s can add a customer", async (role) => {
    await withTenant(as(role), (q) => q.query("insert into payments.customers(tenant_id, email, stripe_customer_id) values ($1, $2, $3)",
      [t, `buyer-${randomUUID().slice(0, 6)}@example.test`, "cus_" + randomUUID().slice(0, 8)]));
  });
  it("research can't add a customer", async () => {
    await expect(withTenant(as("research"), (q) => q.query("insert into payments.customers(tenant_id, email, stripe_customer_id) values ($1, $2, $3)",
      [t, `b-${randomUUID().slice(0, 6)}@example.test`, "cus_" + randomUUID().slice(0, 8)]))).rejects.toThrow();
  });
});
