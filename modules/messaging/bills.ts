/**
 * Airtime and bills (BetaSMS spec phase 5c, migration 0103): "buy airtime, pay utility bills".
 *
 * The owner or marketing lead spends the business's credits on airtime or a data bundle for a phone number, an
 * electricity token for a meter, or a TV plan. messaging.buy_bill charges once, under the spend lock and the daily
 * limit; a purchase above the super admin's threshold needs the buyer's authenticator code first. The scheduled job
 * (runBills) buys through the bills port, records tokens, and refunds a purchase the provider refused or never made.
 * A purchase whose outcome is unclear is only ever checked with the provider, never bought again blindly; after a
 * day the console decides (resolveBillOrder, with a code).
 *
 * Kept apart from index.ts because it has its own tables, job and console tab; voice.ts and newsletters.ts are its
 * twins for calls and email.
 */
import "server-only";
import { z } from "zod";
import type { QueryResultRow } from "pg";
import type { Queryable } from "@/shared/db/client";
import { ForbiddenError, assertCan, type Actor } from "@/modules/identity/permissions";
import { confirmMyCode } from "@/modules/identity/two-step";
import { BillRefused, BillsUnavailable, billsOn, buyBill, checkBill, pickBillProvider, verifyBillAccount, type BillKind } from "@/modules/integrations";
import { SYSTEM_USER_ID, withPlatform, withSystem } from "@/shared/db/tenant";
import { audit, countMine } from "@/shared/security/audit";
import { assertWritable, ReadOnlyAccount } from "@/modules/billing/standing";
import { asBusiness, asPlatform } from "./access";
import { featureRefusal } from "./features";
import { normaliseMsisdn, numberPlace } from "./numbers";
import type { Meta, Result } from "./index";

/**
 * Airtime and bills are the owner's alone (S-315): they spend the business's money outside SMS, where the SMS
 * allowances the owner gives staff don't reach. The database refuses anyone else too.
 */
function asOwner<T>(actor: Actor, fn: (q: Queryable, tenantId: string) => Promise<T>): Promise<T> {
  if (actor.role !== "owner") return Promise.reject(new ForbiddenError("sms.manage", "Only the owner can buy airtime and bills."));
  return asBusiness(actor, "sms.manage", fn);
}

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

/** Purchases a person may make in an hour, and account checks (each a provider call). */
const BUYS_PER_HOUR = 30;
const CHECKS_PER_HOUR = 60;
/** Orders the job buys, and unclear ones it asks about, per run (every minute). */
const BUYS_PER_RUN = 20;
const CHECKS_PER_RUN = 50;
/** Times an order the provider never saw is tried again before it is refunded. */
const MAX_ATTEMPTS = 3;
/** How long after a try "never received" is believed: right after a timeout the provider may not have filed it yet. */
const NOT_FOUND_WAIT_MS = 15 * 60_000;

/** The networks airtime and data are sold for (the keys numbers.ts gives a Nigerian number). */
export const BILL_NETWORKS = ["mtn", "airtel", "glo", "9mobile"] as const;
const PHONE_KINDS: readonly BillKind[] = ["airtime", "data"];

/** Something a business can buy: a fixed price, or an amount between a floor and a ceiling (kobo). */
export type BillProduct = { id: string; kind: BillKind; biller: string; name: string; fixedMinor: number | null; minMinor: number | null; maxMinor: number | null; feePct: number };
const productRow = (r: QueryResultRow): BillProduct => ({ id: r.id, kind: r.kind, biller: r.biller, name: r.name, fixedMinor: r.fixed_minor == null ? null : Number(r.fixed_minor),
  minMinor: r.min_minor == null ? null : Number(r.min_minor), maxMinor: r.max_minor == null ? null : Number(r.max_minor), feePct: Number(r.fee_pct) });

/**
 * The business's limits, what it has spent today, whether the super admin switched bills on for it, the credits it
 * may spend on them (paid for and settled), and what a credit is worth in kobo (null without a naira credit value).
 */
export type BillLimits = { dailyLimitMinor: number; codeAboveMinor: number; spentTodayMinor: number; enabled: boolean; usableCredits: number; koboPerCredit: number | null };

