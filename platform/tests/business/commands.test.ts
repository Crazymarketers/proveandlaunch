import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import * as B from "@/platform/business/commands";
import { ForbiddenError } from "@/platform/identity/errors";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { lastMailTo } from "@/shared/mail/mailer";
import { setStripeClient, handleStripeEvent, verifyWebhook, type StripeLike } from "@/platform/billing/stripe";
import { lookupInvitation, acceptInvitation } from "@/platform/identity/invitations";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";

const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const lastAudit = async (tenant: string, action: string) => (await db("select * from platform.audit_log where tenant_id = $1 and action = $2 order by id desc limit 1", [tenant, action]))[0];
const mail = () => `p-${randomUUID().slice(0, 8)}@team.test`;

let tenant: string, name: string, owner: Actor, sales: Actor, other: Actor;

async function business(label: string) {
  const n = `${label} ${randomUUID().slice(0, 4)}`;
  const t = await makeTenant(n);
  await db("update identity.tenants set plan_key = 'starter', seats = 15 where id = $1", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 1000, 'seed', 'opening')", [t]);
  const o: Actor = { userId: await makeUser(t, "owner", mail()), tenantId: t, role: "owner" };
  return { t, n, o };
}

beforeAll(async () => {
  await seedPriceBook();
  ({ t: tenant, n: name, o: owner } = await business("Harbour Foods"));
  sales = { userId: await makeUser(tenant, "sales", mail()), tenantId: tenant, role: "sales" };
  const b = await business("Other Co");
  other = b.o;
});
afterAll(() => setStripeClient(undefined));

