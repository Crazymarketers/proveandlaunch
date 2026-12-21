/**
 * Integration Rulebook 2: anyone who opts out is never contacted again by any business, and deletion requests are
 * honoured across every business within 30 days. The super admin runs the shared list and the requests; an owner
 * can pass a request on; the person can opt out (and ask for deletion) on the public page.
 */
import "server-only";
import { z } from "zod";
import { assertCan, type Actor, type Permission } from "@/modules/identity/permissions";
import { tenantNames } from "@/modules/identity/directory";
// Sales, integrations and agents plug their part of a deletion in here; privacy imports none of them (finding F-100).
import { countEverywhere, eraseEverywhere } from "./erasers";
import { raiseAlert } from "@/modules/admin/alerts";
import { SYSTEM_USER_ID, withAnonymous, withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import * as R from "./repo";
import { hashIp, hashSubject, isEmail, isPhone, normalizeEmail, optOutArgs, subjects } from "./subject";

/** Who made the request (client address and browser), copied onto every audit entry. */
export type Meta = { ip: string; userAgent: string };
/** What every privacy command returns. */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });

class UserError extends Error { constructor(msg: string, public field?: string) { super(msg); } }
const refuse = (msg: string, field?: string): never => { throw new UserError(msg, field); };

/** Days before the deadline when the super admin is alerted. */
export const WARN_DAYS = 7;
/** Deletion requests must be completed within this many days. */
export const DEADLINE_DAYS = 30;
const CHANNELS = ["email", "phone", "web", "business", "provider", "other"] as const;
/** How each request channel is shown. */
export const CHANNEL_LABEL: Record<string, string> = { email: "Email", phone: "Phone call", web: "Opt-out page", business: "Passed on by a business", provider: "Passed on by a data provider", other: "Other" };
/** How each opt-out source is shown. */
export const SOURCE_LABEL: Record<string, string> = { person: "The person, on the opt-out page", business: "A business", console: "Platform staff", deletion: "Deleted on request" };

async function guarded<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof UserError) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) return { ok: false, error: e.issues[0]?.message ?? "Check the details and try again." };
    throw e;
  }
}
async function platform<T>(actor: Actor, fn: (q: Queryable) => Promise<Result<T>>): Promise<Result<T>> {
  assertCan(actor, "privacy.manage");
  return guarded(() => withPlatform({ userId: actor.userId }, fn));
}
async function business<T>(actor: Actor, perm: Permission, fn: (q: Queryable, tenantId: string) => Promise<Result<T>>): Promise<Result<T>> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  return guarded(() => withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" }, (q) => fn(q, tenantId)));
}
const log = (q: Queryable, meta: Meta, e: { action: string; tenantId?: string | null; targetType: string; targetId: string; reason?: string | null; label: string; extra?: Record<string, unknown> }) =>
  audit(q, { action: e.action, tenantId: e.tenantId ?? null, targetType: e.targetType, targetId: e.targetId, reason: e.reason ?? null, ip: meta.ip, userAgent: meta.userAgent,
    metadata: { label: e.label, ...(e.extra ?? {}) } });

const Reason = z.string().trim().min(1, "Add a short reason. It’s saved in the audit log.").max(500, "Keep the reason under 500 characters.");
const Note = z.string().trim().max(300, "Keep the note under 300 characters.").default("");
const RequestId = z.string().uuid("That request no longer exists.");

function person(email: unknown, phone: unknown) {
  const e = String(email ?? "").trim(), p = String(phone ?? "").trim();
  if (e && !isEmail(e)) refuse("Enter an email like name@company.com.", "email");
  if (p && !isPhone(p)) refuse("Enter a phone number with at least 7 digits.", "phone");
  if (!e && !p) refuse("Enter their email or phone number.", "email");
  const s = subjects({ email: e || null, phone: p || null });
  return { ...s, email: e ? normalizeEmail(e) : null, phone: p || null };
}

// ---------- The shared opt-out list (super admin) ----------

