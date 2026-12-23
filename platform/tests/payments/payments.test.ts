import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import * as S from "@/products/launch/sales";
import * as P from "@/platform/payments";
import { handleStripeEvent } from "@/platform/billing/stripe";
import type { ConnectLike, ConnectAccount, ConnectInvoice } from "@/platform/payments/stripe";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { dispatchEvents } from "@/shared/events/consume";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { recordOptOut } from "@/platform/privacy/optouts";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/**
 * Business payments (Stripe Connect, test mode): the owner connects the business's own Stripe account and sets products;
 * owners and salespeople invoice customers from a lead; Stripe's events from the connected account mark invoices paid
 * and win the deal. Stripe is a stand-in client. Isolation and permission cases come first.
 */
const meta = { ip: "203.0.113.21", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const as = <T>(a: Actor, fn: (q: Parameters<Parameters<typeof withTenant>[1]>[0]) => Promise<T>) =>
  withTenant({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" }, fn);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

// ---------- Stripe stand-in ----------
const calls: { method: string; args: unknown[] }[] = [];
const accounts = new Map<string, ConnectAccount>();
const invoices = new Map<string, ConnectInvoice & { items: { price: string; quantity: number }[]; account: string }>();
const prices = new Map<string, number>();
let failNext: "down" | "connect_off" | null = null;
const rec = (method: string, args: unknown[]) => {
  calls.push({ method, args });
  if (failNext === "down") { failNext = null; throw Object.assign(new Error("connection reset"), { type: "StripeConnectionError" }); }
};
const fake: ConnectLike = {
  accounts: {
    create: async (p, o) => {
      rec("accounts.create", [p, o]);
      if (failNext === "connect_off") { failNext = null; throw Object.assign(new Error("You can only create new accounts if you've signed up for Connect"), { type: "StripeInvalidRequestError" }); }
      const id = "acct_" + randomUUID().replace(/-/g, "").slice(0, 16);
      const a = { id, charges_enabled: false, details_submitted: false, business_profile: { name: p.business_profile?.name ?? null } };
      accounts.set(id, a);
      return a;
    },
    retrieve: async (id) => { rec("accounts.retrieve", [id]); return accounts.get(id)!; },
  },
  accountLinks: { create: async (p) => { rec("accountLinks.create", [p]); return { url: `https://connect.stripe.test/setup/${p.account}` }; } },
  products: { create: async (p, o) => {
    rec("products.create", [p, o]);
    const price = "price_" + randomUUID().slice(0, 8);
    prices.set(price, p.default_price_data!.unit_amount!);
    return { id: "prod_" + randomUUID().slice(0, 8), default_price: price };
  } },
  customers: { create: async (p, o) => { rec("customers.create", [p, o]); return { id: "cus_" + randomUUID().slice(0, 8) }; } },
  invoices: {
    create: async (p, o) => {
      rec("invoices.create", [p, o]);
      const id = "in_" + randomUUID().replace(/-/g, "").slice(0, 16);
      invoices.set(id, { id, number: null, status: "draft", amount_due: 0, currency: "usd", metadata: p.metadata as Stripe.Metadata, items: [], account: o.stripeAccount });
      return invoices.get(id)!;
    },
    finalizeInvoice: async (id, p, o) => {
      rec("invoices.finalize", [id, p, o]);
      const i = invoices.get(id)!;
      Object.assign(i, { status: "open", number: `INV-${invoices.size.toString().padStart(4, "0")}`, hosted_invoice_url: `https://invoice.stripe.test/${id}`, invoice_pdf: `https://invoice.stripe.test/${id}.pdf`,
        amount_due: i.items.reduce((t, x) => t + prices.get(x.price)! * x.quantity, 0) });
      return i;
    },
    sendInvoice: async (id, p, o) => { rec("invoices.send", [id, p, o]); return invoices.get(id)!; },
    voidInvoice: async (id, p, o) => { rec("invoices.void", [id, p, o]); const i = invoices.get(id)!; i.status = "void"; return i; },
  },
  invoiceItems: { create: async (p, o) => {
    rec("invoiceItems.create", [p, o]);
    invoices.get(p.invoice!)!.items.push({ price: (p.pricing as { price: string }).price, quantity: p.quantity ?? 1 });
    return { id: "ii_" + randomUUID().slice(0, 8) };
  } },
};

const evt = (type: string, object: unknown, account?: string) =>
  ({ id: "evt_" + randomUUID().replace(/-/g, ""), object: "event", type, account, data: { object } }) as unknown as Stripe.Event;

async function makeLead(tenant: string, ownerId: string, p: { email?: string | null; stage?: string; name?: string } = {}) {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry, city) values ($1,$2,'Bright Smile Dental','Dental clinics','Austin, TX') returning id", [tenant, "c-" + tag]))[0].id;
  const email = p.email === undefined ? `maria.${tag}@brightsmile.example` : p.email;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified) values ($1,$2,$3,$4,'Practice manager',$5, true) returning id",
    [tenant, co, "p-" + tag, p.name ?? "Maria Lopez", email]))[0].id;
  return { id: (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage) values ($1,$2,$3,$4,$5) returning id", [tenant, ct, co, ownerId, p.stage ?? "contacted"]))[0].id, email: email! };
}

