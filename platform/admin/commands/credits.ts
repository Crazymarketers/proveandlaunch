/**
 * Console commands that move credits: adding or taking away credits (with the person's authenticator code and a
 * second approval above the wallet limit), wallet settings, top-up reversals and promotions.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { assertCan, mayCheck, type Actor } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import { num } from "@/shared/format";
import * as Ledger from "@/platform/billing";
import * as Wallet from "@/platform/billing";
import { confirmMyCode } from "@/platform/identity/accounts";
import { Id, type Meta, Reason, type Result, balance, fail, log, ok, refuse, run, tenant } from "./common";

const CREDIT_KIND = { add: ["purchase", "Credits added", "credits.added"], promo: ["promo", "Promotional credits added", "credits.promo_added"],
  fix: ["correction", "Credits corrected", "credits.corrected"], refund: ["refund", "Credits refunded", "credits.refunded"] } as const;

/**
 * Adds or takes away credits (add, promo, fix, refund) as its own ledger line with a reason. Taking credits away, or
 * adding more than 10,000, needs the business name typed, because credits are money.
 *
 * BetaSMS spec (phase 2): every change needs a current code from the person's own authenticator app, checked before
 * anything else (confirmMyCode). Adding credits above the wallet's second-approval amount, or adding to a business
 * that was credited by hand in the last 24 hours (a re-credit), doesn't move money: it waits for a second platform
 * staff member to approve it with their own code (decideCreditRequest).
 */
export async function adjustCredits(actor: Actor, meta: Meta, input: { tenantId: string; kind: keyof typeof CREDIT_KIND; amount: number; reason: string; typed?: string; code?: string }): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const c = await confirmMyCode(actor, meta, input?.code);
  if (!c.ok) return fail(c.error);
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, kind: z.enum(["add", "promo", "fix", "refund"]), amount: z.number().int().min(1, "Enter how many credits, like 5000.").max(10_000_000),
      reason: Reason, typed: z.string().optional(), code: z.string().optional() }).parse(input);
    const t = await tenant(q, p.tenantId);
    const neg = p.kind === "fix" || p.kind === "refund";
    // Taking credits away follows the same rule as spending them: under the business's spend lock (S-025).
    const bal = neg ? await Ledger.spendableBalance(q, t.id) : await balance(q, t.id);
    if (neg && p.amount > bal) refuse(`They have ${num(bal)} credits. Enter that or less.`);
    // Large or negative changes need the business name typed (design rule).
    if ((neg || p.amount > 10000) && (p.typed ?? "").trim() !== t.name) refuse(`Type “${t.name}” exactly to confirm.`);
    if (p.kind === "add" || p.kind === "promo") {
      const why = await Wallet.needsSecondPerson(q, t.id, p.amount);
      if (why) {
        const id = await Wallet.requestCredit(q, { tenantId: t.id, kind: p.kind, amount: p.amount, reason: p.reason, whySecond: why, maker: actor.userId });
        await log(q, meta, { action: "credits.approval_requested", tenantId: t.id, reason: p.reason, field: "Wallet", before: `${num(bal)} credits`, after: `+${num(p.amount)} waiting`,
          label: why === "large" ? "Large credit waits for a second person" : "Second credit in a day waits for a second person", targetType: "credit_request", targetId: id });
        return ok(`Waiting for another platform staff member to approve ${num(p.amount)} credits`, { pending: id });
      }
    }
    const delta = neg ? -p.amount : p.amount;
    const [kind, label, action] = CREDIT_KIND[p.kind];
    const entryId = await Ledger.addEntry(q, { tenantId: t.id, delta, reason: `${label} · ${p.reason}`, kind, actorUserId: actor.userId });
    await log(q, meta, { action, tenantId: t.id, reason: p.reason, field: "Wallet", before: `${num(bal)} credits`, after: `${num(bal + delta)} credits`, label });
    await publish(q, { type: "credits.adjusted", tenantId: t.id, payload: { businessId: t.id, delta, balance: bal + delta } });
    return ok(`${num(p.amount)} credits ${neg ? "removed" : "added"}`, { delta, entryId });
  });
}

/**
 * The second person on a console credit (maker-checker): approve or refuse with their own authenticator code, or the
 * maker cancels their own. The maker can never approve their own request (checked here and by the table).
 */
