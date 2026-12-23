import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { priceBook, providerCosts } from "@/platform/admin/console";
import * as C from "@/platform/admin/commands";
import { creditSources, losses, margin, netPerCredit, waterfallCost } from "@/platform/admin/pricing-math";
import { chargeSignalHits, markSignalsCharged } from "@/products/launch/sales/signal-billing";
import { countLentEmail } from "@/platform/integrations/outreach-usage";
import { chargeDueRegistrations } from "@/platform/integrations/texting";
import type { Actor } from "@/platform/identity/permissions";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

// Pricing review of 2026-12-05 (approved by the super admin): new price book version, charges for what used to be free
// to businesses but cost us, and the margin floor on publishing. Figures are in the report in project files.

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const balance = async (t: string) => Number((await db<{ b: string }>("select coalesce(sum(delta), 0) b from billing.credit_ledger where tenant_id = $1", [t]))[0].b);
const usage = (t: string, op: string) => db<{ delta: number; units: number }>("select delta, units from billing.credit_ledger where tenant_id = $1 and op = $2 order by id", [t, op]);
async function business(opening: number) {
  const id = await makeTenant(`Pricing ${randomUUID().slice(0, 6)}`);
  if (opening) await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, $2, 'seed', 'opening')", [id, opening]);
  return id;
}
const hit = (ref: string, source = "theirstack") => ({ ref, source });
const SIGNALS = { hiringFor: ["bookkeeper"] };

describe("margin arithmetic", () => {
  it("works out what a credit nets after Stripe for each way of buying it", () => {
    expect(netPerCredit(100, 1000, false) * 100).toBeCloseTo(9.68, 2);         // 1,000-credit pack
    expect(netPerCredit(99, 1000, true) * 100).toBeCloseTo(9.51, 2);           // Starter
    expect(netPerCredit(4000, 100000, true) * 100).toBeCloseTo(3.86, 2);       // old Enterprise: the root problem
    expect(netPerCredit(4000, 50000, true) * 100).toBeCloseTo(7.71, 2);        // new Enterprise
    expect(netPerCredit(0, 1000, true)).toBe(0);
  });

  it("flags an operation that costs more than a plan's credits bring in, and treats free ones as free", () => {
    const plans = [{ key: "enterprise", name: "Enterprise", fee: 4000, credits: 100000 }];
    const phone = { key: "phone_lookup", name: "Phone lookup", credits: 10, cost: 0.6 };
    const src = creditSources(0.1, plans);
    expect(src.map((s) => s.key)).toEqual(["pack", "enterprise"]);
    expect(margin(phone, src[1])!).toBeLessThan(0);
    expect(margin({ credits: 0, cost: 1 }, src[0])).toBeNull();
    expect(losses(0.1, plans, [phone]).map((l) => `${l.op}@${l.source}`)).toEqual(["phone_lookup@enterprise"]);
  });

  it("models a waterfall's cost per lookup and per success", () => {
    const email = waterfallCost([
      { provider: "A", item: "email", label: "", asked: 1, charged: 0.8, expected: 2.6, worst: 7 },
      { provider: "L", item: "email", label: "", asked: 0.26, charged: 0.5, expected: 8.8, worst: 11.65 },
      { provider: "T", item: "email", label: "", asked: 0.14, charged: 0.25, expected: 1, worst: 2 },
    ], 0.89);
    expect(email.perLookup.expected).toBeCloseTo(3.26, 1);
    expect(email.perSuccess.expected).toBeCloseTo(3.66, 1);
    expect(email.perSuccess.worst).toBeCloseTo(8.07, 1);
  });
});

