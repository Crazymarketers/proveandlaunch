import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as AI from "@/platform/ai";
import * as B from "@/platform/business/commands";
import { billing } from "@/platform/business/overview";
import { aiCapStatus } from "@/platform/billing/ai-cap";
import type { AssistantModel, ModelRequest } from "@/platform/ai/model";
import { mockModel } from "@/platform/ai/adapters/mock";
import { setGatewayProviderForTests } from "@/platform/ai/gateway";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

/**
 * The owner's monthly AI cap (AI layer map R4 part 3; owner's choice 2026-12-14: the owner sets it, no cap by default).
 * Only the owner sets it, it's audited, and once this month's AI drafts reach it the assistant and call summaries stop
 * before the model is asked, with nothing charged. Other spending and other businesses are untouched.
 */

const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const KEY = `test_llm_${randomUUID().slice(0, 8)}` as const;

function live(): AssistantModel & { seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return { engine: "live", seen, async generate(r) { seen.push(r); return mockModel.generate(r); } };
}

async function business(label: string) {
  const t = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [t]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  const owner: Actor = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  const rep: Actor = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry, city) values ($1,$2,'Cap Dental','Dental clinics','Austin, TX') returning id", [t, "c-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title) values ($1,$2,$3,'Cora Cap','Owner') returning id", [t, co, "p-" + tag]))[0].id;
  const lead = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage) values ($1,$2,$3,$4,'contacted') returning id", [t, ct, co, rep.userId]))[0].id;
  await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, outcome, notes) values ($1,$2,$3,'call','interested','Wants pricing in January')", [t, lead, rep.userId]);
  return { t, owner, rep, lead };
}
const useAi = (t: string, credits: number) => db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, op, units) values ($1, $2, 'AI assistant: earlier drafts', 'usage', 'ai', $3)", [t, -credits, credits]);
const status = (t: string) => withTenant({ tenantId: t, userId: PLATFORM_ACTOR.userId, role: "owner" }, (q) => aiCapStatus(q, t));
const balance = async (t: string) => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;

let a: Awaited<ReturnType<typeof business>>, other: Awaited<ReturnType<typeof business>>;
beforeAll(async () => {
  await db("insert into integrations.providers(key, display_name, category) values ($1, 'Test model', 'ai')", [KEY]);
  setGatewayProviderForTests(KEY);
  await seedPriceBook();
  a = await business("Capped");
  other = await business("Uncapped");
});
beforeEach(async () => { await db("update billing.accounts set ai_monthly_cap = null where tenant_id in ($1, $2)", [a.t, other.t]); });
afterEach(() => AI.setModelForTests(null));
afterAll(() => setGatewayProviderForTests(null));

describe("who sets the monthly AI cap", () => {
  it("only the owner, checked on the server", async () => {
    await expect(B.setAiMonthlyCap(a.rep, meta, { cap: 10 })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await status(a.t)).cap).toBeNull();
  });

  it("the owner sets and removes it, and each change is audited with the old and new value", async () => {
    expect(await B.setAiMonthlyCap(a.owner, meta, { cap: 25 })).toMatchObject({ ok: true });
    expect((await status(a.t)).cap).toBe(25);
    expect(await B.setAiMonthlyCap(a.owner, meta, { cap: null })).toMatchObject({ ok: true });
    expect((await status(a.t)).cap).toBeNull();
    const rows = await db<{ metadata: { before: string; after: string } }>(
      "select metadata from platform.audit_log where tenant_id = $1 and action = 'billing.ai_cap_set' order by id", [a.t]);
    expect(rows.map((r) => [r.metadata.before, r.metadata.after])).toEqual([["No limit", "25 credits a month"], ["25 credits a month", "No limit"]]);
  });

  it("the database refuses anyone but the owner changing it, even with a query of their own (S-122)", async () => {
    await expect(withTenant({ tenantId: a.t, userId: a.rep.userId, role: "sales" }, (q) =>
      q.query("update billing.accounts set ai_monthly_cap = 999 where tenant_id = $1", [a.t]))).rejects.toThrow(/Only the owner/);
    await expect(withTenant({ tenantId: a.t, userId: a.rep.userId, role: "sales" }, (q) =>
      q.query("update billing.accounts set updated_at = now() where tenant_id = $1", [a.t]))).resolves.toBeTruthy(); // other columns aren't guarded here
    expect((await status(a.t)).cap).toBeNull();
  });

  it("refuses a cap that isn't a whole number from 1 up", async () => {
    for (const cap of [0, -5, 2.5, 20_000_000]) expect((await B.setAiMonthlyCap(a.owner, meta, { cap })).ok).toBe(false);
    expect((await status(a.t)).cap).toBeNull();
  });
});