/** The products on sale and the limits (the owner only). */
export function myBills(actor: Actor): Promise<{ products: BillProduct[]; limits: BillLimits }> {
  return asOwner(actor, async (q) => {
    const products = (await q.query("select id::text, kind, biller, name, fixed_minor, min_minor, max_minor, fee_pct from messaging.my_bill_products()")).rows.map(productRow);
    return { products, limits: await limitsIn(q) };
  });
}

async function limitsIn(q: Queryable): Promise<BillLimits> {
  const l = (await q.query("select daily_limit_minor, code_above_minor, spent_today_minor, enabled, usable_credits from messaging.my_bill_limits()")).rows[0];
  const v = (await q.query<{ currency: string; minor_per_credit: string }>("select currency, minor_per_credit from messaging.my_credit_value()")).rows[0];
  return { dailyLimitMinor: Number(l?.daily_limit_minor ?? 0), codeAboveMinor: Number(l?.code_above_minor ?? 0), spentTodayMinor: Number(l?.spent_today_minor ?? 0), enabled: !!l?.enabled, usableCredits: Number(l?.usable_credits ?? 0),
    koboPerCredit: v?.currency === "NGN" ? Number(v.minor_per_credit) : null };
}

/** One purchase as the business sees it (no provider or its reference). */
export type BillOrder = { id: string; kind: BillKind; biller: string; account: string; customerName: string | null; amountMinor: number; feeMinor: number; credits: number;
  status: "waiting" | "sending" | "checking" | "done" | "failed" | "review"; token: string | null; refundedCredits: number; note: string | null; createdAt: Date; doneAt: Date | null };

/** The last 100 purchases (the owner only). */
export function myBillOrders(actor: Actor): Promise<BillOrder[]> {
  return asOwner(actor, async (q, tenantId) => (await q.query(`select id::text, kind, biller, account, customer_name, amount_minor, fee_minor, credits, status, token,
      refunded_credits, note, created_at, done_at from messaging.bill_orders where tenant_id = $1 order by created_at desc limit 100`, [tenantId])).rows
    .map((r) => ({ id: r.id, kind: r.kind, biller: r.biller, account: r.account, customerName: r.customer_name, amountMinor: Number(r.amount_minor), feeMinor: Number(r.fee_minor),
      credits: r.credits, status: r.status, token: r.token, refundedCredits: r.refunded_credits, note: r.note, createdAt: r.created_at, doneAt: r.done_at })));
}

/**
 * The account number as the provider wants it: a Nigerian phone number in national format (0 and ten digits) for
 * airtime and data, digits only for a meter or smartcard. Null when it isn't one.
 */
export function cleanBillAccount(kind: BillKind, raw: string): string | null {
  if (PHONE_KINDS.includes(kind)) {
    const n = normaliseMsisdn(raw);
    return n && numberPlace(n).country === "NG" ? "0" + n.slice(3) : null;
  }
  const d = raw.replace(/[\s-]/g, "");
  return /^[0-9]{6,20}$/.test(d) ? d : null;
}

/** The network a Nigerian number belongs to (mtn, airtel, glo, 9mobile), or null; numbers move between networks, so a guide only. */
export function networkOf(account: string): string | null {
  const n = normaliseMsisdn(account);
  const net = n ? numberPlace(n).network : "other";
  return net === "other" ? null : net;
}

const CheckIn = z.object({ productId: z.string().uuid(), account: z.string().trim().min(1).max(40) }).strict();

/**
 * Checks a meter or smartcard number with the provider and gives back the customer's name, so the buyer sees who
 * they are paying before they pay (the owner; 60 an hour, each is a provider call). Audited.
 */
export function checkBillAccount(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ customerName: string | null }>> {
  const p = CheckIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail("Enter the meter or smartcard number.", "account"));
  return asOwner(actor, async (q, tenantId) => {
    const off = await featureRefusal(q, tenantId, "bills");
    if (off) return fail(off);
    const product = await productIn(q, p.data.productId);
    if (!product) return fail("That product isn’t on sale any more. Choose another.", "productId");
    const account = cleanBillAccount(product.kind, p.data.account);
    if (!account) return fail(PHONE_KINDS.includes(product.kind) ? "Use a Nigerian phone number, like 0803 123 4567." : "Use the number on the meter or card: 6 to 20 digits.", "account");
    if (await countMine(q, "sms.bill_account_checked", 60) >= CHECKS_PER_HOUR) return fail("That’s a lot of checks in an hour. Wait a little, then try again.");
    await audit(q, { action: "sms.bill_account_checked", targetType: "bill_product", targetId: product.id, ...meta4(meta), metadata: { kind: product.kind, biller: product.biller } });
    try { return { ok: true, message: "Checked.", data: await verifyBillAccount(q, { kind: product.kind, biller: product.biller, account }) }; }
    catch (e) {
      if (e instanceof BillRefused) return fail("We couldn’t find that number with the biller. Check it and try again.", "account");
      if (e instanceof BillsUnavailable) return fail(e.message);
      throw e;
    }
  });
}

