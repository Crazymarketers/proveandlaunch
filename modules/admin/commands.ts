/**
 * Every change the super admin makes on the console (businesses, products, domains, partner keys, people,
 * price book, alerts). Each command checks the permission on the server with assertCan, runs in one platform
 * transaction and writes its audit entry in that same transaction, so a change and its record can't come apart.
 * Other modules' tables are reached only through their exported functions (rule 6).
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { cleanPartnerKey, MAX_PARTNER_KEY, PartnerKey } from "@/shared/security/partner-key";
import { ASSIGNABLE_ROLES, assertCan, canAssignRole, mayCheck, type Actor, type Permission, type BusinessRole } from "@/modules/identity/permissions";
import { AccountExists } from "@/modules/identity/errors";
import { withPlatform } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { decryptVault, encryptVault, hashToken, newToken } from "@/shared/security/crypto";
import { hasLiveAdapter, isAssistantPartner, syncProvider, takesAppSecret, takesConsoleKey } from "@/modules/integrations/live";
import { revokeAllSessions } from "@/modules/identity/sessions";
import { CAPABILITIES, FOLLOW_DEFAULT, LABELS, PLATFORM_CAPABILITIES, effectiveRoute, isValidChoice, platformDefault, presetOverrides, type Capability, type RouteChoices } from "@/modules/integrations/routing";
import { num } from "@/shared/format";
import { auditQuery, priceBook } from "./console";
import { describeLoss, losses } from "./pricing-math";
import * as Dir from "@/modules/identity/directory";
import { PRODUCTS, PRODUCT_INFO, hasAnyProduct, productList, smsHome, type Product, type Products } from "@/modules/identity/entitlements";
import { checkRunIntake } from "@/modules/identity/run-intake";
import * as Brand from "@/modules/business/white-label";
import * as Logins from "@/modules/identity/staff-logins";
import { staffDomain } from "@/modules/identity/first-admin";
import * as Ledger from "@/modules/billing/ledger";
import * as Wallet from "@/modules/billing/wallet";
import * as Resellers from "@/modules/billing/resellers";
import { confirmMyCode } from "@/modules/identity/two-step";
import { kycMayResell } from "@/modules/identity/kyc";
import * as Reg from "@/modules/integrations/registry";
import { RESEARCH_MODEL_DEFAULTS, RESEARCH_MODEL_KEY, ResearchModelSettings, getResearchModelSettings, saveResearchModelSettings, setWebhookSecret } from "@/modules/integrations";
import { checkProviderKey, checkResearchModelKey, checkServerSecret, isServerSecret, listResearchModels, recordKeyCheck, recordServerSecretCheck, serverSecretStatus, type KeyCheck } from "@/modules/integrations/live";
import type { AuditFilter } from "./audit-filter";
import { ResearchSettingsSchema, researchSettings } from "./research-settings";

/**
 * Who made the request (client address and browser), copied onto every audit entry so each console change can be
 * traced.
 */
export type Meta = { ip: string; userAgent: string };
/**
 * What every console command returns: a message to show, or a plain error. Commands never throw at the screen, so a
 * refused change reads as a sentence, not a crash.
 */
export type Result = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string };
const ok = (message: string, data?: Record<string, unknown>): Result => ({ ok: true, message, data });
const fail = (error: string): Result => ({ ok: false, error });

class UserError extends Error {}
const refuse = (msg: string): never => { throw new UserError(msg); };

/** Every console command: server-side permission check, one platform transaction, errors as plain messages. */
async function run(actor: Actor, perm: Permission, fn: (q: Queryable) => Promise<Result>): Promise<Result> {
  assertCan(actor, perm);
  try {
    return await withPlatform({ userId: actor.userId }, fn);
  } catch (e) {
    if (e instanceof UserError) return fail(e.message);
    if (e instanceof z.ZodError) return fail(e.issues[0]?.message ?? "Check the details and try again.");
    // Lost a race for the same email or username (S-204): a plain answer, not an error screen.
    if (e instanceof AccountExists) return fail(e.message);
    throw e;
  }
}

type LogEntry = { action: string; tenantId?: string | null; reason?: string | null; field?: string; before?: string; after?: string; label?: string; targetType?: string; targetId?: string };
function log(q: Queryable, meta: Meta, e: LogEntry) {
  return audit(q, {
    action: e.action, tenantId: e.tenantId ?? null, reason: e.reason ?? null, ip: meta.ip, userAgent: meta.userAgent,
    targetType: e.targetType, targetId: e.targetId,
    metadata: { field: e.field ?? "—", before: e.before ?? "—", after: e.after ?? "—", ...(e.label ? { label: e.label } : {}) },
  });
}

const Reason = z.string().trim().min(1, "Add a short reason. It’s saved in the audit log.").max(500);
const Id = z.string().uuid("That business no longer exists.");

async function tenant(q: Queryable, id: string) {
  const t = (await Dir.getTenant(q, Id.parse(id))) ?? refuse("That business no longer exists.");
  return { id: t.id, name: t.name, status: t.status, plan_key: t.planKey, seats: t.seats, products: t.products, delete_after: t.deleteAfter };
}
async function balance(q: Queryable, id: string) {
  return Ledger.balance(q, id);
}

// ---------- Businesses ----------

/**
 * Turns one product (Prove, Launch or Run) on or off for a business. Turning one off needs a reason and can't leave the
 * business with nothing. A pending request for the product is settled in the same transaction.
 */
export function setProduct(actor: Actor, meta: Meta, input: { tenantId: string; product: Product; on: boolean; reason?: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, product: z.enum(PRODUCTS), on: z.boolean(), reason: z.string().max(500).optional() }).parse(input);
    if (!p.on) Reason.parse(p.reason ?? "");
    const t = await tenant(q, p.tenantId);
    const name = PRODUCT_INFO[p.product].name;
    if (t.products[p.product] === p.on) return ok(`${name} is already ${p.on ? "on" : "off"} for ${t.name}`);
    const products: Products = { ...t.products, [p.product]: p.on };
    if (!hasAnyProduct(products)) refuse("A business needs at least one product. Turn another one on first.");
    // SMS is texting inside Launch or Run, so it needs one of them (decided 2026-12-08).
    if (p.product === "sms" && p.on && !smsHome(products)) refuse("SMS texts from Launch or Run. Turn one of those on first.");
    if (p.product !== "sms" && products.sms && !smsHome(products)) refuse("SMS texts from Launch or Run. Turn SMS off first, or turn Run on.");
    await Dir.updateTenant(q, t.id, { products });
    if (p.on) await Dir.settleProductRequests(q, t.id, p.product, actor.userId);
    await log(q, meta, { action: p.on ? "product.turned_on" : "product.turned_off", tenantId: t.id, reason: p.reason || "Turned on from the console", field: name,
      before: productList(t.products), after: productList(products), label: `${name} turned ${p.on ? "on" : "off"}` });
    await publish(q, { type: "business.updated", tenantId: t.id, payload: { businessId: t.id, fields: ["products"] } });
    return ok(`${name} turned ${p.on ? "on" : "off"} for ${t.name}`);
  });
}

/** Approves (turns the product on) or declines a business's request for another product. */
export function decideProductRequest(actor: Actor, meta: Meta, input: { id: string; approve: boolean; reason?: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ id: z.string().uuid("That request no longer exists."), approve: z.boolean(), reason: z.string().max(500).optional() }).parse(input);
    if (!p.approve) Reason.parse(p.reason ?? "");
    const r = (await Dir.getProductRequest(q, p.id)) ?? refuse("That request no longer exists.");
    if (r.status !== "pending") refuse("That request has already been decided.");
    const t = await tenant(q, r.tenantId);
    const name = PRODUCT_INFO[r.product].name;
    if (p.approve && r.product === "sms" && !smsHome(t.products)) refuse("SMS texts from Launch or Run. Turn one of those on first.");
    if (!(await Dir.decideProductRequest(q, r.id, p.approve, actor.userId))) refuse("That request has already been decided.");
    if (p.approve && !t.products[r.product]) {
      const products: Products = { ...t.products, [r.product]: true };
      await Dir.updateTenant(q, t.id, { products });
      await publish(q, { type: "business.updated", tenantId: t.id, payload: { businessId: t.id, fields: ["products"] } });
    }
    await log(q, meta, { action: p.approve ? "product.request_approved" : "product.request_declined", tenantId: t.id, reason: p.reason || "Approved from the console",
      field: name, before: "Requested", after: p.approve ? "On" : "Declined", label: `${name} request ${p.approve ? "approved" : "declined"}`, targetType: "product_request", targetId: r.id });
    return ok(p.approve ? `${name} is on for ${t.name}` : `${name} request declined`);
  });
}

/** Sets the industry and result a business works towards with Run (the marketplace replaces this list in Stage 4). */
export function setRunIntake(actor: Actor, meta: Meta, input: { tenantId: string; industry: string; result: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, industry: z.string().max(60), result: z.string().max(80) }).parse(input);
    const e = checkRunIntake(p);
    if (e.industry || e.result) refuse((e.industry ?? e.result)!);
    const t = await tenant(q, p.tenantId);
    const before = await Dir.getRunIntake(q, t.id);
    await Dir.setRunIntake(q, t.id, { industry: p.industry, result: p.result });
    await log(q, meta, { action: "business.run_intake_set", tenantId: t.id, field: "Agents industry and result",
      before: before ? `${before.industry} · ${before.result}` : "—", after: `${p.industry} · ${p.result}`, label: "Agents industry and result set" });
    return ok(`Saved for ${t.name}`);
  });
}

// ---------- The branded app: custom domain and the Powered by line (platform only) ----------

/**
 * Sets or clears a business's own address (app.brightsmile.com). A new address starts pending: it only answers once
 * the domain's DNS points at the platform, the certificate is issued, and staff mark it live.
 */
export function setCustomDomain(actor: Actor, meta: Meta, input: { tenantId: string; domain: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, domain: z.string().max(300) }).parse(input);
    const t = await tenant(q, p.tenantId);
    const domain = p.domain.trim() ? Brand.cleanDomain(p.domain) ?? refuse("Enter the full address, like app.brightsmile.com.") : null;
    if (domain && Brand.isMainHost(domain)) refuse("That is the platform’s own address. Use the company’s own domain.");
    if (domain && (await Brand.domainTaken(q, t.id, domain))) refuse("Another business already uses that address.");
    const before = (await Brand.getAppBrand(q, t.id)).customDomain;
    if ((before ?? null) === domain) return ok(domain ? `${t.name} already uses ${domain}` : `${t.name} has no address of its own`);
    await Brand.setDomain(q, t.id, domain, actor.userId);
    await log(q, meta, { action: "branding.domain_set", tenantId: t.id, field: "Custom domain", before: before ?? "—", after: domain ? `${domain} (pending)` : "—",
      label: domain ? `Custom domain set to ${domain}` : "Custom domain removed" });
    await publish(q, { type: "business.updated", tenantId: t.id, payload: { businessId: t.id, fields: ["custom_domain"] } });
    return ok(domain ? `${domain} saved. It goes live once you mark it verified.` : "Custom domain removed");
  });
}