let t: string, owner: Actor, rep: Actor, rep2: Actor, mkt: Actor, other: string, otherOwner: Actor, otherRep: Actor;
let acctId: string, audit: string, setup: string;

/** Connects a business and has Stripe report it ready. */
async function connectReady(a: Actor): Promise<string> {
  const { url } = await as(a, (q) => P.startConnect(q, a, meta));
  const id = url.split("/").at(-1)!;
  Object.assign(accounts.get(id)!, { charges_enabled: true, details_submitted: true, settings: { dashboard: { display_name: "Sunrise Dental" } } });
  await as(a, (q) => P.refreshAccount(q, a, meta));
  return id;
}
const addProduct = (a: Actor, name: string, amount: number, currency: P.Currency = "usd") => as(a, (q) => P.saveProduct(q, a, meta, { name, amount, currency }));

beforeAll(async () => {
  P.setConnectClient(fake);
  t = await makeTenant(`Sunrise ${randomUUID().slice(0, 4)}`);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  other = await makeTenant(`Elsewhere ${randomUUID().slice(0, 4)}`);
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner" };
  otherRep = { userId: await makeUser(other, "sales"), tenantId: other, role: "sales" };
  acctId = await connectReady(owner);
  audit = (await addProduct(owner, "Website audit", 499)).id;
  setup = (await addProduct(owner, "Setup fee", 150)).id;
});
afterAll(() => P.setConnectClient(undefined));
beforeEach(() => { calls.length = 0; failNext = null; });

