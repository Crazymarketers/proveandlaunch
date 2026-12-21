/**
 * Number lookups (HLR / MNP, finding IND-024 G10, migration 0120): which network a number is on today, so the gateway
 * routes numbers that moved network down their real network's route. A scheduled job looks up the numbers waiting in
 * campaigns through a lookup partner, within the super admin's daily cap, and keeps each answer for 30 days; the
 * gateway loads the moved ones. Kept apart from index.ts because it is its own tables, job and console page.
 *
 * Rules: the super admin's (asPlatform, platform.sms.manage). Lookups are ours: no business is charged, no business
 * sees them, and what a business pays stays the price for the number's prefix. Settings changes are audited in the
 * same transaction; the job logs counts only, never a number.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { raiseAlert } from "@/modules/admin/alerts";
import { LOOKUP_BATCH, lookupNumbers } from "@/modules/integrations";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { asPlatform } from "./access";
import { numberPlace } from "./numbers";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

/** Numbers looked up in one scheduled run at most: a few partner calls, so the job stays short. */
export const LOOKUPS_PER_RUN = 500;

/**
 * Countries numbers can be looked up for: their calling code and the networks we route to there. A partner's answer
 * naming any other network is stored as unknown (S-389), so a number never goes down a route we didn't choose; a
 * country is added here when its prefixes are known to numberPlace (S-393).
 */
export const LOOKUP_COUNTRIES: Readonly<Record<string, { code: string; networks: readonly string[] }>> = {
  NG: { code: "234", networks: ["mtn", "airtel", "glo", "9mobile"] },
};

/** The super admin's lookup settings. */
export type LookupSettings = { enabled: boolean; countries: string[]; dailyCap: number; keepDays: number };
/** Moves seen in the answers still kept: from the prefix's network to the real one. */
export type LookupMove = { country: string; from: string; to: string; numbers: number };
/** The console page's data. */
export type LookupConsole = { settings: LookupSettings; today: number; kept: number; moved: number; unknown: number; moves: LookupMove[] };

/** Settings, today's count and what the kept answers show (counts only, never a number). */
export function lookupConsole(actor: Actor): Promise<LookupConsole> {
  return asPlatform(actor, async (q) => {
    const s = (await q.query<{ enabled: boolean; countries: string[]; daily_cap: number; keep_days: number }>(
      "select enabled, countries, daily_cap, keep_days from messaging.lookup_settings")).rows[0];
    const c = (await q.query<{ today: number; kept: number; moved: number; unknown: number }>(`
      select (select case when day = current_date then day_count else 0 end from messaging.lookup_settings) today,
             count(*) filter (where expires_at > now())::int kept,
             count(*) filter (where moved and expires_at > now())::int moved,
             count(*) filter (where network is null and expires_at > now())::int unknown
      from messaging.number_networks`)).rows[0];
    const moves = (await q.query<{ country: string; prefix_network: string; network: string; n: number }>(`
      select country, prefix_network, network, count(*)::int n from messaging.number_networks
      where moved and expires_at > now() group by 1, 2, 3 order by n desc limit 30`)).rows
      .map((r) => ({ country: r.country, from: r.prefix_network, to: r.network, numbers: r.n }));
    return { settings: { enabled: s.enabled, countries: s.countries, dailyCap: s.daily_cap, keepDays: s.keep_days }, ...c, moves };
  });
}

const Settings = z.object({
  enabled: z.boolean(),
  countries: z.array(z.string().trim().toUpperCase().refine((c) => c in LOOKUP_COUNTRIES)).min(1).max(50),
  dailyCap: z.number().int().min(1).max(1_000_000),
  keepDays: z.number().int().min(1).max(30),
}).strict();

/** Switches lookups on or off and sets the countries, the daily cap and how long an answer is kept. */
export function setLookupSettings(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = Settings.safeParse(input);
    if (!p.success) return p.error.issues[0]?.path[0] === "countries"
      ? fail(`Lookups work for ${Object.keys(LOOKUP_COUNTRIES).join(", ")} so far.`, "countries")
      : fail("Check the numbers: 1 to 1,000,000 lookups a day, answers kept 1 to 30 days.");
    const d = { ...p.data, countries: [...new Set(p.data.countries)] };
    await q.query("update messaging.lookup_settings set enabled = $1, countries = $2, daily_cap = $3, keep_days = $4, updated_by = $5, updated_at = now()",
      [d.enabled, d.countries, d.dailyCap, d.keepDays, actor.userId]);
    await audit(q, { action: "sms.lookup_settings_set", targetType: "sms_lookup_settings", targetId: null, ...meta4(meta), metadata: d });
    return { ok: true, message: d.enabled ? "Saved. Numbers waiting in campaigns are looked up from the next check." : "Saved. Number lookups are off.", data: undefined };
  });
}