/** Marks a business's own address live (DNS and certificate verified) or back to pending. */
export function setCustomDomainLive(actor: Actor, meta: Meta, input: { tenantId: string; live: boolean; reason?: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, live: z.boolean(), reason: z.string().max(500).optional() }).parse(input);
    if (!p.live) Reason.parse(p.reason ?? "");
    const t = await tenant(q, p.tenantId);
    const b = await Brand.getAppBrand(q, t.id);
    if (!b.customDomain) refuse("Add the business’s own address first.");
    if ((b.domainStatus === "live") === p.live) return ok(`${b.customDomain} is already ${p.live ? "live" : "pending"}`);
    await Brand.setDomainLive(q, t.id, p.live, actor.userId);
    await log(q, meta, { action: p.live ? "branding.domain_live" : "branding.domain_paused", tenantId: t.id, reason: p.reason || "DNS and certificate verified",
      field: "Custom domain", before: b.domainStatus, after: p.live ? "live" : "pending", label: `${b.customDomain} ${p.live ? "is live" : "paused"}` });
    return ok(p.live ? `${b.customDomain} is live` : `${b.customDomain} paused`);
  });
}

/** Shows or hides the small Powered by line in one business's branded app; "default" follows the platform default. */
export function setPoweredBy(actor: Actor, meta: Meta, input: { tenantId: string; value: "show" | "hide" | "default" }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, value: z.enum(["show", "hide", "default"]) }).parse(input);
    const t = await tenant(q, p.tenantId);
    const before = (await Brand.getAppBrand(q, t.id)).poweredByOverride;
    const v = p.value === "default" ? null : p.value === "show";
    const say = (x: boolean | null) => (x === null ? "Platform default" : x ? "Show" : "Hide");
    if (before === v) return ok(`Already set to ${say(v).toLowerCase()}`);
    await Brand.setPoweredBy(q, t.id, v, actor.userId);
    await log(q, meta, { action: "branding.powered_by_set", tenantId: t.id, field: "Powered by line", before: say(before), after: say(v), label: `Powered by line: ${say(v).toLowerCase()}` });
    return ok(`Powered by line: ${say(v).toLowerCase()}`);
  });
}

/**
 * Suspends a business (its people can't sign in or work) or lifts the suspension. A reason is required and audited,
 * because suspending stops a paying customer. A business being deleted must be restored first.
 */
export function setSuspended(actor: Actor, meta: Meta, input: { tenantId: string; suspend: boolean; reason: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, suspend: z.boolean(), reason: Reason }).parse(input);
    const t = await tenant(q, p.tenantId);
    if (t.status === "deleting") refuse("Restore the business first.");
    if (p.suspend === (t.status === "suspended")) return ok(`${t.name} is already ${p.suspend ? "suspended" : "active"}`);
    await Dir.updateTenant(q, t.id, { status: p.suspend ? "suspended" : "active", suspendedAt: p.suspend ? new Date() : null });
    await log(q, meta, { action: p.suspend ? "business.suspended" : "business.reactivated", tenantId: t.id, reason: p.reason, field: "Status",
      before: p.suspend ? "Active" : "Suspended", after: p.suspend ? "Suspended" : "Active" });
    await publish(q, p.suspend
      ? { type: "business.suspended", tenantId: t.id, payload: { businessId: t.id, reason: p.reason } }
      : { type: "business.reactivated", tenantId: t.id, payload: { businessId: t.id } });
    return ok(`${t.name} ${p.suspend ? "suspended" : "reactivated"}`);
  });
}

/**
 * Starts deleting a business. The name must be typed exactly, as a guard against the wrong row; data is kept until
 * the deletion date so the change can still be undone with restoreBusiness.
 */
export function startDeletion(actor: Actor, meta: Meta, input: { tenantId: string; reason: string; typed: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, reason: Reason, typed: z.string() }).parse(input);
    const t = await tenant(q, p.tenantId);
    if (p.typed.trim() !== t.name) refuse(`Type “${t.name}” exactly to confirm.`);
    if (t.status === "deleting") return ok("It is already set to be deleted");
    const after = new Date(Date.now() + 30 * 86_400_000);
    await Dir.updateTenant(q, t.id, { status: "deleting", deleteAfter: after });
    await log(q, meta, { action: "business.deletion_started", tenantId: t.id, reason: p.reason, field: "Status", before: t.status === "suspended" ? "Suspended" : "Active", after: "Deleting in 30 days" });
    await publish(q, { type: "business.deleted", tenantId: t.id, payload: { businessId: t.id, restoreUntil: after.toISOString() } });
    return ok(`${t.name} will be deleted in 30 days`);
  });
}

/**
 * Undoes startDeletion while the business is still waiting to be deleted: it goes back to active and the deletion
 * date is cleared.
 */
export function restoreBusiness(actor: Actor, meta: Meta, input: { tenantId: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const t = await tenant(q, input.tenantId);
    if (t.status !== "deleting") return ok(`${t.name} isn’t being deleted`);
    await Dir.updateTenant(q, t.id, { status: "active", deleteAfter: null });
    await log(q, meta, { action: "business.restored", tenantId: t.id, reason: "Restored from the console", field: "Status", before: "Deleting", after: "Restored" });
    await publish(q, { type: "business.restored", tenantId: t.id, payload: { businessId: t.id } });
    return ok(`${t.name} restored`);
  });
}

/**
 * Moves a business to another plan from the published price book. The reason is audited because a plan change
 * changes what the business pays.
 */
export function changePlan(actor: Actor, meta: Meta, input: { tenantId: string; planKey: string; reason: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, planKey: z.string().max(40), reason: Reason }).parse(input);
    const t = await tenant(q, p.tenantId);
    const pb = await priceBook(q);
    const to = pb.plans.find((x) => x.key === p.planKey) ?? refuse("That plan isn’t available any more.");
    const from = pb.plans.find((x) => x.key === t.plan_key);
    if (t.plan_key === to.key) return ok(`${t.name} is already on ${to.name}`);
    const planRow = await q.query<{ id: string }>("select id from admin.plans where key = $1 order by version desc limit 1", [to.key]);
    await Dir.updateTenant(q, t.id, { planKey: to.key, planId: planRow.rows[0].id, seats: to.seats });
    await log(q, meta, { action: "plan.changed", tenantId: t.id, reason: p.reason, field: "Plan", before: from?.name ?? t.plan_key ?? "—", after: to.name });
    await publish(q, { type: "plan.changed", tenantId: t.id, payload: { businessId: t.id, fromPlanId: from?.key ?? null, toPlanId: to.key } });
    return ok(`Plan changed to ${to.name}`, { previous: from?.key });
  });
}

/**
 * Sets how many seats a business pays for. Refuses a number below the seats already in use, so nobody loses access
 * by accident.
 */
export function setSeats(actor: Actor, meta: Meta, input: { tenantId: string; seats: number }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, seats: z.number().int("Enter a number of seats, like 25.").min(1, "Enter a number of seats, like 25.").max(10000) }).parse(input);
    const t = await tenant(q, p.tenantId);
    const used = await Dir.seatsInUse(q, t.id);
    if (p.seats < used) refuse(`${used} people already have a seat. Enter ${used} or more.`);
    if (p.seats === t.seats) return ok(`Seats are already ${p.seats}`);
    await Dir.updateTenant(q, t.id, { seats: p.seats });
    await log(q, meta, { action: "seats.changed", tenantId: t.id, reason: "Changed from the console", field: "Seats", before: String(t.seats), after: String(p.seats) });
    await publish(q, { type: "business.updated", tenantId: t.id, payload: { businessId: t.id, fields: ["seats"] } });
    return ok("Seat limit saved");
  });
}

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
    const bal = await balance(q, t.id);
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

// ---------- Resellers (BetaSMS spec phase 3) ----------

const ResellerInput = z.object({
  tenantId: Id,
  name: z.string().trim().min(1, "Enter the name customers will see, like Acme SMS.").max(120),
  level: z.enum(["reseller", "super_reseller"]),
  maxCustomers: z.number().int("Use a whole number.").min(0).max(100_000, "At most 100,000 customers."),
  maxOwedCredits: z.number().int("Use whole credits.").min(0).max(10_000_000, "At most 10,000,000 credits."),
  active: z.boolean(),
}).strict();

/**
 * Makes a business a reseller, or changes one (super admin). Letting customers owe a reseller credits is money we
 * stand behind, so raising that ceiling needs the person's authenticator code.
 */
export async function saveReseller(actor: Actor, meta: Meta, input: z.input<typeof ResellerInput> & { code?: string }): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const { code, ...rest } = input ?? ({} as typeof input);
  const p0 = ResellerInput.safeParse(rest);
  if (!p0.success) return fail(p0.error.issues[0]?.message ?? "Check the details and try again.");
  const was = await withPlatform({ userId: actor.userId }, (q) => Resellers.getReseller(q, p0.data.tenantId));
  if (p0.data.maxOwedCredits > (was?.maxOwedCredits ?? 0)) {
    const c = await confirmMyCode(actor, meta, code);
    if (!c.ok) return fail(c.error);
  }
  return run(actor, "business.manage_all", async (q) => {
    const p = p0.data;
    const t = await tenant(q, p.tenantId);
    if (t.status !== "active") refuse("Only an active business can be a reseller.");
    // ID check levels (0098): the super admin can require a level before a business may resell.
    if (p.active && !(await kycMayResell(q, t.id))) refuse("This business’s ID check level doesn’t allow reselling. Approve a higher level under ID checks first.");
    const before = await Resellers.getReseller(q, t.id);
    const up = await Resellers.resellerOf(q, t.id);
    // A reseller under a plain reseller would sell on credits it can't pass further down (only super resellers have resellers).
    if (up && !before) {
      const parent = await Resellers.getReseller(q, up);
      if (parent?.level !== "super_reseller") refuse("This business buys from a reseller that isn’t a super reseller. Move it first.");
    }
    if (before?.level === "super_reseller" && p.level === "reseller" && await Resellers.hasResellerCustomers(q, t.id))
      refuse("Some of its customers are resellers. Move them first, or keep it a super reseller.");
    if (before && p.maxCustomers < before.customers) refuse(`It already has ${before.customers} customers. Set at least that many.`);
    const code = await Resellers.saveReseller(q, { ...p, userId: actor.userId });
    await log(q, meta, { action: before ? "reseller.changed" : "reseller.created", tenantId: t.id, field: "Reseller",
      before: before ? `${before.level}, ${before.maxCustomers} customers, owe up to ${num(before.maxOwedCredits)}, ${before.active ? "on" : "off"}` : "—",
      after: `${p.level}, ${p.maxCustomers} customers, owe up to ${num(p.maxOwedCredits)}, ${p.active ? "on" : "off"}`,
      label: before ? `Reseller ${p.name} changed` : `${t.name} is now a reseller`, targetType: "business", targetId: t.id });
    return ok(before ? "Reseller saved" : `${t.name} is now a reseller`, { code });
  });
}

