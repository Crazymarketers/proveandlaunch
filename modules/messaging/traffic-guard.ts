/**
 * Countries each business may send to, and alerts on sudden traffic to one number range (SMS pumping; migration 0113,
 * docs/industry/sms/RULES.md IND-024). Owner, 21 Dec 2026: "You have permission to update anything ... keep running
 * until everything is built."
 *
 * A business sends only to the countries open to everyone (Nigeria to start) and the ones the super admin opened for
 * it, with a reason. The database refuses any other country before pricing (gw_accept, code country_closed), on every
 * door, so a stolen or new sign-in can't run up a bill to numbers abroad. The hourly check raises one high alert per
 * business, number range and day when a range gets far more texts than usual; the kill switches are blocking a
 * country (country-rules.ts) or switching a business's sending off (features.ts).
 *
 * Super admin only (platform.sms.manage); every change is audited in the same transaction.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { getTenant, listTenants, tenantNames } from "@/modules/identity/directory";
import { raiseAlert } from "@/modules/admin/alerts";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { asPlatform } from "./access";

type Meta = { ip: string; userAgent: string };
type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
const fail = (error: string, field?: string): Result<never> => ({ ok: false, error, field });
const meta4 = (m: Meta) => ({ ip: m.ip, userAgent: m.userAgent });

/** The platform-wide rule and every country opened for one business. */
export type TrafficGuard = {
  openToAll: string[];
  spikeMin: number;
  spikeRatio: number;
  opened: { tenantId: string; business: string; country: string; reason: string; openedAt: Date }[];
  /** Businesses with SMS switched on, for the "open a country" picker. */
  businesses: { id: string; name: string }[];
};

/** What the console shows (platform.sms.manage). At most 500 opened countries, newest first. */
export function trafficGuard(actor: Actor): Promise<TrafficGuard> {
  return asPlatform(actor, async (q) => {
    const g = (await q.query<{ open_to_all: string[]; spike_min: number; spike_ratio: number }>(
      "select open_to_all, spike_min, spike_ratio from messaging.traffic_guard")).rows[0];
    const rows = (await q.query<{ tenant_id: string; country: string; reason: string; opened_at: Date }>(
      "select tenant_id::text, country, reason, opened_at from messaging.business_countries order by opened_at desc limit 500")).rows;
    const names = await tenantNames(q, [...new Set(rows.map((r) => r.tenant_id))]);
    const businesses = (await listTenants(q)).filter((x) => x.products?.sms).map((x) => ({ id: x.id, name: x.name }));
    return { businesses, openToAll: g.open_to_all, spikeMin: g.spike_min, spikeRatio: g.spike_ratio,
      opened: rows.map((r) => ({ tenantId: r.tenant_id, business: names.get(r.tenant_id) ?? "A deleted business", country: r.country, reason: r.reason, openedAt: r.opened_at })) };
  });
}

const Country = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Use two-letter country codes, like NG.");

/**
 * Changes the countries open to every business and the spike rule. Opening a country to everyone needs a reason (it
 * lets every sign-in spend there); emptying the list is refused, as no business could send at all. Audited with the
 * before and after.
 */
export function setTrafficGuard(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ openToAll: z.array(Country).min(1, "Keep at least one country open, or nobody can send.").max(250),
    spikeMin: z.number().int().min(20, "Use at least 20 texts an hour.").max(1_000_000),
    spikeRatio: z.number().int().min(2, "Use at least 2 times the usual hour.").max(1000),
    reason: z.string().trim().max(300).optional() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0]?.message ?? "Check the settings.", p.error.issues[0]?.path.join(".")));
  const d = p.data;
  const open = [...new Set(d.openToAll)].sort();
  return asPlatform(actor, async (q) => {
    const before = (await q.query<{ open_to_all: string[]; spike_min: number; spike_ratio: number }>(
      "select open_to_all, spike_min, spike_ratio from messaging.traffic_guard for update")).rows[0];
    const added = open.filter((c) => !before.open_to_all.includes(c));
    if (added.length && (!d.reason || d.reason.length < 3)) return fail("Say why every business may now send there.", "reason");
    await q.query("update messaging.traffic_guard set open_to_all = $1, spike_min = $2, spike_ratio = $3, updated_by = app.current_user_id(), updated_at = now()",
      [open, d.spikeMin, d.spikeRatio]);
    await audit(q, { action: "sms.traffic_guard_set", targetType: "sms_settings", targetId: "traffic_guard", ...meta4(meta),
      metadata: { before, after: { open_to_all: open, spike_min: d.spikeMin, spike_ratio: d.spikeRatio }, reason: d.reason ?? null } });
    return { ok: true, message: "Saved. It applies to the next text.", data: undefined };
  });
}

/** Opens a country for one business (with a reason) or closes it again. Audited. */
export function setBusinessCountry(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ tenantId: z.string().uuid("Choose a business."), country: Country, open: z.boolean(),
    reason: z.string().trim().max(300).optional() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0]?.message ?? "Check the country.", p.error.issues[0]?.path.join(".")));
  const d = p.data;
  if (d.open && (!d.reason || d.reason.length < 3)) return Promise.resolve(fail("Say why this business may send there.", "reason"));
  return asPlatform(actor, async (q) => {
    if (d.open && !(await getTenant(q, d.tenantId))) return fail("We couldn't find that business.", "tenantId");
    const r = d.open
      ? await q.query(`insert into messaging.business_countries(tenant_id, country, reason, opened_by) values ($1, $2, $3, app.current_user_id())
          on conflict do nothing`, [d.tenantId, d.country, d.reason])
      : await q.query("delete from messaging.business_countries where tenant_id = $1 and country = $2", [d.tenantId, d.country]);
    if (!r.rowCount) return { ok: true, message: d.open ? "Already open for this business." : "It wasn't open for this business.", data: undefined };
    await audit(q, { action: d.open ? "sms.business_country_opened" : "sms.business_country_closed", targetType: "tenant", targetId: d.tenantId,
      tenantId: d.tenantId, ...meta4(meta), metadata: { country: d.country, reason: d.reason ?? null } });
    return { ok: true, message: d.open ? `Opened. The business can send to ${d.country} now.` : `Closed. The business can't send to ${d.country} any more.`, data: undefined };
  });
}

/**
 * Scheduled job (about hourly; the database skips runs within 55 minutes of the last): one high alert per business,
 * number range and day for traffic far over its usual hour. Counts and the first 6 digits only, never a number.
 */
export async function checkSmsTrafficSpikes(): Promise<{ alerts: number }> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    await q.query("set local statement_timeout = '20s'");
    const rows = (await q.query<{ tenant_id: string; country: string; prefix: string; last_hour: number; usual_hour: string }>(
      "select tenant_id::text, country, prefix, last_hour, usual_hour::text from messaging.traffic_spikes()")).rows;
    const day = new Date().toISOString().slice(0, 10);
    for (const r of rows) {
      await raiseAlert(q, { kind: "sms", severity: "high", tenantId: r.tenant_id, ref: `sms-spike:${r.tenant_id}:${r.country}:${r.prefix}:${day}`,
        label: "SMS traffic spike",
        summary: `A business sent ${r.last_hour} texts to numbers starting +${r.prefix} (${r.country}) in the last hour; it sent about ${Number(r.usual_hour)} an hour there over the day before. This can be SMS pumping. To stop it, block the country on Console → SMS → Countries or switch the business's sending off under Features.` });
    }
    return { alerts: rows.length };
  });
}
