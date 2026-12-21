/**
 * Test handsets: catch partners that report "delivered" for texts that never arrive (finding IND-024 G9, migration
 * 0119). We own SIMs on each network, each read by a small forwarding app; the gateway sends each of them a short test
 * text through every partner a few times a day, the app tells us what arrived, and a scheduled check compares that
 * with what the partner reported. A "delivered" that never arrives is a fake, and repeated fakes raise an alert.
 * Kept apart from index.ts because it is its own tables, its own public endpoint and its own console page.
 *
 * Rules: everything here is the super admin's (asPlatform, platform.sms.manage) except the forwarding app's endpoint,
 * which proves itself with the handset's key (stored only as a SHA-256 hash, shown once) and learns nothing back but
 * "matched" or not. Test texts are ours: no business is charged and no business table is touched. Every change is
 * audited in the same transaction; keys never reach the audit log.
 */
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { raiseAlert } from "@/modules/admin/alerts";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { asPlatform } from "./access";
import { normaliseMsisdn } from "./numbers";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

/** The hash stored for a handset's key: the database compares hashes, so a leaked table can't post receipts. */
const keyHash = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");

/** A handset as the console shows it. The key is never read back. */
export type TestHandset = { id: string; label: string; msisdn: string; country: string; network: string; active: boolean; verifiedAt: Date | null; lastSeenAt: Date | null; createdAt: Date };
/** How often and how much we test, set by the super admin. */
export type ProbeSettings = { enabled: boolean; everyHours: number; dailyCap: number; waitMinutes: number; alertFakes: number; senders: string[] };
/** One partner on one network over the last 7 days: test texts sent and what became of them. */
export type ProbeResult = { partnerId: string; partnerName: string; country: string; network: string; sent: number; ok: number; fake: number; wrongSender: number; late: number; lost: number; notSent: number; lastAt: Date };

/** The console page's data: handsets, settings and 7 days of results by partner and network. */
export function testHandsets(actor: Actor): Promise<{ handsets: TestHandset[]; settings: ProbeSettings; results: ProbeResult[] }> {
  return asPlatform(actor, async (q) => {
    const handsets = (await q.query<{ id: string; label: string; msisdn: string; country: string; network: string; active: boolean; verified_at: Date | null; last_seen_at: Date | null; created_at: Date }>(
      "select id::text, label, msisdn::text, country, network, active, verified_at, last_seen_at, created_at from messaging.test_handsets order by country, network, label limit 200")).rows
      .map((r) => ({ id: r.id, label: r.label, msisdn: r.msisdn, country: r.country, network: r.network, active: r.active, verifiedAt: r.verified_at, lastSeenAt: r.last_seen_at, createdAt: r.created_at }));
    const s = (await q.query<{ enabled: boolean; every_hours: number; daily_cap: number; wait_minutes: number; alert_fakes: number; senders: string[] }>(
      "select enabled, every_hours, daily_cap, wait_minutes, alert_fakes, senders from messaging.probe_settings")).rows[0];
    const results = (await q.query<{ partner_id: string; name: string; country: string; network: string; sent: number; ok: number; fake: number; wrong_sender: number; late: number; lost: number; not_sent: number; last_at: Date }>(`
      select p.partner_id::text, pa.name, h.country, h.network, count(*) filter (where p.sent_at is not null)::int sent,
             count(*) filter (where p.verdict = 'ok')::int ok, count(*) filter (where p.verdict = 'fake')::int fake,
             count(*) filter (where p.verdict = 'wrong_sender')::int wrong_sender, count(*) filter (where p.verdict = 'late')::int late,
             count(*) filter (where p.verdict = 'lost')::int lost, count(*) filter (where p.verdict = 'not_sent')::int not_sent, max(p.created_at) last_at
      from messaging.probes p join messaging.test_handsets h on h.id = p.handset_id join messaging.partners pa on pa.id = p.partner_id
      where p.created_at > now() - interval '7 days'
      group by 1, 2, 3, 4 order by count(*) filter (where p.verdict in ('fake', 'wrong_sender')) desc, lost desc, 2, 3, 4 limit 300`)).rows
      .map((r) => ({ partnerId: r.partner_id, partnerName: r.name, country: r.country, network: r.network, sent: r.sent, ok: r.ok, fake: r.fake, wrongSender: r.wrong_sender, late: r.late, lost: r.lost, notSent: r.not_sent, lastAt: r.last_at }));
    return { handsets, settings: { enabled: s.enabled, everyHours: s.every_hours, dailyCap: s.daily_cap, waitMinutes: s.wait_minutes, alertFakes: s.alert_fakes, senders: s.senders }, results };
  });
}