export async function decideCreditRequest(actor: Actor, meta: Meta, input: { id: string; decision: "approve" | "refuse" | "cancel"; code?: string }): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const p = z.object({ id: z.string().uuid("That request no longer exists."), decision: z.enum(["approve", "refuse", "cancel"]), code: z.string().optional() }).safeParse(input);
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.");
  if (p.data.decision === "approve") {
    // Staff roles (migration 0098): only a level 2 role or a full admin may be the second person.
    if (!mayCheck(actor)) return fail("Your staff role can’t approve credits. Ask a level 2 staff member or a full admin.");
    const c = await confirmMyCode(actor, meta, p.data.code);
    if (!c.ok) return fail(c.error);
  }
  return run(actor, "business.manage_all", async (q) => {
    const status = p.data.decision === "approve" ? "approved" : p.data.decision === "refuse" ? "refused" : "cancelled";
    const r = await Wallet.decideCredit(q, p.data.id, actor.userId, status);
    if (!r) refuse(p.data.decision === "cancel" ? "Only the person who asked can cancel it, and only while it waits." : "It isn’t waiting any more, or it’s your own request. Someone else has to approve it.");
    const t = await tenant(q, r!.tenantId);
    if (status !== "approved") {
      await log(q, meta, { action: `credits.request_${status}`, tenantId: t.id, field: "Wallet", before: `+${num(r!.amount)} waiting`, after: status === "refused" ? "Refused" : "Cancelled",
        label: status === "refused" ? "Credit refused by the second person" : "Credit request cancelled", targetType: "credit_request", targetId: r!.id });
      return ok(status === "refused" ? "Refused" : "Cancelled");
    }
    const bal = await balance(q, t.id);
    const [kind, label, action] = CREDIT_KIND[r!.kind];
    await Ledger.addEntry(q, { tenantId: t.id, delta: r!.amount, reason: `${label} · ${r!.reason}`, kind, actorUserId: actor.userId });
    await log(q, meta, { action, tenantId: t.id, reason: r!.reason, field: "Wallet", before: `${num(bal)} credits`, after: `${num(bal + r!.amount)} credits`,
      label: `${label} (approved by a second person)`, targetType: "credit_request", targetId: r!.id });
    await publish(q, { type: "credits.adjusted", tenantId: t.id, payload: { businessId: t.id, delta: r!.amount, balance: bal + r!.amount } });
    return ok(`${num(r!.amount)} credits added for ${t.name}`);
  });
}

const WalletSettingsInput = z.object({
  minTopupMinor: z.number().int().min(100, "The smallest top-up must be at least 1.").max(1e11),
  maxTopupMinor: z.number().int().min(100).max(1e11),
  referralPct: z.number().min(0).max(50, "A referral share can be at most 50%."),
  referralCapCredits: z.number().int().min(0).max(100_000, "A referral reward can be at most 100,000 credits."),
  secondApprovalOver: z.number().int().min(0).max(1_000_000, "Above 1,000,000 credits every credit would skip the second person. Pick a smaller amount."),
  // Days a referral reward waits before it is paid, so a payment reversed in that time takes nothing (S-251).
  referralHoldDays: z.number().int().min(0).max(90, "A referral reward can be held for at most 90 days."),
}).strict()
  .refine((s) => s.maxTopupMinor >= s.minTopupMinor, { message: "The largest top-up must be at least the smallest." })
  // Same rule as the table (0096): a share without a cap would let one large top-up pay an unlimited reward (S-251).
  .refine((s) => s.referralPct === 0 || s.referralCapCredits >= 1, { message: "Set a most-per-referral amount when the share is above 0." });

/**
 * Saves the wallet settings: top-up limits, the referral share, cap and hold, and when a console credit needs a second
 * person. Needs the person's authenticator code, like any change that moves money (finding S-248).
 *
 * Owner, 21 Dec 2026 (S-253): loosening any of them needs a second person. A change that only tightens applies at
 * once; one that loosens anything (even alongside tightening) waits, whole, for another platform staff member to
 * approve it with their own code (decideSettingsRequest). The table refuses a loosening nobody approved, too.
 */