/**
 * Scheduled check (jobs route): drops expired answers, then looks up numbers waiting in campaigns, within the day's
 * cap and the countries chosen, and keeps the answers. One run at a time (a 5-minute lease), and each partner call is
 * counted against the day's cap before it is made, so overlapping runs never pay twice or pass the cap (S-390). When
 * lookups are on but no partner answers, raises one alert a day naming the cause (S-395); routing carries on by
 * prefix, as before.
 */
export async function checkNumberLookups(): Promise<{ looked: number; moved: number }> {
  const plan = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    await q.query("set local statement_timeout = '20s'");
    await q.query("delete from messaging.number_networks where expires_at < now()");
    const s = (await q.query<{ countries: string[]; keep_days: number }>(`
      update messaging.lookup_settings set run_until = now() + interval '5 minutes'
      where enabled and (run_until is null or run_until < now()) returning countries, keep_days`)).rows[0];
    if (!s) return null;
    const known = s.countries.filter((c) => c in LOOKUP_COUNTRIES);
    const want = known.length ? (await q.query<{ msisdn: string }>("select msisdn::text from messaging.lookup_candidates($1, $2)",
      [LOOKUPS_PER_RUN, known.map((c) => LOOKUP_COUNTRIES[c].code)])).rows.map((r) => r.msisdn) : [];
    return { want, keepDays: s.keep_days };
  });
  if (!plan) return { looked: 0, moved: 0 };
  let looked = 0, moved = 0;
  try {
    for (let i = 0; i < plan.want.length; i += LOOKUP_BATCH) {
      const batch = plan.want.slice(i, i + LOOKUP_BATCH);
      // One short transaction per partner call, so a slow partner never holds a long one.
      const out = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
        // Counted before the call, and only while the day's cap has room for the whole batch.
        const room = (await q.query(`update messaging.lookup_settings
          set day_count = case when day = current_date then day_count + $1 else $1 end, day = current_date
          where (case when day = current_date then day_count else 0 end) + $1 <= daily_cap returning 1`, [batch.length])).rowCount;
        if (!room) return null;
        const answers = await lookupNumbers(q, batch);
        if (answers === "none" || answers === "failed") {
          const day = new Date().toISOString().slice(0, 10);
          await raiseAlert(q, answers === "none"
            ? { kind: "sms", severity: "medium", ref: `sms-lookup-none:${day}`, label: "SMS number lookups",
                summary: "Number lookups are on, but no lookup partner is switched on, so moved numbers still go by their prefix. Switch one on in Console → Integrations, or turn lookups off on Console → SMS → Number lookups." }
            : { kind: "sms", severity: "medium", ref: `sms-lookup-failed:${day}`, label: "SMS number lookups",
                summary: "Number lookups are on, but every lookup partner failed to answer, so moved numbers still go by their prefix. Check the partners' status and keys on Console → Integrations." });
          return null;
        }
        const rows = answers.map((a) => {
          const place = numberPlace(a.msisdn);
          // Only networks we route to in that country (S-389); anything else is unknown and keeps the prefix.
          const net = a.network && LOOKUP_COUNTRIES[place.country]?.networks.includes(a.network) ? a.network : null;
          return { m: a.msisdn, place, net };
        });
        await q.query(`insert into messaging.number_networks(msisdn, country, prefix_network, network, looked_up_at, expires_at)
          select x.m::bigint, x.c, x.p, x.n, now(), now() + make_interval(days => $5)
          from unnest($1::text[], $2::text[], $3::text[], $4::text[]) x(m, c, p, n)
          on conflict (msisdn) do update set country = excluded.country, prefix_network = excluded.prefix_network, network = excluded.network,
            looked_up_at = excluded.looked_up_at, expires_at = excluded.expires_at`,
          [rows.map((r) => r.m), rows.map((r) => r.place.country), rows.map((r) => r.place.network), rows.map((r) => r.net), plan.keepDays]);
        return { looked: rows.length, moved: rows.filter((r) => r.net && r.net !== r.place.network).length };
      });
      if (!out) break;
      looked += out.looked; moved += out.moved;
    }
  } finally {
    await withPlatform({ userId: SYSTEM_USER_ID }, (q) => q.query("update messaging.lookup_settings set run_until = null"));
  }
  return { looked, moved };
}