/** Puts an existing business under a reseller (super admin), after the loop, level and room checks. */
export function addResellerCustomer(actor: Actor, meta: Meta, input: { resellerTenantId: string; customerTenantId: string; reason: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ resellerTenantId: Id, customerTenantId: Id, reason: Reason }).strict().parse(input);
    const c = await tenant(q, p.customerTenantId);
    const r = await tenant(q, p.resellerTenantId);
    const why = await Resellers.addCustomer(q, { resellerTenantId: r.id, customerTenantId: c.id, customerName: c.name, customerActive: c.status === "active" });
    if (why) refuse(why);
    await log(q, meta, { action: "reseller.customer_added", tenantId: r.id, reason: p.reason, field: "Customers", before: "—", after: c.name,
      label: `${c.name} now buys from ${r.name}`, targetType: "business", targetId: c.id });
    await log(q, meta, { action: "reseller.customer_added", tenantId: c.id, reason: p.reason, field: "Buys credits from", before: "Us", after: r.name,
      label: `Now buys credits from ${r.name}, which can see this business's credits and SMS use; it keeps its own top-up page`, targetType: "business", targetId: r.id });
    return ok(`${c.name} now buys from ${r.name}`);
  });
}

/** Takes a business out from under its reseller (super admin). What it owed the reseller is noted in both logs. */
export function removeResellerCustomer(actor: Actor, meta: Meta, input: { customerTenantId: string; reason: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ customerTenantId: Id, reason: Reason }).strict().parse(input);
    const c = await tenant(q, p.customerTenantId);
    const left = (await Resellers.removeCustomer(q, c.id)) ?? refuse("That business doesn’t buy from a reseller.");
    const r = await tenant(q, left.reseller);
    for (const [t, field, before, after] of [[r.id, "Customers", c.name, "—"], [c.id, "Buys credits from", r.name, "Us"]] as const)
      await log(q, meta, { action: "reseller.customer_removed", tenantId: t, reason: p.reason, field, before, after,
        label: `${c.name} no longer buys from ${r.name}${left.owed ? ` (owed ${num(left.owed)} credits)` : ""}`, targetType: "business", targetId: t === r.id ? c.id : r.id });
    return ok(`${c.name} no longer buys from ${r.name}`);
  });
}

const FeeTiersInput = z.array(z.object({
  upToCredits: z.number().int().min(1, "Each band needs a credit amount above 0.").max(1e12),
  feeCredits: z.number().int().min(0).max(10_000_000),
}).strict()).max(20, "Use at most 20 bands.")
  .refine((t) => new Set(t.map((x) => x.upToCredits)).size === t.length, { message: "Two bands have the same amount. Make each one different." });

/** Replaces the monthly reseller fee bands (spec rule XIV). Empty = no fee. */
export function saveResellerFees(actor: Actor, meta: Meta, input: { tiers: { upToCredits: number; feeCredits: number }[] }) {
  return run(actor, "business.manage_all", async (q) => {
    const tiers = FeeTiersInput.parse(input?.tiers).sort((a, b) => a.upToCredits - b.upToCredits);
    const was = await Resellers.feeTiers(q);
    await Resellers.saveFeeTiers(q, tiers, actor.userId);
    const show = (t: { upToCredits: number; feeCredits: number }[]) => t.length ? t.map((x) => `≤${num(x.upToCredits)}: ${num(x.feeCredits)}`).join("; ") : "No fee";
    await log(q, meta, { action: "reseller.fees_set", field: "Reseller fee", before: show(was), after: show(tiers), label: "Reseller fee bands changed" });
    return ok("Fee bands saved");
  });
}

/** How long after a console credit change its own maker may undo it (the toast shows Undo for 8 seconds). */
const UNDO_SECONDS = 60;

/**
 * Undo for a console credit change: reverses that exact ledger line, once, only by the person who made it, on the same
 * business, within UNDO_SECONDS (finding S-248). It takes the line's id, never an amount, so it can't be used to move
 * credits without the authenticator code that adjustCredits asks for.
 */
export function reverseCredits(actor: Actor, meta: Meta, input: { tenantId: string; entryId: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, entryId: z.string().regex(/^\d{1,19}$/, "Nothing to undo.") }).strict().parse(input);
    const t = await tenant(q, p.tenantId);
    const bal = await balance(q, t.id);
    const delta = await Ledger.undoEntry(q, { tenantId: t.id, entryId: p.entryId, actorUserId: actor.userId, windowSeconds: UNDO_SECONDS });
    if (delta === null) refuse("It can’t be undone any more. Make a correction instead.");
    await log(q, meta, { action: "action.undone", tenantId: t.id, reason: "Undo within 8 seconds", field: "Wallet", before: `${num(bal)} credits`, after: `${num(bal + delta!)} credits` });
    await publish(q, { type: "credits.adjusted", tenantId: t.id, payload: { businessId: t.id, delta: delta!, balance: bal + delta! } });
    return ok("Undone");
  });
}

/**
 * Makes another person the owner. Only platform staff assign owners (nobody changes their own role), and the
 * business name must be typed to confirm.
 */
export function changeOwner(actor: Actor, meta: Meta, input: { tenantId: string; newOwnerId: string; reason: string; typed: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, newOwnerId: z.string().uuid(), reason: Reason, typed: z.string() }).parse(input);
    const t = await tenant(q, p.tenantId);
    if (p.typed.trim() !== t.name) refuse(`Type “${t.name}” exactly to confirm.`);
    const u = (await Dir.getUser(q, p.newOwnerId)) ?? refuse("That person isn’t in this business any more.");
    const next = { id: u.id, name: u.name, role: u.role as BusinessRole, tenant_id: u.tenantId, status: u.status };
    // Super admins may act across businesses, so check the person is in *this* one.
    if (next.tenant_id !== t.id) refuse("That person isn’t in your business");
    const owners = await Dir.listOwners(q, t.id);
    const check = canAssignRole(actor, { userId: next.id, tenantId: next.tenant_id, currentRole: next.role }, "owner", owners.length);
    if (!check.ok) refuse(check.reason);
    if (next.status !== "active") refuse("Only someone who has accepted their invitation can become the owner.");
    if (next.role === "owner") return ok(`${next.name} is already an owner`);
    await Dir.setRole(q, next.id, "owner");
    for (const o of owners) await Dir.setRole(q, o.id, "sales");
    await log(q, meta, { action: "owner.changed", tenantId: t.id, reason: p.reason, field: "Owner", before: owners.map((o) => o.name).join(", ") || "—", after: next.name, targetType: "user", targetId: next.id });
    await publish(q, { type: "user.role_changed", tenantId: t.id, payload: { userId: next.id, from: next.role, to: "owner" } });
    for (const o of owners) await publish(q, { type: "user.role_changed", tenantId: t.id, payload: { userId: o.id, from: "owner", to: "sales" } });
    return ok(`${next.name} is now the owner of ${t.name}`);
  });
}

const NewBusiness = z.object({
  name: z.string().trim().min(1, "Add the business name.").max(200),
  // Empty, or a real web address. "company.com" is accepted and stored as https://company.com (QA review M7).
  website: z.string().trim().max(300).optional().default("").transform((w, ctx) => {
    if (!w) return "";
    const withScheme = /^https?:\/\//i.test(w) ? w : `https://${w}`;
    try {
      const u = new URL(withScheme);
      if (/\s/.test(w) || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname)) throw new Error("bad host");
      return u.origin + (u.pathname === "/" ? "" : u.pathname);
    } catch {
      ctx.addIssue({ code: "custom", message: "Enter the website, like company.com, or leave it empty." });
      return z.NEVER;
    }
  }),
  country: z.string().trim().min(1).max(80),
  industry: z.string().trim().max(120).optional().default(""),
  ownerName: z.string().trim().min(1, "Add the owner’s name.").max(200),
  ownerEmail: z.string().trim().toLowerCase().email("Add a work email, like name@company.com.").max(320),
  planKey: z.string().max(40),
  prove: z.boolean(), launch: z.boolean(), run: z.boolean(),
  // The texting add-on: only with Launch or Run (checked below).
  sms: z.boolean().optional().default(false),
  // Asked only when Run is on: the industry and the result the agents work towards.
  runIndustry: z.string().max(60).optional().default(""), runResult: z.string().max(80).optional().default(""),
  credits: z.number().int().min(0, "Enter the opening credits, or 0.").max(10_000_000),
  route: z.enum(["Standard", "Lowest cost", "Highest coverage"]),
}).refine((x) => x.prove || x.launch || x.run, { message: "Turn on at least one product." })
  .refine((x) => !x.sms || x.launch || x.run, { message: "SMS texts from Launch or Run. Turn one of those on too." })
  .refine((x) => !x.run || !Object.keys(checkRunIntake({ industry: x.runIndustry, result: x.runResult })).length, { message: "Choose the industry and the result for Run." });

/**
 * Creates a business and its owner from the console on a published plan, for businesses the platform signs up by
 * hand. Refuses an owner email that already has an account.
 */
