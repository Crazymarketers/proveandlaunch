/**
 * Console commands for one business's products, Run intake, branded app (custom domain, Powered by line), suspension,
 * deletion and restore, plan and seat limit.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import { priceBook } from "../console";
import * as Dir from "@/platform/identity";
import { PRODUCTS, PRODUCT_INFO, hasAnyProduct, productList, smsHome, type Product, type Products } from "@/platform/identity";
import { checkRunIntake } from "@/platform/identity";
import * as Brand from "@/platform/business";
import { Id, type Meta, Reason, log, ok, refuse, run, tenant } from "./common";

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