async function productIn(q: Queryable, id: string): Promise<BillProduct | null> {
  const r = (await q.query("select id::text, kind, biller, name, fixed_minor, min_minor, max_minor, fee_pct from messaging.my_bill_products() where id = $1", [id])).rows[0];
  return r ? productRow(r) : null;
}

const BuyIn = z.object({
  productId: z.string().uuid(),
  account: z.string().trim().min(1).max(40),
  /** In naira, for airtime and electricity; ignored for a fixed price. */
  amountNaira: z.number().positive().max(1_000_000).optional(),
  code: z.string().max(12).optional(),
}).strict();

const DB_REFUSAL: [RegExp, string][] = [
  [/product not available/, "That product isn’t on sale any more. Choose another."],
  [/amount out of range/, "That amount is outside what this product allows."],
  [/over the daily bills limit/, "This would take you over today’s limit for airtime and bills. Try a smaller amount, or tomorrow."],
  [/not enough credits/, "Your balance doesn’t cover this. Top up, then try again."],
  [/no naira credit value/, "Airtime and bills aren’t priced yet. Ask us under Support."],
  [/credits not settled/, "Only credits you paid for, at least a few days ago, can buy airtime and bills. Free and promo credits stay for SMS."],
  [/bills are off/, "Airtime and bills aren’t switched on for your business. Ask us under Support."],
  [/only the owner/, "Only the owner can buy airtime and bills."],
];

/**
 * Buys airtime, a bundle, an electricity token or a TV plan (the owner only). Checks the number, re-checks a meter or
 * smartcard with the provider (the name the buyer saw is the provider's, never what the browser sent), asks for an
 * authenticator code once today's purchases pass the super admin's threshold (the database decides that again
 * under the spend lock, S-318), then charges in messaging.buy_bill. The purchase itself is
 * made by the job within a minute. Audited, without the account number.
 */
export async function orderBill(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string; credits: number }>> {
  const p = BuyIn.safeParse(input);
  if (!p.success) return fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? ""));
  // Read first (no provider call or code check inside the charging transaction).
  const pre = await asOwner(actor, async (q, tenantId) => {
    if (!await billsOn(q)) return fail(new BillsUnavailable().message);
    const off = await featureRefusal(q, tenantId, "web") ?? await featureRefusal(q, tenantId, "bills");
    if (off) return fail(off);
    const product = await productIn(q, p.data.productId);
    if (!product) return fail("That product isn’t on sale any more. Choose another.", "productId");
    const account = cleanBillAccount(product.kind, p.data.account);
    if (!account) return fail(PHONE_KINDS.includes(product.kind) ? "Use a Nigerian phone number, like 0803 123 4567." : "Use the number on the meter or card: 6 to 20 digits.", "account");
    const amount = product.fixedMinor ?? (p.data.amountNaira === undefined ? null : Math.round(p.data.amountNaira * 100));
    if (amount === null) return fail("Enter the amount.", "amountNaira");
    if (product.fixedMinor === null && (amount < product.minMinor! || amount > product.maxMinor!))
      return fail(`Enter an amount from ${naira(product.minMinor!)} to ${naira(product.maxMinor!)}.`, "amountNaira");
    if (await countMine(q, "sms.bill_bought", 60) >= BUYS_PER_HOUR) return fail("That’s a lot of purchases in an hour. Wait a little, then try again.");
    return { ok: true as const, product, account, amount, limits: await limitsIn(q) };
  });
  if (!pre.ok) return pre;
  const { product, account, amount, limits } = pre;
  const askCode = fail(`Purchases over ${naira(limits.codeAboveMinor)} in a day need the code from your authenticator app.`, "code");
  let codeOk = false;
  if (limits.spentTodayMinor + amount > limits.codeAboveMinor || p.data.code) {
    if (!p.data.code) return askCode;
    const c = await confirmMyCode(actor, meta, p.data.code);
    if (!c.ok) return fail(c.error, "code");
    codeOk = true;
  }
  let customerName: string | null = null;
  if (!PHONE_KINDS.includes(product.kind)) {
    const v = await checkBillAccount(actor, meta, { productId: product.id, account });
    if (!v.ok) return v;
    customerName = v.data.customerName;
  }
  return asOwner(actor, async (q, tenantId) => {
    try { await assertWritable(q, tenantId, "owner"); }
    catch (e) { if (e instanceof ReadOnlyAccount) return fail(e.message); throw e; }
    await q.query("savepoint bill_buy");
    let r: { order_id: string; credits: number };
    try { r = (await q.query<{ order_id: string; credits: number }>("select order_id::text, credits from messaging.buy_bill($1, $2, $3, $4, $5)", [product.id, account, amount, customerName, codeOk])).rows[0]; }
    catch (e) {
      await q.query("rollback to savepoint bill_buy");
      if (/code needed/.test(String((e as Error).message))) return askCode;
      const hit = DB_REFUSAL.find(([re]) => re.test(String((e as Error).message)));
      if (hit) return fail(hit[1]);
      throw e;
    }
    await audit(q, { action: "sms.bill_bought", targetType: "bill_order", targetId: r.order_id, ...meta4(meta),
      metadata: { kind: product.kind, biller: product.biller, amountMinor: amount, credits: r.credits, withCode: codeOk } });
    return { ok: true, message: `Paid ${r.credits.toLocaleString("en-GB")} credits. It goes through within a minute; if it can’t, your credits come back.`, data: { id: r.order_id, credits: r.credits } };
  });
}

