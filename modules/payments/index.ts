/**
 * Business payments. A business connects its own Stripe account (Stripe Connect: the business owns the account and its
 * dashboard, Stripe sets its fees, money goes straight to the business) and its team invoices customers for the
 * business's products from the selling screens. The platform's own billing lives in modules/billing and is untouched.
 *
 * Every function takes the caller's business transaction. Owner-only and sales-only rules are checked here on the server
 * and again by row-level security. Sales screens never name the payment provider; the owner's settings do, because
 * it's the business's own account.
 */
import "server-only";
import type Stripe from "stripe";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { withAnonymous, withSystem } from "@/shared/db/tenant";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { getTenant } from "@/modules/identity/directory";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { appUrl } from "@/shared/config";
import { connect, PaymentsDown, type ConnectAccount, type ConnectInvoice } from "./stripe";

export { PaymentsDown, setConnectClient, verifyConnectWebhook, type ConnectLike } from "./stripe";

/** Who made the request (client address and browser), copied onto every audit entry. */
export type Meta = { ip: string; userAgent: string };
/** A mistake the person can fix. `field` names the input it belongs to. */
export class PaymentsError extends Error { constructor(msg: string, public field?: string) { super(msg); this.name = "PaymentsError"; } }
const refuse = (msg: string, field?: string): never => { throw new PaymentsError(msg, field); };

/** Currencies a business can invoice in. */
export const CURRENCIES = ["usd", "cad", "gbp", "eur", "aud"] as const;
/** One of the invoice currencies. */
export type Currency = (typeof CURRENCIES)[number];
/**
 * Where the business's own Stripe account stands: still being set up, ready to take payments, restricted until
 * Stripe gets more details, or disconnected.
 */
export type AccountStatus = "onboarding" | "ready" | "restricted" | "disconnected";

/** $1,234.50 in the invoice's own currency. */
export function money(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
}

const log = (q: Queryable, meta: Meta | null, e: { action: string; targetType: string; targetId: string; label: string; field?: string; before?: string; after?: string }) =>
  audit(q, { action: e.action, targetType: e.targetType, targetId: e.targetId, reason: null, ip: meta?.ip ?? null, userAgent: meta?.userAgent ?? null,
    metadata: { label: e.label, field: e.field ?? "—", before: e.before ?? "—", after: e.after ?? "—" } });

// ---------- The business's Stripe account ----------

/** The business's Stripe account as the Payments tab shows it. */
export type AccountSummary = { status: AccountStatus; displayName: string; requirementsDue: number; livemode: boolean; canCharge: boolean };
type AccountRow = { tenant_id: string; stripe_account_id: string; status: AccountStatus; charges_enabled: boolean; details_submitted: boolean; display_name: string; requirements_due: number; livemode: boolean };
const summary = (r: AccountRow): AccountSummary => ({ status: r.status, displayName: r.display_name, requirementsDue: r.requirements_due, livemode: r.livemode,
  canCharge: r.status === "ready" });
const STATUS_LABEL: Record<AccountStatus, string> = { onboarding: "Setting up", ready: "Ready to take payments", restricted: "Stripe needs more details", disconnected: "Disconnected" };

async function accountRow(q: Queryable, tenantId: string): Promise<AccountRow | null> {
  return (await q.query<AccountRow>("select * from payments.accounts where tenant_id = $1", [tenantId])).rows[0] ?? null;
}

/** Whether payments are set up here at all (the platform's Stripe key is present). */
export const available = () => !!connect();

/** This business's connected account, without anything secret (there is nothing secret to hide: only an id). */
export async function account(q: Queryable, tenantId: string): Promise<AccountSummary | null> {
  const r = await accountRow(q, tenantId);
  return r ? summary(r) : null;
}

function statusOf(a: ConnectAccount): AccountStatus {
  if (a.charges_enabled && a.details_submitted) return "ready";
  return a.details_submitted ? "restricted" : "onboarding";
}

