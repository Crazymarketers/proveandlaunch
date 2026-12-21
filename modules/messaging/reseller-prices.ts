/**
 * Reseller price plans and branding (finding IND-024 G13, migration 0121): a reseller marks up what it pays for its
 * customers' texts, per country and network, for all its customers or for one, and keeps the difference; and it sets
 * how customers reach it.
 *
 * Separate from resellers.ts (moving credits) because this is about prices: the markup lines live in the messaging
 * schema next to the rate cards, and messaging.price_for applies them. Billing owns who buys from whom; this file asks
 * it only through its exported functions. Everything here is the business's money, so it needs billing.manage (the
 * owner); the database also refuses anyone but the owner, and only for the reseller's own customers.
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import type { Actor } from "@/modules/identity/permissions";
import { audit } from "@/shared/security/audit";
import * as R from "@/modules/billing/resellers";
import { asBusiness, asPlatform } from "./access";
import type { Meta, Result } from "./index";

const UCR = 1_000_000;
const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });

/** Networks a reseller can price separately, per country. Others are priced with "all networks" ('*'). */
export const PRICE_NETWORKS: Readonly<Record<string, readonly string[]>> = { NG: ["mtn", "airtel", "glo", "9mobile"] };
/** The most markup lines one reseller keeps (the database checks this too). */
export const MAX_PRICE_LINES = 200;

/** One markup line as the reseller sees it, with what a marketing text part costs it and its customer today. */
export type PriceLine = {
  id: string; customerTenantId: string | null; customer: string; country: string; network: string;
  markupPct: number; markupCredits: number;
  /** The reseller's own price for one marketing part, in credits (null: no price, so the line does nothing). */
  yourPrice: number | null;
  /** What the customer pays for one marketing part with this line, in credits. */
  customerPays: number | null;
  updatedAt: Date;
};

/** The reseller's earnings from customers' texts, in credits. */
export type Earnings = { today: number; thisMonth: number; paid: number; waiting: number; parts30d: number };

/** The Prices part of the Customers page. */
export type ResellerPricing = {
  isReseller: boolean; lines: PriceLine[]; earnings: Earnings;
  customers: { tenantId: string; name: string }[];
  contact: { email: string | null; phone: string | null };
  /** Networks that can be priced separately, per country (for the form; the server checks again). */
  networks: Readonly<Record<string, readonly string[]>>;
};

/** The customer's price with a markup line, as messaging.price_at works it out. Kept in one place for the screen. */
export function markedUp(baseUcr: number, pct: number, fixedUcr: number): number {
  return Math.ceil(baseUcr * (1 + pct / 100) + fixedUcr);
}

/** Reads the reseller's price lines, earnings and contact details (owner). */
export function resellerPricing(actor: Actor): Promise<ResellerPricing> {
  return asBusiness(actor, "billing.manage", async (q) => {
    const me = await R.myReseller(q);
    const empty: Earnings = { today: 0, thisMonth: 0, paid: 0, waiting: 0, parts30d: 0 };
    if (!me.isReseller) return { isReseller: false, lines: [], earnings: empty, customers: [], contact: { email: null, phone: null }, networks: PRICE_NETWORKS };
    const customers = (await R.myCustomers(q)).map((c) => ({ tenantId: c.tenantId, name: c.name }));
    const names = new Map(customers.map((c) => [c.tenantId, c.name]));
    const rows = (await q.query<{ id: string; customer_tenant_id: string | null; country: string; network: string; markup_pct: string; markup_ucr: string; updated_at: Date; base: string | null }>(
      `select p.id::text, p.customer_tenant_id, p.country, p.network, p.markup_pct, p.markup_ucr, p.updated_at,
              messaging.my_price(p.country, case when p.network = '*' then '*' else p.network end, 'marketing') base
         from messaging.reseller_prices p where p.tenant_id = app.current_tenant()
        order by p.customer_tenant_id nulls first, p.country, p.network = '*' desc, p.network`)).rows;
    const lines = rows.map((r) => {
      const base = r.base === null ? null : Number(r.base);
      return {
        id: r.id, customerTenantId: r.customer_tenant_id, customer: r.customer_tenant_id ? names.get(r.customer_tenant_id) ?? "A former customer" : "All customers",
        country: r.country, network: r.network, markupPct: Number(r.markup_pct), markupCredits: Number(r.markup_ucr) / UCR,
        yourPrice: base === null ? null : base / UCR,
        customerPays: base === null ? null : markedUp(base, Number(r.markup_pct), Number(r.markup_ucr)) / UCR,
        updatedAt: r.updated_at,
      };
    });
    return { isReseller: true, lines, earnings: await earnings(q), customers, contact: { email: me.supportEmail, phone: me.supportPhone }, networks: PRICE_NETWORKS };
  });
}