/** An opt-out row with the business it came from. */
export type OptOut = R.OptOutRow & { business: string | null };
/** The shared opt-out list (privacy.manage, super admin). */
export function optOutList(actor: Actor): Promise<Result<OptOut[]>> {
  return platform(actor, async (q) => {
    const rows = await R.optOuts(q);
    const names = await tenantNames(q, rows.map((r) => r.tenantId));
    return ok(rows.map((r) => ({ ...r, business: r.tenantId ? names.get(r.tenantId) ?? "A removed business" : null })));
  });
}

/** Adds an email or phone to the shared opt-out list (stored hashed, shown masked). */
export function addOptOut(actor: Actor, meta: Meta, input: { value: string; note?: string }): Promise<Result<undefined>> {
  return platform(actor, async (q) => {
    const v = String(input.value ?? "").trim();
    const kind = isEmail(v) ? "email" : isPhone(v) ? "phone" : refuse("Enter an email like name@company.com or a phone number.", "value");
    const s = subjects(kind === "email" ? { email: v } : { phone: v }).items[0];
    const note = Note.parse(input.note ?? "");
    if (!(await R.addOptOut(q, { args: optOutArgs(s), masked: s.masked, source: "console", note }))) refuse("They’re already on the opt-out list.", "value");
    await log(q, meta, { action: "privacy.opted_out", targetType: "opt_out", targetId: s.masked, label: `Added ${s.masked} to the shared opt-out list`, reason: note || null });
    await publish(q, { type: "privacy.opted_out", payload: { source: "console", added: 1 } });
    return ok(undefined, `${s.masked} won’t be contacted by any business`);
  });
}

/** Removes an opt-out, with a reason (audited). */
export function removeOptOut(actor: Actor, meta: Meta, input: { id: string; reason: string }): Promise<Result<undefined>> {
  return platform(actor, async (q) => {
    const p = z.object({ id: z.string().uuid("That entry no longer exists."), reason: Reason }).parse(input);
    const gone = (await R.removeOptOut(q, p.id)) ?? refuse("That entry no longer exists.");
    await log(q, meta, { action: "privacy.opt_out_removed", targetType: "opt_out", targetId: p.id, reason: p.reason, label: `Took ${gone.masked} off the shared opt-out list` });
    await publish(q, { type: "privacy.opt_out_removed", payload: { optOutId: p.id } });
    return ok(undefined, `${gone.masked} taken off the list`);
  });
}

// ---------- Deletion requests (super admin) ----------

/** A deletion request as the console shows it: masked contact, status and how many records match. */
export type DeletionRequest = Omit<R.RequestRow, "hashes" | "email" | "phone"> & { contact: string | null; confirmWith: string | null; business: string | null; matches: { businesses: number; people: number } | null };

/** Every deletion request (privacy.manage). */
export function deletionRequests(actor: Actor): Promise<Result<DeletionRequest[]>> {
  return platform(actor, async (q) => {
    const rows = await R.requests(q);
    const names = await tenantNames(q, rows.map((r) => r.tenantId));
    const out: DeletionRequest[] = [];
    for (const r of rows) { // one connection: one query at a time
      const { hashes, email, phone, ...rest } = r;
      out.push({ ...rest, contact: [email, phone].filter(Boolean).join(" · ") || null, confirmWith: email ?? phone, business: r.tenantId ? names.get(r.tenantId) ?? "A removed business" : null,
        matches: r.status === "open" ? await countEverywhere(q, hashes) : null });
    }
    return ok(out);
  });
}