/** Writes what Stripe says about the account; audits and publishes a change of status. */
async function applyAccount(q: Queryable, row: AccountRow, a: ConnectAccount, meta: Meta | null): Promise<AccountSummary> {
  if (row.status === "disconnected") return summary(row); // a disconnected account stays disconnected until the owner connects again
  const status = statusOf(a);
  const name = (a.settings?.dashboard?.display_name || a.business_profile?.name || "").slice(0, 120);
  const due = (a.requirements?.currently_due?.length ?? 0) + (a.requirements?.past_due?.length ?? 0);
  const r = (await q.query<AccountRow>(`update payments.accounts set status = $2, charges_enabled = $3, details_submitted = $4, display_name = $5, requirements_due = $6,
      livemode = $7, updated_at = now() where tenant_id = $1 returning *`,
    [row.tenant_id, status, a.charges_enabled, a.details_submitted, name, due, !!a.livemode])).rows[0];
  if (status !== row.status) {
    await log(q, meta, { action: "payments.account_changed", targetType: "payments_account", targetId: row.tenant_id, label: `Payments: ${STATUS_LABEL[status].toLowerCase()}`,
      field: "Payments", before: STATUS_LABEL[row.status], after: STATUS_LABEL[status] });
    await publish(q, { type: "payments.account_changed", tenantId: row.tenant_id, payload: { status } });
  }
  return summary(r);
}

const settingsUrl = (s: string) => `${appUrl()}/app/settings?tab=payments&stripe=${s}`;

/**
 * Owner only. Makes the business's Stripe account the first time (the business keeps the full Stripe dashboard and
 * pays Stripe's own fees; Stripe handles identity checks and disputes), then returns a one-time Stripe link where the
 * owner signs in or signs up and finishes the details. Pressed again later, it continues where they left off.
 */
export async function startConnect(q: Queryable, actor: Actor, meta: Meta): Promise<{ url: string }> {
  assertCan(actor, "payments.manage", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  const s = connect();
  if (!s) refuse("Payments aren’t switched on for Prove and Launch yet. Try again later.");
  let row = await accountRow(q, tenantId);
  if (!row) {
    const business = (await getTenant(q, tenantId))?.name ?? "";
    let a: ConnectAccount;
    try {
      a = await s!.accounts.create({
        controller: { fees: { payer: "account" }, losses: { payments: "stripe" }, stripe_dashboard: { type: "full" } },
        business_profile: business ? { name: business.slice(0, 120) } : undefined,
        metadata: { pl_tenant: tenantId },
      }); // no idempotency key: Stripe would replay a "Connect isn't on yet" refusal for a day after it's switched on

    } catch (e) {
      if (e instanceof PaymentsDown) throw e;
      // Connect isn't switched on in the platform's Stripe account yet (a one-time step for ProveAndLaunch).
      console.error(JSON.stringify({ level: "error", msg: "couldn't create a connected account", error: String((e as Error).message).slice(0, 200) }));
      return refuse("Payments aren’t switched on for Prove and Launch yet. We’ve been told. Try again later.");
    }
    row = (await q.query<AccountRow>(`insert into payments.accounts(tenant_id, stripe_account_id, status, connected_by) values ($1,$2,'onboarding',$3) returning *`,
      [tenantId, a.id, actor.userId])).rows[0];
    await log(q, meta, { action: "payments.connect_started", targetType: "payments_account", targetId: tenantId, label: "Started connecting Stripe", field: "Payments", before: "Not connected", after: "Setting up" });
  } else if (row.status === "disconnected") {
    row = (await q.query<AccountRow>(`update payments.accounts set status = 'onboarding', connected_by = $2, updated_at = now() where tenant_id = $1 returning *`, [tenantId, actor.userId])).rows[0];
    await log(q, meta, { action: "payments.connect_started", targetType: "payments_account", targetId: tenantId, label: "Reconnecting Stripe", field: "Payments", before: "Disconnected", after: "Setting up" });
  }
  const link = await s!.accountLinks.create({ account: row.stripe_account_id, type: "account_onboarding", refresh_url: settingsUrl("refresh"), return_url: settingsUrl("return") });
  return { url: link.url };
}

/** Asks Stripe for the account's current state (after the owner comes back from Stripe, or when they press Check again). */
export async function refreshAccount(q: Queryable, actor: Actor, meta: Meta | null): Promise<AccountSummary | null> {
  assertCan(actor, "payments.manage", { tenantId: actor.tenantId });
  const row = await accountRow(q, actor.tenantId!);
  const s = connect();
  if (!row || !s || row.status === "disconnected") return row ? summary(row) : null;
  return applyAccount(q, row, await s.accounts.retrieve(row.stripe_account_id), meta);
}

/**
 * Owner only. Stops the team invoicing through the account. The Stripe account itself is the business's and stays
 * theirs: its money, payouts and history are untouched. Invoices already sent can still be paid.
 */
export async function disconnect(q: Queryable, actor: Actor, meta: Meta): Promise<void> {
  assertCan(actor, "payments.manage", { tenantId: actor.tenantId });
  const row = await accountRow(q, actor.tenantId!);
  if (!row || row.status === "disconnected") return;
  await q.query("update payments.accounts set status = 'disconnected', updated_at = now() where tenant_id = $1", [row.tenant_id]);
  await log(q, meta, { action: "payments.disconnected", targetType: "payments_account", targetId: row.tenant_id, label: "Disconnected Stripe", field: "Payments", before: STATUS_LABEL[row.status], after: "Disconnected" });
  await publish(q, { type: "payments.account_changed", payload: { status: "disconnected" } });
}

// ---------- Products ----------

/** One product the business sells, as invoices use it. */
export type Product = { id: string; name: string; description: string; unitAmountCents: number; currency: Currency; active: boolean };
type ProductRow = { id: string; tenant_id: string; name: string; description: string; unit_amount_cents: number; currency: Currency; active: boolean; stripe_product_id: string | null; stripe_price_id: string | null };
const product = (r: ProductRow): Product => ({ id: r.id, name: r.name, description: r.description, unitAmountCents: r.unit_amount_cents, currency: r.currency, active: r.active });

/** The products the team invoices for (optionally active ones only), from this business's own table. */
export async function products(q: Queryable, opts: { activeOnly?: boolean } = {}): Promise<Product[]> {
  const r = await q.query<ProductRow>(`select * from payments.products ${opts.activeOnly ? "where active" : ""} order by active desc, lower(name), id`);
  return r.rows.map(product);
}

const ProductInput = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1, "Give the product a name.").max(120, "Keep the name under 120 characters."),
  description: z.string().trim().max(500, "Keep the description under 500 characters.").default(""),
  amount: z.number({ message: "Enter the price." }).finite("Enter the price.").min(0.5, "The price must be at least 0.50.").max(999_999.99, "That price is too high for one invoice line."),
  currency: z.enum(CURRENCIES, { message: "Pick a currency." }).default("usd"),
});

