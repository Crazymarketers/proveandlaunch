/**
 * Country rules from the SMS industry research (docs/industry/sms/RULES.md, checked 21 Dec 2026; migration 0108).
 * Owner, 21 Dec 2026: "You have permission to update anything ... keep running until everything is built."
 *
 *  - Promotion hours per country and weekday (IND-019): the gateway holds marketing until the country's next opening
 *    time. Nigeria 08:00-20:00, South Africa weekdays 08:00-20:00 and Saturdays 09:00-13:00; the super admin changes
 *    them on Console → SMS → Countries.
 *  - Blocked countries (IND-021): texts there are refused before anything is charged. The US and Canada start blocked
 *    (carriers drop texts from unregistered senders).
 *  - Sender names (IND-022, Ofcom 2026 and the MEF registry): generic names ("Info", "Customer Service") are refused
 *    when asked for, and a name that only looks like another business's protected name can't be approved.
 *
 * Platform-only tables; every change is audited in the same transaction.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/platform/identity";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { asPlatform } from "./access";

type Meta = { ip: string; userAgent: string };
type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
const fail = (error: string, field?: string): Result<never> => ({ ok: false, error, field });
const meta4 = (m: Meta) => ({ ip: m.ip, userAgent: m.userAgent });
const country = z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z]{2}$/, "Use a two-letter country code, like NG."));
const clock = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "Use 24-hour time, like 08:00.");

/** One country's promotion hours, one entry per open weekday (1 = Monday, 7 = Sunday). */
export type PromoHours = { country: string; zone: string; days: { day: number; opens: string; closes: string }[] };
/** A country we don't send to, and why. */
export type BlockedCountry = { country: string; reason: string; blockedAt: Date };

/** Every country's promotion hours and every blocked country (super admin). */
export function countryRules(actor: Actor): Promise<{ hours: PromoHours[]; blocked: BlockedCountry[] }> {
  return asPlatform(actor, async (q) => {
    const rows = (await q.query<{ country: string; zone: string; day: number; opens: string; closes: string }>(
      "select country, zone, day, to_char(opens, 'HH24:MI') opens, to_char(closes, 'HH24:MI') closes from messaging.promo_hours order by country, day")).rows;
    const hours = new Map<string, PromoHours>();
    for (const r of rows) {
      const h = hours.get(r.country) ?? { country: r.country, zone: r.zone, days: [] };
      h.days.push({ day: r.day, opens: r.opens, closes: r.closes });
      hours.set(r.country, h);
    }
    const blocked = (await q.query<{ country: string; reason: string; blocked_at: Date }>(
      "select country, reason, blocked_at from messaging.country_blocks order by country")).rows
      .map((b) => ({ country: b.country, reason: b.reason, blockedAt: b.blocked_at }));
    return { hours: [...hours.values()], blocked };
  });
}

const HoursIn = z.object({
  country,
  zone: z.string().trim().max(60),
  // No days: the country has no promotion hours (marketing goes at once).
  /** Needed to remove every day of a country's hours (S-357): those hours are usually a legal rule. */
  reason: z.string().trim().min(3).max(300).optional(),
  days: z.array(z.object({ day: z.number().int().min(1).max(7), opens: clock, closes: clock })
    .refine((d) => d.closes > d.opens, { message: "Closing time must be after opening time.", path: ["closes"] })).max(7)
    .refine((ds) => new Set(ds.map((d) => d.day)).size === ds.length, "Each weekday once."),
}).strict();

/**
 * Sets one country's promotion hours, replacing what it had. The time zone is checked here and again by the database
 * (trigger promo_hours_zone), so the gateway never loads one it can't read.
 */
export function setPromoHours(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = HoursIn.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the hours.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    if (d.days.length && !validZone(d.zone)) return fail("Use a time zone like Africa/Lagos.", "zone");
    if (!d.days.length && !d.reason) return fail("Say why these hours are being removed: they are usually the law there.", "reason");
    const was = (await q.query("select day, to_char(opens, 'HH24:MI') opens, to_char(closes, 'HH24:MI') closes, zone from messaging.promo_hours where country = $1 order by day", [d.country])).rows;
    await q.query("delete from messaging.promo_hours where country = $1", [d.country]);
    for (const x of d.days)
      await q.query("insert into messaging.promo_hours(country, zone, day, opens, closes, updated_by) values ($1,$2,$3,$4,$5,$6)",
        [d.country, d.zone, x.day, x.opens, x.closes, actor.userId]);
    await audit(q, { action: "sms.promo_hours_set", targetType: "sms_settings", targetId: d.country, ...meta4(meta),
      metadata: { was, now: { zone: d.zone, days: d.days }, reason: d.reason ?? null } });
    return { ok: true, message: d.days.length ? "Promotion hours saved. The gateway uses them within a minute." : "Hours removed: promotions go at once there.", data: undefined };
  });
}

