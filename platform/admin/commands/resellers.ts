/**
 * Console commands for resellers (BetaSMS spec phase 3): reseller settings, their customers, reseller fees and
 * reversing a credit line within its undo window.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { assertCan, type Actor } from "@/platform/identity";
import { withPlatform } from "@/shared/db/tenant";
import { publish } from "@/shared/events/outbox";
import { num } from "@/shared/format";
import * as Ledger from "@/platform/billing";
import * as Resellers from "@/platform/billing";
import { confirmMyCode } from "@/platform/identity/accounts";
import { kycMayResell } from "@/platform/identity";
import { Id, type Meta, Reason, type Result, balance, fail, log, ok, refuse, run, tenant } from "./common";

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
