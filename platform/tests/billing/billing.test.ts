import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import * as B from "@/platform/business/commands";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import * as Ledger from "@/platform/billing/ledger";
import { billing } from "@/platform/business/overview";
import { billingSide } from "@/platform/admin/console";
import { standingOf, standing, PAYMENT_GRACE_DAYS } from "@/platform/billing/standing";
import { setStripeClient, handleStripeEvent, resetPortalConfigForTests, type StripeLike } from "@/platform/billing/stripe";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

/**
 * Stripe billing (test mode): grace then read-only after a failed payment, the customer portal, credit packs as
 * Stripe products, subscription webhooks, and usage by kind from the credit ledger. Stripe is a stand-in client.
 */
const meta = { ip: "203.0.113.11", userAgent: "vitest" };
const DAY = 86_400_000;
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const audits = (t: string, action: string) => db<{ metadata: Record<string, string>; actor_role: string }>("select * from platform.audit_log where tenant_id = $1 and action = $2 order by id", [t, action]);
const evt = (type: string, object: unknown) => ({ id: "evt_" + randomUUID().replace(/-/g, ""), object: "event", type, data: { object } }) as unknown as Stripe.Event;
const as = <T>(a: Actor, fn: (q: Parameters<Parameters<typeof withTenant>[1]>[0]) => Promise<T>) =>
  withTenant({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" }, fn);

const TEAM_RO = "Your business’s account is read-only because a payment is overdue. Ask your owner to update the card. Your work is safe.";
const OWNER_RO = "Your account is read-only because a payment is overdue. Update the card in Billing to carry on. Nothing has been deleted.";

// ---------- Stripe stand-in ----------
const calls: { method: string; args: unknown }[] = [];
const prices = new Map<string, { unit_amount: number; lookup: string }>();
const sessions = new Map<string, Stripe.Checkout.Session>();
let portalConfigs: { id: string; active: boolean; metadata: Stripe.Metadata | null }[] = [];
let openInvoices: { id: string; status: "open" }[] = [];
let payResult: "paid" | "declined" = "paid";
const fake: StripeLike = {
  customers: { create: async (p) => { calls.push({ method: "customers.create", args: p }); return { id: "cus_" + randomUUID().slice(0, 8) }; }, update: async () => ({}) },
  checkout: { sessions: {
    create: async (p) => {
      calls.push({ method: "checkout.create", args: p });
      const id = "cs_test_" + randomUUID().replace(/-/g, "");
      sessions.set(id, { id, metadata: p.metadata, customer: p.customer, mode: p.mode, status: "open", payment_status: "unpaid",
        amount_total: prices.get(String(p.line_items?.[0]?.price))?.unit_amount ?? null, setup_intent: p.mode === "setup" ? "seti_1" : null } as unknown as Stripe.Checkout.Session);
      return { id, url: `https://checkout.stripe.test/${id}` };
    },
    retrieve: async (id) => sessions.get(id)!,
  } },
  setupIntents: { retrieve: async () => ({ payment_method: { id: "pm_new", card: { brand: "visa", last4: "4242" } } }) as unknown as Stripe.SetupIntent },
  prices: {
    list: async (p) => ({ data: [...prices].filter(([, v]) => p.lookup_keys?.includes(v.lookup)).map(([id]) => ({ id })) }),
    create: async (p) => { calls.push({ method: "prices.create", args: p }); const id = "price_" + randomUUID().slice(0, 8); prices.set(id, { unit_amount: p.unit_amount!, lookup: p.lookup_key! }); return { id }; },
  },
  subscriptions: { create: async () => ({ id: "sub_" + randomUUID().slice(0, 6) }), retrieve: async () => ({ items: { data: [] } }) as unknown as Stripe.Subscription, update: async () => ({}) },
  paymentMethods: { retrieve: async (id) => ({ id, card: { brand: "mastercard", last4: "5454" } }) as unknown as Stripe.PaymentMethod },
  invoices: {
    list: async () => ({ data: openInvoices }),
    pay: async (id) => { calls.push({ method: "invoices.pay", args: id }); if (payResult === "declined") throw new Error("card_declined"); return { id, status: "paid" as const }; },
  },
  billingPortal: {
    sessions: { create: async (p) => { calls.push({ method: "portal.session", args: p }); return { id: "bps_1", url: "https://billing.stripe.test/session/1" }; } },
    configurations: {
      list: async () => ({ data: portalConfigs }),
      create: async (p) => { calls.push({ method: "portal.config", args: p }); const c = { id: "bpc_" + randomUUID().slice(0, 6), active: true, metadata: p.metadata as Stripe.Metadata }; portalConfigs.push(c); return { id: c.id }; },
    },
  },
};
const called = (m: string) => calls.filter((c) => c.method === m);

// ---------- Businesses ----------
async function business(label: string, opening = 500) {
  const t = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("update identity.tenants set plan_key = 'starter', seats = 15 where id = $1", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, $2, 'seed', 'opening')", [t, opening]);
  const customer = "cus_" + randomUUID().slice(0, 10);
  await db("insert into billing.accounts(tenant_id, stripe_customer_id) values ($1, $2)", [t, customer]);
  const owner: Actor = { userId: await makeUser(t, "owner", `o-${randomUUID().slice(0, 6)}@b.test`), tenantId: t, role: "owner" };
  const rep: Actor = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1, $2, 'Bright Smile Dental', 'Dental clinics') returning id", [t, "c-" + tag]))[0].id;
  const contact = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title) values ($1, $2, $3, 'Ana Ruiz', 'Office manager') returning id", [t, co, "p-" + tag]))[0].id;
  const lead = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4) returning id", [t, contact, co, rep.userId]))[0].id;
  await db("insert into sales.activities(tenant_id, lead_id, user_id, kind) values ($1, $2, $3, 'note')", [t, lead, rep.userId]);
  return { t, owner, rep, customer, contact, lead, name: (await db<{ name: string }>("select name from identity.tenants where id = $1", [t]))[0].name };
}
const failDaysAgo = (t: string, days: number) => db("update billing.accounts set payment_failed_at = now() - ($2 || ' days')::interval, failed_amount_cents = 9900 where tenant_id = $1", [t, String(days)]);