describe("the reviewed price book", () => {
  it("is live: Enterprise 50,000, phone 15, number 30, research 150, AI call summary 2, and the new charges", async () => {
    const pb = await withPlatform(PLATFORM_ACTOR, (q) => priceBook(q));
    const credits = Object.fromEntries(pb.ops.map((o) => [o.key, o.credits]));
    expect(credits).toMatchObject({ phone_lookup: 15, number: 30, research: 150, ai_summary: 2, signals: 1, text_registration: 850, text_registration_monthly: 140, sequence_emails: 1 });
    expect(pb.plans.find((p) => p.key === "enterprise")?.credits).toBe(50000);
    expect(pb.ops.find((o) => o.key === "minute")!.cost).toBeCloseTo(0.014, 4);   // was 12¢, really about 1.4¢
  });

  it("loses money on no operation, on any plan or pack", async () => {
    const pb = await withPlatform(PLATFORM_ACTOR, (q) => priceBook(q));
    expect(losses(pb.unit, pb.plans, pb.ops)).toEqual([]);
  });

  it("refuses to publish prices that lose money unless the super admin accepts the loss", async () => {
    const admin: Actor = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
    const pb = await withPlatform(PLATFORM_ACTOR, (q) => priceBook(q));
    const r = await C.publishPrices(admin, { ip: "203.0.113.9", userAgent: "vitest" },
      { plans: {}, ops: { phone_lookup: 2 }, starts: "Today", reason: "Test a loss-making change", typed: `v${pb.version + 1}` });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.error).toMatch(/would lose money: Phone lookup on /);
    expect((await withPlatform(PLATFORM_ACTOR, (q) => priceBook(q))).version).toBe(pb.version);
  });
});

describe("provider cost tables (super admin only)", () => {
  it("groups each provider's prices and works out the email and phone waterfalls", async () => {
    const pc = await withPlatform(PLATFORM_ACTOR, (q) => providerCosts(q));
    expect(pc.providers.map((p) => p.name)).toEqual(expect.arrayContaining(["Apollo", "Lusha", "Treg", "TheirStack", "Telnyx"]));
    const phone = pc.routes.find((r) => r.route === "phone")!;
    expect(phone.steps.map((s) => s.provider)).toEqual(["Apollo", "Apollo", "Lusha", "Treg"]);
    expect(phone.perLookup.worst).toBeCloseTo(47.3, 0);
    expect(phone.perSuccess.worst).toBeCloseTo(59.9, 0);
  });

  it("is invisible to a business", async () => {
    const t = await business(0);
    const u = await makeUser(t, "owner");
    const rows = await withTenant({ tenantId: t, userId: u, role: "owner" }, async (q) => (await q.query("select * from admin.provider_costs")).rowCount);
    expect(rows).toBe(0);
    await expect(withTenant({ tenantId: t, userId: u, role: "owner" }, (q) => q.query("insert into admin.waterfall_routes(route, name, op_key, success_rate) values ('x','x','x',1)")))
      .rejects.toThrow(/row-level security|permission denied/);
  });
});

describe("signal searches: 1 credit per new company", () => {
  let t: string, u: string;
  const as = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: t, userId: u, role: "sales" }, fn);
  beforeAll(async () => { t = await business(3); u = await makeUser(t, "sales"); });

  it("charges for companies the business hasn't seen lately, keeps what it can afford, and never charges twice in 90 days", async () => {
    const first = await as(async (q) => {
      const r = await chargeSignalHits(q, t, u, SIGNALS, [hit("sig-1"), hit("sig-2")]);
      await q.query("insert into sales.companies(tenant_id, ref, name, industry) select $1, x, x, 'Other' from unnest($2::text[]) x", [t, r.keep.map((h) => h.ref)]);
      await markSignalsCharged(q, t, r.charged);
      return r;
    });
    expect(first).toMatchObject({ credits: 2, dropped: 0 });
    expect(await usage(t, "signals")).toEqual([{ delta: -2, units: 2 }]);
    // sig-1 again is free; only one of the two new ones fits the last credit.
    const again = await as((q) => chargeSignalHits(q, t, u, SIGNALS, [hit("sig-1"), hit("sig-3"), hit("sig-4")]));
    expect(again).toMatchObject({ credits: 1, dropped: 1, charged: ["sig-3"] });
    expect(again.keep.map((h) => h.ref)).toEqual(["sig-1", "sig-3"]);
    expect(await balance(t)).toBe(0);
  });

  it("charges nothing for demo results or a search without signals", async () => {
    const demo = await as((q) => chargeSignalHits(q, t, u, SIGNALS, [hit("mk-1", "demo")]));
    const plain = await as((q) => chargeSignalHits(q, t, u, { industry: "Dental clinics" } as never, [hit("ap-1", "apollo")]));
    expect([demo.credits, plain.credits, demo.keep.length, plain.keep.length]).toEqual([0, 0, 1, 1]);
  });
});

