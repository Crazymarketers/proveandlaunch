/**
 * The SMS wallet (BetaSMS spec phase 2): the balance in credits and in money, topping up in local money through a
 * payment partner's own page, promo codes, the business's referral code, and the wallet history with a download.
 *
 * Billing owns the money (modules/billing/wallet.ts); this file only turns what the SMS screens send into billing calls,
 * after checking the person on the server. Everyone who can send sees the balance; only someone with billing.manage
 * (the owner) can top up, see top-ups and referrals, or download the history, because those are the business's money.
 * Amounts from the browser are only ever a request: credits are worked out here from the platform's credit value.
 */
import "server-only";
import { z } from "zod";
import { can, type Actor } from "@/modules/identity/permissions";
import { userEmail } from "@/modules/identity/directory";
import type { Queryable } from "@/shared/db/client";
import { appUrl } from "@/shared/config";
import { audit } from "@/shared/security/audit";
import { checkLock, recordAttempt } from "@/shared/security/rate-limit";
import * as Ledger from "@/modules/billing/ledger";
import * as W from "@/modules/billing/wallet";
import { myReseller } from "@/modules/billing/resellers";
import { GATEWAYS, GATEWAY_LABEL, GatewayUnavailable, connectedGateways, type GatewayKey } from "@/modules/billing/gateways";
import { asBusiness } from "./access";
import { assertFeature, featureRefusal } from "./features";
import { kycLimit } from "@/modules/identity/kyc";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });

/** Rows in one page of the wallet history, and the most one download holds. */
export const HISTORY_PAGE = 25;
/** The most lines one download holds (about a year of a busy business's movements); narrow the dates for more. */
export const HISTORY_DOWNLOAD_MAX = 10_000;

/** What one credit is worth, from the platform's published credit value. */
async function creditValue(q: Queryable): Promise<{ currency: string; minorPerCredit: number } | null> {
  const r = (await q.query<{ currency: string; minor_per_credit: string }>("select currency, minor_per_credit from messaging.my_credit_value()")).rows[0];
  return r ? { currency: r.currency, minorPerCredit: Number(r.minor_per_credit) } : null;
}

/** The wallet page. `owner` parts are only filled for someone who may manage the business's money. */
export type SmsWallet = {
  balance: number; creditValue: { currency: string; minorPerCredit: number } | null;
  history: W.WalletLine[]; more: boolean;
  /** Who this business buys credits from when it is a reseller's customer (phase 3), what it owes them, whether it may still use the top-up page, and how to reach them (0121). */
  reseller: null | { name: string; owed: number; mayTopUp: boolean; email: string | null; phone: string | null };
  owner: null | {
    rules: W.WalletRules; gateways: { key: GatewayKey; label: string }[]; topups: W.TopupRow[];
    referral: { code: string; link: string; joined: number; rewarded: number; credits: number; held: number };
  };
};

/** Reads the wallet page for the signed-in person (sms.send; owner parts need billing.manage). */
export function smsWallet(actor: Actor, before?: string | null): Promise<SmsWallet> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const isOwner = can(actor, "billing.manage", { tenantId });
    const balance = await Ledger.balance(q, tenantId);
    const cv = await creditValue(q);
    // Staff see usage only as their own campaigns' costs elsewhere; the whole wallet history is the owner's.
    const lines = isOwner ? await W.walletHistory(q, tenantId, { before: before ?? null, limit: HISTORY_PAGE + 1 }) : [];
    const rs = await myReseller(q);
    const reseller = rs.buysFrom ? { name: rs.buysFrom, owed: rs.owedCredits, mayTopUp: rs.mayTopUp, email: rs.buysFromEmail, phone: rs.buysFromPhone } : null;
    if (!isOwner) return { balance, creditValue: cv, history: [], more: false, reseller, owner: null };
    const connected = new Set(connectedGateways());
    return {
      balance, creditValue: cv, history: lines.slice(0, HISTORY_PAGE), more: lines.length > HISTORY_PAGE, reseller,
      owner: {
        rules: await W.walletRules(q),
        gateways: GATEWAYS.filter((g) => connected.has(g)).map((key) => ({ key, label: GATEWAY_LABEL[key] })),
        topups: await W.recentTopups(q, tenantId, 10),
        referral: await (async () => { const code = await W.myReferralCode(q, tenantId);
          return { code, link: `${appUrl()}/sign-up?ref=${code}`, ...(await W.myReferrals(q, tenantId)) }; })(),
      },
    };
  });
}