describe("the cap stops AI drafts", () => {
  it("lets drafts through with no cap (the default)", async () => {
    AI.setModelForTests(live());
    expect((await AI.prepareCall(a.rep, meta, { leadId: a.lead })).ok).toBe(true);
  });

  it("stops a paid draft before the model is asked once this month's AI use reaches the cap, and charges nothing", async () => {
    const used = (await status(a.t)).used;
    await B.setAiMonthlyCap(a.owner, meta, { cap: used + 1 });
    const m = live(); AI.setModelForTests(m);
    expect((await AI.prepareCall(a.rep, meta, { leadId: a.lead })).ok).toBe(true); // the last credit under the cap
    const before = await balance(a.t);
    expect(await AI.prepareCall(a.rep, meta, { leadId: a.lead })).toEqual({ ok: false, error: AI.AI_CAP_REACHED });
    expect(m.seen).toHaveLength(1);
    expect(await balance(a.t)).toBe(before);
    expect(await status(a.t)).toMatchObject({ reached: true, warn: true });
  });

  it("counts drafts asked for at the same moment one after another, so they can't slip past the cap together (S-121)", async () => {
    const used = (await status(a.t)).used;
    await B.setAiMonthlyCap(a.owner, meta, { cap: used + 1 });
    AI.setModelForTests(live());
    const rs = await Promise.all([1, 2, 3].map(() => AI.prepareCall(a.rep, meta, { leadId: a.lead })));
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect((await status(a.t)).used).toBe(used + 1);
  });

  it("warns at 80% and counts only AI drafts, not other spending", async () => {
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, op, units) values ($1, -40, 'Contact lookups', 'usage', 'lookup', 40)", [a.t]);
    const used = (await status(a.t)).used;
    await B.setAiMonthlyCap(a.owner, meta, { cap: used + 10 });
    await useAi(a.t, 8);
    expect(await status(a.t)).toMatchObject({ used: used + 8, warn: true, reached: false });
  });

  it("never touches another business", async () => {
    await B.setAiMonthlyCap(a.owner, meta, { cap: 1 });
    await useAi(a.t, 5);
    AI.setModelForTests(live());
    expect((await AI.prepareCall(other.rep, meta, { leadId: other.lead })).ok).toBe(true);
    expect((await status(other.t)).cap).toBeNull();
  });

  it("leaves the free demo writer alone", async () => {
    await B.setAiMonthlyCap(a.owner, meta, { cap: 1 });
    await useAi(a.t, 5);
    AI.setModelForTests(null);
    expect((await AI.prepareCall(a.rep, meta, { leadId: a.lead })).ok).toBe(true);
  });
});

describe("Billing shows the cap", () => {
  it("includes the cap and this month's AI use", async () => {
    await B.setAiMonthlyCap(a.owner, meta, { cap: 500 });
    const b = await withTenant({ tenantId: a.t, userId: a.owner.userId, role: "owner" }, (q) => billing(q, a.t));
    expect(b.aiCap).toMatchObject({ cap: 500, reached: false });
    expect(b.aiCap.used).toBeGreaterThan(0);
  });
});