describe("emails on the lent sequence account: 1 credit per 10", () => {
  it("counts each sent email and charges whole blocks of 10 as the balance allows", async () => {
    const t = await business(1);
    const admin = await makeUser(null, "super_admin");
    await db("insert into integrations.outreach_platform_access(tenant_id, provider_key, enabled_by) values ($1, 'TestSequencer', $2)", [t, admin]);
    const send = (n: number) => withPlatform(PLATFORM_ACTOR, async (q) => { let c = 0; for (let i = 0; i < n; i++) c += await countLentEmail(q, "TestSequencer", t); return c; });
    expect(await send(25)).toBe(1);                       // 2 blocks due, 1 credit to pay with
    expect(await usage(t, "sequence_emails")).toEqual([{ delta: -1, units: 1 }]);
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 5, 'top up', 'purchase')", [t]);
    expect(await send(1)).toBe(1);                         // the block still owed is paid with the next email
    expect((await db<{ emails_unbilled: number; emails_total: string }>("select emails_unbilled, emails_total from integrations.outreach_usage where tenant_id = $1", [t]))[0])
      .toEqual({ emails_unbilled: 6, emails_total: "26" });
  });

  it("never charges a business that uses its own sequencer account", async () => {
    const t = await business(50);
    expect(await withPlatform(PLATFORM_ACTOR, (q) => countLentEmail(q, "TestSequencer", t))).toBe(0);
    expect(await db("select 1 from integrations.outreach_usage where tenant_id = $1", [t])).toHaveLength(0);
  });

  it("keeps each business's email count to itself", async () => {
    const [a, b] = [await business(0), await business(0)];
    await db("insert into integrations.outreach_usage(tenant_id, provider_key, emails_unbilled) values ($1, 'TestSequencer', 3), ($2, 'TestSequencer', 4)", [a, b]);
    const ua = await makeUser(a, "owner");
    const seen = await withTenant({ tenantId: a, userId: ua, role: "owner" }, async (q) => (await q.query<{ tenant_id: string }>("select tenant_id from integrations.outreach_usage")).rows);
    expect(seen.map((r) => r.tenant_id)).toEqual([a]);
    await expect(withTenant({ tenantId: a, userId: ua, role: "owner" }, (q) => q.query("insert into integrations.outreach_usage(tenant_id, provider_key) values ($1, 'X')", [b])))
      .rejects.toThrow(/row-level security/);
  });
});

describe("text registration: monthly carrier fee", () => {
  it("charges approved registrations monthly and pauses texting when the business can't pay", async () => {
    const t = await business(150);
    const u = await makeUser(t, "owner");
    await db(`insert into integrations.texting_registrations(tenant_id, status, details_ct, updated_by, charged_credits, next_charge_at)
      values ($1, 'approved', 'x', $2, 850, now() - interval '1 minute')`, [t, u]);
    await db("insert into integrations.phone_numbers(tenant_id, provider_key, e164, status, texting, monthly_credits, ordered_by) values ($1, 'Telnyx', '+15125550142', 'active', 'approved', 30, $2)", [t, u]);
    await chargeDueRegistrations();
    expect(await usage(t, "text_registration_monthly")).toEqual([{ delta: -140, units: 1 }]);
    await db("update integrations.texting_registrations set next_charge_at = now() - interval '1 minute' where tenant_id = $1", [t]);
    await chargeDueRegistrations();
    expect(await balance(t)).toBe(10);
    expect((await db<{ texting: string }>("select texting from integrations.phone_numbers where tenant_id = $1", [t]))[0].texting).toBe("pending");
  });
});

describe("migration 0052", () => {
  const SQL = readFileSync("shared/db/migrations/0052_pricing_review.sql", "utf8");
  async function scratch<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await c.connect();
    try { await c.query("begin"); return await fn(c); } finally { await c.query("rollback"); await c.end(); }
  }

  it("runs once: a second run adds no price book version", async () => {
    await scratch(async (c) => {
      const before = (await c.query("select max(version) v from admin.price_book")).rows[0].v;
      await c.query(SQL);
      expect((await c.query("select max(version) v from admin.price_book")).rows[0].v).toBe(before);
    });
  });

  it("leaves a database without a price book alone", async () => {
    await scratch(async (c) => {
      await c.query("delete from admin.operation_prices; update identity.tenants set plan_id = null; delete from admin.plans; delete from admin.price_book");
      await c.query(SQL);
      expect((await c.query("select count(*)::int n from admin.price_book")).rows[0].n).toBe(0);
    });
  });
});