export async function saveWalletSettings(actor: Actor, meta: Meta, input: z.input<typeof WalletSettingsInput> & { code?: string }): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const { code, ...rest } = input ?? ({} as typeof input);
  const c = await confirmMyCode(actor, meta, code);
  if (!c.ok) return fail(c.error);
  return run(actor, "business.manage_all", async (q) => {
    const s = WalletSettingsInput.parse(rest);
    const was = await Wallet.walletSettings(q);
    const loosens = Wallet.looserSettings(was, s);
    if (loosens.length) {
      const id = await Wallet.requestSettings(q, s, actor.userId);
      await log(q, meta, { action: "wallet.settings_requested", field: "Wallet settings", before: JSON.stringify(was), after: JSON.stringify(s),
        label: `Wallet settings change waits for a second person (${loosens.join(", ")})`, targetType: "settings_request", targetId: id });
      return ok(`Waiting for another platform staff member to approve ${loosens.join(", ")}`, { pending: id });
    }
    await Wallet.saveWalletSettings(q, s, actor.userId);
    await log(q, meta, { action: "wallet.settings_changed", field: "Wallet settings", before: JSON.stringify(was), after: JSON.stringify(s), label: "Wallet settings changed" });
    return ok("Wallet settings saved");
  });
}

/**
 * The second person on a wallet settings change that loosens a limit (S-253): approve or refuse with their own
 * authenticator code, or the maker cancels their own. The maker can never approve their own (checked here, by the
 * request table and by the settings table's guard). A change asked against settings that have changed since can't
 * be approved: it has to be asked again, so nobody approves something they didn't see.
 */
export async function decideSettingsRequest(actor: Actor, meta: Meta, input: { id: string; decision: "approve" | "refuse" | "cancel"; code?: string }): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const p = z.object({ id: z.string().uuid("That request no longer exists."), decision: z.enum(["approve", "refuse", "cancel"]), code: z.string().optional() }).safeParse(input);
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.");
  if (p.data.decision === "approve") {
    if (!mayCheck(actor)) return fail("Your staff role can’t approve settings changes. Ask a level 2 staff member or a full admin.");
    const c = await confirmMyCode(actor, meta, p.data.code);
    if (!c.ok) return fail(c.error);
  }
  return run(actor, "business.manage_all", async (q) => {
    const status = p.data.decision === "approve" ? "approved" : p.data.decision === "refuse" ? "refused" : "cancelled";
    const was = await Wallet.walletSettings(q);
    const r = await Wallet.decideSettings(q, p.data.id, actor.userId, status);
    if (r === "out_of_date") refuse("The wallet settings changed after this was asked. Refuse it and ask again with the current settings.");
    if (r === "expired") refuse("This change waited more than 7 days. Refuse it and ask again with the current settings.");
    if (!r) refuse(p.data.decision === "cancel" ? "Only the person who asked can cancel it, and only while it waits." : "It isn’t waiting any more, or it’s your own request. Someone else has to approve it.");
    const req = r as Wallet.SettingsRequest;
    if (status !== "approved") {
      await log(q, meta, { action: `wallet.settings_request_${status}`, field: "Wallet settings", before: "Waiting", after: status === "refused" ? "Refused" : "Cancelled",
        label: status === "refused" ? "Wallet settings change refused by the second person" : "Wallet settings change cancelled", targetType: "settings_request", targetId: req.id });
      return ok(status === "refused" ? "Refused" : "Cancelled");
    }
    await log(q, meta, { action: "wallet.settings_changed", field: "Wallet settings", before: JSON.stringify(was), after: JSON.stringify(req.settings),
      label: "Wallet settings changed (approved by a second person)", targetType: "settings_request", targetId: req.id });
    return ok("Wallet settings saved");
  });
}

/**
 * Marks a paid top-up reversed (the partner told us of a chargeback or refund by email or on its dashboard, rather
 * than through its verify answer). Its credits and bonus are taken back from the business, and the referral reward it
 * earned is cancelled (held) or taken back (paid) (owner, 21 Dec 2026, S-251). Taking credits away, so it needs the
 * person's code and the business name typed, like any other take-back (adjustCredits).
 */