export function createBusiness(actor: Actor, meta: Meta, input: z.input<typeof NewBusiness>) {
  return run(actor, "business.manage_all", async (q) => {
    const p = NewBusiness.parse(input);
    const pb = await priceBook(q);
    const plan = pb.plans.find((x) => x.key === p.planKey) ?? refuse("That plan isn’t available any more.");
    const slug = p.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "business";
    if (await Dir.tenantNameTaken(q, p.name)) refuse("A business with that name already exists.");
    if (await Dir.emailTaken(q, p.ownerEmail)) refuse("That email already has an account. Use a different one.");
    const planRow = await q.query<{ id: string }>("select id from admin.plans where key = $1 order by version desc limit 1", [plan.key]);
    const token = newToken();
    const t = await Dir.createTenantWithOwner(q, { name: p.name, slug: `${slug}-${randomBytes(3).toString("hex")}`, website: p.website || null, country: p.country,
      industry: p.industry || null, planKey: plan.key, planId: planRow.rows[0].id, seats: plan.seats, products: { prove: p.prove, launch: p.launch, run: p.run, sms: p.sms },
      runIntake: p.run ? { industry: p.runIndustry, result: p.runResult } : null,
      owner: { name: p.ownerName, email: p.ownerEmail }, inviteTokenHash: hashToken(token), invitedBy: actor.userId });
    if (p.credits) await Ledger.addEntry(q, { tenantId: t, delta: p.credits, reason: "Opening credits", kind: "opening", actorUserId: actor.userId });
    // Only what the preset changes is saved as the business's own choice; the rest follows the platform default.
    await Reg.saveRoute(q, t, presetOverrides(p.route));
    await log(q, meta, { action: "business.created", tenantId: t, reason: `${plan.name} plan · ${productList({ prove: p.prove, launch: p.launch, run: p.run, sms: p.sms })}`, field: "Status", before: "—", after: "Invited" });
    await publish(q, { type: "business.created", tenantId: t, payload: { businessId: t, name: p.name, planId: plan.key } });
    await publish(q, { type: "user.invited", tenantId: t, payload: { email: p.ownerEmail, role: "owner" } });
    // The invitation link is emailed by the notifications worker (Phase 2). The token never goes back to the browser.
    return ok(`${p.name} created`, { tenantId: t, name: p.name, owner: p.ownerName, credits: p.credits });
  });
}

// ---------- Logins made directly (platform email is off, so invitations can't arrive) ----------

const LOGIN_ROLES = ["owner", ...ASSIGNABLE_ROLES] as const;
const NewLogin = z.object({
  tenantId: Id,
  name: z.string().trim().min(1, "Enter their full name.").max(200),
  login: z.string().max(320),
  role: z.enum(LOGIN_ROLES, { message: "Choose a role from the list." }),
  password: z.string().max(256).optional(),
  reason: Reason,
});

/**
 * Platform staff create a login for anyone in a business, owners included (only the platform assigns owners). An owner the
 * console invited, still waiting, gets their placeholder turned into the login. Temporary password shown once, audited without it.
 */
export async function createBusinessLogin(actor: Actor, meta: Meta, input: z.input<typeof NewLogin>): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const parsed = NewLogin.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const p = parsed.data;
  const login = Logins.parseLogin(p.login);
  if (!login) return fail("Enter a work email, or a username of 3 to 40 letters, numbers, dots or dashes.");
  if (p.role === "owner" && login.kind !== "email") return fail("An owner needs a work email: receipts and billing go there.");
  const pw = await Logins.prepareTempPassword(p.password);
  if (!pw.ok) return fail(pw.error);
  return run(actor, "business.manage_all", async (q) => {
    const t = await tenant(q, p.tenantId);
    if (t.status === "deleted" || t.delete_after) refuse("That business is being deleted. Restore it first.");
    let id = await Logins.claimInvitedLogin(q, { tenantId: t.id, role: p.role, name: p.name, login, hash: pw.hash });
    if (!id) {
      // One owner per business: hand it over with "Change owner" instead.
      if (p.role === "owner" && (await Dir.listOwners(q, t.id)).length) refuse("This business already has an owner. Create the login with another role, then use Change owner.");
      if (await Logins.loginInUse(q, login)) refuse(login.kind === "email" ? "That email already has an account. Use a different one." : "That username is taken. Try another, like adding a number.");
      if (login.kind === "email") await Logins.closeInvitations(q, t.id, login.value);
      if ((await Dir.seatsTaken(q, t.id)) >= t.seats) refuse(`All ${t.seats} seats are used. Add seats on the Plan & seats tab first.`);
      id = await Logins.insertLogin(q, { tenantId: t.id, role: p.role, name: p.name, login, hash: pw.hash });
    } else {
      await Logins.closeInvitations(q, t.id, login.value);
    }
    await log(q, meta, { action: "team.login_created", tenantId: t.id, reason: p.reason, field: "Role", after: p.role, targetType: "user", targetId: id,
      label: `Login created for ${p.name} (${login.kind}, temporary password${pw.generated ? " generated" : " set by platform staff"})` });
    await publish(q, { type: "user.joined", tenantId: t.id, payload: { userId: id, role: p.role } });
    return ok(`Login created for ${p.name}. They choose their own password when they first sign in.`, { id, login: login.value, ...(pw.generated ? { password: pw.password } : {}) });
  });
}

const NewStaff = z.object({
  name: z.string().trim().min(1, "Enter their full name.").max(200),
  email: z.string().trim().toLowerCase().max(320),
  password: z.string().max(256).optional(),
  reason: Reason,
});

/**
 * Another platform staff member (super admin). Staff email only; they set up two-step sign-in, then their own password.
 * Full admins only (platform.staff.manage, finding S-273): a new account starts as a full admin, so anyone else making
 * one could give themselves every permission. The database refuses it too (identity.guard_new_staff, migration 0098).
 */
export async function createStaffLogin(actor: Actor, meta: Meta, input: z.input<typeof NewStaff>): Promise<Result> {
  assertCan(actor, "platform.staff.manage");
  const parsed = NewStaff.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const p = parsed.data;
  const domain = staffDomain();
  const login = Logins.parseLogin(p.email);
  if (!login || login.kind !== "email" || !login.value.endsWith("@" + domain)) return fail(`Enter their staff email, like name@${domain}.`);
  const pw = await Logins.prepareTempPassword(p.password);
  if (!pw.ok) return fail(pw.error);
  return run(actor, "platform.staff.manage", async (q) => {
    if (await Logins.loginInUse(q, login)) refuse("That email already has an account. Use a different one.");
    const id = await Logins.insertLogin(q, { tenantId: null, role: "super_admin", name: p.name, login, hash: pw.hash });
    await log(q, meta, { action: "platform.staff_created", reason: p.reason, field: "Role", after: "Platform staff", targetType: "user", targetId: id,
      label: `Platform staff login created for ${p.name} (temporary password${pw.generated ? " generated" : " set by platform staff"})` });
    return ok(`Login created for ${p.name}. They set up two-step sign-in, then choose their own password.`, { id, login: login.value, ...(pw.generated ? { password: pw.password } : {}) });
  });
}

// ---------- Pricing ----------

const PriceChanges = z.object({
  plans: z.record(z.string(), z.object({ fee: z.number().positive().optional(), seats: z.number().int().positive().optional(), credits: z.number().int().positive().optional() })),
  unit: z.number().positive().max(100).optional(),
  ops: z.record(z.string(), z.number().positive().max(100000)),
  starts: z.string().trim().min(1).max(40),
  reason: Reason,
  typed: z.string(),
  /** The super admin saw which operations would lose money on which plan and publishes anyway. */
  acceptLosses: z.boolean().optional(),
});
/**
 * Publishes a new price book version. The next version number must be typed, because a price change applies to every
 * business at once.
 */
export function publishPrices(actor: Actor, meta: Meta, input: z.input<typeof PriceChanges>) {
  return run(actor, "plans.manage", async (q) => {
    const p = PriceChanges.parse(input);
    const pb = await priceBook(q);
    const v = pb.version + 1;
    if (p.typed.trim() !== `v${v}`) refuse(`Type “v${v}” exactly to confirm.`);
    const changes: string[] = [];
    const unit = p.unit ?? pb.unit;
    if (unit !== pb.unit) changes.push(`Credit price: ${pb.unit} → ${unit}`);
    await q.query("insert into admin.price_book(version, unit_price_cents, note, starts, published_by) values ($1,$2,$3,$4,$5)", [v, unit * 100, "pending", p.starts, actor.userId]);
    for (const o of pb.ops) {
      const credits = p.ops[o.key] ?? o.credits;
      if (credits !== o.credits) changes.push(`${o.name}: ${o.credits} → ${credits}`);
      await q.query("insert into admin.operation_prices(version, key, name, description, credits, partner_cost_cents, sort) select $1, key, name, description, $3, partner_cost_cents, sort from admin.operation_prices where version = $4 and key = $2",
        [v, o.key, credits, pb.version]);
    }
    for (const pl of pb.plans) {
      const c = p.plans[pl.key] ?? {};
      const fee = c.fee ?? pl.fee, seats = c.seats ?? pl.seats, credits = c.credits ?? pl.credits;
      if (fee !== pl.fee) changes.push(`${pl.name} fee: ${pl.fee} → ${fee}`);
      if (seats !== pl.seats) changes.push(`${pl.name} seats: ${pl.seats} → ${seats}`);
      if (credits !== pl.credits) changes.push(`${pl.name} credits: ${pl.credits} → ${credits}`);
      await q.query("insert into admin.plans(key, name, price_cents, seats_included, credits_included, version, published_at, sort) select key, name, $2, $3, $4, $5, now(), sort from admin.plans where key = $1 and version = $6",
        [pl.key, Math.round(fee * 100), seats, credits, v, pl.version]);
    }
    if (!changes.length) refuse("Nothing has changed yet.");
    // Margin floor (pricing review 2026-12-05): no operation may cost us more than a business pays for it on any plan or
    // pack, worked out from what a credit nets after Stripe. Publishing anyway needs the super admin's explicit consent.
    const after = await priceBook(q);
    const lost = losses(after.unit, after.plans, after.ops);
    if (lost.length && !p.acceptLosses)
      refuse(`These would lose money: ${lost.slice(0, 6).map(describeLoss).join(", ")}${lost.length > 6 ? ` and ${lost.length - 6} more` : ""}. Raise the credits or confirm you accept the loss.`);
    await q.query("update admin.price_book set note = $2 where version = $1", [v, changes.map((c) => c.split(":")[0]).join(", ") + ` · starts ${p.starts}`]);
    for (const c of changes) {
      const [field, rest] = c.split(": ");
      const [before, after] = rest.split(" → ");
      await log(q, meta, { action: "price.changed", reason: p.reason, field, before, after });
    }
    await log(q, meta, { action: "pricing.published", reason: p.reason, field: "Price book", before: `v${pb.version}`, after: `v${v}` });
    if (lost.length) await log(q, meta, { action: "pricing.losses_accepted", reason: p.reason, field: "Operations below cost", before: "", after: lost.map(describeLoss).join(", ").slice(0, 900) });
    await publish(q, { type: "plan.published", tenantId: null, payload: { planId: "price_book", version: v } });
    return ok(`v${v} published`);
  });
}

// ---------- Partners and keys ----------

async function provider(q: Queryable, key: string) {
  const pr = (await Reg.getProvider(q, z.string().max(80).parse(key))) ?? refuse("That provider isn’t set up any more.");
  return { id: pr.id, key: pr.key, display_name: pr.name, paused: pr.paused, key_type: pr.keyType, spend_cap_cents: pr.spendCapCents };
}