/** Kobo as naira for messages, like ₦1,500 or ₦1,500.50. */
export function naira(minor: number): string {
  return "₦" + (minor / 100).toLocaleString("en-GB", { minimumFractionDigits: minor % 100 ? 2 : 0, maximumFractionDigits: 2 });
}

// ---------- The scheduled job ----------

/**
 * Buys the waiting orders and asks about the unclear ones (scheduled job, system context). No transaction is held over
 * a provider call. Each order is pinned to one provider before its first call and never bought anywhere else; every
 * step only applies if the order is still as the job read it (S-316). A refusal on the first, single call is refunded;
 * after a retry it may be the provider's "duplicate", so it is checked instead (S-317). An order its provider says it
 * never received is bought again (purchases are idempotent on our order id) only 15 minutes after the last try, up
 * to three tries, then refunded.
 */
export async function runBills(): Promise<{ bought: number; refunded: number; checking: number; waiting: number }> {
  const sys = <T>(fn: (q: Queryable) => Promise<T>) => withPlatform({ userId: SYSTEM_USER_ID }, fn);
  const set = async (id: string, expect: "sending" | "checking", status: string, via: string | null, ref: string | null, token: string | null, note: string | null) =>
    (await sys((q) => q.query<{ ok: boolean }>("select messaging.set_bill_order($1, $2, $3, $4, $5, $6, $7) ok", [id, expect, status, via, ref, token, note]))).rows[0].ok;
  let bought = 0, refunded = 0, checking = 0, waiting = 0;

  const batch = await sys(async (q) => (await q.query<{ id: string; tenant_id: string; kind: BillKind; biller: string; code: string | null; account: string; amount_minor: string; via: string | null; attempts: number }>(
    "select id::text, tenant_id::text, kind, biller, code, account, amount_minor, via, attempts from messaging.claim_bill_orders($1)", [BUYS_PER_RUN])).rows);
  for (const o of batch) {
    let via = o.via;
    if (!via) {
      via = await withSystem(o.tenant_id, (q) => pickBillProvider(q));
      // Pinned before the call, so a crash mid-call still leaves the one provider to ask.
      if (!via || !await set(o.id, "sending", "sending", via, null, null, null)) { await set(o.id, "sending", "waiting", null, null, null, null); waiting++; continue; }
    }
    try {
      const r = await withSystem(o.tenant_id, (q) => buyBill(q, via!, { ref: o.id, kind: o.kind, biller: o.biller, code: o.code, account: o.account, amountMinor: Number(o.amount_minor) }));
      if ("refused" in r) {
        if (o.attempts <= 1) { if (await set(o.id, "sending", "failed", null, null, null, "The provider refused it")) refunded++; }
        else { await set(o.id, "sending", "checking", null, null, null, null); checking++; }
      } else if ("unclear" in r) { await set(o.id, "sending", "checking", null, null, null, null); checking++; }
      else if (r.result.state === "done") { if (await set(o.id, "sending", "done", null, r.result.providerRef, r.result.token, null)) bought++; }
      else if (r.result.state === "failed") { if (await set(o.id, "sending", "failed", null, r.result.providerRef, null, "The provider couldn’t complete it")) refunded++; }
      else { await set(o.id, "sending", "checking", null, r.result.providerRef, null, null); checking++; }
    } catch (e) {
      if (!(e instanceof BillsUnavailable)) throw e;
      await set(o.id, "sending", "waiting", null, null, null, null);
      waiting++;
    }
  }

  const unclear = await sys(async (q) => (await q.query<{ id: string; tenant_id: string; via: string | null; attempts: number; sent_at: Date }>(
    "select id::text, tenant_id::text, via, attempts, sent_at from messaging.bill_orders_to_check($1)", [CHECKS_PER_RUN])).rows);
  for (const o of unclear) {
    // No provider was ever pinned, so none was asked: safe to buy.
    if (!o.via) { if (await set(o.id, "checking", "waiting", null, null, null, null)) waiting++; continue; }
    const s = await withSystem(o.tenant_id, (q) => checkBill(q, o.via!, o.id));
    if (s?.state === "done") { if (await set(o.id, "checking", "done", null, s.providerRef, s.token, null)) bought++; }
    else if (s?.state === "failed") { if (await set(o.id, "checking", "failed", null, s.providerRef, null, "The provider couldn’t complete it")) refunded++; }
    else if (s?.state === "not_found" && Date.now() - new Date(o.sent_at).getTime() >= NOT_FOUND_WAIT_MS) {
      if (o.attempts >= MAX_ATTEMPTS) { if (await set(o.id, "checking", "failed", null, null, null, "The provider never received it")) refunded++; }
      else if (await set(o.id, "checking", "waiting", null, null, null, null)) waiting++;
    }
    // Still in progress, just tried, or the provider can't be asked now: ask again next run (after a day it goes to review).
  }
  return { bought, refunded, checking, waiting };
}