beforeAll(async () => { await seedPriceBook(); });
beforeEach(() => { setStripeClient(fake); calls.length = 0; openInvoices = []; payResult = "paid"; });
afterAll(() => setStripeClient(undefined));

describe("payment standing", () => {
  it("is active, then in grace for the grace period, then read-only", () => {
    const now = new Date("2026-12-04T12:00:00Z");
    expect(standingOf({ paymentFailedAt: null, failedAmountCents: null, subscriptionStatus: "active" }, now).state).toBe("active");
    const grace = standingOf({ paymentFailedAt: new Date(now.getTime() - 3 * DAY), failedAmountCents: 9900, subscriptionStatus: "past_due" }, now);
    expect(grace).toMatchObject({ state: "grace", amountCents: 9900 });
    expect(grace.graceEndsAt!.getTime()).toBe(now.getTime() - 3 * DAY + PAYMENT_GRACE_DAYS * DAY);
    expect(standingOf({ paymentFailedAt: new Date(now.getTime() - (PAYMENT_GRACE_DAYS + 1) * DAY), failedAmountCents: 9900, subscriptionStatus: "past_due" }, now).state).toBe("read_only");
    expect(standingOf({ paymentFailedAt: null, failedAmountCents: null, subscriptionStatus: "unpaid" }, now).state).toBe("read_only");
  });
});

