/**
 * Reading and saving the part switches (./parts, migration 0125): the platform's release state for everyone, one
 * business's switches, and a reseller's switches for its customers. The fourth level, one person, is saved with their
 * services by the business module (Team → person), because the owner sets both on one screen.
 *
 * Separate from ./parts because that list is browser-safe and this file talks to the database. Every change checks its
 * permission here, is audited in the same transaction and announced as an event; the database repeats who may write
 * what (row-level security in 0125).
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { withPlatform } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { assertCan, type Actor } from "./permissions";
import { getTenant, listTenants } from "./directory";
import { type Product, type Products } from "./entitlements";
import { PARTS, PART_KEYS, isPart, partInfo, partList, partOn, partPath, readPartsOff, tidyPartsOff, type PartKey } from "./parts";
import type { Meta, Result } from "./controls";

const fail = (error: string, field?: string): Result<never> => ({ ok: false, error, ...(field ? { field } : {}) });
const caller = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

/** A list of parts as a form sends it: names only, no longer than the catalogue. */
export const PartList = z.array(z.string().refine(isPart, "Choose from the list.")).max(PART_KEYS.length).transform((x) => tidyPartsOff(x));

// ---------- Releases ----------

/** Released to everyone, shown as "Soon", or hidden from everyone. */
export type ReleaseState = "on" | "soon" | "off";
/** One part on the releases screen. */
export type Release = { key: PartKey; state: ReleaseState; updatedAt: Date | null };

async function readReleases(q: Queryable): Promise<Release[]> {
  const rows = new Map((await q.query<{ key: string; state: ReleaseState; updated_at: Date }>("select key, state, updated_at from identity.part_releases")).rows.map((r) => [r.key, r]));
  return PART_KEYS.map((key) => {
    const r = rows.get(key);
    // A part that isn't built and has no row is shown as Soon: "on" would be a lie, and the test for its row will fail.
    return { key, state: r?.state ?? (partInfo(key).built ? "on" : "soon"), updatedAt: r?.updated_at ?? null };
  });
}

/** Every part and its release state (business.manage_all). */
export function releases(actor: Actor): Promise<Release[]> {
  assertCan(actor, "business.manage_all");
  return withPlatform({ userId: actor.userId }, readReleases);
}

const ReleaseInput = z.object({ key: z.string().refine(isPart, "That part no longer exists. Refresh the page."), state: z.enum(["on", "soon", "off"]),
  reason: z.string().trim().max(300, "Keep the reason under 300 characters.").optional() }).strict();

/**
 * Releases a part to everyone, marks it Soon, or hides it (business.manage_all). A part that isn't built can't be
 * released: people would land on a page that doesn't exist. Taking something away needs a reason, because it stops
 * every business at once.
 */
export async function setRelease(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const p = ReleaseInput.safeParse(input);
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.");
  const key = p.data.key as PartKey, { state } = p.data, { label, built } = partInfo(key);
  if (state === "on" && !built) return fail(`${label} isn’t built yet, so it can’t be released. It can say Soon or be hidden.`);
  return withPlatform({ userId: actor.userId }, async (q) => {
    const was = (await readReleases(q)).find((r) => r.key === key)!.state;
    if (was === state) return { ok: true, message: `No change to ${label}.`, data: undefined };
    if (was === "on" && !p.data.reason) return fail("Say why. Everyone loses it at once, and the reason is saved in the audit log.", "reason");
    await q.query(`insert into identity.part_releases(key, state, updated_by) values ($1,$2,$3)
      on conflict (key) do update set state = excluded.state, updated_by = excluded.updated_by, updated_at = now()`, [key, state, actor.userId]);
    const words = { on: "released to everyone", soon: "marked Soon", off: "hidden from everyone" }[state];
    await audit(q, { action: "parts.release_changed", targetType: "part", targetId: key, reason: p.data.reason ?? null, ...caller(meta),
      metadata: { field: partPath(key), before: was, after: state, label: `${partPath(key)} ${words}` } });
    await publish(q, { type: "parts.release_changed", payload: { key, from: was, to: state } });
    return { ok: true, message: `${label} is ${words}. It applies on each person’s next page.`, data: undefined };
  });
}

// ---------- One business ----------

/** One business on the switches screen and what is switched off for it by name. */
export type BusinessParts = { tenantId: string; name: string; off: PartKey[]; note: string | null };

/** Every live business and what is switched off for it by name (business.manage_all). */
export function businessParts(actor: Actor): Promise<BusinessParts[]> {
  assertCan(actor, "business.manage_all");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const rows = new Map((await q.query<{ tenant_id: string; off: string[]; note: string | null }>("select tenant_id::text, off, note from identity.business_parts")).rows.map((r) => [r.tenant_id, r]));
    return (await listTenants(q)).map((t) => ({ tenantId: t.id, name: t.name, off: tidyPartsOff(rows.get(t.id)?.off ?? []), note: rows.get(t.id)?.note ?? null }));
  });
}