/** Logs a deletion request received by email, phone or another channel. */
export function logDeletionRequest(actor: Actor, meta: Meta, input: { email?: string; phone?: string; channel: string; note?: string }): Promise<Result<{ id: string }>> {
  return platform(actor, async (q) => {
    const who = person(input.email, input.phone);
    const channel = z.enum(CHANNELS, { message: "Pick how the request arrived." }).parse(input.channel);
    const note = z.string().trim().max(500, "Keep the note under 500 characters.").parse(input.note ?? "");
    if (await R.openRequestFor(q, who.hashes)) refuse("There’s already an open request for this person.", "email");
    const r = await R.addRequest(q, { tenantId: null, hashes: who.hashes, masked: who.masked, email: who.email, phone: who.phone, channel, note, by: actor.userId });
    await log(q, meta, { action: "privacy.deletion_requested", targetType: "deletion_request", targetId: r.id, label: `Logged a deletion request for ${who.masked}`, extra: { channel } });
    await publish(q, { type: "privacy.deletion_requested", payload: { requestId: r.id, dueAt: r.dueAt.toISOString(), channel } });
    return ok({ id: r.id }, `Request logged. Due by ${r.dueAt.toISOString().slice(0, 10)}`);
  });
}

/** Deletes the person from every business. The super admin types their email (or phone) to confirm. */
export function completeDeletion(actor: Actor, meta: Meta, input: { id: string; typed: string }): Promise<Result<{ businesses: number; people: number; leads: number }>> {
  return platform(actor, async (q) => {
    const id = RequestId.parse(input.id);
    const r = (await R.getRequest(q, id)) ?? refuse("That request no longer exists.");
    if (r.status !== "open") refuse("That request is already closed.");
    const typed = String(input.typed ?? "").trim();
    const target = r.email ?? r.phone ?? "";
    const match = typed && ((isEmail(typed) && r.hashes.includes(hashSubject("email", typed))) || (!isEmail(typed) && isPhone(typed) && r.hashes.includes(hashSubject("phone", typed))));
    if (!match) refuse(`Type “${target}” exactly to confirm.`, "typed");
    // Throws before anything is deleted if a module's eraser isn't plugged in: that's a platform fault, not the admin's,
    // so it fails as a server error (and lands on the problem list) rather than quietly keeping the person's data.
    const erased = await eraseEverywhere(q, r.hashes);
    const hit = [...erased.reduce((m, x) => {
      const t = m.get(x.tenantId) ?? { tenantId: x.tenantId, people: 0, leads: 0 };
      t.people += x.people ?? 0; t.leads += x.leads ?? 0;
      return m.set(x.tenantId, t);
    }, new Map<string, { tenantId: string; people: number; leads: number }>()).values()];
    const total = { businesses: hit.length, people: hit.reduce((n, x) => n + x.people, 0), leads: hit.reduce((n, x) => n + x.leads, 0) };
    // Keep them blocked so their details can't come back in from a data source.
    const s = subjects({ email: r.email, phone: r.phone });
    for (const item of s.items) await R.addOptOut(q, { args: optOutArgs(item), masked: item.masked, source: "deletion", note: "" });
    if (!(await R.closeRequest(q, r.id, { status: "done", by: actor.userId, reason: null, result: total }))) refuse("That request is already closed.");
    await log(q, meta, { action: "privacy.deletion_completed", targetType: "deletion_request", targetId: r.id, label: `Deleted ${r.masked} from every business`, extra: total });
    for (const t of hit)
      await log(q, meta, { action: "privacy.deletion_completed", tenantId: t.tenantId, targetType: "deletion_request", targetId: r.id,
        label: "Deleted a person’s data at their request", extra: { people: t.people, leads: t.leads } });
    await publish(q, { type: "privacy.deletion_completed", payload: { requestId: r.id, ...total } });
    const msg = total.people ? `Deleted from ${total.businesses} ${total.businesses === 1 ? "business" : "businesses"}` : "Done. No business held their data";
    return ok(total, msg);
  });
}

/** Cancels a deletion request, with a reason. */
export function cancelDeletion(actor: Actor, meta: Meta, input: { id: string; reason: string }): Promise<Result<undefined>> {
  return platform(actor, async (q) => {
    const p = z.object({ id: RequestId, reason: Reason }).parse(input);
    const r = (await R.getRequest(q, p.id)) ?? refuse("That request no longer exists.");
    if (!(await R.closeRequest(q, r.id, { status: "cancelled", by: actor.userId, reason: p.reason, result: {} }))) refuse("That request is already closed.");
    await log(q, meta, { action: "privacy.deletion_cancelled", targetType: "deletion_request", targetId: r.id, reason: p.reason, label: `Closed the deletion request for ${r.masked} without deleting` });
    await publish(q, { type: "privacy.deletion_cancelled", payload: { requestId: r.id } });
    return ok(undefined, "Request closed");
  });
}

