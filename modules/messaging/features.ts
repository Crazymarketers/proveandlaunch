/**
 * SMS feature switches per business (BetaSMS spec phase 3b, migration 0098): the super admin can switch single SMS
 * features off for one business, for example the HTTP API for a business that misused it, or top-ups for a business
 * that must buy through a person. Everything is on unless switched off, so no business changes when this ships.
 *
 * Each feature is refused on the server where it starts (featureRefusal, called by the actions in this module), and
 * the HTTP API and SMPP are also refused by the gateway's own database functions (gw_api_key, gw_login, gw_accept), so a
 * key or bind already in use stops at once.
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import type { Actor } from "@/modules/identity/permissions";
import { getTenant, listTenants } from "@/modules/identity/directory";
import { audit } from "@/shared/security/audit";
import { asBusiness, asPlatform } from "./access";
import type { Meta, Result } from "./index";

/** Features the super admin can switch off. Same list as the check on messaging.business_features.off. */
export const SMS_FEATURES = ["web", "api", "smpp", "address_book", "repeats", "scheduling", "webhooks", "exports", "top_up", "voice", "email", "bills", "ussd"] as const;
/** One feature. */
export type SmsFeature = (typeof SMS_FEATURES)[number];
/** What each feature is, in the console's words. */
export const FEATURE_LABELS: Record<SmsFeature, string> = {
  web: "Send campaigns from the site",
  api: "HTTP API (keys stop at once)",
  smpp: "SMPP (binds stop at once)",
  address_book: "Address book",
  repeats: "Repeat sends",
  scheduling: "Scheduled sends from the site",
  webhooks: "Delivery report webhook",
  exports: "Report and wallet downloads",
  top_up: "Top up on the site",
  voice: "Voice SMS (calls stop at once)",
  email: "Email newsletters (sending stops at once)",
  bills: "Airtime and bills (purchases stop at once)",
  ussd: "USSD menus (dials stop at once)",
};
/** What the business is told when it reaches a switched-off feature. Never blames them; says what to do. */
const REFUSAL: Record<SmsFeature, string> = {
  web: "Sending campaigns from the site is switched off for your business. Contact us to turn it back on.",
  api: "The HTTP API is switched off for your business. Contact us to turn it back on.",
  smpp: "SMPP is switched off for your business. Contact us to turn it back on.",
  address_book: "The address book is switched off for your business. Add numbers to the campaign directly, or contact us.",
  repeats: "Repeat sends are switched off for your business. Send it once, or contact us.",
  scheduling: "Scheduled sends are switched off for your business. Send it now, or contact us.",
  webhooks: "The delivery report webhook is switched off for your business. Contact us to turn it back on.",
  exports: "Downloads are switched off for your business. Contact us to turn them back on.",
  top_up: "Topping up on the site is switched off for your business. Contact us to buy credits.",
  voice: "Voice SMS is switched off for your business. Contact us to turn it back on.",
  email: "Email newsletters are switched off for your business. Contact us to turn them back on.",
  bills: "Airtime and bills are switched off for your business. Contact us to turn them back on.",
  ussd: "USSD menus are switched off for your business. Contact us to turn them back on.",
};

/** Thrown by a download when its feature is off; the route answers 403 with the message. */
export class FeatureOff extends Error {}

/** Throws FeatureOff when the feature is off for the business. For routes that return files rather than a Result. */
export async function assertFeature(q: Queryable, tenantId: string, f: SmsFeature): Promise<void> {
  const off = await featureRefusal(q, tenantId, f);
  if (off) throw new FeatureOff(off);
}

/** The features switched off for a business (empty: everything on). Platform transactions only (the table is platform-only). */
export async function featuresOff(q: Queryable, tenantId: string): Promise<SmsFeature[]> {
  return ((await q.query<{ off: SmsFeature[] }>("select off from messaging.business_features where tenant_id = $1", [tenantId])).rows[0]?.off) ?? [];
}

/** Null when the feature is on for the business, else the message to show. Takes the caller's transaction. */
export async function featureRefusal(q: Queryable, tenantId: string, f: SmsFeature): Promise<string | null> {
  const on = (await q.query<{ is_on: boolean }>("select messaging.feature_on($1, $2) is_on", [tenantId, f])).rows[0].is_on;
  return on ? null : REFUSAL[f];
}

/**
 * The features switched off for the business the transaction runs in (definer function: the table itself is
 * platform-only, because its note is the staff's own, finding S-280).
 */
export async function myOff(q: Queryable): Promise<SmsFeature[]> {
  return (await q.query<{ off: SmsFeature[] }>("select messaging.my_features_off() off")).rows[0].off;
}

/** The features switched off for the actor's business, so the SMS screens can hide what won't work. */
export function myFeaturesOff(actor: Actor): Promise<SmsFeature[]> {
  return asBusiness(actor, "sms.send", (q) => myOff(q));
}

/** One business on the console's Feature switches page. */
export type BusinessFeatures = { tenantId: string; name: string; off: SmsFeature[]; note: string | null; updatedAt: Date | null };

/** Every business with SMS and what is switched off for it (platform.sms.manage). */
export function businessFeatures(actor: Actor): Promise<BusinessFeatures[]> {
  return asPlatform(actor, async (q) => {
    const rows = new Map((await q.query("select tenant_id::text, off, note, updated_at from messaging.business_features")).rows.map((r) => [r.tenant_id, r]));
    return (await listTenants(q)).filter((t) => t.products?.sms || rows.has(t.id)).map((t) => {
      const r = rows.get(t.id);
      return { tenantId: t.id, name: t.name, off: r?.off ?? [], note: r?.note ?? null, updatedAt: r?.updated_at ?? null };
    });
  });
}

const SetFeatures = z.object({
  tenantId: z.string().uuid("Choose a business."),
  off: z.array(z.enum(SMS_FEATURES)).max(SMS_FEATURES.length),
  note: z.string().trim().max(500, "Keep the note under 500 characters."),
}).strict();

/**
 * Saves which features are off for one business (platform.sms.manage). Switching something off needs a note (why, for
 * the next person who looks); the change goes in the platform's audit log and the business's own.
 */
export function setBusinessFeatures(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = SetFeatures.safeParse(input);
    if (!p.success) return { ok: false, error: p.error.issues[0]?.message ?? "Check the details and try again.", field: p.error.issues[0]?.path.join(".") };
    const off = SMS_FEATURES.filter((f) => p.data.off.includes(f));
    const was = await featuresOff(q, p.data.tenantId);
    const newlyOff = off.filter((f) => !was.includes(f));
    if (newlyOff.length && !p.data.note) return { ok: false, error: "Say why you’re switching it off, for the next person who looks.", field: "note" };
    if (!(await getTenant(q, p.data.tenantId))) return { ok: false, error: "That business no longer exists." };
    await q.query(`insert into messaging.business_features(tenant_id, off, note, updated_by) values ($1,$2,$3,$4)
      on conflict (tenant_id) do update set off = excluded.off, note = excluded.note, updated_by = excluded.updated_by, updated_at = now()`,
      [p.data.tenantId, off, p.data.note || null, actor.userId]);
    const label = off.length ? `SMS features off: ${off.map((f) => FEATURE_LABELS[f]).join(", ")}` : "All SMS features on";
    const entry = { action: "sms.features_changed", targetType: "tenant", targetId: p.data.tenantId, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { label, before: was, after: off } };
    await audit(q, entry);
    await audit(q, { ...entry, tenantId: p.data.tenantId });
    return { ok: true, message: "Saved. It applies at once.", data: undefined };
  });
}