// ---------- Console ----------

/** Every product, on sale or not (platform.sms.manage). */
export function billProducts(actor: Actor): Promise<(BillProduct & { code: string | null; active: boolean })[]> {
  return asPlatform(actor, async (q) => (await q.query("select id::text, kind, biller, name, code, fixed_minor, min_minor, max_minor, fee_pct, active from messaging.bill_products order by kind, biller, name")).rows
    .map((r) => ({ ...productRow(r), code: r.code, active: r.active })));
}

const ProductIn = z.object({
  id: z.string().uuid().optional(),
  kind: z.enum(["airtime", "data", "electricity", "tv"]),
  biller: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{2,30}$/, "Use the biller’s short key: letters, numbers and _ only."),
  name: z.string().trim().min(1, "Give it a name businesses understand.").max(80),
  code: z.string().trim().regex(/^[A-Za-z0-9._-]{1,60}$/, "Use the provider’s plan code.").optional(),
  fixedNaira: z.number().positive().max(1_000_000).optional(),
  minNaira: z.number().positive().max(1_000_000).optional(),
  maxNaira: z.number().positive().max(1_000_000).optional(),
  feePct: z.number().min(0).max(50),
  active: z.boolean(),
}).strict();

/** Adds or changes a product (platform.sms.manage). Orders already paid keep their price. Audited. */
export function saveBillProduct(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  const p = ProductIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  const d = p.data, kobo = (x?: number) => (x === undefined ? null : Math.round(x * 100));
  const fixed = (d.kind === "data" || d.kind === "tv");
  if (fixed && (!d.code || d.fixedNaira === undefined)) return Promise.resolve(fail("A bundle or TV plan needs the provider’s plan code and a fixed price.", d.code ? "fixedNaira" : "code"));
  if (!fixed && (d.minNaira === undefined || d.maxNaira === undefined || d.minNaira > d.maxNaira)) return Promise.resolve(fail("Give the smallest and largest amount a business may buy.", "minNaira"));
  const row = fixed ? [kobo(d.fixedNaira), null, null, d.code] : [null, kobo(d.minNaira), kobo(d.maxNaira), null];
  return asPlatform(actor, async (q) => {
    let id = d.id;
    if (id) {
      const r = await q.query("update messaging.bill_products set name = $2, fixed_minor = $3, min_minor = $4, max_minor = $5, fee_pct = $6, active = $7, updated_by = $8, updated_at = now() where id = $1 and kind = $9 and biller = $10",
        [id, d.name, row[0], row[1], row[2], d.feePct, d.active, actor.userId, d.kind, d.biller]);
      if (!r.rowCount) return fail("We couldn’t find that product. Its kind and biller can’t change: add a new one instead.");
    } else {
      id = (await q.query<{ id: string }>("insert into messaging.bill_products(kind, biller, name, code, fixed_minor, min_minor, max_minor, fee_pct, active, updated_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id::text",
        [d.kind, d.biller, d.name, row[3], row[0], row[1], row[2], d.feePct, d.active, actor.userId])).rows[0].id;
    }
    await audit(q, { action: "platform.sms.bill_product_saved", targetType: "bill_product", targetId: id, ...meta4(meta), metadata: { kind: d.kind, biller: d.biller, fixedMinor: row[0], minMinor: row[1], maxMinor: row[2], feePct: d.feePct, active: d.active } });
    return { ok: true, message: "Saved.", data: { id: id! } };
  });
}