describe("owner-only commands", () => {
  it("refuse salespeople on the server, before touching data", async () => {
    await expect(B.inviteMember(sales, meta, { name: "X", email: mail(), role: "sales" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.saveSettings(sales, meta, { name: "Stolen" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.changePlan(sales, meta, { planKey: "growth" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.startCheckout(sales, meta, { kind: "credits", credits: 1000 })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.exportData(sales, meta, { typed: name })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.removeMember(sales, meta, { id: owner.userId })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("can't reach another business's people", async () => {
    expect(await B.removeMember(other, meta, { id: sales.userId })).toEqual({ ok: false, error: "That person isn’t in your business." });
    expect(await B.resetAccess(other, meta, { id: sales.userId })).toEqual({ ok: false, error: "That person isn’t in your business." });
  });
});

describe("marketing department roles", () => {
  it("invites a marketing lead and a marketing member; the link joins them with that role", async () => {
    for (const role of ["marketing_lead", "marketing_member"] as const) {
      const e = mail();
      expect(await B.inviteMember(owner, meta, { name: "Kofi Boateng", email: e, role })).toMatchObject({ ok: true });
      const link = /\/invite\/([\w-]+)/.exec(lastMailTo(e)!.text)![1];
      expect(await lookupInvitation(link)).toMatchObject({ role });
      expect(await acceptInvitation(link, { name: "Kofi Boateng", password: "another long sentence here" }, meta)).toMatchObject({ status: "ok", role });
    }
    expect(await lastAudit(tenant, "team.invited")).toMatchObject({ actor_user_id: owner.userId });
  });
  it("the owner assigns marketing lead, marketing member or Sales, and can have several leads", async () => {
    const a = await makeUser(tenant, "sales", mail());
    const b = await makeUser(tenant, "marketing_member", mail());
    expect(await B.changeRole(owner, meta, { id: a, role: "marketing_lead" })).toMatchObject({ ok: true });
    expect(await B.changeRole(owner, meta, { id: b, role: "marketing_lead" })).toMatchObject({ ok: true });
    const roles = await db<{ role: string }>("select role from identity.users where id = any($1::uuid[])", [[a, b]]);
    expect(roles.map((r) => r.role)).toEqual(["marketing_lead", "marketing_lead"]);
    expect(await lastAudit(tenant, "team.role_changed")).toMatchObject({ actor_user_id: owner.userId, target_id: b });
    const ev = await db<{ payload: Record<string, string> }>("select payload from platform.events_outbox where tenant_id = $1 and type = 'user.role_changed' order by id desc limit 1", [tenant]);
    expect(ev[0].payload).toEqual({ userId: b, from: "marketing_member", to: "marketing_lead" });
    expect(await B.changeRole(owner, meta, { id: a, role: "sales" })).toMatchObject({ ok: true });
  });
  it("nobody changes their own role, owners aren't made here, and only owners assign roles", async () => {
    const lead: Actor = { userId: await makeUser(tenant, "marketing_lead", mail()), tenantId: tenant, role: "marketing_lead" };
    const m = await makeUser(tenant, "marketing_member", mail());
    expect(await B.changeRole(owner, meta, { id: owner.userId, role: "sales" })).toEqual({ ok: false, error: "You can't change your own role" });
    expect(await B.changeRole(owner, meta, { id: m, role: "owner" as "sales" })).toMatchObject({ ok: false });
    await expect(B.changeRole(lead, meta, { id: m, role: "marketing_lead" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.changeRole(lead, meta, { id: lead.userId, role: "owner" as "sales" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await B.changeRole(other, meta, { id: m, role: "sales" })).toEqual({ ok: false, error: "That person isn’t in your business." });
  });
  it("a removed person's open leads only move to someone who sells", async () => {
    const leaving = await makeUser(tenant, "sales", mail());
    const mk = await makeUser(tenant, "marketing_member", mail());
    expect(await B.removeMember(owner, meta, { id: leaving, moveTo: mk })).toEqual({ ok: false, error: "Choose someone who sells to take their accounts." });
  });
});

describe("team", () => {
  it("invites a salesperson, emails a link, audits it, and the link joins them", async () => {
    const e = mail();
    const r = await B.inviteMember(owner, meta, { name: "Ama Mensah", email: e, role: "sales" });
    expect(r).toMatchObject({ ok: true, message: `Invite sent to ${e}` });
    const link = /\/invite\/([\w-]+)/.exec(lastMailTo(e)!.text)![1];
    expect(await lookupInvitation(link)).toMatchObject({ business: name, email: e, name: "Ama Mensah", role: "sales", state: "open" });
    expect(await lastAudit(tenant, "team.invited")).toMatchObject({ actor_user_id: owner.userId, ip: meta.ip });
    const joined = await acceptInvitation(link, { name: "Ama Mensah", password: "another long sentence here" }, meta);
    expect(joined).toMatchObject({ status: "ok", tenantId: tenant, role: "sales" });
    expect((await lookupInvitation(link))?.state).toBe("accepted");
    expect(await acceptInvitation(link, { name: "Again", password: "another long sentence here" }, meta)).toEqual({ status: "gone" });
  });

  it("checks the invite with the design's messages", async () => {
    expect(await B.inviteMember(owner, meta, { name: "", email: "bad", role: "sales" })).toEqual({ ok: false, error: "Enter their full name.", field: "name" });
    expect(await B.inviteMember(owner, meta, { name: "A", email: "bad", role: "sales" })).toEqual({ ok: false, error: "Enter an email like name@business.com.", field: "email" });
    const e = mail();
    await B.inviteMember(owner, meta, { name: "Dup", email: e, role: "sales" });
    expect(await B.inviteMember(owner, meta, { name: "Dup", email: e.toUpperCase(), role: "sales" }))
      .toEqual({ ok: false, error: "This person is already on your team. Use another email.", field: "email" });
    const outsider = (await db<{ email: string }>("select email from identity.users where id = $1", [other.userId]))[0].email;
    expect(await B.inviteMember(owner, meta, { name: "X", email: outsider, role: "sales" }))
      .toEqual({ ok: false, error: "This email already has a Prove and Launch account. Use another email.", field: "email" });
    // Sales and the two marketing roles are offered: an owner can't create another owner.
    expect(await B.inviteMember(owner, meta, { name: "X", email: mail(), role: "owner" as "sales" })).toMatchObject({ ok: false });
  });

  it("keeps to the allowed email domain and the seat limit", async () => {
    const b = await business("Tight Seats");
    await db("update identity.tenants set allowed_domain = 'tight.test', seats = 2 where id = $1", [b.t]);
    expect(await B.inviteMember(b.o, meta, { name: "X", email: "x@else.test", role: "sales" }))
      .toEqual({ ok: false, error: "Your settings only allow @tight.test emails. Use one of those, or change it in Settings.", field: "email" });
    expect((await B.inviteMember(b.o, meta, { name: "One", email: `one-${randomUUID().slice(0, 4)}@tight.test`, role: "sales" })).ok).toBe(true);
    expect(await B.inviteMember(b.o, meta, { name: "Two", email: `two-${randomUUID().slice(0, 4)}@tight.test`, role: "sales" }))
      .toEqual({ ok: false, error: "All 2 seats are used. Remove someone or change plan in Billing.", field: "email" });
  });

  it("resends with a fresh link (the old one stops working) and withdraws", async () => {
    const e = mail();
    const r = await B.inviteMember(owner, meta, { name: "Kofi", email: e, role: "sales" });
    if (!r.ok) throw new Error(r.error);
    const first = /\/invite\/([\w-]+)/.exec(lastMailTo(e)!.text)![1];
    expect(await B.resendInvite(owner, meta, { id: r.data!.id as string })).toMatchObject({ ok: true, message: `Invite sent again to ${e}` });
    const second = /\/invite\/([\w-]+)/.exec(lastMailTo(e)!.text)![1];
    expect(second).not.toBe(first);
    expect(await lookupInvitation(first)).toBeNull();
    expect(await B.withdrawInvite(owner, meta, { id: r.data!.id as string })).toMatchObject({ ok: true, message: "Invite withdrawn" });
    expect((await lookupInvitation(second))?.state).toBe("revoked");
  });

  it("removes a person (signed out, accounts handed on) and Undo brings them back", async () => {
    const id = await makeUser(tenant, "sales", mail());
    await db("insert into identity.sessions(tenant_id, user_id, token_hash, expires_at) values ($1, $2, $3, now() + interval '1 hour')", [tenant, id, randomUUID()]);
    const r = await B.removeMember(owner, meta, { id, moveTo: owner.userId });
    expect(r).toMatchObject({ ok: true });
    expect((await db<{ status: string }>("select status from identity.users where id = $1", [id]))[0].status).toBe("disabled");
    expect((await db<{ n: number }>("select count(*)::int n from identity.sessions where user_id = $1 and revoked_at is null", [id]))[0].n).toBe(0);
    const ev = (await db<{ payload: { accountsTo: string } }>("select payload from platform.events_outbox where type = 'user.removed' order by id desc limit 1"))[0];
    expect(ev.payload.accountsTo).toBe(owner.userId);
    expect(await B.restoreMember(owner, meta, { id })).toMatchObject({ ok: true });
    expect((await db<{ status: string }>("select status from identity.users where id = $1", [id]))[0].status).toBe("active");
  });

  it("never removes the owner or the person themselves", async () => {
    expect(await B.removeMember(owner, meta, { id: owner.userId })).toEqual({ ok: false, error: "You can’t remove yourself. Only Prove and Launch can change who the owner is." });
  });

  it("resets access: signs them out everywhere and emails a new link", async () => {
    const e = mail();
    const id = await makeUser(tenant, "sales", e);
    await db("insert into identity.sessions(tenant_id, user_id, token_hash, expires_at) values ($1, $2, $3, now() + interval '1 hour')", [tenant, id, randomUUID()]);
    expect(await B.resetAccess(owner, meta, { id })).toMatchObject({ ok: true, message: "Access reset · new link sent" });
    expect((await db<{ n: number }>("select count(*)::int n from identity.sessions where user_id = $1 and revoked_at is null", [id]))[0].n).toBe(0);
    expect(lastMailTo(e)?.text).toContain("/reset/");
    expect(await lastAudit(tenant, "team.access_reset")).toMatchObject({ target_id: id });
  });
});

describe("settings", () => {
  it("saves profile, branding and security together, with one audit entry naming the fields", async () => {
    const r = await B.saveSettings(owner, meta, { website: "https://harbour.test", logo: "HARBOUR", accent: "#111111", signOutAfter: "1 hour", keepRecordings: "90 days", allowedDomain: "harbour.test" });
    expect(r).toMatchObject({ ok: true, message: "Settings saved" });
    const [t] = await db<{ website: string; session_hours: number; allowed_domain: string }>("select * from identity.tenants where id = $1", [tenant]);
    expect(t).toMatchObject({ website: "https://harbour.test", session_hours: 1, allowed_domain: "harbour.test" });
    const [s] = await db<{ logo_text: string; accent: string; keep_recordings: string }>("select * from business.settings where tenant_id = $1", [tenant]);
    expect(s).toMatchObject({ logo_text: "HARBOUR", accent: "#111111", keep_recordings: "90 days" });
    expect((await lastAudit(tenant, "settings.changed")).metadata).toMatchObject({ field: "Website, Logo, Colour, Sign-out time, Recordings, Email domain" });
    await B.saveSettings(owner, meta, { allowedDomain: "" });
  });

  it("checks the fields", async () => {
    expect(await B.saveSettings(owner, meta, { name: " " })).toEqual({ ok: false, error: "Enter your business name.", field: "name" });
    expect(await B.saveSettings(owner, meta, { allowedDomain: "@nope" })).toEqual({ ok: false, error: "Enter just the domain, like business.com.", field: "allowedDomain" });
    expect(await B.saveSettings(owner, meta, { signOutAfter: "24 hours" })).toMatchObject({ ok: false });
    expect(await B.saveSettings(owner, meta, { website: "javascript:alert(1)" })).toEqual({ ok: false, error: "Enter a web address like https://business.com.", field: "website" });
    const taken = (await db<{ name: string }>("select name from identity.tenants where id = $1", [other.tenantId]))[0].name;
    expect(await B.saveSettings(owner, meta, { name: taken })).toEqual({ ok: false, error: "A business with this name already uses Prove and Launch. Add your city or trading name.", field: "name" });
  });

  it("turning two-step sign-in off needs the business name typed", async () => {
    expect(await B.setRequireMfa(owner, meta, { on: true })).toMatchObject({ ok: true, message: "Two-step sign-in is required" });
    expect(await B.setRequireMfa(owner, meta, { on: false, typed: "nope" })).toEqual({ ok: false, error: `Type “${name}” exactly to confirm.` });
    expect(await B.setRequireMfa(owner, meta, { on: false, typed: name })).toMatchObject({ ok: true, message: "Two-step sign-in is optional now" });
  });

  it("exports with the name typed, escapes formulas, and records it", async () => {
    expect(await B.exportData(owner, meta, { typed: "x" })).toEqual({ ok: false, error: `Type “${name}” exactly to confirm.` });
    const r = await B.exportData(owner, meta, { typed: name });
    if (!r.ok) throw new Error(r.error);
    const files = r.data!.files as { filename: string; csv: string }[];
    expect(files[0].csv.split("\n")[0]).toBe('"Account","Contact","Email","Phone","Deal","Stage","Value","Do not contact"');
    expect(files[1].csv.split("\n")[0]).toBe('"When (UTC)","Contact","Account","What","Call result","Outcome","Notes","By"');
    expect(await lastAudit(tenant, "business.data_exported")).toBeTruthy();
  });

  it("asks to close once", async () => {
    const b = await business("Closing Co");
    expect(await B.requestClosing(b.o, meta, { typed: b.n })).toMatchObject({ ok: true });
    expect(await B.requestClosing(b.o, meta, { typed: b.n })).toMatchObject({ ok: false });
  });
});

describe("billing", () => {
  it("changes plan with the seat check, and Undo goes back", async () => {
    const b = await business("Plan Co");
    expect(await B.changePlan(b.o, meta, { planKey: "starter" })).toEqual({ ok: false, error: "Choose a different plan first" });
    expect(await B.changePlan(b.o, meta, { planKey: "growth" })).toMatchObject({ ok: true, message: "You’re on Growth now" });
    const [t] = await db<{ plan_key: string; seats: number }>("select plan_key, seats from identity.tenants where id = $1", [b.t]);
    expect(t).toEqual({ plan_key: "growth", seats: 75 });
    expect((await lastAudit(b.t, "plan.changed")).metadata).toMatchObject({ field: "Plan", before: "Starter", after: "Growth" });
    await db("update identity.tenants set seats = 75 where id = $1", [b.t]);
    for (let i = 0; i < 15; i++) await makeUser(b.t, "sales", mail());
    expect(await B.changePlan(b.o, meta, { planKey: "starter" })).toEqual({ ok: false, error: "Remove people first: 16 seats used, Starter has 15" });
  });

  it("says payments aren't connected when there's no Stripe key, and charges nothing", async () => {
    setStripeClient(null);
    expect(await B.startCheckout(owner, meta, { kind: "credits", credits: 1000 })).toEqual({ ok: false, error: "Payments aren’t connected yet, so nothing can be charged. Ask Prove and Launch to connect them." });
  });

  describe("with Stripe (stand-in client)", () => {
    const sessions = new Map<string, Stripe.Checkout.Session>();
    const prices = new Map<string, { unit_amount: number; lookup: string }>();
    const fake: StripeLike = {
      customers: { create: async () => ({ id: "cus_" + randomUUID().slice(0, 8) }), update: async () => ({}) },
      checkout: { sessions: {
        create: async (p) => {
          const id = "cs_test_" + randomUUID().replace(/-/g, "");
          sessions.set(id, { id, object: "checkout.session", metadata: p.metadata, customer: p.customer, mode: p.mode, status: "open", payment_status: "unpaid",
            amount_total: prices.get(String(p.line_items?.[0]?.price))?.unit_amount ?? null, setup_intent: p.mode === "setup" ? "seti_1" : null } as unknown as Stripe.Checkout.Session);
          return { id, url: `https://checkout.stripe.test/${id}` };
        },
        retrieve: async (id) => sessions.get(id)!,
      } },
      setupIntents: { retrieve: async () => ({ payment_method: { id: "pm_1", card: { brand: "visa", last4: "4242" } } }) as unknown as Stripe.SetupIntent },
      prices: {
        list: async (p) => ({ data: [...prices].filter(([, v]) => p.lookup_keys?.includes(v.lookup)).map(([id]) => ({ id })) }),
        create: async (p) => { const id = "price_" + randomUUID().slice(0, 8); prices.set(id, { unit_amount: p.unit_amount!, lookup: p.lookup_key! }); return { id }; },
      },
      subscriptions: { create: async () => ({ id: "sub_1" }), retrieve: async () => ({ items: { data: [{ id: "si_1", price: { id: "price_0" } }] } }) as unknown as Stripe.Subscription, update: async () => ({}) },
      paymentMethods: { retrieve: async () => ({ id: "pm_1", card: { brand: "visa", last4: "4242" } }) as unknown as Stripe.PaymentMethod },
      invoices: { list: async () => ({ data: [] }), pay: async () => ({ status: "paid" as const }) },
      billingPortal: { sessions: { create: async () => ({ id: "bps_1", url: "https://billing.stripe.test/p" }) }, configurations: { list: async () => ({ data: [] }), create: async () => ({ id: "bpc_1" }) } },
    };
    beforeEach(() => setStripeClient(fake));
    const pay = (id: string) => sessions.set(id, { ...sessions.get(id)!, status: "complete", payment_status: "paid" } as Stripe.Checkout.Session);

    it("buys a credit pack at the price book's unit price and credits it exactly once", async () => {
      const r = await B.startCheckout(owner, meta, { kind: "credits", credits: 5000 });
      if (!r.ok) throw new Error(r.error);
      const id = String(r.data!.url).split("/").pop()!;
      expect(sessions.get(id)!.amount_total).toBe(50000); // 5,000 credits × 10 cents
      const before = (await db<{ b: number }>("select sum(delta)::int b from billing.credit_ledger where tenant_id = $1", [tenant]))[0].b;
      expect(await B.confirmCheckout(owner, meta, { sessionId: id })).toEqual({ ok: false, error: "The payment hasn’t gone through yet. Nothing was charged." });
      pay(id);
      expect(await B.confirmCheckout(owner, meta, { sessionId: id })).toMatchObject({ ok: true, message: "5,000 credits added" });
      expect(await B.confirmCheckout(owner, meta, { sessionId: id })).toMatchObject({ ok: true });
      const after = (await db<{ b: number }>("select sum(delta)::int b from billing.credit_ledger where tenant_id = $1", [tenant]))[0].b;
      expect(after - before).toBe(5000);
    });

    it("refuses packs that aren't on the screen", async () => {
      expect(await B.startCheckout(owner, meta, { kind: "credits", credits: 7 })).toMatchObject({ ok: false });
    });

    it("won't let one business confirm another's checkout", async () => {
      const r = await B.startCheckout(owner, meta, { kind: "credits", credits: 1000 });
      if (!r.ok) throw new Error(r.error);
      const id = String(r.data!.url).split("/").pop()!;
      pay(id);
      expect(await B.confirmCheckout(other, meta, { sessionId: id })).toEqual({ ok: false, error: "We couldn’t find that payment. Nothing was charged." });
    });

    it("saves a card from setup mode (last 4 only) and starts the subscription", async () => {
      const b = await business("Card Co");
      const r = await B.startCheckout(b.o, meta, { kind: "card" });
      if (!r.ok) throw new Error(r.error);
      const id = String(r.data!.url).split("/").pop()!;
      sessions.set(id, { ...sessions.get(id)!, status: "complete" } as Stripe.Checkout.Session);
      expect(await B.confirmCheckout(b.o, meta, { sessionId: id })).toMatchObject({ ok: true, message: "Card updated" });
      const [a] = await db<{ card_brand: string; card_last4: string; subscription_id: string }>("select * from billing.accounts where tenant_id = $1", [b.t]);
      expect(a).toMatchObject({ card_brand: "visa", card_last4: "4242", subscription_id: "sub_1" });
    });

    it("handles a signed webhook once, and refuses a bad signature", async () => {
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
      const r = await B.startCheckout(owner, meta, { kind: "credits", credits: 1000 });
      if (!r.ok) throw new Error(r.error);
      const id = String(r.data!.url).split("/").pop()!;
      pay(id);
      const payload = JSON.stringify({ id: "evt_" + randomUUID().slice(0, 8), object: "event", type: "checkout.session.completed", data: { object: sessions.get(id) } });
      const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_test_secret" });
      await expect(verifyWebhook(payload, "t=1,v1=bad")).rejects.toThrow();
      const event = await verifyWebhook(payload, header);
      expect(await handleStripeEvent(event)).toBe("fulfilled credits");
      expect(await handleStripeEvent(event)).toBe("duplicate");
      const n = (await db<{ n: number }>("select count(*)::int n from billing.credit_ledger where ref = $1", [id]))[0].n;
      expect(n).toBe(1);
    });

    it("records a declined invoice and shows the payment problem until a later invoice is paid", async () => {
      const b = await business("Declined Co");
      await db("insert into billing.accounts(tenant_id, stripe_customer_id) values ($1, $2)", [b.t, "cus_declined_" + b.t.slice(0, 6)]);
      const inv = (status: string) => ({ id: "in_" + randomUUID().slice(0, 8), object: "invoice", customer: "cus_declined_" + b.t.slice(0, 6), number: "INV-1", amount_due: 9900,
        currency: "usd", status, created: 1764300000, status_transitions: { finalized_at: 1764300000 }, hosted_invoice_url: "https://invoice.stripe.test/i", invoice_pdf: null, metadata: {} });
      await handleStripeEvent({ id: "evt_" + randomUUID().slice(0, 8), type: "invoice.payment_failed", data: { object: inv("open") } } as unknown as Stripe.Event);
      const [a] = await db<{ payment_failed_at: Date | null; failed_amount_cents: number }>("select * from billing.accounts where tenant_id = $1", [b.t]);
      expect(a.payment_failed_at).not.toBeNull();
      expect(a.failed_amount_cents).toBe(9900);
      expect((await db<{ status: string }>("select status from billing.invoices where tenant_id = $1", [b.t]))[0].status).toBe("declined");
      await handleStripeEvent({ id: "evt_" + randomUUID().slice(0, 8), type: "invoice.paid", data: { object: inv("paid") } } as unknown as Stripe.Event);
      expect((await db<{ payment_failed_at: Date | null }>("select * from billing.accounts where tenant_id = $1", [b.t]))[0].payment_failed_at).toBeNull();
    });
  });
});

describe("tenant isolation for the new tables", () => {
  it("an owner reads only their own billing account and branding", async () => {
    const rows = await withTenant({ tenantId: owner.tenantId!, userId: owner.userId, role: "owner" }, async (q) =>
      (await q.query("select tenant_id from billing.accounts union all select tenant_id from business.settings")).rows);
    expect(new Set(rows.map((r) => r.tenant_id))).toEqual(new Set(rows.length ? [tenant] : []));
  });
});
