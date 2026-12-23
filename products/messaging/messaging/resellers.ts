/**
 * The reseller's Customers page (BetaSMS spec phase 3): the sign-up link that brings customers in, each customer's
 * balance and use, moving units to a customer or taking back units given, credits given on credit and money received
 * for them, each customer's owed limit, and whether customers may also buy on the platform's top-up page.
 *
 * Billing owns the money and the relationship (platform/billing/resellers.ts, migration 0097); this file checks the
 * person on the server first. Everything here is the business's money, so it needs billing.manage (the owner), and
 * moving units also needs a code from the owner's authenticator app, like console credits (finding S-248).
 */
import "server-only";
import { z } from "zod";
import { NO_PRODUCTS, type Actor } from "@/platform/identity";
import { confirmMyCode } from "@/platform/identity/accounts";
import { appUrl } from "@/shared/config";
import { audit } from "@/shared/security/audit";
import * as R from "@/platform/billing";
import * as Ledger from "@/platform/billing";
import { PartList, keepHiddenOff, partList, partsToPassOn, readCustomerParts, saveCustomerParts, type CustomerParts, type PartKey } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import { asBusiness } from "./access";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });
const n = (v: number) => v.toLocaleString("en-GB");
const Customer = z.string().uuid("Choose a customer.");
const Reason = z.string().trim().min(1, "Add a note for your records, like Paid by transfer 12 Dec.").max(200, "Keep the note under 200 characters.");

/** The Customers page. Null `me.isReseller` means the business isn't a reseller (the page shows how to become one). */
export type ResellerPage = {
  me: R.MyReseller; balance: number; link: string | null;
  customers: R.ResellerCustomer[];
  moves: (R.TransferRow & { customer: string })[];
  /** What its customers see (migration 0125): the parts it may switch, and what it has switched off. */
  parts: { offered: PartKey[]; off: CustomerParts };
};

/** Reads the Customers page (owner only). */
export function resellerPage(actor: Actor): Promise<ResellerPage> {
  return asBusiness(actor, "billing.manage", async (q, tenantId) => {
    const me = await R.myReseller(q);
    const balance = await Ledger.balance(q, tenantId);
    if (!me.isReseller) return { me, balance, link: null, customers: [], moves: [], parts: { offered: [], off: { all: [], one: {} } } };
    const customers = await R.myCustomers(q);
    const names = new Map(customers.map((c) => [c.tenantId, c.name]));
    const moves = (await R.recentTransfers(q, 50)).map((m) => ({ ...m, customer: names.get(m.customerTenantId) ?? "A former customer" }));
    return { me, balance, customers, moves, parts: { offered: partsToPassOn(actor.partsOff, actor.products ?? NO_PRODUCTS), off: await readCustomerParts(q) }, link: me.active && me.code ? `${appUrl()}/sign-up?reseller=${me.code}` : null };
  });
}

const PartsInput = z.object({ customerTenantId: Customer.nullable(), off: PartList }).strict();

/**
 * Saves what a reseller's customers see: all of them (null), or one on top of that (owner; migration 0125). A reseller
 * only takes away from what it has itself, so parts it doesn't have aren't offered and switching them on here would
 * change nothing. It applies on each customer's next page, and at the gateway at once.
 */
export function setCustomerParts(actor: Actor, meta: Meta, input: unknown): Promise<Result<Record<string, never>>> {
  return asBusiness(actor, "billing.manage", async (q) => {
    const p = PartsInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.");
    const me = await R.myReseller(q);
    if (!me.isReseller || !me.active) return fail("Your reseller account is switched off. Contact us to change what customers see.");
    const id = p.data.customerTenantId;
    const name = id ? (await R.myCustomers(q)).find((c) => c.tenantId === id)?.name : "All customers";
    if (!name) return fail("That business isn’t one of your customers.");
    const saved = await readCustomerParts(q);
    const was = (id ? saved.one[id] : saved.all) ?? [];
    const off = keepHiddenOff(was, partsToPassOn(actor.partsOff, actor.products ?? NO_PRODUCTS), p.data.off);
    if (off.join() === was.join()) return done(`No change for ${id ? name : "your customers"}.`, {});
    await saveCustomerParts(q, id, off);
    await audit(q, { action: "reseller.customer_parts_changed", targetType: "tenant", targetId: id ?? actor.tenantId!, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { field: "What customers see", before: partList(was), after: partList(off), label: `${name}: ${off.length ? `switched off ${partList(off)}` : "everything switched on"}` } });
    await publish(q, { type: "parts.customers_changed", tenantId: actor.tenantId!, payload: { customerId: id, off } });
    return done(id ? `Saved for ${name}. It applies on their next page.` : "Saved for all your customers. It applies on their next page.", {});
  });
}