/**
 * Pauses or resumes a provider for every business. Pausing needs a reason; while paused, calls to it are refused at
 * once (the circuit breaker treats it as open) so the routing order moves on to the next provider.
 */
export function setProviderPaused(actor: Actor, meta: Meta, input: { key: string; paused: boolean; reason?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string(), paused: z.boolean(), reason: z.string().max(500).optional() }).parse(input);
    if (p.paused) Reason.parse(p.reason ?? "");
    const pr = await provider(q, p.key);
    if (pr.paused === p.paused) return ok(`${pr.display_name} is already ${p.paused ? "paused" : "running"}`);
    await Reg.setProviderPaused(q, pr.id, p.paused);
    await log(q, meta, { action: p.paused ? "provider.paused" : "provider.resumed", reason: p.reason || "Back to normal", field: "Provider",
      before: p.paused ? "Running" : "Paused", after: p.paused ? "Paused" : "Running", label: `${pr.display_name} ${p.paused ? "paused" : "resumed"}` });
    await publish(q, { type: "integration.status_changed", tenantId: null, payload: { providerKey: pr.key, from: p.paused ? "running" : "paused", to: p.paused ? "paused" : "running" } });
    return ok(`${pr.display_name} ${p.paused ? "paused" : "resumed"}`);
  });
}

/**
 * Rotation: a new key is issued into the vault and the old one keeps working for 24 hours.
 * With the mock adapter the vault write is simulated; only the masked last four characters are ever stored here.
 */
export function rotateKey(actor: Actor, meta: Meta, input: { key: string; reason: string; typed?: string; requireTyped?: boolean }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string(), reason: Reason, typed: z.string().optional(), requireTyped: z.boolean().optional() }).parse(input);
    const pr = await provider(q, p.key);
    if (isServerSecret(pr.key)) refuse(`The ${pr.display_name} key is a server secret. Create a new key with the provider, then change ${serverSecretStatus(pr.key)?.envName ?? "it"} in Cloudflare.`);
    if (pr.key_type !== "Platform key") refuse("Each business holds this key. They rotate it in their own account.");
    if (pr.key === RESEARCH_MODEL_KEY) refuse("Create a new key with the AI provider, then paste it on this card.");
    if (takesConsoleKey(pr.key)) refuse(`Create a new key in ${pr.display_name}, then paste it under “Replace key”.`);
    if (p.requireTyped && (p.typed ?? "").trim() !== pr.display_name) refuse(`Type “${pr.display_name}” exactly to confirm.`);
    const old = await Reg.latestKey(q, pr.id, { working: true });
    const last4 = randomBytes(2).toString("hex");
    await Reg.addKey(q, { providerId: pr.id, prefix: old?.prefix ?? "", last4, vaultRef: `vault://providers/${pr.key.toLowerCase()}/production/${Date.now()}` });
    if (old) await Reg.setKeyRevokedAt(q, old.id, new Date(Date.now() + 24 * 3_600_000));
    await log(q, meta, { action: "key.rotated", reason: p.reason, field: pr.display_name, before: old ? `••••${old.last4}` : "—", after: `••••${last4}` });
    await publish(q, { type: "integration.key_rotated", tenantId: null, payload: { providerKey: pr.key, last4 } });
    return ok(`${pr.display_name} key rotated`);
  });
}

/**
 * A pasted partner key, token or app client secret, for every partner on the console. Spaces and line breaks are removed
 * and it may be up to 16,384 visible characters, so long signed tokens (TheirStack, JWT-style keys) fit. One rule in
 * shared/security/partner-key.ts, used by the console page too.
 */
const Secret = PartnerKey;

/**
 * Connects or replaces a live provider's key. The key is first checked with the provider (a free sign-in or balance read,
 * never a paid lookup); a refused key is not saved. One that couldn't be checked (daily allowance spent, provider busy or
 * down, app client ID not set yet) is saved with no check recorded, so the console shows it as not checked yet. Then it is encrypted into the vault
 * and only its last four characters are kept in the clear, with the check's result. The previous key keeps working for
 * 24 hours so in-flight calls finish. The key is never returned, logged or put in the audit entry.
 */
export async function setProviderKey(actor: Actor, meta: Meta, input: { key: string; secret: string; reason: string }): Promise<Result & { check?: KeyCheck }> {
  assertCan(actor, "integrations.manage");
  const parsed = z.object({ key: z.string().max(80), secret: Secret, reason: Reason }).safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const p = parsed.data;
  // Checked before the transaction: a provider call must not hold a database connection open.
  const found = await withPlatform({ userId: actor.userId }, (q) => Reg.getProvider(q, p.key));
  if (!found) return fail("That provider isn’t set up any more.");
  // Server secrets never go into the vault from the console: they stay Worker secrets, changed in Cloudflare.
  if (isServerSecret(found.key)) return fail(`The ${found.name} key is a server secret and can’t be entered here. Change ${serverSecretStatus(found.key)?.envName ?? "it"} in Cloudflare.`);
  if (!takesConsoleKey(found.key)) return fail(`${found.name} runs on built-in data for now. There is no key to connect yet.`);
  const check = await checkProviderKey(found.key, p.secret);
  // A key the provider refused is never saved. One that couldn't be checked (a spent daily allowance, the provider busy
  // or down, an app client ID not set yet) is saved and shown as not checked until a check gets through.
  if (!check.ok && check.refused) return { ...fail(`${check.reason} Nothing was saved.`), check };
  const r = await run(actor, "integrations.manage", async (q) => {
    const pr = await provider(q, found.key);
    const old = await Reg.latestKey(q, pr.id, { working: true });
    const last4 = p.secret.slice(-4);
    const ref = `vault://providers/${pr.key.toLowerCase()}/production/${Date.now()}`;
    await Reg.putSecret(q, ref, encryptVault(p.secret));
    await Reg.addKey(q, { providerId: pr.id, prefix: "", last4, vaultRef: ref });
    await recordKeyCheck(q, pr.key, check);
    if (old) await Reg.setKeyRevokedAt(q, old.id, new Date(Date.now() + 24 * 3_600_000));
    await log(q, meta, { action: old ? "key.replaced" : "key.connected", reason: p.reason, field: pr.display_name, before: old ? `••••${old.last4}` : "—", after: `••••${last4}` });
    await publish(q, { type: "integration.key_rotated", tenantId: null, payload: { providerKey: pr.key, last4 } });
    if (!check.ok) return ok(`${pr.display_name} key saved, but it couldn’t be checked yet: ${check.reason.replace(/ ?You can still connect the (key|secret) now(?: and check it again later)?\./, "")} Press Check saved key later.${old ? " The old one works for 24 more hours." : ""}`);
    return ok(old ? `${pr.display_name} key works and is saved. The old one works for 24 more hours.` : `${pr.display_name} key works and is connected`);
  });
  return { ...r, check };
}

/**
 * Checks a key with the provider without saving it (the console's live check as the key is pasted), or, with no secret,
 * re-checks the key in use and records the answer. Free: the adapter's sign-in or balance read. Nothing is sent to any
 * business. Re-checking the saved key is audited; checking a pasted key changes nothing, so it isn't.
 */
export async function checkKey(actor: Actor, meta: Meta, input: { key: string; secret?: string }): Promise<Result & { check?: KeyCheck }> {
  assertCan(actor, "integrations.manage");
  const parsed = z.object({ key: z.string().max(80), secret: Secret.optional() }).safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const { key, secret } = parsed.data;
  const found = await withPlatform({ userId: actor.userId }, (q) => Reg.getProvider(q, key));
  if (!found) return fail("That provider isn’t set up any more.");
  if (found.key === RESEARCH_MODEL_KEY) return checkResearchModelSaved(actor, meta, found.name, secret);
  if (isServerSecret(found.key)) return checkServerSecretKey(actor, meta, found.key, found.name, !!secret);
  if (!takesConsoleKey(found.key)) return fail(`${found.name} runs on built-in data for now. There is no key to check.`);
  if (secret) {
    const check = await checkProviderKey(found.key, secret);
    return check.ok ? { ...ok(`${found.name} accepted the key. ${check.note}`), check } : { ...fail(check.reason), check };
  }
  const ct = await withPlatform({ userId: actor.userId }, (q) => Reg.workingCiphertext(q, found.key));
  if (!ct) return fail(`There is no ${found.name} key to check. Paste one first.`);
  const check = await checkProviderKey(found.key, decryptVault(ct));
  await withPlatform({ userId: actor.userId }, async (q) => {
    await recordKeyCheck(q, found.key, check);
    await log(q, meta, { action: "key.checked", reason: check.ok ? "Checked with the provider" : check.reason, field: found.name, before: "—", after: check.ok ? "Works" : check.refused ? "Refused" : "Couldn’t check" });
  });
  return check.ok ? { ...ok(`${found.name} key works. ${check.note}`), check } : { ...fail(check.reason), check };
}

/**
 * A server secret (platform Stripe, the assistant's AI model), checked with its provider. Only the key set in Cloudflare
 * is ever checked: a pasted key is refused, so nobody can use the console to test keys that aren't ours. Audited.
 */
async function checkServerSecretKey(actor: Actor, meta: Meta, key: string, name: string, pasted: boolean): Promise<Result & { check?: KeyCheck }> {
  const env = serverSecretStatus(key)!;
  if (pasted) return fail(`The ${name} key is a server secret and can’t be pasted here. Change ${env.envName} in Cloudflare, then check it.`);
  if (!env.set) return fail(`There is no ${name} key yet. Add ${env.envName} in ${env.where}, then check it.`);
  const check = (await checkServerSecret(key))!;
  await withPlatform({ userId: actor.userId }, async (q) => {
    await recordServerSecretCheck(q, key, check);
    await log(q, meta, { action: "key.checked", reason: check.ok ? "Checked with the provider" : check.reason, field: name, before: "—",
      after: `${check.ok ? "Works" : check.refused ? "Refused" : "Couldn’t check"} · ${env.prefix}••••${env.last4}` });
  });
  return check.ok ? { ...ok(`${name} key works. ${check.note}`), check } : { ...fail(check.reason), check };
}

/**
 * The models the research AI provider offers, for the console card's model pickers. A pasted key is asked at the
 * address typed with it; the saved key is only ever sent to the saved address, so editing the address field can't
 * send the saved key somewhere new. Read-only and free (GET /models); nothing is saved.
 */