/** The daily limit and code threshold (in kobo) and how many days paid credits wait before they can buy bills (platform.sms.manage). */
export function billSettings(actor: Actor): Promise<{ dailyLimitMinor: number; codeAboveMinor: number; settleDays: number }> {
  return asPlatform(actor, async (q) => { const r = (await q.query("select daily_limit_minor, code_above_minor, settle_days from messaging.bill_settings where id = 1")).rows[0];
    return { dailyLimitMinor: Number(r.daily_limit_minor), codeAboveMinor: Number(r.code_above_minor), settleDays: r.settle_days }; });
}

const SettingsIn = z.object({ dailyLimitNaira: z.number().min(0).max(10_000_000), codeAboveNaira: z.number().min(0).max(10_000_000), settleDays: z.number().int().min(0).max(90), code: z.string().max(12) }).strict();

/** Changes the limits (platform.sms.manage, with the person's authenticator code: these limits guard money). Audited. */
export async function setBillSettings(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = SettingsIn.safeParse(input);
  if (!p.success) return fail("Give both amounts in naira.");
  // Permission before the code, so someone who may not do this learns nothing from the code check.
  assertCan(actor, "platform.sms.manage");
  const c = await confirmMyCode(actor, meta, p.data.code);
  if (!c.ok) return fail(c.error, "code");
  return asPlatform(actor, async (q) => {
    const before = (await q.query("select daily_limit_minor, code_above_minor, settle_days from messaging.bill_settings where id = 1 for update")).rows[0];
    const daily = Math.round(p.data.dailyLimitNaira * 100), above = Math.round(p.data.codeAboveNaira * 100);
    await q.query("update messaging.bill_settings set daily_limit_minor = $1, code_above_minor = $2, settle_days = $3, updated_by = $4, updated_at = now() where id = 1", [daily, above, p.data.settleDays, actor.userId]);
    await audit(q, { action: "platform.sms.bill_settings_saved", targetType: "bill_settings", targetId: "1", ...meta4(meta),
      metadata: { from: { dailyLimitMinor: Number(before.daily_limit_minor), codeAboveMinor: Number(before.code_above_minor), settleDays: before.settle_days },
        to: { dailyLimitMinor: daily, codeAboveMinor: above, settleDays: p.data.settleDays } } });
    return { ok: true, message: "Saved.", data: undefined };
  });
}

/** Businesses the super admin let buy airtime and bills (platform.sms.manage). */
export function billBusinesses(actor: Actor): Promise<{ tenantId: string; note: string | null; enabledAt: Date }[]> {
  return asPlatform(actor, async (q) => (await q.query("select tenant_id::text, note, enabled_at from messaging.bill_businesses order by enabled_at desc limit 500")).rows
    .map((r) => ({ tenantId: r.tenant_id, note: r.note, enabledAt: r.enabled_at })));
}