/** Blocks or opens a country (super admin), with a reason when blocking. Audited. */
export function setCountryBlocked(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ country, blocked: z.boolean(), reason: z.string().trim().min(3, "Say why, in a few words.").max(300).optional() }).strict()
      .refine((x) => !x.blocked || x.reason, { message: "Say why, in a few words.", path: ["reason"] }).safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the country.", p.error.issues[0]?.path.join("."));
    const d = p.data;
    const was = (await q.query<{ reason: string }>("select reason from messaging.country_blocks where country = $1 for update", [d.country])).rows[0] ?? null;
    // Nothing to change, nothing to record (S-358): the audit only ever says what really happened.
    if ((!d.blocked && !was) || (d.blocked && was?.reason === d.reason))
      return { ok: true, message: d.blocked ? `${d.country} is already blocked.` : `${d.country} isn't blocked.`, data: undefined };
    if (d.blocked) {
      await q.query(`insert into messaging.country_blocks(country, reason, blocked_by) values ($1,$2,$3)
        on conflict (country) do update set reason = excluded.reason, blocked_by = excluded.blocked_by, blocked_at = now()`, [d.country, d.reason, actor.userId]);
    } else {
      await q.query("delete from messaging.country_blocks where country = $1", [d.country]);
    }
    await audit(q, { action: d.blocked ? "sms.country_blocked" : "sms.country_opened", targetType: "sms_settings", targetId: d.country, ...meta4(meta),
      metadata: { wasBlocked: !!was, reasonBefore: was?.reason ?? null, reason: d.reason ?? null } });
    return { ok: true, message: d.blocked ? `${d.country} blocked. Texts there are refused within a minute.` : `${d.country} opened. Check its prices and partners before anyone sends.`, data: undefined };
  });
}

function validZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return /^[A-Za-z]+(\/[A-Za-z0-9_+-]+){1,2}$/.test(zone); } catch { return false; }
}

/**
 * Sender names nobody may register (Ofcom's 2026 sender ID rules, MEF registry practice): generic words that let
 * anyone pass as a bank, a network or a public service. Compared after the look-alike mapping below, as whole names.
 */
export const GENERIC_SENDERS = new Set(["info", "alert", "alerts", "notice", "notify", "sms", "verify", "verification", "otp", "code",
  "security", "secure", "bank", "support", "help", "helpdesk", "service", "customerservice", "customercare", "admin", "account",
  "accounts", "billing", "payment", "payments", "refund", "delivery", "update", "updates", "noreply", "donotreply", "government",
  "police", "tax", "customs", "court", "nhs", "hmrc", "ncc", "cbn", "efcc", "firs"]);

/** Lower case, letters and digits only, with the usual look-alike swaps (0 for o, 1 for l, 5 for s ...). */
export function senderKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "")
    // Single swaps first ("i", "l" and "1" read as one symbol, S-354), then two letters that pass for one, so
    // "BarcIays" becomes "barclays" before "cl" becomes "d", the same key as the real name (S-415).
    .replace(/0/g, "o").replace(/[1i]/g, "l").replace(/3/g, "e").replace(/4/g, "a").replace(/5/g, "s").replace(/7/g, "t").replace(/8/g, "b")
    .replace(/2/g, "z").replace(/[69]/g, "g")
    .replace(/rn/g, "m").replace(/vv/g, "w").replace(/cl/g, "d");
}

// Authorities and networks nobody else may name themselves after, even inside a longer name (S-359).
const AUTHORITIES = ["police", "government", "customs", "court", "hmrc", "ncc", "cbn", "efcc", "firs", "nhs", "mtn", "airtel", "glo", "9mobile"];
const GENERIC_KEYS = [...GENERIC_SENDERS].map(senderKey).sort((a, b) => b.length - a.length);

/** Whether [key] is made only of generic words ("InfoAlert", "Bank-Alert"). */
function onlyGeneric(key: string): boolean {
  if (!key) return true;
  return GENERIC_KEYS.some((g) => key.startsWith(g) && onlyGeneric(key.slice(g.length)));
}

/**
 * Why a business can't ask for (or be approved for) [sender], or null. Number senders (digits only) are never
 * generic. Checked on request and again on approval, so names asked for before this rule are caught too.
 */
export function genericSenderProblem(sender: string): string | null {
  if (/^[0-9]+$/.test(sender.trim())) return null;
  const key = senderKey(sender);
  if (onlyGeneric(key)) return "That name could belong to anyone, so networks refuse it. Use your business or brand name.";
  // Long names anywhere in the name; short ones (MTN, CBN) only as a word of their own, so "GlobalBank" isn't "Glo".
  const words = sender.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(senderKey);
  if (AUTHORITIES.some((a) => { const k = senderKey(a); return k.length >= 4 ? key.includes(k) : words.includes(k) || key === k; })) return "That name uses an authority's or a network's name, which networks refuse. Use your business or brand name.";
  return null;
}

/**
 * Another business's protected sender name that [sender] is or only looks like (for example "0fcom" for "ofcom"), or null.
 * Checked when the super admin approves, since businesses can't read the protected list.
 */
export async function lookalikeOfProtected(q: Queryable, sender: string, tenantId: string): Promise<string | null> {
  const key = senderKey(sender);
  const rows = (await q.query<{ sender_lower: string; owner_tenant_id: string | null }>(
    "select sender_lower, owner_tenant_id from messaging.protected_senders")).rows;
  // Contains, not equals (S-354): "0fcomNG" still looks like "ofcom". Names under 4 letters only match whole.
  const hit = rows.find((r) => {
    if (r.owner_tenant_id === tenantId) return false;
    const k = senderKey(r.sender_lower);
    return k.length >= 4 ? key.includes(k) : key === k;
  });
  return hit?.sender_lower ?? null;
}