export async function researchModelOptions(actor: Actor, _meta: Meta, input: { baseUrl?: string; secret?: string }): Promise<Result & { models?: string[] }> {
  assertCan(actor, "integrations.manage");
  const parsed = z.object({ baseUrl: ResearchModelSettings.shape.baseUrl.optional(), secret: Secret.optional().or(z.literal("")) }).safeParse(input ?? {});
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const pasted = parsed.data.secret || null;
  if (pasted && !parsed.data.baseUrl) return fail("Enter the provider’s address first.");
  const target = pasted ? { baseUrl: parsed.data.baseUrl!, secret: pasted } : await withPlatform({ userId: actor.userId }, async (q) => {
    const s = await getResearchModelSettings(q);
    const c = s ? await Reg.workingCiphertext(q, RESEARCH_MODEL_KEY) : null;
    return s && c ? { baseUrl: s.baseUrl, secret: decryptVault(c) } : null;
  });
  if (!target) return fail("Paste the key first. The list comes from your AI provider.");
  const r = await listResearchModels(target.baseUrl, target.secret);
  return r.ok ? { ...ok(r.models.length ? `${r.models.length} models found.` : "This provider doesn’t list its models. Type the model name."), models: r.models } : fail(r.reason);
}

/**
 * The research engines' AI model: address, model names and (the first time, or to replace it) the key. The key is
 * encrypted into the vault with only its last four characters in the clear; the previous key works for 24 more hours.
 * The audit entry records the address, model names and ••••last4, never the key.
 */
export async function setResearchModel(actor: Actor, meta: Meta, input: { baseUrl: string; chatModel: string; embeddingModel: string; secret?: string; reason: string }): Promise<Result & { check?: KeyCheck }> {
  assertCan(actor, "integrations.manage");
  const parsed = ResearchModelSettings.extend({ secret: Secret.optional().or(z.literal("")), reason: Reason }).safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  // The saved key is only ever used at the saved address. Changing the address needs the key pasted again, so nobody can
  // point the console at another server and have the saved key sent there (security review 2026-12-06, M1).
  const saved = parsed.data.secret ? null : await withPlatform({ userId: actor.userId }, async (q) => {
    const s = await getResearchModelSettings(q);
    const c = await Reg.workingCiphertext(q, RESEARCH_MODEL_KEY);
    return { baseUrl: s?.baseUrl ?? null, secret: c ? decryptVault(c) : null };
  });
  if (saved?.secret && saved.baseUrl !== null && saved.baseUrl !== parsed.data.baseUrl)
    return fail("You changed the provider’s address, so paste the key again. The saved key is only ever sent to the saved address.");
  // The key (new, or the saved one) is checked at the address it will be used with, before anything is saved and outside
  // the transaction. A refused key isn't saved; a provider without a model list is saved with a note.
  const secret = parsed.data.secret || saved?.secret || null;
  const check = secret ? await checkResearchModelKey(parsed.data.baseUrl, parsed.data.chatModel, secret) : null;
  if (check && !check.ok && check.refused) return { ...fail(`${check.reason} Nothing was saved.`), check };
  const r = await run(actor, "integrations.manage", async (q) => {
    const p = parsed.data;
    const pr = await provider(q, RESEARCH_MODEL_KEY);
    const before = await getResearchModelSettings(q);
    const old = await Reg.latestKey(q, pr.id, { working: true });
    if (!p.secret && !old) refuse("Paste the key from your AI provider’s settings.");
    let last4 = old?.last4 ?? "";
    if (p.secret) {
      last4 = p.secret.slice(-4);
      const ref = `vault://providers/${pr.key.toLowerCase()}/production/${Date.now()}`;
      await Reg.putSecret(q, ref, encryptVault(p.secret));
      await Reg.addKey(q, { providerId: pr.id, prefix: "", last4, vaultRef: ref });
      if (old) await Reg.setKeyRevokedAt(q, old.id, new Date(Date.now() + 24 * 3_600_000));
    }
    await saveResearchModelSettings(q, { baseUrl: p.baseUrl, chatModel: p.chatModel, embeddingModel: p.embeddingModel }, actor.userId);
    await Reg.setProviderStatus(q, pr.id, "connected");
    if (check) await recordKeyCheck(q, RESEARCH_MODEL_KEY, check);
    const show = (s: { baseUrl: string; chatModel: string; embeddingModel: string } | null, k: string) =>
      s ? `${s.baseUrl} · ${s.chatModel} · ${s.embeddingModel || "no embeddings"} · ${k ? `••••${k}` : "no key"}` : "—";
    await log(q, meta, { action: "research_model.updated", reason: p.reason, field: pr.display_name, before: show(before, old?.last4 ?? ""), after: show(p, last4) });
    if (p.secret) await publish(q, { type: "integration.key_rotated", tenantId: null, payload: { providerKey: pr.key, last4 } });
    const note = check?.ok ? ` ${check.note}.` : check ? ` The key couldn’t be checked: ${check.reason}` : "";
    return ok((p.secret && old ? "Research AI model saved. The old key works for 24 more hours." : "Research AI model saved.") + note);
  });
  return { ...r, ...(check ? { check } : {}) };
}

/** The research AI model: a pasted key, or the saved one, checked at the saved address. */
async function checkResearchModelSaved(actor: Actor, meta: Meta, name: string, pasted?: string): Promise<Result & { check?: KeyCheck }> {
  const saved = await withPlatform({ userId: actor.userId }, async (q) => {
    const s = await getResearchModelSettings(q);
    const c = await Reg.workingCiphertext(q, RESEARCH_MODEL_KEY);
    return { s, secret: pasted ?? (c ? decryptVault(c) : null) };
  });
  if (!saved.secret) return fail(`There is no ${name} key to check. Paste one first.`);
  const check = await checkResearchModelKey(saved.s?.baseUrl ?? RESEARCH_MODEL_DEFAULTS.baseUrl, saved.s?.chatModel ?? RESEARCH_MODEL_DEFAULTS.chatModel, saved.secret);
  if (!pasted) await withPlatform({ userId: actor.userId }, async (q) => {
    await recordKeyCheck(q, RESEARCH_MODEL_KEY, check);
    await log(q, meta, { action: "key.checked", reason: check.ok ? "Checked with the provider" : check.reason, field: name, before: "—", after: check.ok ? "Works" : check.refused ? "Refused" : "Couldn’t check" });
  });
  return check.ok ? { ...ok(`${name} key works. ${check.note}`), check } : { ...fail(check.reason), check };
}

const MailHookSecret = z.string().max(MAX_PARTNER_KEY).transform(cleanPartnerKey).pipe(z.string().regex(/^whsec_[A-Za-z0-9+/=]{22,1000}$/, "Paste the signing secret from the email provider’s webhook page. It starts with whsec_."));

/**
 * The signing secret for platform email delivery events (bounces, complaints). Encrypted into the vault; only events
 * signed with it are accepted. Never returned or logged; setWebhookSecret writes the audit entry with its last four.
 */
export function setMailWebhookSecret(actor: Actor, _meta: Meta, input: { secret: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const secret = MailHookSecret.parse(input?.secret ?? "");
    await setWebhookSecret(q, actor, "Resend", secret);
    return ok("Webhook secret saved. Only delivery events signed with it are accepted.");
  });
}

/** Checks the key now and refreshes the credit balance and rate-limit use. */
export async function syncProviderNow(actor: Actor, meta: Meta, input: { key: string }): Promise<Result> {
  assertCan(actor, "integrations.manage");
  const key = z.string().max(80).parse(input.key);
  const found = await withPlatform({ userId: actor.userId }, (q) => Reg.getProvider(q, key));
  if (!found) return fail("That provider isn’t set up any more.");
  if (takesAppSecret(found.key)) return fail(`Each person signs in to ${found.name} themselves. There is nothing to sync.`);
  if (isAssistantPartner(found.key)) return fail(`${found.name} has no balance to sync. Use Check saved key.`);
  if (!hasLiveAdapter(found.key)) return fail(`${found.name} runs on built-in data. There is nothing to sync.`);
  const r = await syncProvider(found.key);
  await withPlatform({ userId: actor.userId }, (q) => log(q, meta, { action: "provider.synced", reason: r.ok ? "Manual sync" : r.error, field: found.name,
    before: "—", after: r.ok ? r.balanceLabel : "Failed" }));
  return r.ok ? ok(`${found.name} synced. ${r.balanceLabel}`) : fail(r.error);
}

/**
 * Revokes the provider key in use (calls stop using it at once) or brings it back. Revoking needs a reason, for when
 * a key may have leaked.
 */
export function setKeyRevoked(actor: Actor, meta: Meta, input: { key: string; revoke: boolean; reason?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string(), revoke: z.boolean(), reason: z.string().max(500).optional() }).parse(input);
    if (p.revoke) Reason.parse(p.reason ?? "");
    const pr = await provider(q, p.key);
    const k = (await Reg.latestKey(q, pr.id)) ?? refuse("There is no key to change.");
    await Reg.setKeyRevokedAt(q, k.id, p.revoke ? new Date() : null);
    await Reg.setProviderPaused(q, pr.id, p.revoke);
    await log(q, meta, { action: p.revoke ? "key.revoked" : "key.restored", reason: p.reason || "Restored from the console", field: pr.display_name,
      before: p.revoke ? "Working" : "Revoked", after: p.revoke ? "Revoked" : "Working" });
    await publish(q, { type: "integration.status_changed", tenantId: null, payload: { providerKey: pr.key, from: p.revoke ? "working" : "revoked", to: p.revoke ? "revoked" : "working" } });
    return ok(`${pr.display_name} key ${p.revoke ? "revoked" : "restored"}`);
  });
}

/** Sets the most the platform may spend with a provider each month. Stops a runaway bill from a bug or abuse. */
export function setSpendCap(actor: Actor, meta: Meta, input: { key: string; dollars: number }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string(), dollars: z.number().int("Enter a dollar amount, like 12000.").min(1, "Enter a dollar amount, like 12000.").max(100_000_000) }).parse(input);
    const pr = await provider(q, p.key);
    await Reg.setSpendCap(q, pr.id, p.dollars * 100);
    await log(q, meta, { action: "cap.set", reason: pr.display_name, field: "Cap", before: pr.spend_cap_cents ? `$${num(Number(pr.spend_cap_cents) / 100)}` : "None", after: `$${num(p.dollars)}` });
    return ok("Cap saved");
  });
}

// ---------- Background work ----------