describe("tenant isolation and permissions (first)", () => {
  it("only the owner connects Stripe or manages products; marketing and other businesses can't invoice", async () => {
    for (const a of [rep, mkt]) {
      await expect(as(a, (q) => P.startConnect(q, a, meta))).rejects.toBeInstanceOf(ForbiddenError);
      await expect(as(a, (q) => P.saveProduct(q, a, meta, { name: "Free stuff", amount: 1 }))).rejects.toBeInstanceOf(ForbiddenError);
      await expect(as(a, (q) => P.disconnect(q, a, meta))).rejects.toBeInstanceOf(ForbiddenError);
    }
    const lead = await makeLead(t, rep.userId);
    await expect(S.sendInvoice(mkt, meta, { leadId: lead.id, email: lead.email, items: [{ productId: audit, quantity: 1 }] })).rejects.toBeInstanceOf(ForbiddenError);
    // Another business's rep can't see or invoice this lead.
    const r = await S.sendInvoice(otherRep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: audit, quantity: 1 }] });
    expect(r.ok).toBe(false);
    expect(calls.filter((c) => c.method === "invoices.create")).toHaveLength(0);
  });

  it("row-level security keeps each business's payment tables to itself", async () => {
    const lead = await makeLead(t, rep.userId);
    ok(await S.sendInvoice(rep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: audit, quantity: 1 }] }));
    for (const table of ["payments.accounts", "payments.products", "payments.invoices", "payments.customers"]) {
      const seen = await as(otherOwner, async (q) => (await q.query(`select tenant_id from ${table}`)).rows);
      expect(seen.every((r) => r.tenant_id === other), table).toBe(true);
    }
    // Writing into another business is refused by the database itself.
    await expect(as(otherOwner, (q) => q.query("insert into payments.products(tenant_id, name, unit_amount_cents) values ($1,'Sneaky',100)", [t]))).rejects.toThrow(/row-level security/);
    await expect(as(otherOwner, (q) => q.query("update payments.invoices set status = 'paid' where tenant_id = $1", [t]))).resolves.toMatchObject({ rowCount: 0 });
  });

  it("the database stops a salesperson changing products or the account, or touching another rep's invoices", async () => {
    await expect(as(rep, (q) => q.query("update payments.products set unit_amount_cents = 1 where id = $1", [audit]))).rejects.toThrow(/Only the owner can change products/);
    await expect(as(rep, (q) => q.query("insert into payments.products(tenant_id, name, unit_amount_cents) values ($1,'Cheap',100)", [t]))).rejects.toThrow(/row-level security/);
    expect((await as(rep, (q) => q.query("update payments.accounts set status = 'ready' where tenant_id = $1", [t]))).rowCount).toBe(0);
    const lead = await makeLead(t, rep.userId);
    const inv = ok(await S.sendInvoice(rep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: audit, quantity: 1 }] }));
    expect((await as(rep2, (q) => q.query("update payments.invoices set status = 'void' where id = $1", [inv.invoiceId]))).rowCount).toBe(0);
    await expect(as(rep2, (q) => q.query("insert into payments.invoices(tenant_id, customer_name, customer_email, lines, amount_cents, currency, due_days, created_by) values ($1,'x','x@example.com','[]',100,'usd',7,$2)", [t, rep.userId])))
      .rejects.toThrow(/row-level security/);
  });

  it("a salesperson can't invoice another rep's lead or void another rep's invoice; the owner can", async () => {
    const lead = await makeLead(t, rep.userId);
    expect(await S.sendInvoice(rep2, meta, { leadId: lead.id, email: lead.email, items: [{ productId: audit, quantity: 1 }] })).toMatchObject({ ok: false, error: expect.stringMatching(/isn’t yours|no longer exists/) });
    const inv = ok(await S.sendInvoice(rep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: audit, quantity: 1 }] }));
    expect(await S.voidInvoice(rep2, meta, { invoiceId: inv.invoiceId })).toMatchObject({ ok: false, error: "Only the person who sent it or the owner can void this invoice." });
    expect(await S.voidInvoice(owner, meta, { invoiceId: inv.invoiceId })).toMatchObject({ ok: true });
  });
});

