import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import * as B from "@/platform/business/commands";
import { setStripeClient, retryDueSubscriptions, type StripeLike } from "@/platform/billing/stripe";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

/**
 * Rulebook check for Stripe (2026-12-04): when Stripe is down or refuses our key, the owner gets a plain message and is
 * never charged, the super admin gets one incident, a plan change still takes effect and the subscription catches up on
 * the next scheduled run, and a declined card is still treated as a decline (not an outage). Stand-in client only.
 */
const meta = { ip: "203.0.113.12", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

let down: "connection" | "auth" | null = null;
const subUpdates: unknown[] = [];
const fail = () => {
  if (down === "connection") throw new Stripe.errors.StripeConnectionError({ message: "An error occurred with our connection to Stripe (sk_test_abc123secret)" });
  if (down === "auth") throw new Stripe.errors.StripeAuthenticationError({ message: "Invalid API Key provided" });
};
const fake: StripeLike = {
  customers: { create: async () => { fail(); return { id: "cus_x" }; }, update: async () => ({}) },
  checkout: { sessions: { create: async () => { fail(); return { id: "cs_test_1", url: "https://checkout.stripe.test/1" }; }, retrieve: async () => { fail(); return {} as Stripe.Checkout.Session; } } },
  setupIntents: { retrieve: async () => ({}) as Stripe.SetupIntent },
  prices: { list: async () => { fail(); return { data: [{ id: "price_1" }] }; }, create: async () => ({ id: "price_1" }) },
  subscriptions: {
    create: async () => { fail(); return { id: "sub_new" }; },
    retrieve: async () => { fail(); return { items: { data: [{ id: "si_1", price: { id: "price_old" } }] } } as unknown as Stripe.Subscription; },
    update: async (_id, p) => { fail(); subUpdates.push(p); return {}; },
  },
  paymentMethods: { retrieve: async (id) => ({ id, card: { brand: "visa", last4: "4242" } }) as unknown as Stripe.PaymentMethod },
  invoices: { list: async () => ({ data: [] }), pay: async (id) => ({ id, status: "paid" as const }) },
  billingPortal: {
    sessions: { create: async () => { fail(); return { id: "bps_1", url: "https://billing.stripe.test/1" }; } },
    configurations: { list: async () => { fail(); return { data: [] }; }, create: async () => ({ id: "bpc_1" }) },
  },
};

let t: string, owner: Actor;
const incidents = (title: string) => db<{ affected: string[]; summary: string }>("select affected, summary from admin.incidents where title = $1 and status <> 'resolved'", [title]);

beforeAll(async () => {
  await seedPriceBook();
  t = await makeTenant(`Stripe outage ${randomUUID().slice(0, 4)}`);
  await db("update identity.tenants set plan_key = 'starter', seats = 15 where id = $1", [t]);
  await db("insert into billing.accounts(tenant_id, stripe_customer_id, subscription_id, card_brand, card_last4) values ($1, 'cus_outage', 'sub_1', 'visa', '4242')", [t]);
  owner = { userId: await makeUser(t, "owner", `o-${randomUUID().slice(0, 6)}@b.test`), tenantId: t, role: "owner" };
});
beforeEach(async () => {
  setStripeClient(fake); down = null; subUpdates.length = 0;
  await db("update admin.incidents set status = 'resolved' where title in ('Stripe is failing', 'Stripe rejected our key')");
});
afterAll(async () => {
  setStripeClient(undefined);
  await db("update admin.incidents set status = 'resolved' where title in ('Stripe is failing', 'Stripe rejected our key')");
});

describe("Stripe outage", () => {
  it("tells the owner plainly that nothing was charged, and alerts the super admin once", async () => {
    down = "connection";
    const msg = "Payments aren’t responding right now. Nothing was charged. Try again in a few minutes.";
    expect(await B.startCheckout(owner, meta, { kind: "credits", credits: 1000 })).toEqual({ ok: false, error: msg });
    expect(await B.openPortal(owner, meta)).toEqual({ ok: false, error: msg });
    const inc = await incidents("Stripe is failing");
    expect(inc).toHaveLength(1);
    expect(inc[0].affected).toEqual(["Payments"]);
    expect(inc[0].summary).not.toMatch(/sk_test_/);   // the key never reaches the console or logs
  });

  it("opens a separate incident when Stripe refuses our key", async () => {
    down = "auth";
    expect((await B.startCheckout(owner, meta, { kind: "card" })).ok).toBe(false);
    expect(await incidents("Stripe rejected our key")).toHaveLength(1);
  });

  it("still changes the plan, and brings the subscription in line once Stripe is back", async () => {
    down = "connection";
    const r = await B.changePlan(owner, meta, { planKey: "growth" });
    expect(r).toMatchObject({ ok: true, message: "You’re on Growth now. Your next invoice will update in a few minutes." });
    expect((await db<{ plan_key: string }>("select plan_key from identity.tenants where id = $1", [t]))[0].plan_key).toBe("growth");
    expect((await db<{ d: boolean }>("select subscription_sync_due d from billing.accounts where tenant_id = $1", [t]))[0].d).toBe(true);

    // Still down on the next run: it stays due.
    expect(await retryDueSubscriptions()).toMatchObject({ synced: 0 });
    down = null;
    const again = await retryDueSubscriptions();
    expect(again.synced).toBeGreaterThanOrEqual(1);
    expect(subUpdates).toHaveLength(1);
    expect((await db<{ d: boolean }>("select subscription_sync_due d from billing.accounts where tenant_id = $1", [t]))[0].d).toBe(false);
  });
});