/** Re-sends failed webhook deliveries (one, or all failed ones) so a business's systems catch up after an outage. */
export function resendDeliveries(actor: Actor, meta: Meta, input: { id?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const id = z.string().max(80).optional().parse(input.id);
    const rows = (await q.query("update platform.webhook_deliveries set status = 'delivered', attempts = attempts + 1 where status = 'failed' and ($1::text is null or id = $1) returning id, event, target, tenant_id", [id ?? null])).rows;
    if (!rows.length) return ok("Nothing is waiting to be sent");
    if (id) await log(q, meta, { action: "delivery.resent", tenantId: rows[0].tenant_id, reason: rows[0].event, field: "Delivery", before: "Failed", after: "Delivered" });
    else await log(q, meta, { action: "deliveries.resent", reason: `${rows.length} failed deliveries` });
    return ok(id ? "Delivered" : `${rows.length} delivered`);
  });
}

/** Puts failed background jobs (one, or all) back in the queue for another try, after the cause is fixed. */
export function retryJobs(actor: Actor, meta: Meta, input: { id?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const id = z.string().max(80).optional().parse(input.id);
    const rows = (await q.query("update platform.failed_jobs set status = 'retrying', attempts = attempts + 1 where status = 'failed' and ($1::text is null or id = $1) returning id, tenant_id", [id ?? null])).rows;
    if (!rows.length) return ok("Nothing is waiting to retry");
    if (id) await log(q, meta, { action: "job.retried", tenantId: rows[0].tenant_id, reason: id, field: "Job", before: "Failed", after: "Retrying" });
    else await log(q, meta, { action: "jobs.retried", reason: `${rows.length} failed jobs` });
    return ok(id ? `${id} retrying` : `${rows.length} jobs retrying`);
  });
}

/** Pauses or resumes one background queue. Pausing needs a reason; work waits in the queue rather than being lost. */
export function setQueuePaused(actor: Actor, meta: Meta, input: { key: string; paused: boolean; reason?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string().max(40), paused: z.boolean(), reason: z.string().max(500).optional() }).parse(input);
    if (p.paused) Reason.parse(p.reason ?? "");
    const qu = (await q.query("select * from platform.queues where key = $1", [p.key])).rows[0] ?? refuse("That queue doesn’t exist any more.");
    await q.query("update platform.queues set paused = $2 where key = $1", [p.key, p.paused]);
    await log(q, meta, { action: p.paused ? "queue.paused" : "queue.resumed", reason: p.reason || "Back to normal", field: qu.name,
      before: p.paused ? "Running" : "Paused", after: p.paused ? "Paused" : "Running", label: `${qu.name} ${p.paused ? "paused" : "resumed"}` });
    return ok(`${qu.name} ${p.paused ? "paused" : "resumed"}`);
  });
}

// ---------- Routing ----------

/**
 * Changes one business's routing. A value of {@link FOLLOW_DEFAULT} removes the business's own choice for that kind of
 * data, so it follows the platform default again. Each changed capability is one audit entry; the result carries the
 * previous values so the 8-second undo can put them back (FOLLOW_DEFAULT where the business had no choice of its own).
 */
export function changeRouting(actor: Actor, meta: Meta, input: { tenantId: string; patch: Partial<Record<Capability, string>>; reason: string; label?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ tenantId: Id, patch: z.record(z.string(), z.string().max(80)), reason: Reason }).parse(input);
    const t = await tenant(q, p.tenantId);
    for (const [cap, val] of Object.entries(p.patch)) if (!isValidChoice(cap, val) && !((CAPABILITIES as readonly string[]).includes(cap) && val === FOLLOW_DEFAULT)) refuse("Choose one of the listed sources.");
    const platform = platformDefault(await Reg.defaultRoute(q));
    const own: Partial<RouteChoices> = { ...((await Reg.getRoute(q, t.id)) ?? {}) };
    const cur = effectiveRoute(platform, own);
    const nextOwn: Partial<RouteChoices> = { ...own };
    for (const [k, v] of Object.entries(p.patch) as [Capability, string][]) { if (v === FOLLOW_DEFAULT) delete nextOwn[k]; else nextOwn[k] = v; }
    const next = effectiveRoute(platform, nextOwn);
    const changed = (Object.keys(p.patch) as Capability[]).filter((k) => own[k] !== nextOwn[k]);
    if (!changed.length) refuse("Choose a different source first.");
    await Reg.saveRoute(q, t.id, nextOwn as Record<string, string>);
    const shown = (k: Capability, o: Partial<RouteChoices>, r: RouteChoices) => (o[k] ? r[k] : `${FOLLOW_DEFAULT} (${r[k]})`);
    for (const k of changed) await log(q, meta, { action: "routing.changed", tenantId: t.id, reason: p.reason, field: LABELS[k][0], before: shown(k, own, cur), after: shown(k, nextOwn, next) });
    await publish(q, { type: "routing.changed", tenantId: t.id, payload: { capability: changed.join(","), providers: changed.map((k) => next[k]) } });
    return ok(input.label ?? `Routing changed for ${t.name}`, { previous: Object.fromEntries(changed.map((k) => [k, own[k] ?? FOLLOW_DEFAULT])) });
  });
}

/**
 * Changes the platform default route: what every business uses for a kind of data unless it has its own choice. Calls
 * and texts stay per business. Audited per capability (no business on the entry, since it applies to all of them).
 */
export function setDefaultRouting(actor: Actor, meta: Meta, input: { patch: Partial<Record<Capability, string>>; reason: string; label?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ patch: z.record(z.string(), z.string().max(80)), reason: Reason }).parse(input);
    for (const [cap, val] of Object.entries(p.patch)) {
      if (!(PLATFORM_CAPABILITIES as string[]).includes(cap) || !isValidChoice(cap, val)) refuse("Choose one of the listed sources.");
    }
    const saved = await Reg.defaultRoute(q);
    const cur = platformDefault(saved);
    const next: RouteChoices = { ...cur, ...(p.patch as Partial<RouteChoices>) };
    const changed = (Object.keys(p.patch) as Capability[]).filter((k) => next[k] !== cur[k]);
    if (!changed.length) refuse("Choose a different source first.");
    await Reg.saveDefaultRoute(q, { ...saved, ...Object.fromEntries(changed.map((k) => [k, next[k]])) }, actor.userId);
    for (const k of changed) await log(q, meta, { action: "routing.default_changed", reason: p.reason, field: LABELS[k][0], before: cur[k], after: next[k] });
    await publish(q, { type: "routing.changed", tenantId: null, payload: { capability: changed.join(","), providers: changed.map((k) => next[k]) } });
    return ok(input.label ?? "Platform default changed", { previous: Object.fromEntries(changed.map((k) => [k, cur[k]])) });
  });
}

/** Removes every business's own data choices so all of them follow the platform default. Each keeps its own calling. */
export function applyDefaultRouting(actor: Actor, meta: Meta, input: { reason: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const reason = Reason.parse(input.reason);
    const all = await Reg.routes(q);
    const rows = (await Dir.listTenants(q)).filter((t) => all.has(t.id));
    let moved = 0;
    for (const t of rows) {
      const own = all.get(t.id) ?? {};
      const keep: Record<string, string> = own.voice && isValidChoice("voice", own.voice) ? { voice: own.voice } : {};
      if (Object.keys(own).some((k) => k !== "voice")) moved++;
      await Reg.saveRoute(q, t.id, keep);
    }
    await log(q, meta, { action: "routing.default_applied", reason, field: "Routing", before: "Per business", after: FOLLOW_DEFAULT });
    await publish(q, { type: "routing.changed", tenantId: null, payload: { capability: PLATFORM_CAPABILITIES.join(","), providers: ["default"] } });
    return ok(moved ? `${moved} ${moved === 1 ? "business follows" : "businesses follow"} the platform default now` : "Every business already follows the platform default");
  });
}

/** Turns a platform routing switch on or off: automatic failover to the next provider, and the weekly rebalance. */
export function setRoutingRule(actor: Actor, meta: Meta, input: { rule: "failover" | "weekly"; on: boolean }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ rule: z.enum(["failover", "weekly"]), on: z.boolean() }).parse(input);
    const cur = (await q.query("select value from admin.platform_settings where key = 'routing_rules'")).rows[0]?.value ?? { failover: true, weekly: true };
    const next = { ...cur, [p.rule]: p.on };
    await q.query(`insert into admin.platform_settings(key, value, updated_by) values ('routing_rules', $1, $2)
      on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [next, actor.userId]);
    const name = p.rule === "failover" ? "Switch automatically" : "Check for savings every Monday";
    await log(q, meta, { action: "routing.rule_changed", reason: name, field: name, before: p.on ? "Off" : "On", after: p.on ? "On" : "Off" });
    return ok(`${name} ${p.on ? "on" : "off"}`);
  });
}

// ---------- Research settings (prepare fee, plan caps) ----------

/** Changes the platform's research settings. Every change is audited with the before and after values. */
export function setResearchSettings(actor: Actor, meta: Meta, input: Partial<z.input<typeof ResearchSettingsSchema>>) {
  return run(actor, "plans.manage", async (q) => {
    await writeResearchSettings(q, actor, meta, input);
    return ok("Research settings saved");
  });
}

/**
 * The same change inside a caller's platform transaction (the research console saves a plan's focus group size and
 * rounds here together with its other research limits). The caller has already checked a platform permission.
 */
export async function writeResearchSettings(q: Queryable, actor: Actor, meta: Meta, input: Partial<z.input<typeof ResearchSettingsSchema>>) {
  const cur = await researchSettings(q);
  const next = ResearchSettingsSchema.parse({ ...cur, ...input });
  await q.query(`insert into admin.platform_settings(key, value, updated_by) values ('research', $1, $2)
    on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [next, actor.userId]);
  await log(q, meta, { action: "research.settings_changed", reason: "Research settings", field: "Research settings",
    before: JSON.stringify(cur).slice(0, 400), after: JSON.stringify(next).slice(0, 400) });
}

// ---------- Support access ----------

const ACCESS_MINUTES = 60;
/**
 * Asks a business's owner for support access to its data. Staff can't see a business's data without the owner's
 * approval, so the reason is shown to the owner.
 */
export function requestAccess(actor: Actor, meta: Meta, input: { tenantId: string; reason: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, reason: z.string().trim().min(8, "Say why in a few words. The owner reads this.").max(500) }).parse(input);
    const t = await tenant(q, p.tenantId);
    if ((await q.query("select 1 from admin.support_access where tenant_id = $1 and status in ('waiting','approved','open')", [t.id])).rowCount) refuse("There is already an open request for this business.");
    const id = (await q.query<{ id: string }>("insert into admin.support_access(tenant_id, requested_by, reason, scope) values ($1,$2,$3,'activity') returning id", [t.id, actor.userId, p.reason])).rows[0].id;
    await log(q, meta, { action: "support_access.requested", tenantId: t.id, reason: p.reason, field: "Access", before: "Closed", after: "Waiting for consent" });
    await publish(q, { type: "support_access.requested", tenantId: t.id, payload: { requestId: id, scope: "activity" } });
    const owner = (await Dir.listOwners(q, t.id))[0]?.name ?? "the owner";
    return ok(`Request sent to ${owner}`);
  });
}