export async function reverseTopup(actor: Actor, meta: Meta, input: { reference: string; reason: string; typed?: string; code?: string }): Promise<Result> {
  assertCan(actor, "business.manage_all");
  // Takes money back from two businesses, so only a level 2 staff role or a full admin may (S-338), as for approvals.
  if (!mayCheck(actor)) return fail("Your staff role can’t mark payments reversed. Ask a level 2 staff member or a full admin.");
  const c = await confirmMyCode(actor, meta, input?.code);
  if (!c.ok) return fail(c.error);
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ reference: z.string().regex(/^pl_[0-9a-f]{24}$/, "That top-up no longer exists."),
      reason: z.string().trim().min(3, "Add a short reason, like the partner’s chargeback notice. It’s saved in the audit log.").max(300), typed: z.string().optional(), code: z.string().optional() }).parse(input);
    const tenantId = await Wallet.topupTenant(q, p.reference);
    if (!tenantId) refuse("That top-up no longer exists.");
    const t = await tenant(q, tenantId!);
    if ((p.typed ?? "").trim() !== t.name) refuse(`Type “${t.name}” exactly to confirm.`);
    const r = await Wallet.reverseTopupTx(q, t.id, p.reference, p.reason, "staff");
    if (!r) refuse("Only a paid top-up can be marked reversed.");
    const left = await balance(q, t.id);
    await log(q, meta, { action: "wallet.topup_reversed_by_staff", tenantId: t.id, reason: p.reason, field: "Wallet", before: "Paid", after: `-${num(r!.creditsBack)} credits (${num(left)} left)`,
      label: "Payment marked reversed", targetType: "topup", targetId: p.reference });
    await publish(q, { type: "credits.adjusted", tenantId: t.id, payload: { businessId: t.id, delta: -r!.creditsBack, balance: left } });
    const ref = r!.referral === "cancelled" ? ` Its referral reward of ${num(r!.referralCredits)} credits was cancelled.` : r!.referral === "taken_back" ? ` Its referral reward of ${num(r!.referralCredits)} credits was taken back.` : "";
    return ok(`Marked reversed: ${num(r!.creditsBack)} credits taken back from ${t.name}.${ref}`, { ...r! });
  });
}

const PromoInput = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{4,24}$/, "Use 4 to 24 letters, numbers or dashes, like WELCOME10.").nullable(),
  label: z.string().trim().min(1, "Name the promotion, like Welcome bonus.").max(80),
  kind: z.enum(["percent", "credits"]),
  value: z.number().int().min(1, "Enter the bonus, like 10.").max(100_000, "A bonus can be at most 100,000 credits."),
  currency: z.string().regex(/^[A-Z]{3}$/),
  minAmountMinor: z.number().int().min(0).max(1e11),
  maxUses: z.number().int().min(1).max(10_000_000).nullable(),
  auto: z.boolean(),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date().nullable(),
}).strict()
  .refine((p) => p.kind !== "percent" || p.value <= 100, { message: "A percent bonus can be at most 100." })
  .refine((p) => p.auto || p.code, { message: "Give it a code, or switch on Apply automatically." })
  .refine((p) => !p.endsAt || p.endsAt > p.startsAt, { message: "The end must be after the start." });

/**
 * Adds a promo code (spec rule III: each business uses a code once; XII: a promo can apply automatically). Promos give
 * credits away, so this needs the person's authenticator code (finding S-248).
 */
export async function createPromo(actor: Actor, meta: Meta, input: z.input<typeof PromoInput> & { code?: string | null; authCode?: string }): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const { authCode, ...rest } = input ?? ({} as typeof input);
  const c = await confirmMyCode(actor, meta, authCode);
  if (!c.ok) return fail(c.error);
  return run(actor, "business.manage_all", async (q) => {
    const p = PromoInput.parse(rest);
    const id = await Wallet.createPromo(q, p, actor.userId);
    if (!id) refuse("That code is already used. Pick another.");
    await log(q, meta, { action: "wallet.promo_created", field: "Promo", before: "—", after: `${p.code ?? "automatic"}: ${p.kind === "percent" ? `${p.value}%` : `${p.value} credits`}`,
      label: `Promo ${p.label} added`, targetType: "promo", targetId: id! });
    return ok("Promo added");
  });
}

/**
 * Switches a promo code off (or back on). Uses already made stay. Switching one back on gives credits away again, so
 * that needs the authenticator code; switching off (the safe way) never waits for one.
 */
export async function setPromoActive(actor: Actor, meta: Meta, input: { id: string; active: boolean; authCode?: string }): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const { authCode, ...rest } = input ?? ({} as typeof input);
  if (rest.active) {
    const c = await confirmMyCode(actor, meta, authCode);
    if (!c.ok) return fail(c.error);
  }
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ id: z.string().uuid(), active: z.boolean() }).strict().parse(rest);
    const name = await Wallet.setPromoActive(q, p.id, p.active);
    if (!name) refuse("That promo no longer exists.");
    await log(q, meta, { action: p.active ? "wallet.promo_on" : "wallet.promo_off", field: "Promo", before: p.active ? "Off" : "On", after: p.active ? "On" : "Off",
      label: `Promo ${name} switched ${p.active ? "on" : "off"}`, targetType: "promo", targetId: p.id });
    return ok(p.active ? "Promo switched on" : "Promo switched off");
  });
}