describe("read-only after the grace period", () => {
  let b: Awaited<ReturnType<typeof business>>;
  beforeAll(async () => { b = await business("Overdue Dental"); });

  it("keeps everything working during the grace period", async () => {
    await failDaysAgo(b.t, 2);
    expect(await as(b.owner, (q) => standing(q, b.t))).toMatchObject({ state: "grace" });
    const r = await S.moveStage(b.rep, meta, { leadId: b.lead, stage: "contacted" } as never);
    expect(r).not.toEqual({ ok: false, error: TEAM_RO });
  });

  it("stops selling, spending and new team members once the grace period ends, on the server", async () => {
    await failDaysAgo(b.t, PAYMENT_GRACE_DAYS + 1);
    const refusedForTeam = [
      () => S.searchCompanies(b.rep, { industry: "Software" }),
      () => S.revealContact(b.rep, meta, { contactId: b.contact }),
      () => S.addToList(b.rep, meta, { contactIds: [b.contact], newList: "Q1" } as never),
      () => S.createLead(b.rep, meta, { contactId: b.contact }),
      () => S.logActivity(b.rep, meta, { leadId: b.lead, kind: "note", note: "hi" } as never),
      () => S.moveStage(b.rep, meta, { leadId: b.lead, stage: "won" } as never),
      () => S.startCall(b.rep, meta, { leadId: b.lead }),
      () => S.sendText(b.rep, meta, { leadId: b.lead, body: "hi" } as never),
      () => S.startSequence(b.rep, meta, { leadId: b.lead, sequenceId: "x" } as never),
      () => AI.prepareCall(b.rep, meta, { leadId: b.lead }),
    ];
    for (const f of refusedForTeam) expect(await f()).toEqual({ ok: false, error: TEAM_RO });
    expect(await B.inviteMember(b.owner, meta, { name: "New Rep", email: "new@b.test", role: "sales" })).toEqual({ ok: false, error: OWNER_RO });
    expect(await B.saveSettings(b.owner, meta, {} as never)).toEqual({ ok: false, error: OWNER_RO });
    expect(await S.saveSetup(b.owner, meta, { section: "outcomes", data: {} })).toEqual({ ok: false, error: OWNER_RO });
  });

  it("still lets people read, export, pay and handle privacy, and deletes nothing", async () => {
    const count = async () => (await db<{ l: number; a: number; c: number }>(`select (select count(*) from sales.leads where tenant_id = $1)::int l,
      (select count(*) from sales.activities where tenant_id = $1)::int a, (select count(*) from billing.credit_ledger where tenant_id = $1)::int c`, [b.t]))[0];
    const before = await count();
    expect((await S.pipeline(b.rep)).ok).toBe(true);
    expect((await S.leadDetail(b.rep, b.lead)).ok).toBe(true);
    expect((await S.dashboard(b.rep)).ok).toBe(true);
    expect(await B.exportData(b.owner, meta, { typed: b.name })).toMatchObject({ ok: true });
    expect(await B.startCheckout(b.owner, meta, { kind: "card" })).toMatchObject({ ok: true });
    expect(await B.openPortal(b.owner, meta)).toMatchObject({ ok: true });
    expect((await S.addSuppression(b.owner, meta, { value: `stop-${randomUUID().slice(0, 4)}@x.test` } as never)).ok).toBe(true);
    const after = await count();
    expect(after.l).toBe(before.l);
    expect(after.a).toBe(before.a);
    expect(after.c).toBe(before.c);
  });

  it("opens again as soon as the overdue invoice is paid", async () => {
    await handleStripeEvent(evt("invoice.paid", { id: "in_" + randomUUID().slice(0, 8), object: "invoice", customer: b.customer, number: "INV-9", amount_due: 9900,
      currency: "usd", status: "paid", created: 1764300000, status_transitions: { finalized_at: 1764300000 }, hosted_invoice_url: null, invoice_pdf: null, metadata: {} }));
    expect(await as(b.owner, (q) => standing(q, b.t))).toMatchObject({ state: "active" });
    expect((await audits(b.t, "billing.payment_recovered")).at(-1)!.metadata).toMatchObject({ before: "Overdue", after: "Paid" });
    expect(await S.moveStage(b.rep, meta, { leadId: b.lead, stage: "contacted" } as never)).not.toEqual({ ok: false, error: TEAM_RO });
  });

  it("publishes a paid invoice for the receipt email, and nothing for a zero invoice", async () => {
    const id = "in_" + randomUUID().slice(0, 8);
    const inv = (amount: number, iid: string) => ({ id: iid, object: "invoice", customer: b.customer, number: "INV-10", amount_due: amount, amount_paid: amount, currency: "usd", status: "paid",
      created: 1764300000, status_transitions: { finalized_at: 1764300000, paid_at: 1764300100 }, hosted_invoice_url: "https://invoice.stripe.com/i/x", invoice_pdf: null, metadata: {} });
    await handleStripeEvent(evt("invoice.paid", inv(4900, id)));
    await handleStripeEvent(evt("invoice.paid", inv(0, "in_" + randomUUID().slice(0, 8))));
    const rows = await db<{ payload: Record<string, unknown> }>("select payload from platform.events_outbox where type = 'billing.invoice_paid' and tenant_id = $1", [b.t]);
    expect(rows.map((r) => r.payload)).toEqual([{ businessId: b.t, invoiceId: id, number: "INV-10", amountCents: 4900, currency: "usd",
      paidAt: new Date(1764300100 * 1000).toISOString(), hostedUrl: "https://invoice.stripe.com/i/x" }]);
  });

  it("counts the grace period from the first decline, not Stripe's later retries", async () => {
    const c = await business("Retry Co");
    const inv = () => ({ id: "in_" + randomUUID().slice(0, 8), object: "invoice", customer: c.customer, number: "INV-1", amount_due: 9900, currency: "usd", status: "open",
      created: 1764300000, status_transitions: { finalized_at: 1764300000 }, hosted_invoice_url: null, invoice_pdf: null, metadata: {} });
    await handleStripeEvent(evt("invoice.payment_failed", inv()));
    await db("update billing.accounts set payment_failed_at = now() - interval '6 days' where tenant_id = $1", [c.t]);
    await handleStripeEvent(evt("invoice.payment_failed", inv()));
    const [a] = await db<{ payment_failed_at: Date }>("select payment_failed_at from billing.accounts where tenant_id = $1", [c.t]);
    expect(Date.now() - a.payment_failed_at.getTime()).toBeGreaterThan(5.9 * DAY);
  });

  it("tries the overdue invoice on a new card straight away", async () => {
    const c = await business("New Card Co");
    await failDaysAgo(c.t, PAYMENT_GRACE_DAYS + 2);
    openInvoices = [{ id: "in_overdue_1", status: "open" }];
    const r = await B.startCheckout(c.owner, meta, { kind: "card" });
    if (!r.ok) throw new Error(r.error);
    const id = String(r.data!.url).split("/").pop()!;
    sessions.set(id, { ...sessions.get(id)!, status: "complete" } as Stripe.Checkout.Session);
    expect(await B.confirmCheckout(c.owner, meta, { sessionId: id })).toMatchObject({ ok: true, message: "Card updated" });
    expect(called("invoices.pay").map((x) => x.args)).toEqual(["in_overdue_1"]);
    expect(await as(c.owner, (q) => standing(q, c.t))).toMatchObject({ state: "active" });
  });

  it("stays read-only if the new card is declined too", async () => {
    const c = await business("Declined Again Co");
    await failDaysAgo(c.t, PAYMENT_GRACE_DAYS + 2);
    openInvoices = [{ id: "in_overdue_2", status: "open" }];
    payResult = "declined";
    const r = await B.startCheckout(c.owner, meta, { kind: "card" });
    if (!r.ok) throw new Error(r.error);
    const id = String(r.data!.url).split("/").pop()!;
    sessions.set(id, { ...sessions.get(id)!, status: "complete" } as Stripe.Checkout.Session);
    expect(await B.confirmCheckout(c.owner, meta, { sessionId: id })).toMatchObject({ ok: true });
    expect(await as(c.owner, (q) => standing(q, c.t))).toMatchObject({ state: "read_only" });
  });
});