describe("connecting the business's own Stripe account", () => {
  it("creates a Stripe-priced account with the full dashboard once, returns Stripe's setup link, and stores no secret", async () => {
    const t2 = await makeTenant(`Fresh ${randomUUID().slice(0, 4)}`);
    const o2: Actor = { userId: await makeUser(t2, "owner"), tenantId: t2, role: "owner" };
    const { url } = await as(o2, (q) => P.startConnect(q, o2, meta));
    expect(url).toMatch(/^https:\/\/connect\.stripe\.test\/setup\/acct_/);
    const create = calls.find((c) => c.method === "accounts.create")!.args as [Stripe.AccountCreateParams, { idempotencyKey: string }];
    expect(create[0].controller).toEqual({ fees: { payer: "account" }, losses: { payments: "stripe" }, stripe_dashboard: { type: "full" } });
    expect(create[0].metadata).toEqual({ pl_tenant: t2 });
    const link = calls.find((c) => c.method === "accountLinks.create")!.args[0] as Stripe.AccountLinkCreateParams;
    expect(link).toMatchObject({ type: "account_onboarding" });
    expect(link.return_url).toMatch(/\/app\/settings\?tab=payments&stripe=return$/);
    expect(await as(o2, (q) => P.account(q, t2))).toMatchObject({ status: "onboarding", canCharge: false });
    // Pressing it again continues with the same account.
    await as(o2, (q) => P.startConnect(q, o2, meta));
    expect(calls.filter((c) => c.method === "accounts.create")).toHaveLength(1);
    const row = (await db<Record<string, unknown>>("select * from payments.accounts where tenant_id = $1", [t2]))[0];
    expect(Object.keys(row).some((k) => /key|secret|token/.test(k))).toBe(false);
    expect(await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'payments.connect_started'", [t2])).toHaveLength(1);
  });

  it("turns green when Stripe says the account can charge, amber when Stripe needs more, and audits the change", async () => {
    const t2 = await makeTenant(`Amber ${randomUUID().slice(0, 4)}`);
    const o2: Actor = { userId: await makeUser(t2, "owner"), tenantId: t2, role: "owner" };
    const { url } = await as(o2, (q) => P.startConnect(q, o2, meta));
    const id = url.split("/").at(-1)!;
    Object.assign(accounts.get(id)!, { details_submitted: true, charges_enabled: false, requirements: { currently_due: ["individual.verification.document"] } });
    expect(await as(o2, (q) => P.refreshAccount(q, o2, meta))).toMatchObject({ status: "restricted", requirementsDue: 1, canCharge: false });
    // Stripe's account.updated event moves it to ready without the owner coming back.
    expect(await handleConnect(evt("account.updated", { ...accounts.get(id)!, charges_enabled: true, requirements: { currently_due: [] } }, id))).toBe("account updated");
    expect(await as(o2, (q) => P.account(q, t2))).toMatchObject({ status: "ready", canCharge: true });
    const changes = await db<{ metadata: Record<string, string> }>("select metadata from platform.audit_log where tenant_id = $1 and action = 'payments.account_changed' order by id", [t2]);
    expect(changes.map((c) => c.metadata.after)).toEqual(["Stripe needs more details", "Ready to take payments"]);
  });

  it("says plainly when Connect isn't switched on for the platform, and when Stripe is down", async () => {
    const t2 = await makeTenant(`Off ${randomUUID().slice(0, 4)}`);
    const o2: Actor = { userId: await makeUser(t2, "owner"), tenantId: t2, role: "owner" };
    failNext = "connect_off";
    await expect(as(o2, (q) => P.startConnect(q, o2, meta))).rejects.toThrow(/aren’t switched on for Prove and Launch yet/);
    failNext = "down";
    await expect(as(o2, (q) => P.startConnect(q, o2, meta))).rejects.toBeInstanceOf(P.PaymentsDown);
    expect(await db("select 1 from payments.accounts where tenant_id = $1", [t2])).toHaveLength(0);
  });

  it("disconnecting stops invoices but keeps sent ones; connecting again reuses the same Stripe account", async () => {
    const t2 = await makeTenant(`Disc ${randomUUID().slice(0, 4)}`);
    const o2: Actor = { userId: await makeUser(t2, "owner"), tenantId: t2, role: "owner" };
    const id = await connectReady(o2);
    const prod = (await addProduct(o2, "Cleaning plan", 80)).id;
    const lead = await makeLead(t2, o2.userId);
    await as(o2, (q) => P.disconnect(q, o2, meta));
    expect(await S.sendInvoice(o2, meta, { leadId: lead.id, email: lead.email, items: [{ productId: prod, quantity: 1 }] })).toMatchObject({ ok: false, error: expect.stringMatching(/aren’t connected yet/) });
    const again = await as(o2, (q) => P.startConnect(q, o2, meta));
    expect(again.url.endsWith(id)).toBe(true);
    expect(await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'payments.disconnected'", [t2])).toHaveLength(1);
  });
});

describe("products", () => {
  it("owner adds, reprices and archives products; a new price makes a new Stripe price next time", async () => {
    const p = await addProduct(owner, "Whitening kit", 120.5, "usd");
    expect(p).toMatchObject({ unitAmountCents: 12050, active: true });
    await expect(as(owner, (q) => P.saveProduct(q, owner, meta, { name: "", amount: 10 }))).rejects.toMatchObject({ field: "name" });
    await expect(as(owner, (q) => P.saveProduct(q, owner, meta, { name: "Tiny", amount: 0.1 }))).rejects.toMatchObject({ field: "amount" });
    await db("update payments.products set stripe_price_id = 'price_old', stripe_product_id = 'prod_old' where id = $1", [p.id]);
    await as(owner, (q) => P.saveProduct(q, owner, meta, { id: p.id, name: "Whitening kit", amount: 130 }));
    expect((await db("select stripe_price_id from payments.products where id = $1", [p.id]))[0]).toEqual({ stripe_price_id: null });
    await as(owner, (q) => P.setProductActive(q, owner, meta, p.id, false));
    expect((await as(rep, (q) => P.products(q, { activeOnly: true }))).some((x) => x.id === p.id)).toBe(false);
    const logged = await db<{ action: string }>("select action from platform.audit_log where tenant_id = $1 and target_id = $2 order by id", [t, p.id]);
    expect(logged.map((l) => l.action)).toEqual(["payments.product_added", "payments.product_changed", "payments.product_archived"]);
  });
});

describe("sending an invoice from a lead", () => {
  it("creates it in the business's own Stripe account with the products, sends it, logs it and moves the lead to proposal", async () => {
    const lead = await makeLead(t, rep.userId);
    const r = await S.sendInvoice(rep, meta, { leadId: lead.id, email: ` ${lead.email.toUpperCase()} `, items: [{ productId: audit, quantity: 2 }, { productId: setup, quantity: 1 }], dueDays: 7, note: "Thanks for the call" });
    const d = ok(r);
    expect(r.ok && r.message).toBe(`Invoice for $1,148.00 sent to ${lead.email}`);
    expect(d.payUrl).toMatch(/^https:\/\/invoice\.stripe\.test\/in_/);
    // Every Stripe call goes to the business's account, with an idempotency key.
    const stripeCalls = calls.filter((c) => c.method !== "accounts.retrieve");
    for (const c of stripeCalls) expect((c.args.at(-1) as { stripeAccount: string; idempotencyKey: string })).toMatchObject({ stripeAccount: acctId, idempotencyKey: expect.stringMatching(/^pl-/) });
    const create = calls.find((c) => c.method === "invoices.create")!.args[0] as Stripe.InvoiceCreateParams;
    expect(create).toMatchObject({ collection_method: "send_invoice", days_until_due: 7, description: "Thanks for the call" });
    expect(create.metadata).toMatchObject({ pl_tenant: t, pl_lead: lead.id });
    expect(calls.map((c) => c.method)).toEqual(expect.arrayContaining(["customers.create", "invoiceItems.create", "invoices.finalize", "invoices.send"]));
    const row = (await db<{ status: string; amount_cents: number; customer_email: string; created_by: string; number: string }>("select * from payments.invoices where id = $1", [d.invoiceId]))[0];
    expect(row).toMatchObject({ status: "open", amount_cents: 114800, customer_email: lead.email, created_by: rep.userId });
    expect(row.number).toMatch(/^INV-/);
    expect((await db<{ stage: string }>("select stage from sales.leads where id = $1", [lead.id]))[0].stage).toBe("proposal");
    expect((await db<{ kind: string; notes: string }>("select kind, notes from sales.activities where lead_id = $1 order by id desc limit 1", [lead.id]))[0])
      .toEqual({ kind: "invoice", notes: "Sent · $1,148.00 · Website audit, Setup fee" });
    expect(await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'payments.invoice_sent' and target_id = $2", [t, d.invoiceId])).toHaveLength(1);
    expect(await db("select 1 from platform.events_outbox where tenant_id = $1 and type = 'payments.invoice_sent' and payload->>'invoiceId' = $2", [t, d.invoiceId])).toHaveLength(1);
    // The panel shows it with a pay link; a second invoice to the same address reuses the Stripe customer.
    const panel = ok(await S.invoicePanel(rep, lead.id))!;
    expect(panel.state).toBe("ready");
    expect(panel.invoices[0]).toMatchObject({ amount: "$1,148.00", statusLabel: "Sent", canVoid: true, lines: "Website audit × 2, Setup fee" });
    calls.length = 0;
    ok(await S.sendInvoice(rep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: setup, quantity: 1 }] }));
    expect(calls.filter((c) => c.method === "customers.create")).toHaveLength(0);
    expect(calls.filter((c) => c.method === "products.create")).toHaveLength(0);
  });

  it("refuses bad input, archived products, mixed currencies, opted-out people and lost leads, sending nothing", async () => {
    const lead = await makeLead(t, rep.userId);
    const send = (i: Partial<Parameters<typeof S.sendInvoice>[2]>) => S.sendInvoice(rep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: audit, quantity: 1 }], ...i });
    expect(await send({ email: "not-an-email" })).toMatchObject({ ok: false, field: "customerEmail" });
    expect(await send({ items: [] })).toMatchObject({ ok: false, field: "items" });
    expect(await send({ items: [{ productId: audit, quantity: 0 }] })).toMatchObject({ ok: false });
    expect(await send({ items: [{ productId: audit, quantity: 1 }, { productId: audit, quantity: 2 }] })).toMatchObject({ ok: false, field: "items" });
    const gone = (await addProduct(owner, "Old plan", 10)).id;
    await as(owner, (q) => P.setProductActive(q, owner, meta, gone, false));
    expect(await send({ items: [{ productId: gone, quantity: 1 }] })).toMatchObject({ ok: false, error: expect.stringMatching(/isn’t available/) });
    const gbp = (await addProduct(owner, "UK audit", 300, "gbp")).id;
    expect(await send({ items: [{ productId: audit, quantity: 1 }, { productId: gbp, quantity: 1 }] })).toMatchObject({ ok: false, error: expect.stringMatching(/same currency/) });
    const lost = await makeLead(t, rep.userId, { stage: "lost" });
    expect(await S.sendInvoice(rep, meta, { leadId: lost.id, email: lost.email, items: [{ productId: audit, quantity: 1 }] })).toMatchObject({ ok: false });
    const quiet = await makeLead(t, rep.userId);
    await db("select 1"); // opt-outs are platform-wide
    await as(owner, (q) => recordOptOut(q, { email: quiet.email, note: "Asked on a call" }));
    expect(await S.sendInvoice(rep, meta, { leadId: quiet.id, email: quiet.email, items: [{ productId: audit, quantity: 1 }] })).toMatchObject({ ok: false, error: expect.stringMatching(/asked not to be contacted/) });
    expect(calls.filter((c) => c.method === "invoices.create")).toHaveLength(0);
    expect(await db("select 1 from payments.invoices where lead_id = any($1::uuid[])", [[lead.id, lost.id, quiet.id]])).toHaveLength(0);
  });

  it("when Stripe is down, nothing is saved and the rep is told nothing was sent", async () => {
    const lead = await makeLead(t, rep.userId);
    failNext = "down";
    expect(await S.sendInvoice(rep, meta, { leadId: lead.id, email: "fresh-" + lead.email, items: [{ productId: audit, quantity: 1 }] }))
      .toEqual({ ok: false, error: "Payments aren’t responding right now. Nothing was sent. Try again in a few minutes." });
    expect(await db("select 1 from payments.invoices where lead_id = $1", [lead.id])).toHaveLength(0);
  });

  it("explains what's missing when payments aren't connected or have no products", async () => {
    const t2 = await makeTenant(`Bare ${randomUUID().slice(0, 4)}`);
    const o2: Actor = { userId: await makeUser(t2, "owner"), tenantId: t2, role: "owner" };
    const r2: Actor = { userId: await makeUser(t2, "sales"), tenantId: t2, role: "sales" };
    const lead = await makeLead(t2, r2.userId);
    expect(ok(await S.invoicePanel(r2, lead.id))!.state).toBe("not_connected");
    await as(o2, (q) => P.startConnect(q, o2, meta));
    expect(ok(await S.invoicePanel(r2, lead.id))!.state).toBe("setting_up");
    await connectReady(o2);
    expect(ok(await S.invoicePanel(r2, lead.id))!.state).toBe("no_products");
  });
});