/** Owner only. Adds a product or changes one. A new price takes effect on the next invoice; sent invoices keep theirs. */
export async function saveProduct(q: Queryable, actor: Actor, meta: Meta, input: z.input<typeof ProductInput>): Promise<Product> {
  assertCan(actor, "payments.manage", { tenantId: actor.tenantId });
  const p = parse(ProductInput, input);
  const cents = Math.round(p.amount * 100);
  if (p.id) {
    const before = (await q.query<ProductRow>("select * from payments.products where id = $1", [p.id])).rows[0] ?? refuse("That product no longer exists.");
    const priceChanged = before.unit_amount_cents !== cents || before.currency !== p.currency;
    const r = (await q.query<ProductRow>(`update payments.products set name = $2, description = $3, unit_amount_cents = $4, currency = $5, updated_at = now(),
        stripe_product_id = case when $6 then null else stripe_product_id end, stripe_price_id = case when $6 then null else stripe_price_id end
      where id = $1 returning *`, [p.id, p.name, p.description, cents, p.currency, priceChanged])).rows[0];
    await log(q, meta, { action: "payments.product_changed", targetType: "product", targetId: r.id, label: `Changed ${r.name}`,
      field: "Price", before: money(before.unit_amount_cents, before.currency), after: money(cents, p.currency) });
    return product(r);
  }
  const r = (await q.query<ProductRow>(`insert into payments.products(tenant_id, name, description, unit_amount_cents, currency, created_by) values ($1,$2,$3,$4,$5,$6) returning *`,
    [actor.tenantId, p.name, p.description, cents, p.currency, actor.userId])).rows[0];
  await log(q, meta, { action: "payments.product_added", targetType: "product", targetId: r.id, label: `Added ${r.name}`, field: "Price", after: money(cents, p.currency) });
  return product(r);
}