const TopupInput = z.object({
  gateway: z.enum(["paystack", "flutterwave"]),
  // Whole units of money (naira), as typed. Credits are worked out on the server.
  amount: z.number({ message: "Enter an amount, like 10000." }).int("Use whole naira, like 10000.").positive("Enter an amount, like 10000."),
  promoCode: z.string().trim().max(24).nullish(),
}).strict();

type Plan = { currency: string; amountMinor: number; credits: number; promoCode: string | null };
async function plan(q: Queryable, input: unknown): Promise<Plan | { ok: false; error: string; field?: string }> {
  const p = TopupInput.safeParse(input);
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the amount and try again.", String(p.error.issues[0]?.path[0] ?? "amount"));
  const cv = await creditValue(q);
  if (!cv) return fail("Top-ups aren’t open yet. Try again later.");
  const rules = await W.walletRules(q);
  const amountMinor = p.data.amount * 100;
  const money = (m: number) => `${cv.currency === "NGN" ? "₦" : `${cv.currency} `}${(m / 100).toLocaleString("en-GB")}`;
  if (amountMinor < rules.minTopupMinor) return fail(`The smallest top-up is ${money(rules.minTopupMinor)}.`, "amount");
  if (amountMinor > rules.maxTopupMinor) return fail(`The largest top-up is ${money(rules.maxTopupMinor)}. Make two, or ask us about a bank transfer.`, "amount");
  const credits = Math.floor(amountMinor / cv.minorPerCredit);
  if (credits < 1) return fail("That amount buys less than one credit. Enter more.", "amount");
  const code = p.data.promoCode ? p.data.promoCode.toUpperCase() : null;
  if (code && !/^[A-Z0-9-]{4,24}$/.test(code)) return fail("That promo code can’t be used. Check it, or leave it empty.", "promoCode");
  return { currency: cv.currency, amountMinor, credits, promoCode: code };
}

/** Wrong promo codes a business may try per 15 minutes from one address, so codes can't be guessed (S-259). */
const PROMO_KEY = (tenantId: string) => `promo-code:${tenantId}`;
const PROMO_BAD = "That promo code can’t be used: it may have ended, been used by your business already, or need a bigger top-up.";

/** Checks a typed promo code, counting wrong ones against the business. Null when fine. */
async function promoRefusal(q: Queryable, tenantId: string, meta: Meta, p: Plan): Promise<{ ok: false; error: string; field?: string } | { bonus: number; label: string | null }> {
  if (p.promoCode && (await checkLock(PROMO_KEY(tenantId), meta.ip)).locked) return fail("Too many promo codes tried. Wait 15 minutes, then try again.", "promoCode");
  const promo = await W.previewPromo(q, tenantId, { code: p.promoCode, currency: p.currency, amountMinor: p.amountMinor, credits: p.credits });
  if (p.promoCode) await recordAttempt(PROMO_KEY(tenantId), meta.ip, promo.codeOk);
  if (p.promoCode && !promo.codeOk) return fail(PROMO_BAD, "promoCode");
  return { bonus: promo.bonus, label: promo.label };
}

/** What a top-up would buy, before the person goes to the payment page (owner only). */
export function previewSmsTopup(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ credits: number; bonus: number; promo: string | null }>> {
  return asBusiness(actor, "billing.manage", async (q, tenantId) => {
    const p = await plan(q, input);
    if ("ok" in p) return p;
    const promo = await promoRefusal(q, tenantId, meta, p);
    if ("ok" in promo) return promo;
    return done("", { credits: p.credits, bonus: promo.bonus, promo: promo.label });
  });
}

/**
 * Starts a top-up and returns the payment partner's page to send the person to (owner only). The top-up is recorded
 * and committed first; the partner is asked for its page afterwards, with no transaction held (S-255). The receipt
 * email goes to the person's own address, which the partner needs for the payment.
 */