describe("customer portal", () => {
  beforeEach(() => { resetPortalConfigForTests(); portalConfigs = []; });

  it("is for owners only, checked on the server", async () => {
    const b = await business("Portal Perms");
    await expect(B.openPortal(b.rep, meta)).rejects.toBeInstanceOf(ForbiddenError);
    const mkt: Actor = { userId: await makeUser(b.t, "marketing_lead"), tenantId: b.t, role: "marketing_lead" };
    await expect(B.openPortal(mkt, meta)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("says payments aren't connected without a Stripe key", async () => {
    const b = await business("Portal Off");
    setStripeClient(null);
    expect(await B.openPortal(b.owner, meta)).toEqual({ ok: false, error: "Payments aren’t connected yet, so nothing can be charged. Ask Prove and Launch to connect them." });
  });

  it("opens Stripe's portal for this business's customer, with plan changes and cancelling kept in the app, and audits it", async () => {
    const b = await business("Portal Co");
    const r = await B.openPortal(b.owner, meta);
    expect(r).toMatchObject({ ok: true, data: { url: "https://billing.stripe.test/session/1" } });
    const [session] = called("portal.session");
    expect(session.args).toMatchObject({ customer: b.customer, return_url: expect.stringMatching(/\/app\/billing\?portal=1$/) });
    const [config] = called("portal.config");
    expect(config.args).toMatchObject({ features: { subscription_update: { enabled: false }, subscription_cancel: { enabled: false }, payment_method_update: { enabled: true }, invoice_history: { enabled: true } } });
    expect((await audits(b.t, "billing.portal_opened")).at(-1)).toMatchObject({ actor_role: "owner" });
    await B.openPortal(b.owner, meta);
    expect(called("portal.config")).toHaveLength(1);
  });

  it("reuses a portal configuration already in Stripe", async () => {
    const b = await business("Portal Reuse");
    portalConfigs = [{ id: "bpc_other", active: true, metadata: {} }, { id: "bpc_ours", active: true, metadata: { app: "proveandlaunch", v: "1" } }];
    await B.openPortal(b.owner, meta);
    expect(called("portal.config")).toHaveLength(0);
    expect(called("portal.session")[0].args).toMatchObject({ configuration: "bpc_ours" });
  });
});

describe("credit packs and plans as Stripe products", () => {
  it("sells a pack through one reusable Stripe price per pack and price", async () => {
    const b = await business("Pack Co");
    const r = await B.startCheckout(b.owner, meta, { kind: "credits", credits: 5000 });
    if (!r.ok) throw new Error(r.error);
    expect(called("prices.create")).toHaveLength(1);
    expect(called("prices.create")[0].args).toMatchObject({ lookup_key: "proveandlaunch_pack_5000_50000", unit_amount: 50000, product_data: { metadata: { kind: "credit_pack", credits: "5000" } } });
    const id = String(r.data!.url).split("/").pop()!;
    expect(sessions.get(id)!.amount_total).toBe(50000);
    await B.startCheckout(b.owner, meta, { kind: "credits", credits: 5000 });
    expect(called("prices.create")).toHaveLength(1);
  });

  it("puts the plan's seats and credits on its Stripe product", async () => {
    const b = await business("Seat Co");
    prices.clear();
    const r = await B.startCheckout(b.owner, meta, { kind: "card" });
    if (!r.ok) throw new Error(r.error);
    const id = String(r.data!.url).split("/").pop()!;
    sessions.set(id, { ...sessions.get(id)!, status: "complete" } as Stripe.Checkout.Session);
    await B.confirmCheckout(b.owner, meta, { sessionId: id });
    const plan = called("prices.create").find((c) => String((c.args as { lookup_key: string }).lookup_key).startsWith("proveandlaunch_starter"));
    expect(plan?.args).toMatchObject({ recurring: { interval: "month" }, product_data: { metadata: { kind: "plan", plan: "starter", seats: "15" } } });
  });
});

describe("subscription webhooks", () => {
  const sub = (id: string, customer: string, status: string, end = 1767225600) =>
    ({ id, object: "subscription", customer, status, metadata: {}, items: { data: [{ id: "si_1", current_period_end: end }] } });

  it("records created and updated subscriptions, and audits status changes", async () => {
    const b = await business("Sub Co");
    expect(await handleStripeEvent(evt("customer.subscription.created", sub("sub_a", b.customer, "trialing")))).toBe("subscription trialing");
    let [a] = await db<{ subscription_id: string; subscription_status: string; current_period_end: Date }>("select * from billing.accounts where tenant_id = $1", [b.t]);
    expect(a).toMatchObject({ subscription_id: "sub_a", subscription_status: "trialing" });
    expect(a.current_period_end.getTime()).toBe(1767225600 * 1000);
    expect(await handleStripeEvent(evt("customer.subscription.updated", sub("sub_a", b.customer, "past_due")))).toBe("subscription past_due");
    [a] = await db("select * from billing.accounts where tenant_id = $1", [b.t]);
    expect(a.subscription_status).toBe("past_due");
    expect((await audits(b.t, "billing.subscription_changed")).map((x) => x.metadata.after)).toEqual(["Trial", "Past due"]);
  });

  it("makes the account read-only when Stripe gives up and marks it unpaid", async () => {
    const b = await business("Unpaid Co");
    await handleStripeEvent(evt("customer.subscription.created", sub("sub_u", b.customer, "active")));
    await handleStripeEvent(evt("customer.subscription.updated", sub("sub_u", b.customer, "unpaid")));
    expect(await as(b.owner, (q) => standing(q, b.t))).toMatchObject({ state: "read_only" });
  });

  it("ignores late events for an older subscription, and clears the subscription when it ends", async () => {
    const b = await business("Old Sub Co");
    await handleStripeEvent(evt("customer.subscription.created", sub("sub_new", b.customer, "active")));
    expect(await handleStripeEvent(evt("customer.subscription.updated", sub("sub_old", b.customer, "unpaid")))).toBe("ignored: other subscription");
    expect(await handleStripeEvent(evt("customer.subscription.deleted", sub("sub_new", b.customer, "canceled")))).toBe("subscription ended");
    const [a] = await db<{ subscription_id: string | null; subscription_status: string }>("select * from billing.accounts where tenant_id = $1", [b.t]);
    expect(a).toMatchObject({ subscription_id: null, subscription_status: "canceled" });
  });

  it("keeps the card shown in billing in step with a card added in the portal", async () => {
    const b = await business("Portal Card Co");
    const r = await handleStripeEvent(evt("customer.updated", { id: b.customer, object: "customer", metadata: {}, invoice_settings: { default_payment_method: "pm_portal" } }));
    expect(r).toBe("card updated");
    const [a] = await db<{ card_brand: string; card_last4: string }>("select * from billing.accounts where tenant_id = $1", [b.t]);
    expect(a).toMatchObject({ card_brand: "mastercard", card_last4: "5454" });
    expect((await audits(b.t, "billing.card_updated")).at(-1)!.metadata).toMatchObject({ after: "Ending 5454" });
  });

  it("won't let an event for one business's customer touch another business", async () => {
    const a = await business("Alpha Billing"), b2 = await business("Bravo Billing");
    const r = await handleStripeEvent(evt("customer.subscription.updated", { ...sub("sub_x", a.customer, "unpaid"), metadata: { tenant_id: b2.t } }));
    expect(r).toBe("ignored: no business");
    expect(await as(b2.owner, (q) => standing(q, b2.t))).toMatchObject({ state: "active" });
  });
});

describe("usage by kind from the credit ledger", () => {
  it("adds usage up by operation for the business's own billing page, with no provider names", async () => {
    const b = await business("Usage Co", 1000);
    await as(b.owner, async (q) => {
      await Ledger.addEntry(q, { tenantId: b.t, delta: -2, reason: "Contact lookup: A", kind: "usage", actorUserId: b.rep.userId, op: "lookup", units: 1 });
      await Ledger.addEntry(q, { tenantId: b.t, delta: -2, reason: "Contact lookup: B", kind: "usage", actorUserId: b.rep.userId, op: "lookup", units: 1 });
      await Ledger.addEntry(q, { tenantId: b.t, delta: -15, reason: "Call, 5 min", kind: "usage", actorUserId: null, op: "minute", units: 5 });
      await Ledger.addEntry(q, { tenantId: b.t, delta: -4, reason: "Text, 2 parts (•••0111)", kind: "usage", actorUserId: b.rep.userId });
    });
    const view = await as(b.owner, (q) => billing(q, b.t));
    expect(view.usage.map((u) => [u.label, u.count, u.credits])).toEqual([["Call minutes", 5, 15], ["Contact lookups", 2, 4], ["Texts", 1, 4]]);
    expect(JSON.stringify(view.usage)).not.toMatch(/Apollo|Lusha|Treg|Telnyx|TheirStack|RingCentral/);
  });

  it("works out the operation from the reason when a writer doesn't pass it", async () => {
    const b = await business("Infer Co");
    await as(b.owner, (q) => Ledger.addEntry(q, { tenantId: b.t, delta: -3, reason: "Phone lookup: C", kind: "usage", actorUserId: null }));
    const [row] = await db<{ op: string; units: number }>("select op, units from billing.credit_ledger where tenant_id = $1 and kind = 'usage'", [b.t]);
    expect(row).toEqual({ op: "lookup", units: 1 });
  });

  it("keeps each business's usage to itself (RLS)", async () => {
    const a = await business("Iso A"), c = await business("Iso C");
    await as(c.owner, (q) => Ledger.addEntry(q, { tenantId: c.t, delta: -9, reason: "Call, 3 min", kind: "usage", actorUserId: null, op: "minute", units: 3 }));
    const from = new Date(Date.now() - DAY), to = new Date(Date.now() + DAY);
    expect(await as(a.owner, (q) => Ledger.usageByOp(q, c.t, from, to))).toEqual([]);
    expect(await as(c.owner, (q) => Ledger.usageByOp(q, c.t, from, to))).toEqual([{ op: "minute", units: 3, credits: 9 }]);
    await expect(as(a.owner, (q) => Ledger.addEntry(q, { tenantId: c.t, delta: -1, reason: "x", kind: "usage", actorUserId: null, op: "sms" }))).rejects.toThrow();
  });

  it("shows usage by kind, money collected and payment problems in the console revenue view", async () => {
    const b = await business("Revenue Co");
    await as(b.owner, (q) => Ledger.addEntry(q, { tenantId: b.t, delta: -6, reason: "Text, 3 parts", kind: "usage", actorUserId: null, op: "sms", units: 3 }));
    await failDaysAgo(b.t, PAYMENT_GRACE_DAYS + 3);
    const side = await withPlatform(PLATFORM_ACTOR, (q) => billingSide(q, new Date(Date.now() - DAY), new Date(Date.now() + DAY), 0.1));
    expect(side.usage.find((u) => u.op === "sms")).toMatchObject({ label: "Texts", unitName: "text parts" });
    expect(side.usage.find((u) => u.op === "sms")!.units).toBeGreaterThanOrEqual(3);
    expect(side.problems.find((p) => p.tenantId === b.t)).toMatchObject({ state: "read_only", amount: 99 });
    expect(side.collected).toEqual({ invoices: expect.any(Number), packs: expect.any(Number) });
  });
});

describe("card details", () => {
  it("are never stored: billing keeps only the brand and last four digits", async () => {
    const cols = (await db<{ column_name: string }>("select column_name from information_schema.columns where table_schema = 'billing'")).map((c) => c.column_name);
    expect(cols.filter((c) => /pan|cvc|cvv|exp_|expiry|card_number|card_num/.test(c))).toEqual([]);
    expect(cols).toEqual(expect.arrayContaining(["card_brand", "card_last4"]));
  });
});