const BusinessInput = z.object({ tenantId: z.string().uuid("Choose a business."), off: PartList, note: z.string().trim().max(500, "Keep the note under 500 characters.") }).strict();

/**
 * Saves what one business doesn't get (business.manage_all). For a reseller this reaches its customers too. Switching
 * something off needs a note for the next person who looks; the business sees the change in its own log, not the note.
 */
export async function setBusinessParts(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const p = BusinessInput.safeParse(input);
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", String(p.error.issues[0]?.path[0] ?? ""));
  const { tenantId, off, note } = p.data;
  return withPlatform({ userId: actor.userId }, async (q) => {
    const t = await getTenant(q, tenantId);
    if (!t) return fail("That business no longer exists.");
    const was = tidyPartsOff((await q.query<{ off: string[] }>("select off from identity.business_parts where tenant_id = $1 for update", [tenantId])).rows[0]?.off ?? []);
    if (off.some((k) => partOn(was, k)) && !note) return fail("Say why you’re switching it off, for the next person who looks.", "note");
    await q.query(`insert into identity.business_parts(tenant_id, off, note, updated_by) values ($1,$2,$3,$4)
      on conflict (tenant_id) do update set off = excluded.off, note = excluded.note, updated_by = excluded.updated_by, updated_at = now()`,
      [tenantId, off, note || null, actor.userId]);
    const entry = { action: "parts.business_changed", targetType: "tenant", targetId: tenantId, ...caller(meta),
      metadata: { field: "What they see", before: partList(was), after: partList(off), label: `${t.name}: ${off.length ? `switched off ${partList(off)}` : "everything switched on"}` } };
    await audit(q, entry);
    await audit(q, { ...entry, tenantId });
    await publish(q, { type: "parts.business_changed", tenantId, payload: { businessId: tenantId, off } });
    return { ok: true, message: `Saved for ${t.name}. It applies on their next page.`, data: undefined };
  });
}

// ---------- A reseller's customers ----------

/** A reseller's own switches: for every customer, and for each customer it set apart. */
export type CustomerParts = { all: PartKey[]; one: Record<string, PartKey[]> };

/** The caller's switches for its customers (row-level security: the reseller's owner only). */
export async function readCustomerParts(q: Queryable): Promise<CustomerParts> {
  const out: CustomerParts = { all: [], one: {} };
  for (const r of (await q.query<{ c: string | null; off: string[] }>("select customer_tenant_id::text c, off from identity.customer_parts where tenant_id = app.current_tenant()")).rows) {
    if (r.c) out.one[r.c] = tidyPartsOff(r.off); else out.all = tidyPartsOff(r.off);
  }
  return out;
}

/** Saves one line of a reseller's switches (`customer` null: every customer). The database refuses anyone else's customer. */
export async function saveCustomerParts(q: Queryable, customer: string | null, off: readonly PartKey[]): Promise<void> {
  await q.query(`insert into identity.customer_parts(tenant_id, customer_tenant_id, off, updated_by) values (app.current_tenant(), $1, $2, app.current_user_id())
    on conflict (tenant_id, customer_tenant_id) do update set off = excluded.off, updated_by = excluded.updated_by, updated_at = now()`, [customer, [...off]]);
}

// The product each part is sold as. Voice isn't sold yet, so it has none.
const SOLD_AS: Record<string, Product | undefined> = { prove: "prove", launch: "launch", run: "run", messaging: "sms" };
/**
 * The switches a level may show to the one below: built parts of products it has, that are on for it. Something switched
 * off above, or not released, isn't offered, because switching it on here would do nothing.
 */
export const partsToPassOn = (off: readonly string[] | null | undefined, products: Products): PartKey[] =>
  PART_KEYS.filter((k) => { const sold = SOLD_AS[k.split(".")[0]]; return PARTS[k].built && !!sold && products[sold] === true && partOn(off, k); });

/**
 * What to store when a level saves the switches it was shown: its choice, plus anything it had already switched off
 * that it wasn't shown this time. Otherwise a part taken away above and given back later would come back switched on.
 */
export const keepHiddenOff = (was: readonly string[], offered: readonly PartKey[], chosenOff: readonly PartKey[]): PartKey[] =>
  tidyPartsOff([...chosenOff.filter((k) => offered.includes(k)), ...was.filter((k) => !(offered as readonly string[]).includes(k))]);

// ---------- Scheduled work ----------

/** The active businesses a scheduled job must skip because the part it works for is off (platform transactions). */
export async function tenantsWithoutPart(q: Queryable, key: PartKey): Promise<Set<string>> {
  return new Set((await q.query<{ id: string }>("select identity.tenants_without_part($1)::text id", [key])).rows.map((r) => r.id));
}
/** Everything off for one business, for work with nobody signed in (platform, or the business's own transaction). */
export async function partsOffFor(q: Queryable, tenantId: string): Promise<string[]> {
  return readPartsOff((await q.query<{ off: string[] }>("select identity.parts_off($1) off", [tenantId])).rows[0]?.off);
}