/** Owner only. Hides a product from the invoice form (or brings it back). Sent invoices aren't affected. */
export async function setProductActive(q: Queryable, actor: Actor, meta: Meta, id: string, active: boolean): Promise<void> {
  assertCan(actor, "payments.manage", { tenantId: actor.tenantId });
  if (!z.string().uuid().safeParse(id).success) refuse("That product no longer exists.");
  const r = (await q.query<ProductRow>("update payments.products set active = $2, updated_at = now() where id = $1 returning *", [id, active])).rows[0] ?? refuse("That product no longer exists.");
  await log(q, meta, { action: active ? "payments.product_restored" : "payments.product_archived", targetType: "product", targetId: r.id,
    label: `${active ? "Brought back" : "Archived"} ${r.name}`, field: "Status", before: active ? "Archived" : "Active", after: active ? "Active" : "Archived" });
}

// ---------- Invoices ----------

/** Where a customer invoice stands. */
export type InvoiceStatus = "draft" | "open" | "paid" | "void" | "uncollectible" | "failed";
/**
 * One invoice sent from a lead, as the screens show it. Card and bank details never come here; they stay with
 * Stripe.
 */
export type Invoice = { id: string; leadId: string | null; customerName: string; customerEmail: string; amountCents: number; currency: string; status: InvoiceStatus;
  number: string | null; payUrl: string | null; pdfUrl: string | null; createdBy: string; createdAt: Date; paidAt: Date | null; dueDays: number; note: string;
  lines: { productId: string; name: string; quantity: number; unitCents: number }[]; lastPaymentError: string | null };
type InvoiceRow = { id: string; tenant_id: string; lead_id: string | null; customer_name: string; customer_email: string; lines: Invoice["lines"]; amount_cents: number; currency: string;
  note: string; due_days: number; status: InvoiceStatus; stripe_invoice_id: string | null; number: string | null; hosted_url: string | null; pdf_url: string | null; created_by: string;
  created_at: Date; paid_at: Date | null; last_payment_error: string | null };
const invoice = (r: InvoiceRow): Invoice => ({ id: r.id, leadId: r.lead_id, customerName: r.customer_name, customerEmail: r.customer_email, amountCents: r.amount_cents, currency: r.currency,
  status: r.status, number: r.number, payUrl: r.status === "open" ? r.hosted_url : null, pdfUrl: r.pdf_url, createdBy: r.created_by, createdAt: r.created_at, paidAt: r.paid_at,
  dueDays: r.due_days, note: r.note, lines: r.lines, lastPaymentError: r.last_payment_error });

/** The words shown for each invoice status. */
export const INVOICE_STATUS_LABEL: Record<InvoiceStatus, string> = { draft: "Draft", open: "Sent", paid: "Paid", void: "Void", uncollectible: "Uncollectible", failed: "Not sent" };

const InvoiceInput = z.object({
  leadId: z.string().uuid().nullable(),
  customerName: z.string().trim().min(1, "Enter the customer’s name.").max(200),
  customerEmail: z.string().trim().toLowerCase().email("Enter the email address the invoice should go to.").max(254),
  items: z.array(z.object({ productId: z.string().uuid("Pick a product."), quantity: z.number().int("Use a whole number.").min(1, "At least 1.").max(999, "At most 999.") }))
    .min(1, "Add at least one product.").max(10, "Up to 10 products on one invoice."),
  dueDays: z.number().int().min(1).max(90).default(14),
  note: z.string().trim().max(500, "Keep the note under 500 characters.").default(""),
});
/** What a rep fills in to send an invoice (checked by the InvoiceInput schema). */
export type InvoiceInput = z.input<typeof InvoiceInput>;

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const i = r.error.issues[0];
  return refuse(i?.message ?? "Check the details and try again.", typeof i?.path[0] === "string" ? i.path[0] : undefined);
}

async function ensurePrice(q: Queryable, acct: string, p: ProductRow): Promise<string> {
  if (p.stripe_price_id) return p.stripe_price_id;
  const made = await connect()!.products.create({ name: p.name, description: p.description || undefined, default_price_data: { currency: p.currency, unit_amount: p.unit_amount_cents },
    metadata: { pl_product: p.id } }, { stripeAccount: acct, idempotencyKey: `pl-prod-${p.id}-${p.currency}-${p.unit_amount_cents}` });
  const price = typeof made.default_price === "string" ? made.default_price : made.default_price?.id;
  if (!price) throw new PaymentsDown("Stripe made the product without a price");
  await q.query("update payments.products set stripe_product_id = $2, stripe_price_id = $3 where id = $1", [p.id, made.id, price]);
  return price;
}