export async function startSmsTopup(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ url: string }>> {
  const made = await asBusiness(actor, "billing.manage", async (q, tenantId): Promise<Result<{ reference: string; email: string; plan: Plan; gateway: GatewayKey }>> => {
    const p = await plan(q, input);
    if ("ok" in p) return p;
    const gateway = (input as { gateway: GatewayKey }).gateway;
    // A reseller's customer buys credits from its reseller unless the reseller allows this page (also enforced by the table).
    const rs = await myReseller(q);
    if (!rs.mayTopUp) return fail(`You buy credits from ${rs.buysFrom}. Ask them to move credits to you.`);
    const off = await featureRefusal(q, tenantId, "top_up");
    if (off) return fail(off);
    // ID check level (0098): the most credits this business may buy here in 30 days. Waiting and paid top-ups count,
    // so opening several payment pages at once can't pass the limit.
    const limit = await kycLimit(q, tenantId);
    if (limit !== null) {
      // One top-up page at a time per business while the limit is checked (finding S-274), so parallel requests
      // can't all see the old total. Held until this transaction (which records the new top-up) ends.
      await q.query("select pg_advisory_xact_lock(hashtextextended('billing.topup_limit:' || $1::text, 0))", [tenantId]);
      const bought = await W.creditsBoughtSince(q, tenantId, new Date(Date.now() - 30 * 86_400_000));
      if (bought + p.credits > limit) return fail(bought >= limit
        ? `Your business can buy ${limit.toLocaleString("en-GB")} credits in 30 days at its ID check level. Send your papers under Settings → ID checks to raise it.`
        : `You can buy ${(limit - bought).toLocaleString("en-GB")} more credits in the next 30 days at your ID check level. Choose a smaller amount, or send your papers under Settings → ID checks.`, "amount");
    }
    if (!connectedGateways().includes(gateway)) return fail("That way to pay isn’t open right now. Choose another, or try again later.", "gateway");
    if (p.promoCode) {
      const promo = await promoRefusal(q, tenantId, meta, p);
      if ("ok" in promo) return promo;
    }
    const email = await userEmail(q, actor.userId);
    if (!email || email.endsWith("@no-email.invalid")) return fail("Add an email address to your account first: the payment page sends your receipt there.");
    const reference = await W.createTopup(q, { tenantId, userId: actor.userId, gateway, currency: p.currency, amountMinor: p.amountMinor, credits: p.credits, promoCode: p.promoCode });
    await audit(q, { action: "wallet.topup_page_opened", targetType: "topup", targetId: reference, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { label: `Went to ${GATEWAY_LABEL[gateway]} to pay` } });
    return done("", { reference, email, plan: p, gateway });
  });
  if (!made.ok) return made;
  try {
    const url = await W.openTopupPage({ gateway: made.data.gateway, reference: made.data.reference, currency: made.data.plan.currency, amountMinor: made.data.plan.amountMinor,
      email: made.data.email, returnUrl: `${appUrl()}/sms/wallet` });
    return done("Opening the payment page", { url });
  } catch (e) {
    if (e instanceof GatewayUnavailable) return fail(e.message);
    throw e;
  }
}

/**
 * The return page: checks the owner here, then settles the top-up as the system (which asks the partner how it ended
 * and adds the credits once). Only the system may record how a top-up ended (S-250).
 */
export async function confirmSmsTopup(actor: Actor, reference: unknown): Promise<Result<W.Applied>> {
  const ref = String(reference ?? "");
  const tenantId = await asBusiness(actor, "billing.manage", async (_q, t) => t);
  if (!/^pl_[0-9a-f]{24}$/.test(ref)) return fail("We couldn’t find that payment.");
  try {
    const a = await W.settleTopup(tenantId, ref);
    if (a.status === "unknown") return fail("We couldn’t find that payment.");
    const msg = a.status === "paid" ? `${a.credits.toLocaleString("en-GB")} credits added${a.bonus ? `, plus ${a.bonus.toLocaleString("en-GB")} bonus` : ""}`
      : a.status === "failed" ? "The payment didn’t go through. Nothing was charged."
      : a.status === "mismatch" ? "The amount paid didn’t match this top-up, so we’ve set it aside and we’ll be in touch. No credits were added yet."
      : a.status === "reversed" ? "This payment was reversed, so its credits were taken back. Top up again to keep sending."
      : "We’re waiting for the payment to clear. Credits appear as soon as it does.";
    return done(msg, a);
  } catch (e) {
    if (e instanceof GatewayUnavailable) return fail("We couldn’t check the payment just now. If you paid, the credits arrive on their own within a few minutes.");
    throw e;
  }
}

/** The wallet history as CSV for a date range (owner only), audited because it is the business's money record. */
export function walletCsv(actor: Actor, meta: Meta, from: Date | null, to: Date | null): Promise<string> {
  return asBusiness(actor, "billing.manage", async (q, tenantId) => {
    await assertFeature(q, tenantId, "exports");
    const lines = await W.walletHistory(q, tenantId, { limit: HISTORY_DOWNLOAD_MAX, from, to });
    await audit(q, { action: "wallet.history_exported", targetType: "business", targetId: tenantId, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { label: `Downloaded ${lines.length} wallet lines`, from: from?.toISOString() ?? null, to: to?.toISOString() ?? null } });
    const cell = (s: string) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""');
    return ["Date,Credits,Type,Details", ...lines.map((l) => `${l.at.toISOString()},${l.delta},${l.kind},"${cell(l.reason)}"`)].join("\r\n") + "\r\n";
  });
}