const BusinessIn = z.object({ tenantId: z.string().uuid(), on: z.boolean(), note: z.string().trim().max(300).optional() }).strict();

/**
 * Lets a business buy airtime and bills, or stops it (platform.sms.manage). Off unless switched on (S-314): switch it
 * on only once the business's identity is checked, since airtime can't be taken back. Audited.
 */
export function setBillBusiness(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = BusinessIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail("Choose a business."));
  return asPlatform(actor, async (q) => {
    if (p.data.on) await q.query("insert into messaging.bill_businesses(tenant_id, note, enabled_by) values ($1, $2, $3) on conflict (tenant_id) do nothing", [p.data.tenantId, p.data.note || null, actor.userId]);
    else await q.query("delete from messaging.bill_businesses where tenant_id = $1", [p.data.tenantId]);
    await audit(q, { action: p.data.on ? "platform.sms.bills_switched_on" : "platform.sms.bills_switched_off", targetType: "tenant", targetId: p.data.tenantId, ...meta4(meta), metadata: { note: p.data.note ?? null } });
    return { ok: true, message: p.data.on ? "Switched on." : "Switched off. Purchases already paid still go through.", data: undefined };
  });
}

/** An order waiting for a person: masked account, our id and the provider's reference to look it up with them. */
export type BillReview = { id: string; tenantId: string; kind: BillKind; biller: string; accountEnd: string; amountMinor: number; credits: number; status: "review" | "checking";
  via: string | null; providerRef: string | null; attempts: number; createdAt: Date; sentAt: Date | null };

/** Orders whose outcome is still unclear (platform.sms.manage). */
export function billOrdersForReview(actor: Actor): Promise<BillReview[]> {
  return asPlatform(actor, async (q) => (await q.query("select id::text, tenant_id::text, kind, biller, account_end, amount_minor, credits, status, via, provider_ref, attempts, created_at, sent_at from messaging.bill_orders_for_review()")).rows
    .map((r) => ({ id: r.id, tenantId: r.tenant_id, kind: r.kind, biller: r.biller, accountEnd: r.account_end, amountMinor: Number(r.amount_minor), credits: r.credits, status: r.status,
      via: r.via, providerRef: r.provider_ref, attempts: r.attempts, createdAt: r.created_at, sentAt: r.sent_at })));
}

const ResolveIn = z.object({ id: z.string().uuid(), outcome: z.enum(["done", "failed"]), note: z.string().trim().min(3, "Say what the provider’s records showed.").max(300), code: z.string().max(12) }).strict();

/**
 * Decides an unclear order (platform.sms.manage, with an authenticator code): delivered, or not delivered and its
 * credits returned. Only after checking the provider's own records. Audited.
 */
export async function resolveBillOrder(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = ResolveIn.safeParse(input);
  if (!p.success) return fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? ""));
  assertCan(actor, "platform.sms.manage");
  const c = await confirmMyCode(actor, meta, p.data.code);
  if (!c.ok) return fail(c.error, "code");
  return asPlatform(actor, async (q) => {
    await q.query("savepoint bill_resolve");
    try { await q.query("select messaging.resolve_bill_order($1, $2, $3)", [p.data.id, p.data.outcome, p.data.note]); }
    catch (e) {
      await q.query("rollback to savepoint bill_resolve");
      if (/not waiting for a decision/.test(String((e as Error).message))) return fail("This order has already been decided.");
      throw e;
    }
    await audit(q, { action: "platform.sms.bill_order_resolved", targetType: "bill_order", targetId: p.data.id, ...meta4(meta), metadata: { outcome: p.data.outcome, note: p.data.note } });
    return { ok: true, message: p.data.outcome === "done" ? "Marked as delivered." : "Marked as not delivered. The credits went back to the business.", data: undefined };
  });
}

/** Airtime and bills per business for the console: the last 30 days, counts and amounts only. */
export function billTraffic(actor: Actor): Promise<{ tenantId: string; orders: number; deliveredMinor: number; credits: number; failed: number }[]> {
  return asPlatform(actor, async (q) => (await q.query("select * from messaging.bill_traffic()")).rows
    .map((r) => ({ tenantId: r.tenant_id, orders: Number(r.orders), deliveredMinor: Number(r.delivered_minor), credits: Number(r.credits), failed: Number(r.failed) })));
}