const MoveInput = z.object({
  customerTenantId: Customer,
  direction: z.enum(["give", "take_back"]),
  credits: z.number({ message: "Enter how many credits, like 5000." }).int("Use whole credits.").min(1, "Enter how many credits, like 5000.").max(10_000_000, "Move at most 10,000,000 credits at a time."),
  onCredit: z.boolean().default(false),
  reason: Reason,
  code: z.string().optional(),
}).strict();

/**
 * Moves units to a customer, or takes back units given (owner, with an authenticator code). The database checks the
 * customer is this reseller's, the balance, the owed limit and what may be taken back, under both spend locks.
 */
export async function moveCredits(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ balance: number }>> {
  const p = MoveInput.safeParse(input);
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", String(p.error.issues[0]?.path[0] ?? ""));
  // Checked before the code, so a person without the right never spends a code or a guess.
  await asBusiness(actor, "billing.manage", async () => null);
  const c = await confirmMyCode(actor, meta, p.data.code);
  if (!c.ok) return fail(c.error, "code");
  return asBusiness(actor, "billing.manage", async (q) => {
    const credits = p.data.direction === "give" ? p.data.credits : -p.data.credits;
    const r = await R.transfer(q, { customerTenantId: p.data.customerTenantId, credits, onCredit: p.data.direction === "give" && p.data.onCredit, reason: p.data.reason });
    if (!r.ok) return fail(r.error, "credits");
    await audit(q, { action: p.data.direction === "give" ? "reseller.credits_moved" : "reseller.credits_taken_back", targetType: "business", targetId: p.data.customerTenantId,
      reason: p.data.reason, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { field: "Credits", before: "—", after: `${credits > 0 ? "+" : ""}${credits}`, onCredit: p.data.direction === "give" && p.data.onCredit,
        label: p.data.direction === "give" ? `Moved ${n(p.data.credits)} credits to a customer${p.data.onCredit ? " on credit" : ""}` : `Took back ${n(p.data.credits)} credits from a customer` } });
    return done(p.data.direction === "give" ? `${n(p.data.credits)} credits moved` : `${n(p.data.credits)} credits taken back`, { balance: r.balance });
  });
}

const SettleInput = z.object({ customerTenantId: Customer, credits: z.number().int().min(1, "Enter how many credits they paid for.").max(10_000_000), reason: Reason }).strict();

/** Records money a customer paid for credits given on credit (owner). No credits move; what they owe goes down. */
export function settleOwed(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ owed: number }>> {
  return asBusiness(actor, "billing.manage", async (q) => {
    const p = SettleInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", String(p.error.issues[0]?.path[0] ?? ""));
    const r = await R.settle(q, p.data);
    if (!r.ok) return fail(r.error, "credits");
    await audit(q, { action: "reseller.owed_paid", targetType: "business", targetId: p.data.customerTenantId, reason: p.data.reason, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { field: "Owed", before: `${n(r.owed + p.data.credits)} credits`, after: `${n(r.owed)} credits`, label: "Recorded a payment from a customer" } });
    return done(`Recorded. They owe ${n(r.owed)} credits now.`, { owed: r.owed });
  });
}

const LimitInput = z.object({ customerTenantId: Customer, limit: z.number().int("Use whole credits.").min(0, "Use 0 or more.").max(10_000_000) }).strict();

/** Sets how many credits one customer may owe (owner), up to the ceiling the platform set for this reseller. */
export function setCustomerLimit(actor: Actor, meta: Meta, input: unknown): Promise<Result<Record<string, never>>> {
  return asBusiness(actor, "billing.manage", async (q) => {
    const p = LimitInput.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", "limit");
    const r = await R.setOwedLimit(q, p.data.customerTenantId, p.data.limit);
    if (!r.ok) return fail(r.error, "limit");
    await audit(q, { action: "reseller.owed_limit_set", targetType: "business", targetId: p.data.customerTenantId, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { field: "May owe", before: `${n(r.was)} credits`, after: `${n(p.data.limit)} credits`, label: "Changed how much a customer may owe" } });
    return done("Limit saved", {});
  });
}

/** The reseller's switch: may its customers also buy credits on the platform's top-up page? (owner) */
export function setCustomersTopUp(actor: Actor, meta: Meta, input: unknown): Promise<Result<Record<string, never>>> {
  return asBusiness(actor, "billing.manage", async (q) => {
    const on = z.object({ on: z.boolean() }).strict().parse(input).on;
    let was: boolean;
    try { was = await R.allowCustomerTopUp(q, on); } catch { return fail("Only a reseller can change this."); }
    await audit(q, { action: "reseller.customers_top_up_set", targetType: "business", ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { field: "Customers top up themselves", before: was ? "Yes" : "No", after: on ? "Yes" : "No", label: on ? "Customers may top up on their own" : "Customers buy credits from you only" } });
    return done(on ? "Customers can top up on their own" : "Customers now buy credits from you only", {});
  });
}