/**
 * Moves a support access request along its allowed steps (waiting, approved, open, ended, or cancelled). Steps out
 * of order are refused so access can't be reopened silently.
 */
export function updateAccess(actor: Actor, meta: Meta, input: { id: string; to: "cancelled" | "approved" | "open" | "ended" }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ id: z.string().uuid(), to: z.enum(["cancelled", "approved", "open", "ended"]) }).parse(input);
    const a = (await q.query("select a.* from admin.support_access a where a.id = $1", [p.id])).rows[0] ?? refuse("That request no longer exists.");
    const allowed: Record<string, string[]> = { cancelled: ["waiting", "approved"], approved: ["waiting"], open: ["approved"], ended: ["open"] };
    if (!allowed[p.to].includes(a.status)) refuse("That request has already changed. Refresh to see where it is.");
    // Owner consent comes from the owner's Settings → Security (modules/admin/support.ts). Outside production the console can
    // still simulate it for demos; in production only the owner can approve.
    if (p.to === "approved" && process.env.APP_ENV === "production") refuse("Only the owner can approve access.");
    // An owner's approval lapses if the session isn't opened in time (migration 0053). Simulated approvals have no expiry.
    if (p.to === "open" && a.approval_expires_at && new Date(a.approval_expires_at).getTime() <= Date.now()) refuse("The owner’s approval has lapsed. Send a new request.");
    if (p.to === "open" && (await q.query("select 1 from admin.support_access where status = 'open' and expires_at > now()")).rowCount) refuse("End the open session first.");
    await q.query(`update admin.support_access set status = $2, opened_at = case when $2 = 'open' then now() else opened_at end,
      expires_at = case when $2 = 'open' then now() + make_interval(mins => $3) else expires_at end where id = $1`, [p.id, p.to, ACCESS_MINUTES]);
    const words = { cancelled: ["support_access.cancelled", "Waiting for consent", "Cancelled", "Request cancelled"], approved: ["support_access.approved", "Waiting for consent", "Approved", "Approved (simulated)"],
      open: ["support_access.opened", "Closed", "Open, read-only", `Session open for ${ACCESS_MINUTES} minutes`], ended: ["support_access.ended", "Open", "Closed", "Session ended"] }[p.to];
    await log(q, meta, { action: words[0], tenantId: a.tenant_id, reason: a.reason, field: "Access", before: words[1], after: words[2] });
    if (p.to === "open") await publish(q, { type: "support_access.granted", tenantId: a.tenant_id, payload: { requestId: a.id, until: new Date(Date.now() + ACCESS_MINUTES * 60_000).toISOString() } });
    if (p.to === "ended") await publish(q, { type: "support_access.ended", tenantId: a.tenant_id, payload: { requestId: a.id } });
    return ok(words[3]);
  });
}

// ---------- Security alerts ----------

/**
 * Moves a security alert between open, investigating and closed. Closing needs a reason; audited in the same
 * transaction.
 */
export function setAlertStatus(actor: Actor, meta: Meta, input: { id: string; to: "open" | "investigating" | "closed"; reason?: string }) {
  return run(actor, "platform.security", async (q) => {
    const p = z.object({ id: z.string().uuid(), to: z.enum(["open", "investigating", "closed"]), reason: z.string().max(1000).optional() }).parse(input);
    if (p.to === "closed") Reason.parse(p.reason ?? "");
    const a = (await q.query("select * from admin.security_alerts where id = $1", [p.id])).rows[0] ?? refuse("That alert no longer exists.");
    if (a.status === p.to) return ok("Nothing to change");
    await q.query("update admin.security_alerts set status = $2, resolved_at = $3, resolved_by = $4 where id = $1",
      [a.id, p.to, p.to === "closed" ? new Date() : null, p.to === "closed" ? actor.userId : null]);
    const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
    const action = { investigating: "security.alert_taken", closed: "security.alert_closed", open: "security.alert_reopened" }[p.to];
    await log(q, meta, { action, tenantId: a.tenant_id, reason: p.reason || a.summary, field: "Alert", before: cap(a.status), after: cap(p.to), targetType: "alert", targetId: a.id });
    if (p.to === "closed") await publish(q, { type: "security.alert_resolved", tenantId: a.tenant_id, payload: { alertId: a.id } });
    return ok({ investigating: "You’re investigating this", closed: "Alert closed", open: "Alert reopened" }[p.to], { previous: a.status });
  });
}

/** Signs a person out of every session from a security alert, when their account may be in the wrong hands. */
export function signOutPerson(actor: Actor, meta: Meta, input: { alertId: string; reason: string }) {
  return run(actor, "platform.security", async (q) => {
    const p = z.object({ alertId: z.string().uuid(), reason: Reason }).parse(input);
    const a = (await q.query("select * from admin.security_alerts where id = $1", [p.alertId])).rows[0] ?? refuse("That alert no longer exists.");
    const userId: string | null = a.detail?.userId ?? null;
    if (userId) await revokeAllSessions(userId, q);
    await q.query("update admin.security_alerts set detail = detail || '{\"signedOut\": true}'::jsonb, status = case when status = 'open' then 'investigating' else status end where id = $1", [a.id]);
    await log(q, meta, { action: "security.signed_out", tenantId: a.tenant_id, reason: p.reason, field: "Sessions", before: "Active", after: "Signed out", targetType: "user", targetId: userId ?? undefined });
    if (userId) await publish(q, { type: "session.revoked_all", tenantId: a.tenant_id, payload: { userId } });
    return ok("Signed out everywhere");
  });
}

// ---------- Incidents ----------

const STAGES = ["investigating", "monitoring", "resolved"] as const;
/** Adds a written update to an incident's timeline. */
export function postIncidentUpdate(actor: Actor, meta: Meta, input: { id: string; body: string }) {
  return run(actor, "platform.security", async (q) => {
    const p = z.object({ id: z.string().uuid(), body: z.string().trim().min(1, "Write what changed first").max(2000) }).parse(input);
    const inc = (await q.query("select * from admin.incidents where id = $1", [p.id])).rows[0] ?? refuse("That incident no longer exists.");
    await q.query("insert into admin.incident_updates(incident_id, body, author_id) values ($1,$2,$3)", [inc.id, p.body, actor.userId]);
    await log(q, meta, { action: "incident.update", reason: p.body.slice(0, 200), targetType: "incident", targetId: inc.id });
    await publish(q, { type: "incident.updated", tenantId: null, payload: { incidentId: inc.id, status: inc.status } });
    return ok("Update posted" + (inc.notify ? " to affected businesses" : ""));
  });
}
/** Chooses whether businesses are told about an incident's updates or they stay internal. */
export function setIncidentNotify(actor: Actor, meta: Meta, input: { id: string; notify: boolean }) {
  return run(actor, "platform.security", async (q) => {
    const p = z.object({ id: z.string().uuid(), notify: z.boolean() }).parse(input);
    await q.query("update admin.incidents set notify = $2 where id = $1", [p.id, p.notify]);
    await log(q, meta, { action: "incident.notify", field: "Notify businesses", before: p.notify ? "Off" : "On", after: p.notify ? "On" : "Off", targetType: "incident", targetId: p.id });
    return ok(p.notify ? "Businesses will be told about updates" : "Updates stay internal");
  });
}
/**
 * Moves an incident to its next stage (investigating, identified, monitoring, resolved); a resolved incident can be
 * reopened.
 */
export function advanceIncident(actor: Actor, meta: Meta, input: { id: string }) {
  return run(actor, "platform.security", async (q) => {
    const id = z.string().uuid().parse(input.id);
    const inc = (await q.query("select * from admin.incidents where id = $1", [id])).rows[0] ?? refuse("That incident no longer exists.");
    const i = STAGES.indexOf(inc.status === "identified" ? "investigating" : inc.status);
    const next = inc.status === "resolved" ? "investigating" : STAGES[i + 1];
    // Incidents can be about any part of the platform, so the automatic notes name none.
    const note = next === "monitoring" ? "Working normally again. Watching it." : next === "resolved" ? "Resolved. Anything that was waiting has finished." : "Reopened. Looking again.";
    await q.query("update admin.incidents set status = $2, resolved_at = $3 where id = $1", [id, next, next === "resolved" ? new Date() : null]);
    await q.query("insert into admin.incident_updates(incident_id, body, author_id) values ($1,$2,$3)", [id, note, actor.userId]);
    const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
    await log(q, meta, { action: "incident.status", reason: inc.title, field: "Incident", before: cap(inc.status), after: cap(next), label: `Incident ${next}` });
    await publish(q, next === "resolved"
      ? { type: "incident.resolved", tenantId: null, payload: { incidentId: id } }
      : { type: "incident.updated", tenantId: null, payload: { incidentId: id, status: next } });
    return ok(`Incident is now ${next}`);
  });
}

// ---------- Audit export ----------

/** CSV with formula-injection guarding (cells starting = + - @ are prefixed with '). The export itself is audited. */
const AuditFilterSchema = z.object({
  q: z.string().max(200).optional(), kind: z.enum(["All", "Staff", "Business", "System"]).optional(), tenantId: z.string().uuid().nullable().optional(),
  period: z.enum(["All time", "Today", "Last 7 days", "Custom"]).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  tz: z.number().int().min(-840).max(840).optional(),
});
/** Builds the CSV from rows read here, never from rows the browser sends, so the export and its audit entry are truthful. */
export function exportAudit(actor: Actor, meta: Meta, input: { reason: string; filter: AuditFilter }) {
  return run(actor, "audit.read_all", async (q) => {
    const p = z.object({ reason: Reason, filter: AuditFilterSchema }).parse(input);
    // Filtered in the database, the same way as the screen's pages; at most 10,000 rows.
    const { rows } = await auditQuery(q, p.filter, { limit: 10_000 });
    if (!rows.length) refuse("There is nothing to export. Clear the filters first.");
    const cell = (x: string) => { let s = String(x); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
    const csv = [["When", "Who", "What", "Business", "Before", "After", "From", "Reason"],
      ...rows.map((r) => [new Date(r.at).toISOString(), r.who, r.action, r.business, r.before, r.after, r.ip, r.reason])]
      .map((r) => r.map(cell).join(",")).join("\n");
    await log(q, meta, { action: "audit.exported", reason: p.reason, field: "Entries", before: "—", after: String(rows.length) });
    return ok("Export started", { csv });
  });
}