const NewHandset = z.object({
  label: z.string().trim().min(2, "Give the handset a name you'll recognise, for example \u201cMTN SIM 1\u201d.").max(60),
  number: z.string().max(40),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Use the two-letter country code, for example NG."),
  network: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{1,20}$/, "Use the network's short name, for example mtn."),
}).strict();

/**
 * Adds one of our own SIMs as a test handset and returns its key, shown once for the forwarding app. The network must
 * be one we route to in that country, or no partner would ever be tested on it.
 */
export function addTestHandset(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string; key: string }>> {
  return asPlatform(actor, async (q) => {
    const p = NewHandset.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details.", p.error.issues[0]?.path.join("."));
    const msisdn = normaliseMsisdn(p.data.number);
    if (!msisdn) return fail("Enter the SIM's full number with its country code.", "number");
    const routed = (await q.query("select 1 from messaging.routes where tenant_id is null and country = $1 and (network = $2 or network = '*') limit 1", [p.data.country, p.data.network])).rowCount;
    if (!routed) return fail("We don't route to that network in that country yet, so there is nothing to test.", "network");
    // 32 random bytes: long enough that guessing a key is hopeless, short enough to paste into a phone app.
    const key = `th_${randomBytes(32).toString("base64url")}`;
    const row = (await q.query<{ id: string }>(`insert into messaging.test_handsets(label, msisdn, country, network, key_hash, created_by)
      values ($1, $2::bigint, $3, $4, decode($5, 'hex'), $6) on conflict (msisdn) do nothing returning id::text`,
      [p.data.label, msisdn, p.data.country, p.data.network, keyHash(key), actor.userId])).rows[0];
    if (!row) return fail("That number is already a test handset.", "number");
    await audit(q, { action: "sms.test_handset_added", targetType: "sms_test_handset", targetId: row.id, ...meta4(meta),
      metadata: { label: p.data.label, country: p.data.country, network: p.data.network, number: `…${msisdn.slice(-4)}` } });
    return done("Handset added. It gets one test text a day until one comes back through its app (so we know the SIM is ours). Copy its key into the forwarding app now: it won't be shown again.", { id: row.id, key });
  });
}

/** Switches a handset off (no more test texts) or on again, or gives it a new key (the old one stops at once). */
export function changeTestHandset(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ key: string | null }>> {
  return asPlatform(actor, async (q) => {
    const p = z.object({ id: z.string().uuid(), active: z.boolean().optional(), newKey: z.literal(true).optional() }).strict().safeParse(input);
    if (!p.success || (p.data.active === undefined && !p.data.newKey)) return fail("Choose what to change.");
    const key = p.data.newKey ? `th_${randomBytes(32).toString("base64url")}` : null;
    const r = await q.query(`update messaging.test_handsets set active = coalesce($2, active), key_hash = coalesce(decode($3, 'hex'), key_hash) where id = $1`,
      [p.data.id, p.data.active ?? null, key ? keyHash(key) : null]);
    if (!r.rowCount) return fail("That handset wasn't found.");
    await audit(q, { action: "sms.test_handset_changed", targetType: "sms_test_handset", targetId: p.data.id, ...meta4(meta),
      metadata: { active: p.data.active ?? null, newKey: !!key } });
    return done(key ? "New key made. Copy it into the forwarding app now: it won't be shown again." : p.data.active ? "Handset switched on." : "Handset switched off.", { key });
  });
}