// ---------- An owner passes a request on ----------

/** A deletion request a business made, as the business sees it. */
export type OwnRequest = { id: string; masked: string; status: R.RequestRow["status"]; receivedAt: Date; dueAt: Date; closedAt: Date | null };
/** The business's own deletion requests. */
export function myDeletionRequests(actor: Actor): Promise<Result<OwnRequest[]>> {
  return business(actor, "business.settings", async (q, tenantId) =>
    ok((await R.requests(q, tenantId)).map((r) => ({ id: r.id, masked: r.masked, status: r.status, receivedAt: r.receivedAt, dueAt: r.dueAt, closedAt: r.closedAt }))));
}

/** A business asks for a person's data to be deleted everywhere. */
export function requestDeletion(actor: Actor, meta: Meta, input: { email?: string; phone?: string; note?: string }): Promise<Result<{ id: string }>> {
  return business(actor, "business.settings", async (q, tenantId) => {
    const who = person(input.email, input.phone);
    const note = z.string().trim().max(500, "Keep the note under 500 characters.").parse(input.note ?? "");
    if ((await R.requests(q, tenantId)).some((r) => r.status === "open" && r.hashes.some((h) => who.hashes.includes(h)))) refuse("You’ve already passed on a request for this person.", "email");
    const r = await R.addRequest(q, { tenantId, hashes: who.hashes, masked: who.masked, email: who.email, phone: who.phone, channel: "business", note, by: actor.userId });
    await log(q, meta, { action: "privacy.deletion_requested", tenantId, targetType: "deletion_request", targetId: r.id, label: `Passed on a deletion request for ${who.masked}` });
    await publish(q, { type: "privacy.deletion_requested", payload: { requestId: r.id, dueAt: r.dueAt.toISOString(), channel: "business" } });
    return ok({ id: r.id }, "Request sent. Their data will be deleted from Prove and Launch within 30 days");
  });
}

// ---------- The public opt-out page ----------

/** No sign-in. Opts the person out at once; a deletion request waits for platform staff to check it's really them. */
export async function publicOptOut(input: { email: string; deleteToo: boolean }, meta: Meta): Promise<{ ok: true } | { ok: false; error: string }> {
  const email = String(input.email ?? "").trim();
  if (!isEmail(email)) return { ok: false, error: "Enter your email, like name@company.com." };
  const s = subjects({ email }).items[0];
  const r = await withAnonymous((q) => q.query<{ r: string }>("select privacy.public_request($1, $2, $3, $4, $5) r", [hashIp(meta.ip || "unknown"), s.hash, s.masked, normalizeEmail(email), !!input.deleteToo]));
  if (r.rows[0]?.r === "limited") return { ok: false, error: "Too many requests from this network. Try again in an hour." };
  return { ok: true };
}

// ---------- The 30-day deadline (scheduled) ----------

/** Alerts the super admin about open requests within WARN_DAYS of the deadline, and again (high) once late. */
export async function checkDeadlines(): Promise<{ alerts: number }> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    let alerts = 0;
    for (const r of await R.dueSoon(q, WARN_DAYS)) {
      const days = Math.max(0, Math.ceil((r.dueAt.getTime() - Date.now()) / 86_400_000));
      const raised = r.late
        ? await raiseAlert(q, { kind: "privacy_deadline", severity: "high", ref: `${r.id}:late`, label: "Privacy deadline", summary: "A deletion request is past its 30-day deadline" })
        : await raiseAlert(q, { kind: "privacy_deadline", severity: "medium", ref: `${r.id}:soon`, label: "Privacy deadline", summary: `A deletion request is due in ${days} ${days === 1 ? "day" : "days"}` });
      if (raised) alerts++;
    }
    return { alerts };
  });
}