async function earnings(q: Queryable): Promise<Earnings> {
  const r = (await q.query<{ today: string; mon: string; total: string; paid: string; parts: string }>(
    `select coalesce(sum(earned_ucr) filter (where day = current_date), 0) today,
            coalesce(sum(earned_ucr) filter (where day >= date_trunc('month', current_date)), 0) mon,
            coalesce(sum(earned_ucr), 0) total,
            coalesce((select paid_ucr from messaging.reseller_paid where tenant_id = app.current_tenant()), 0) paid,
            coalesce(sum(parts) filter (where day > current_date - 30), 0) parts
       from messaging.reseller_earnings where tenant_id = app.current_tenant()`)).rows[0];
  const c = (v: string) => Number(v) / UCR;
  return { today: c(r.today), thisMonth: c(r.mon), paid: c(r.paid), waiting: Math.max(0, c(r.total) - c(r.paid)), parts30d: Number(r.parts) };
}

const LineInput = z.object({
  customerTenantId: z.string().uuid("Choose a customer.").nullable(),
  country: z.string().regex(/^[A-Z]{2}$/, "Choose a country."),
  network: z.string().regex(/^([a-z0-9_]{1,20}|\*)$/, "Choose a network."),
  markupPct: z.number({ message: "Enter a percentage, like 20." }).min(0, "Use 0 or more.").max(300, "Use at most 300%."),
  // Typed in credits (like 0.5); stored in millionths of a credit.
  markupCredits: z.number({ message: "Enter credits, like 0.5." }).min(0, "Use 0 or more.").max(5, "Use at most 5 credits a part."),
}).strict().refine((v) => v.markupPct > 0 || v.markupCredits > 0, { message: "Add a percentage, an amount, or both.", path: ["markupPct"] })
  .refine((v) => v.network === "*" || (PRICE_NETWORKS[v.country] ?? []).includes(v.network), { message: "Choose a network in that country.", path: ["network"] });

/**
 * Adds or changes a markup line (owner). The same customer, country and network replaces the markup. The database
 * checks the customer is this reseller's, the limits and the 200-line cap, and writes the customer's audit entry.
 */
export function saveResellerPrice(actor: Actor, meta: Meta, input: unknown): Promise<Result<Record<string, never>>> {
  return asBusiness(actor, "billing.manage", async (q) => {
    const p = LineInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", String(p.error.issues[0]?.path[0] ?? ""));
    const v = p.data;
    const ucr = Math.round(v.markupCredits * UCR);
    await q.query("savepoint reseller_price");
    let was: { markup_pct: string; markup_ucr: string } | undefined;
    try {
      was = (await q.query<{ markup_pct: string; markup_ucr: string }>(
        `select markup_pct, markup_ucr from messaging.reseller_prices where tenant_id = app.current_tenant()
            and customer_tenant_id is not distinct from $1 and country = $2 and network = $3`, [v.customerTenantId, v.country, v.network])).rows[0];
      await q.query(
        `insert into messaging.reseller_prices(tenant_id, customer_tenant_id, country, network, markup_pct, markup_ucr)
         values (app.current_tenant(), $1, $2, $3, $4, $5)
         on conflict (tenant_id, coalesce(customer_tenant_id, '00000000-0000-0000-0000-000000000000'), country, network)
         do update set markup_pct = excluded.markup_pct, markup_ucr = excluded.markup_ucr`,
        [v.customerTenantId, v.country, v.network, v.markupPct, ucr]);
    } catch (e) {
      await q.query("rollback to savepoint reseller_price");
      const m = e instanceof Error ? e.message : "";
      if (m.includes("200")) return fail(`You can keep at most ${MAX_PRICE_LINES} price lines. Remove one first.`);
      // Row-level security: not an active reseller, or not its customer.
      return fail("Only your own customers can be priced, while your reseller account is on.", "customerTenantId");
    }
    const where = `${v.country} ${v.network === "*" ? "all networks" : v.network.toUpperCase()}`;
    await audit(q, { action: "reseller.price_set", targetType: "business", targetId: v.customerTenantId ?? undefined, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { field: `Customer price ${where}`, before: was ? `+${Number(was.markup_pct)}% + ${Number(was.markup_ucr) / UCR} credits` : "—",
        after: `+${v.markupPct}% + ${v.markupCredits} credits`, label: `Set ${v.customerTenantId ? "a customer's" : "customers'"} SMS price for ${where}` } });
    return done("Price saved", {});
  });
}