async function customerFor(q: Queryable, tenantId: string, acct: string, name: string, email: string): Promise<string> {
  const found = (await q.query<{ stripe_customer_id: string }>("select stripe_customer_id from payments.customers where email = $1", [email])).rows[0];
  if (found) return found.stripe_customer_id;
  const c = await connect()!.customers.create({ name, email, metadata: { pl_tenant: tenantId } }, { stripeAccount: acct, idempotencyKey: `pl-cus-${tenantId}-${email}` });
  await q.query("insert into payments.customers(tenant_id, email, stripe_customer_id) values ($1,$2,$3) on conflict do nothing", [tenantId, email, c.id]);
  return c.id;
}

/**
 * Owner or salesperson. Creates the invoice in the business's own Stripe account and sends it: the customer gets an
 * email with a page where they pay by card or bank, and the rep gets a pay link to share on the call. The caller
 * (the sales module) has already checked the rep may work this lead and that the person hasn't opted out.
 */
export async function sendInvoice(q: Queryable, actor: Actor, meta: Meta, input: InvoiceInput): Promise<Invoice> {
  assertCan(actor, "payments.invoice", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  const i = parse(InvoiceInput, input);
  const row = await accountRow(q, tenantId);
  const s = connect();
  if (!s || !row || row.status === "disconnected") refuse("Payments aren’t connected yet. Ask your owner to connect them in Settings.");
  if (row!.status !== "ready") refuse("Payments are still being set up. Ask your owner to finish connecting them in Settings.");
  const ids = [...new Set(i.items.map((x) => x.productId))];
  if (ids.length !== i.items.length) refuse("Each product can be on the invoice once. Change its quantity instead.", "items");
  const found = (await q.query<ProductRow>("select * from payments.products where id = any($1::uuid[]) and active", [ids])).rows;
  if (found.length !== ids.length) refuse("One of those products isn’t available any more. Pick again.", "items");
  const byId = new Map(found.map((p) => [p.id, p]));
  const currency = found[0].currency;
  if (found.some((p) => p.currency !== currency)) refuse("Products on one invoice must use the same currency.", "items");
  const lines = i.items.map((x) => { const p = byId.get(x.productId)!; return { productId: p.id, name: p.name, quantity: x.quantity, unitCents: p.unit_amount_cents }; });
  const amount = lines.reduce((t, l) => t + l.quantity * l.unitCents, 0);
  if (amount > 99_999_999) refuse("That invoice is too large. Split it into smaller ones.", "items");

  const local = (await q.query<InvoiceRow>(`insert into payments.invoices(tenant_id, lead_id, customer_name, customer_email, lines, amount_cents, currency, note, due_days, created_by)
    values ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10) returning *`,
    [tenantId, i.leadId, i.customerName, i.customerEmail, JSON.stringify(lines), amount, currency, i.note, i.dueDays, actor.userId])).rows[0];

  const acct = row!.stripe_account_id;
  const o = (k: string) => ({ stripeAccount: acct, idempotencyKey: `pl-${k}-${local.id}` });
  const customer = await customerFor(q, tenantId, acct, i.customerName, i.customerEmail);
  const draft = await s!.invoices.create({ customer, collection_method: "send_invoice", days_until_due: i.dueDays, auto_advance: false, pending_invoice_items_behavior: "exclude",
    description: i.note || undefined, metadata: { pl_tenant: tenantId, pl_invoice: local.id, ...(i.leadId ? { pl_lead: i.leadId } : {}) } }, o("inv"));
  for (const [n, l] of lines.entries()) {
    const price = await ensurePrice(q, acct, byId.get(l.productId)!);
    await s!.invoiceItems.create({ customer, invoice: draft.id, pricing: { price }, quantity: l.quantity }, o(`item${n}`));
  }
  await s!.invoices.finalizeInvoice(draft.id, { auto_advance: false }, o("fin"));
  const sent = await s!.invoices.sendInvoice(draft.id, {}, o("send"));
  if (sent.amount_due !== amount) console.warn(JSON.stringify({ level: "warn", msg: "invoice total differs from ours", invoice: local.id }));

  const r = (await q.query<InvoiceRow>(`update payments.invoices set status = 'open', stripe_invoice_id = $2, number = $3, hosted_url = $4, pdf_url = $5, sent_at = now()
    where id = $1 returning *`, [local.id, sent.id, sent.number, sent.hosted_invoice_url ?? null, sent.invoice_pdf ?? null])).rows[0];
  await log(q, meta, { action: "payments.invoice_sent", targetType: "invoice", targetId: r.id, label: `Sent invoice for ${money(amount, currency)} to ${i.customerName}`,
    field: "Invoice", before: "—", after: "Sent" });
  await publish(q, { type: "payments.invoice_sent", payload: { invoiceId: r.id, leadId: r.lead_id, amountCents: amount, currency } });
  return invoice(r);
}

/** The rep who sent it, or the owner: cancels an unpaid invoice. The customer can no longer pay it. */
export async function voidInvoice(q: Queryable, actor: Actor, meta: Meta, invoiceId: string): Promise<Invoice> {
  assertCan(actor, "payments.invoice", { tenantId: actor.tenantId });
  if (!z.string().uuid().safeParse(invoiceId).success) refuse("That invoice no longer exists.");
  const r = (await q.query<InvoiceRow>("select * from payments.invoices where id = $1", [invoiceId])).rows[0] ?? refuse("That invoice no longer exists.");
  if (actor.role !== "owner" && r.created_by !== actor.userId) refuse("Only the person who sent it or the owner can void this invoice.");
  if (r.status === "void") return invoice(r);
  if (r.status !== "open" || !r.stripe_invoice_id) refuse(r.status === "paid" ? "This invoice is paid. Refunds are made in your Stripe dashboard." : "Only a sent, unpaid invoice can be voided.");
  const acct = (await accountRow(q, actor.tenantId!))?.stripe_account_id ?? refuse("Payments aren’t connected.");
  const s = connect() ?? refuse("Payments aren’t switched on right now.");
  await s.invoices.voidInvoice(r.stripe_invoice_id!, {}, { stripeAccount: acct, idempotencyKey: `pl-void-${r.id}` });
  const v = (await q.query<InvoiceRow>("update payments.invoices set status = 'void', voided_at = now() where id = $1 returning *", [r.id])).rows[0];
  await log(q, meta, { action: "payments.invoice_voided", targetType: "invoice", targetId: r.id, label: `Voided invoice ${r.number ?? ""} for ${money(r.amount_cents, r.currency)}`.replace("  ", " "),
    field: "Invoice", before: "Sent", after: "Void" });
  await publish(q, { type: "payments.invoice_voided", payload: { invoiceId: r.id, leadId: r.lead_id } });
  return invoice(v);
}

/**
 * The invoices sent from one lead, for the lead page. An invalid id returns an empty list instead of a database
 * error.
 */
export async function invoicesForLead(q: Queryable, leadId: string): Promise<Invoice[]> {
  if (!z.string().uuid().safeParse(leadId).success) return [];
  return (await q.query<InvoiceRow>("select * from payments.invoices where lead_id = $1 and status <> 'draft' order by created_at desc limit 50", [leadId])).rows.map(invoice);
}

/** Owner's view: this month's invoices, by who sent them. */
export async function monthSummary(q: Queryable, since: Date): Promise<{ byUser: { userId: string; sent: number; paidCents: number; openCents: number; currency: string }[]; recent: Invoice[] }> {
  const by = await q.query<{ created_by: string; currency: string; sent: string; paid: string; open: string }>(`select created_by, currency, count(*) sent,
      coalesce(sum(amount_cents) filter (where status = 'paid'), 0) paid, coalesce(sum(amount_cents) filter (where status = 'open'), 0) open
    from payments.invoices where created_at >= $1 and status not in ('draft','failed') group by created_by, currency order by count(*) desc`, [since]);
  const recent = (await q.query<InvoiceRow>("select * from payments.invoices where status <> 'draft' order by created_at desc limit 20")).rows.map(invoice);
  return { byUser: by.rows.map((r) => ({ userId: r.created_by, currency: r.currency, sent: Number(r.sent), paidCents: Number(r.paid), openCents: Number(r.open) })), recent };
}

// ---------- Stripe events from connected accounts ----------

/**
 * Handles one verified event from a business's Stripe account, once. Only events for an account a business connected
 * here are applied, and an invoice is matched only within that business.
 */
export async function handleConnectEvent(e: Stripe.Event): Promise<string> {
  const acct = e.account;
  if (!acct) return "ignored: not a connected account";
  const tenantId = await withAnonymous(async (q) => (await q.query<{ t: string | null }>("select payments.tenant_for_account($1) t", [acct])).rows[0].t);
  if (!tenantId) return "ignored: unknown account";
  return withSystem(tenantId, async (q) => {
    const fresh = await q.query("insert into payments.stripe_events(id, tenant_id, type) values ($1,$2,$3) on conflict do nothing", [e.id, tenantId, e.type]);
    if (!fresh.rowCount) return "duplicate";
    if (e.type === "account.updated") {
      const row = (await accountRow(q, tenantId))!;
      await applyAccount(q, row, e.data.object as unknown as ConnectAccount, null);
      return "account updated";
    }
    if (e.type === "account.application.deauthorized") {
      const row = (await accountRow(q, tenantId))!;
      if (row.status !== "disconnected") {
        await q.query("update payments.accounts set status = 'disconnected', updated_at = now() where tenant_id = $1", [tenantId]);
        await log(q, null, { action: "payments.disconnected", targetType: "payments_account", targetId: tenantId, label: "Stripe account disconnected from Stripe’s side", field: "Payments", before: STATUS_LABEL[row.status], after: "Disconnected" });
        await publish(q, { type: "payments.account_changed", tenantId, payload: { status: "disconnected" } });
      }
      return "account disconnected";
    }
    if (!e.type.startsWith("invoice.")) return "ignored: type";
    const inv = e.data.object as unknown as ConnectInvoice;
    const r = (await q.query<InvoiceRow>("select * from payments.invoices where stripe_invoice_id = $1", [inv.id])).rows[0];
    if (!r) return "ignored: not ours";
    switch (e.type) {
      case "invoice.paid": {
        if (r.status === "paid") return "already paid";
        await q.query("update payments.invoices set status = 'paid', paid_at = now(), last_payment_error = null where id = $1", [r.id]);
        await log(q, null, { action: "payments.invoice_paid", targetType: "invoice", targetId: r.id, label: `${r.customer_name} paid ${money(r.amount_cents, r.currency)}`, field: "Invoice", before: INVOICE_STATUS_LABEL[r.status], after: "Paid" });
        await publish(q, { type: "payments.invoice_paid", tenantId, payload: { invoiceId: r.id, leadId: r.lead_id, amountCents: r.amount_cents, currency: r.currency, number: r.number } });
        return "invoice paid";
      }
      case "invoice.payment_failed": {
        await q.query("update payments.invoices set last_payment_error = $2 where id = $1", [r.id, "The customer’s payment didn’t go through. They can try again from the same link."]);
        await publish(q, { type: "payments.invoice_failed", tenantId, payload: { invoiceId: r.id, leadId: r.lead_id } });
        return "payment failed";
      }
      case "invoice.voided":
      case "invoice.marked_uncollectible": {
        const status = e.type === "invoice.voided" ? "void" : "uncollectible";
        if (r.status === status || r.status === "paid") return "unchanged";
        await q.query(`update payments.invoices set status = $2, voided_at = case when $2 = 'void' then now() else voided_at end where id = $1`, [r.id, status]);
        await log(q, null, { action: `payments.invoice_${status}`, targetType: "invoice", targetId: r.id, label: `Invoice ${status === "void" ? "voided" : "marked uncollectible"} in Stripe`, field: "Invoice", before: INVOICE_STATUS_LABEL[r.status], after: INVOICE_STATUS_LABEL[status] });
        if (status === "void") await publish(q, { type: "payments.invoice_voided", tenantId, payload: { invoiceId: r.id, leadId: r.lead_id } });
        return `invoice ${status}`;
      }
      default:
        return "ignored: type";
    }
  });
}