/** Connect events reach their own endpoint; the platform billing handler ignores them. */
const handleConnect = (e: Stripe.Event) => P.handleConnectEvent(e);

describe("Stripe events from the business's account", () => {
  it("a paid invoice is marked paid once, wins the deal at least at the amount paid, and tells the learning loop", async () => {
    const lead = await makeLead(t, rep.userId);
    const d = ok(await S.sendInvoice(rep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: audit, quantity: 1 }] }));
    const stripeId = (await db<{ stripe_invoice_id: string }>("select stripe_invoice_id from payments.invoices where id = $1", [d.invoiceId]))[0].stripe_invoice_id;
    const paid = evt("invoice.paid", { ...invoices.get(stripeId)!, status: "paid" }, acctId);
    // The platform's billing webhook never applies a connected account's event.
    expect(await handleStripeEvent(paid)).toBe("ignored: connected account");
    expect(await handleConnect(paid)).toBe("invoice paid");
    expect(await handleConnect(paid)).toBe("duplicate");
    await dispatchEvents();
    expect((await db<{ status: string; paid_at: Date | null }>("select status, paid_at from payments.invoices where id = $1", [d.invoiceId]))[0]).toMatchObject({ status: "paid", paid_at: expect.any(Date) });
    expect((await db<{ stage: string; value_cents: number }>("select stage, value_cents::int value_cents from sales.leads where id = $1", [lead.id]))[0]).toEqual({ stage: "won", value_cents: 49900 });
    expect((await db<{ notes: string }>("select notes from sales.activities where lead_id = $1 order by id desc limit 1", [lead.id]))[0].notes).toBe("Paid · $499.00 · moved to Won");
    expect(await db("select 1 from platform.events_outbox where tenant_id = $1 and type = 'deal.won' and payload->>'dealId' = $2", [t, lead.id])).toHaveLength(1);
    expect(await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'payments.invoice_paid' and target_id = $2", [t, d.invoiceId])).toHaveLength(1);
    // Paid invoices can't be voided.
    expect(await S.voidInvoice(rep, meta, { invoiceId: d.invoiceId })).toMatchObject({ ok: false, error: expect.stringMatching(/is paid/) });
  });

  it("only applies events for an account a business connected here, and only to that business's invoices", async () => {
    expect(await handleConnect(evt("invoice.paid", { id: "in_unknown" }))).toBe("ignored: not a connected account");
    expect(await handleConnect(evt("invoice.paid", { id: "in_unknown" }, "acct_notours123456"))).toBe("ignored: unknown account");
    // The other business's account can't mark this business's invoice paid.
    const otherAcct = await connectReady(otherOwner);
    const lead = await makeLead(t, rep.userId);
    const d = ok(await S.sendInvoice(rep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: audit, quantity: 1 }] }));
    const stripeId = (await db<{ stripe_invoice_id: string }>("select stripe_invoice_id from payments.invoices where id = $1", [d.invoiceId]))[0].stripe_invoice_id;
    expect(await handleConnect(evt("invoice.paid", { ...invoices.get(stripeId)!, status: "paid" }, otherAcct))).toBe("ignored: not ours");
    expect((await db<{ status: string }>("select status from payments.invoices where id = $1", [d.invoiceId]))[0].status).toBe("open");
  });

  it("a failed payment shows on the lead and the panel; a void in Stripe is mirrored", async () => {
    const lead = await makeLead(t, rep.userId);
    const d = ok(await S.sendInvoice(rep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: setup, quantity: 1 }] }));
    const stripeId = (await db<{ stripe_invoice_id: string }>("select stripe_invoice_id from payments.invoices where id = $1", [d.invoiceId]))[0].stripe_invoice_id;
    expect(await handleConnect(evt("invoice.payment_failed", invoices.get(stripeId)!, acctId))).toBe("payment failed");
    await dispatchEvents();
    expect(ok(await S.invoicePanel(rep, lead.id))!.invoices[0].problem).toMatch(/didn’t go through/);
    expect((await db<{ notes: string }>("select notes from sales.activities where lead_id = $1 order by id desc limit 1", [lead.id]))[0].notes).toMatch(/^Payment didn’t go through/);
    expect(await handleConnect(evt("invoice.voided", invoices.get(stripeId)!, acctId))).toBe("invoice void");
    expect((await db<{ status: string }>("select status from payments.invoices where id = $1", [d.invoiceId]))[0].status).toBe("void");
  });

  it("voiding from the lead voids it in Stripe, logs it and the customer can't pay", async () => {
    const lead = await makeLead(t, rep.userId);
    const d = ok(await S.sendInvoice(rep, meta, { leadId: lead.id, email: lead.email, items: [{ productId: setup, quantity: 1 }] }));
    expect(await S.voidInvoice(rep, meta, { invoiceId: d.invoiceId })).toMatchObject({ ok: true });
    expect(calls.find((c) => c.method === "invoices.void")!.args[2]).toMatchObject({ stripeAccount: acctId });
    const panel = ok(await S.invoicePanel(rep, lead.id))!;
    expect(panel.invoices[0]).toMatchObject({ statusLabel: "Void", payUrl: null, canVoid: false });
    expect(await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'payments.invoice_voided' and target_id = $2", [t, d.invoiceId])).toHaveLength(1);
  });
});

describe("owner's month summary", () => {
  it("adds up sent, paid and outstanding by who sent them, for this business only", async () => {
    const s = await as(owner, (q) => P.monthSummary(q, new Date(Date.now() - 86_400_000)));
    expect(s.byUser.find((x) => x.userId === rep.userId)).toMatchObject({ currency: "usd" });
    expect(s.byUser.every((x) => [owner.userId, rep.userId, rep2.userId].includes(x.userId))).toBe(true);
    expect(s.recent.length).toBeGreaterThan(0);
  });
});