const Settings = z.object({
  enabled: z.boolean(), everyHours: z.number().int().min(1).max(168), dailyCap: z.number().int().min(1).max(5000),
  waitMinutes: z.number().int().min(5).max(240), alertFakes: z.number().int().min(1).max(50),
  senders: z.array(z.string().trim().regex(/^[A-Za-z0-9 ]{2,11}$/)).min(1).max(5),
}).strict();

/** Sets whether test texts go, how often each partner and network is tried, the daily cap and the alert level. */
export function setProbeSettings(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = Settings.safeParse(input);
    if (!p.success) return p.error.issues[0]?.path[0] === "senders"
      ? fail("Give 1 to 5 sender names of 2 to 11 letters, digits or spaces that the partners carry for us.", "senders")
      : fail("Check the numbers: every 1 to 168 hours, 1 to 5,000 a day, a wait of 5 to 240 minutes and 1 to 50 fakes.");
    const d = p.data;
    await q.query(`update messaging.probe_settings set enabled = $1, every_hours = $2, daily_cap = $3, wait_minutes = $4, alert_fakes = $5,
      senders = $7, updated_by = $6, updated_at = now()`, [d.enabled, d.everyHours, d.dailyCap, d.waitMinutes, d.alertFakes, actor.userId, [...new Set(d.senders)]]);
    await audit(q, { action: "sms.probe_settings_set", targetType: "sms_probe_settings", targetId: null, ...meta4(meta), metadata: d });
    return done(d.enabled ? "Saved. Test texts go out at the next check." : "Saved. Test texts are off.", undefined);
  });
}

/**
 * The forwarding app's report that a handset received a text, with the sender it showed when the app can read it.
 * True when it matched one of our test texts. The key is hashed before it reaches the database; a wrong key and an
 * unrelated text look the same from outside. Malformed keys are refused before any database work (S-381).
 */
export async function recordHandsetText(key: string, text: string, from?: string | null): Promise<boolean> {
  if (!/^th_[A-Za-z0-9_-]{43}$/.test(key) || typeof text !== "string" || text.length > 1600) return false;
  const sender = typeof from === "string" ? from.slice(0, 20) : null;
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) =>
    (await q.query<{ ok: boolean }>("select messaging.probe_received($1, $2, $3) ok", [keyHash(key), text, sender])).rows[0].ok);
}

/** Wrong keys in a day at the handsets' address that raise an alert (S-381): the apps never send one, so many is someone guessing. */
export const HANDSET_KEY_MISS_ALERT = 50;

/**
 * Scheduled check (jobs route): gives finished test texts their verdict and raises one high alert a day for each
 * partner and network whose fakes reached the alert level. The alert names the partner: alerts are console-only.
 */
export async function checkSmsProbes(): Promise<{ alerts: number }> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    await q.query("set local statement_timeout = '20s'");
    const rows = (await q.query<{ partner_id: string; partner_name: string; country: string; network: string; fakes: number }>(
      "select partner_id::text, partner_name, country, network, fakes from messaging.judge_probes()")).rows;
    const day = new Date().toISOString().slice(0, 10);
    let alerts = 0;
    for (const r of rows) {
      if (await raiseAlert(q, { kind: "sms", severity: "high", ref: `sms-fake-dlr:${r.partner_id}:${r.country}:${r.network}:${day}`, label: "SMS fake delivery reports",
        summary: `${r.partner_name.slice(0, 60)} said ${r.fakes} test texts to ${r.network} (${r.country}) were delivered in the last day, but our handset never got them or got them under another sender. Businesses may be paying for texts that don't arrive. Pause or demote it on Console → SMS → Partners.` })) alerts++;
    }
    const misses = (await q.query<{ n: number }>("select n from messaging.handset_key_misses where day = current_date")).rows[0]?.n ?? 0;
    if (misses >= HANDSET_KEY_MISS_ALERT && await raiseAlert(q, { kind: "sms", severity: "medium", ref: `sms-handset-keys:${day}`, label: "Wrong test handset keys",
      summary: `${misses} requests with a wrong key reached the test handsets' address today. Someone may be guessing keys. Give the handsets new keys on Console → SMS → Test handsets if this keeps up.` })) alerts++;
    return { alerts };
  });
}