/** Removes a markup line (owner). That customer then pays the all-customers line, or the platform's own price. */
export function removeResellerPrice(actor: Actor, meta: Meta, input: unknown): Promise<Result<Record<string, never>>> {
  return asBusiness(actor, "billing.manage", async (q) => {
    const id = z.object({ id: z.string().regex(/^\d{1,18}$/) }).strict().safeParse(input);
    if (!id.success) return fail("Choose a price line.");
    const r = (await q.query<{ country: string; network: string; customer_tenant_id: string | null }>(
      "delete from messaging.reseller_prices where id = $1::bigint and tenant_id = app.current_tenant() returning country, network, customer_tenant_id", [id.data.id])).rows[0];
    if (!r) return fail("That price line is already gone.");
    await audit(q, { action: "reseller.price_removed", targetType: "business", targetId: r.customer_tenant_id ?? undefined, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { field: `Customer price ${r.country} ${r.network}`, before: "Marked up", after: "Removed", label: "Removed a customer price line" } });
    return done("Price line removed", {});
  });
}

const ContactInput = z.object({
  email: z.string().trim().max(200, "Keep the email under 200 characters.").refine((v) => v === "" || /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(v), "Enter an email like help@yourcompany.com."),
  phone: z.string().trim().refine((v) => v === "" || /^\+?[0-9][0-9 ]{5,19}$/.test(v), "Enter a phone number like +234 803 000 0000."),
}).strict();

/** Sets how the reseller's customers reach it (owner); shown to its customers on their Wallet and Support pages. */
export function setResellerContact(actor: Actor, input: unknown): Promise<Result<Record<string, never>>> {
  return asBusiness(actor, "billing.manage", async (q) => {
    const p = ContactInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", String(p.error.issues[0]?.path[0] ?? ""));
    await q.query("savepoint reseller_contact");
    try {
      // The database writes the audit entry with the before and after.
      await R.setContact(q, p.data.email || null, p.data.phone || null);
    } catch {
      await q.query("rollback to savepoint reseller_contact");
      return fail("Only the owner of a reseller can change this.");
    }
    return done("Contact details saved", {});
  });
}

/** Pays resellers their earnings from before today (scheduled work, once a day in effect). */
export async function payResellerEarnings(): Promise<{ resellers: number; credits: number }> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const r = (await q.query<{ resellers: number; credits: string }>("select * from messaging.pay_reseller_earnings()")).rows[0];
    return { resellers: r.resellers, credits: Number(r.credits) };
  });
}

/** One reseller's earnings and price lines, for the super admin's Resellers page. */
export type ResellerEarningsRow = { tenantId: string; earned30d: number; paid: number; lines: number };

/** Every reseller's earnings in the last 30 days, what has been paid and how many price lines it keeps (super admin). */
export function resellerEarningsAll(actor: Actor): Promise<ResellerEarningsRow[]> {
  return asPlatform(actor, async (q) => earningsRows(q));
}

async function earningsRows(q: Queryable): Promise<ResellerEarningsRow[]> {
  const r = await q.query<{ tenant_id: string; earned: string; paid: string; lines: number }>(
    `select t.tenant_id, coalesce((select sum(e.earned_ucr) from messaging.reseller_earnings e where e.tenant_id = t.tenant_id and e.day > current_date - 30), 0) earned,
            coalesce((select p.paid_ucr from messaging.reseller_paid p where p.tenant_id = t.tenant_id), 0) paid,
            (select count(*)::int from messaging.reseller_prices x where x.tenant_id = t.tenant_id) lines
       from (select distinct tenant_id from messaging.reseller_prices union select tenant_id from messaging.reseller_earnings) t`);
  return r.rows.map((x) => ({ tenantId: x.tenant_id, earned30d: Number(x.earned) / UCR, paid: Number(x.paid) / UCR, lines: x.lines }));
}
