/**
 * Numbers that never receive texts (owner, 20 Dec 2026, migration 0094): the super admin's list, the rules that learn
 * it, the per-business switch with its charging choice, and the savings report.
 *
 * The owner's words: a business sending to 2 million numbers four times a month wastes texts on numbers that are
 * discontinued or blocked; "if they didn't deliver in the past, we don't submit it ... If the number is blocked, we
 * don't submit it", and charging for the skipped texts is a choice per business ("for some clients we charge them,
 * for some clients we don't"), so a bank can be shown the saving.
 *
 * Kept apart from index.ts because it is its own feature with its own tables, and every write here is the super
 * admin's (platform.sms.manage) apart from the business's read-only savings figure. The database keeps full numbers
 * out of the app's reach: lists come back masked from messaging.reach_list, and one number is looked up only when the
 * super admin types it. The check itself runs inside messaging.gw_accept, so no page or action decides what is sent.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/platform/identity";
import { withPlatform, SYSTEM_USER_ID } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { asBusiness, asPlatform } from "./access";
import { getTenant } from "@/platform/identity";
import { normaliseMsisdn } from "./text";
import type { Meta, Result } from "./index";

const uuid = z.string().uuid();
const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });
/** The last three digits hidden: what the audit log and messages say about a number, never the whole of it. */
const masked = (msisdn: string) => `${msisdn.slice(0, -3)}xxx`;

/** Most numbers blocked in one go: one database call, a bounded transaction (messaging.reach_block refuses more). */
export const REACH_BLOCK_MAX = 50_000;
/** Rows per page of the console's list (the database caps it at 100). */
export const REACH_PAGE = 50;

// ---------- The rules and the list ----------

/**
 * When a number counts as unreachable (messaging.reach_settings), and how current the book is. The main rule is a
 * count of failed texts since the number's last delivery (`minFailures`, the owner's "fifth time", 23 Dec 2026); the
 * day and span rules are safeguards so one bad hour on a partner can't list a good number.
 */
export type ReachRules = {
  minFailures: number; minFailureDays: number;
  /** False while the book is being rebuilt from the start (0126): until then only blocked numbers are skipped. */
  rebuilt: boolean; minSpanDays: number; recheckDays: number; countExpired: boolean;
  /** Undelivered codes that count against a number. */
  countedCodes: string[];
  /** When the scheduled check last read delivery results, and up to which finish time. */
  rolledAt: Date | null; rolledTo: Date;
};

/**
 * The book's size by kind, with the rules. `total` is every number a partner was ever given (migration 0126);
 * `delivering` have delivered with no counted failure since.
 */
export type ReachOverview = { total: number; delivering: number; unreachable: number; watching: number; blocked: number; rules: ReachRules };

/** Counts and rules for the console. */
export function reachOverview(actor: Actor): Promise<ReachOverview> {
  return asPlatform(actor, async (q) => {
    const [c] = (await q.query<{ total: string; delivering: string; unreachable: string; watching: string; blocked: string; rolled_at: Date | null; rolled_to: Date }>(
      "select total::text, delivering::text, unreachable::text, watching::text, blocked::text, rolled_at, rolled_to from messaging.reach_counts()")).rows;
    const [s] = (await q.query<{ rebuilt: boolean; min_failures: number; min_failure_days: number; min_span_days: number; recheck_days: number; count_expired: boolean; counted_codes: string[] }>(
      "select rebuilt, min_failures, min_failure_days, min_span_days, recheck_days, count_expired, counted_codes from messaging.reach_settings")).rows;
    return { total: Number(c.total), delivering: Number(c.delivering), unreachable: Number(c.unreachable), watching: Number(c.watching), blocked: Number(c.blocked),
      rules: { rebuilt: s.rebuilt, minFailures: s.min_failures, minFailureDays: s.min_failure_days, minSpanDays: s.min_span_days, recheckDays: s.recheck_days, countExpired: s.count_expired, countedCodes: s.counted_codes,
        rolledAt: c.rolled_at, rolledTo: c.rolled_to } };
  });
}

/** One number in the book. `number` has its last three digits hidden, except in a lookup of a number the admin typed. */
export type ReachEntry = {
  number: string; country: string | null; network: string | null;
  /** Counted failed texts since the last delivery, and on how many different days. */
  failures: number; failureDays: number;
  /** All time: texts delivered, and texts that failed or expired for any reason. */
  deliveredCount: number; failedCount: number; firstSeenAt: Date | null;
  firstFailedAt: Date | null; lastFailedAt: Date | null;
  lastDeliveredAt: Date | null; blocked: boolean; blockNote: string | null; blockedAt: Date | null;
  /**
   * unreachable or blocked: not sent for a checked business; watching: failed, not yet enough to count;
   * delivering: delivered, no counted failure since; seen: given to a partner, no delivery or counted failure yet.
   */
  state: "unreachable" | "blocked" | "watching" | "delivering" | "seen";
};
type RawEntry = { country: string | null; network: string | null; failure_days: number; failures: number; delivered_count: number; failed_count: number;
  first_seen_at: Date | null; first_failed_at: Date | null; last_failed_at: Date | null;
  last_delivered_at: Date | null; blocked: boolean; block_note: string | null; blocked_at: Date | null; state: ReachEntry["state"] };
const toEntry = (number: string, r: RawEntry): ReachEntry => ({ number, country: r.country, network: r.network, failures: r.failures, failureDays: r.failure_days,
  deliveredCount: r.delivered_count, failedCount: r.failed_count, firstSeenAt: r.first_seen_at,
  firstFailedAt: r.first_failed_at, lastFailedAt: r.last_failed_at, lastDeliveredAt: r.last_delivered_at, blocked: r.blocked,
  blockNote: r.block_note, blockedAt: r.blocked_at, state: r.state });

const ListFilter = z.object({
  kind: z.enum(["all", "delivering", "unreachable", "watching", "blocked"]).catch("all"),
  country: z.string().regex(/^[A-Z]{2}$/).optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(10_000).catch(1),
}).strip();
/** The list's filters as they arrive from the page's address; bad values fall back rather than fail. */
export type ReachFilter = { kind?: string; country?: string; page?: string | number };

/** One page of the list, newest first, with whether another page follows. */
export function listReach(actor: Actor, input: ReachFilter = {}): Promise<{ rows: ReachEntry[]; more: boolean; page: number }> {
  return asPlatform(actor, async (q) => {
    const f = ListFilter.parse(input);
    // One extra row says whether there is a next page without counting the whole list.
    const rows = (await q.query<RawEntry & { number_masked: string }>("select * from messaging.reach_list($1, $2, $3, $4)",
      [f.kind, f.country ?? null, (f.page - 1) * REACH_PAGE, REACH_PAGE + 1])).rows;
    return { rows: rows.slice(0, REACH_PAGE).map((r) => toEntry(r.number_masked, r)), more: rows.length > REACH_PAGE, page: f.page };
  });
}

/** Looks one number up. Null when the number isn't valid; `entry` null when no partner was ever given it and it isn't blocked. */
export function lookupNumber(actor: Actor, raw: string): Promise<{ number: string; entry: ReachEntry | null } | null> {
  return asPlatform(actor, async (q) => {
    const n = normaliseMsisdn(String(raw ?? "").slice(0, 40));
    if (!n) return null;
    const [r] = (await q.query<RawEntry>("select * from messaging.reach_lookup($1)", [n])).rows;
    // Reading one person's number history is recorded (S-239), with the number masked like everywhere else.
    await audit(q, { tenantId: null, action: "sms.number_looked_up", targetType: "sms_number", metadata: { number: masked(n), listed: !!r } });
    return { number: n, entry: r ? toEntry(n, r) : null };
  });
}

const Block = z.object({
  numbers: z.string().max(1_200_000, "That's more than 50,000 numbers. Block them in smaller lists."),
  note: z.string().trim().min(1, "Say why these numbers are blocked, so the next person knows.").max(200),
}).strict();

/**
 * Blocks numbers typed or pasted one per line (or separated by commas): never sent to for a checked business. Lines
 * that aren't phone numbers are counted and left out, not refused, so one typo doesn't stop a long list.
 */
export function blockNumbers(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ blocked: number; already: number; invalid: number }>> {
  return asPlatform(actor, async (q) => {
    const p = Block.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the numbers.", p.error.issues[0]?.path.join("."));
    const lines = p.data.numbers.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean);
    const good = new Set<string>();
    let invalid = 0;
    for (const l of lines) { const n = normaliseMsisdn(l); if (n) good.add(n); else invalid++; }
    if (good.size === 0) return fail("None of those are phone numbers. Put one number on each line.", "numbers");
    if (good.size > REACH_BLOCK_MAX) return fail("That's more than 50,000 numbers. Block them in smaller lists.", "numbers");
    const blocked = (await q.query<{ n: number }>("select messaging.reach_block($1::bigint[], $2, $3) n", [[...good], p.data.note, actor.userId])).rows[0].n;
    // Platform-level entry (no business). The numbers themselves stay out of the log: only how many, and one masked
    // example when there is just one.
    await audit(q, { tenantId: null, action: "sms.numbers_blocked", targetType: "sms_number_list", reason: p.data.note, ...meta4(meta),
      metadata: { blocked, already: good.size - blocked, invalid, ...(good.size === 1 ? { number: masked([...good][0]) } : {}) } });
    const what = blocked === 1 ? "1 number blocked" : `${blocked.toLocaleString("en-GB")} numbers blocked`;
    const extra = [good.size - blocked > 0 ? `${(good.size - blocked).toLocaleString("en-GB")} already blocked` : "",
      invalid > 0 ? `${invalid.toLocaleString("en-GB")} lines weren't phone numbers` : ""].filter(Boolean).join(", ");
    return { ok: true, message: `${what}.${extra ? ` ${extra}.` : ""} Businesses checked against the list won't send to them.`,
      data: { blocked, already: good.size - blocked, invalid } };
  });
}

const OneNumber = z.object({
  number: z.string().max(40),
  reason: z.string().trim().min(1, "Say why, so the next person knows.").max(300),
}).strict();

/** Unblocks one number. Its learned failures stay, so it may still be skipped as unreachable. */
export function unblockNumber(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return oneNumber(actor, meta, input, "messaging.reach_unblock", "sms.number_unblocked",
    "Number unblocked. If its texts keep failing it can still be skipped as unreachable.", "That number isn't blocked.");
}

/** Forgets one number's failures, so it is sent to again (a blocked number stays blocked). */
export function forgetNumber(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return oneNumber(actor, meta, input, "messaging.reach_forget", "sms.number_forgotten",
    "Failures forgotten. Texts to this number go out again.", "That number has no failures on record.");
}

async function oneNumber(actor: Actor, meta: Meta, input: unknown, fn: "messaging.reach_unblock" | "messaging.reach_forget", action: string,
  okMessage: string, noneMessage: string): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = OneNumber.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the number.", p.error.issues[0]?.path.join("."));
    const n = normaliseMsisdn(p.data.number);
    if (!n) return fail("That isn't a phone number. Type it with its country code, for example +2348031234567.", "number");
    const changed = (await q.query<{ ok: boolean }>(`select ${fn}($1) ok`, [n])).rows[0].ok;
    if (!changed) return fail(noneMessage, "number");
    await audit(q, { tenantId: null, action, targetType: "sms_number", reason: p.data.reason, ...meta4(meta), metadata: { number: masked(n) } });
    return { ok: true, message: okMessage, data: undefined };
  });
}

const Rules = z.object({
  // The owner's rule (23 Dec 2026): stop after this many failed texts since the last delivery.
  minFailures: z.number().int().min(1, "Use 1 to 100 failed texts.").max(100, "Use 1 to 100 failed texts."),
  minFailureDays: z.number().int().min(1, "Use 1 to 30 days.").max(30, "Use 1 to 30 days."),
  minSpanDays: z.number().int().min(0, "Use 0 to 180 days.").max(180, "Use 0 to 180 days."),
  recheckDays: z.number().int().min(7, "Use 7 to 365 days.").max(365, "Use 7 to 365 days."),
  countExpired: z.boolean(),
  // Undelivered codes that count against a number (S-234): partner report codes (dlr:1) or plain numbers.
  countedCodes: z.array(z.string().trim().regex(/^(dlr:)?\d{1,6}$/, "Write each code like dlr:1.")).min(1, "Keep at least one code.").max(50, "Use at most 50 codes.")
    .transform((c) => [...new Set(c)]),
  reason: z.string().trim().min(1, "Say why the rules change.").max(300),
}).strict().refine((r) => r.minSpanDays < r.recheckDays, { message: "Let numbers through again later than the spread you ask for.", path: ["recheckDays"] });

/** Changes when a number counts as unreachable. Applies to the next text at once: no list is rebuilt. */
export function setReachRules(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = Rules.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the rules.", p.error.issues[0]?.path.join("."));
    const [was] = (await q.query("select min_failures, min_failure_days, min_span_days, recheck_days, count_expired, counted_codes from messaging.reach_settings for update")).rows;
    await q.query("update messaging.reach_settings set min_failure_days = $1, min_span_days = $2, recheck_days = $3, count_expired = $4, counted_codes = $5, updated_by = $6, min_failures = $7, updated_at = now()",
      [p.data.minFailureDays, p.data.minSpanDays, p.data.recheckDays, p.data.countExpired, p.data.countedCodes, actor.userId, p.data.minFailures]);
    const { reason, ...now } = p.data;
    await audit(q, { tenantId: null, action: "sms.reach_rules_set", targetType: "sms_reach_settings", reason, ...meta4(meta), metadata: { was, now } });
    return { ok: true, message: "Rules saved. The next texts are checked with them.", data: undefined };
  });
}

// ---------- Which businesses are checked ----------

/** A business's setting: off (sent to every number), charged (skipped texts charged as usual) or free (the saving is theirs). */
export type ReachMode = "off" | "charged" | "free";
/** A checked business as the console lists it. Names come from the page. */
export type ReachBusiness = { tenantId: string; mode: Exclude<ReachMode, "off">; note: string | null; updatedAt: Date };

/** Every business that is checked against the list. */
export function listReachBusinesses(actor: Actor): Promise<ReachBusiness[]> {
  return asPlatform(actor, async (q) => (await q.query<{ tenant_id: string; charge_skipped: boolean; note: string | null; updated_at: Date }>(
    "select tenant_id::text, charge_skipped, note, updated_at from messaging.reach_businesses order by updated_at desc limit 1000")).rows
    .map((r) => ({ tenantId: r.tenant_id, mode: r.charge_skipped ? "charged" as const : "free" as const, note: r.note, updatedAt: r.updated_at })));
}

const BusinessMode = z.object({
  tenantId: uuid,
  mode: z.enum(["off", "charged", "free"]),
  note: z.string().trim().max(300).optional(),
  reason: z.string().trim().min(1, "Say why, so the change can be traced.").max(300),
}).strict();

/**
 * Turns the check on or off for one business and chooses whether its skipped texts are charged. Takes effect on the
 * next text the gateway accepts. Only the super admin can do this (platform.sms.manage), so no business can give
 * itself free skips.
 */
export function setBusinessReach(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asPlatform(actor, async (q) => {
    const p = BusinessMode.safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the setting.", p.error.issues[0]?.path.join("."));
    const { tenantId, mode, note, reason } = p.data;
    // Through identity's own lookup: messaging never reads identity's tables (module boundaries, S-240).
    if (!(await getTenant(q, tenantId))) return fail("That business wasn't found.");
    const [was] = (await q.query<{ charge_skipped: boolean }>("select charge_skipped from messaging.reach_businesses where tenant_id = $1 for update", [tenantId])).rows;
    const before: ReachMode = !was ? "off" : was.charge_skipped ? "charged" : "free";
    if (mode === "off") await q.query("delete from messaging.reach_businesses where tenant_id = $1", [tenantId]);
    else await q.query(`insert into messaging.reach_businesses(tenant_id, charge_skipped, note, updated_by) values ($1, $2, $3, $4)
      on conflict (tenant_id) do update set charge_skipped = excluded.charge_skipped, note = excluded.note, updated_by = excluded.updated_by, updated_at = now()`,
      [tenantId, mode === "charged", note || null, actor.userId]);
    await audit(q, { tenantId, action: "sms.reach_business_set", targetType: "tenant", targetId: tenantId, reason, ...meta4(meta), metadata: { was: before, now: mode } });
    return { ok: true, data: undefined, message: mode === "off" ? "Check turned off. This business's texts go to every number again."
      : mode === "charged" ? "Check on. Texts to listed numbers aren't sent, and are charged as usual."
        : "Check on. Texts to listed numbers aren't sent, and aren't charged." };
  });
}

/** Skipped texts and money per business over a period (at most 93 days). */
export type ReachSavings = { tenantId: string; skipped: number; parts: number; chargedUcr: number; waivedUcr: number };

const Period = z.object({ from: z.date(), to: z.date() }).refine((p) => p.to > p.from && p.to.getTime() - p.from.getTime() <= 93 * 86_400_000);

/** What checking saved each business (waived) or earned us (charged without a partner fee) in [from, to). */
export function reachSavings(actor: Actor, from: Date, to: Date): Promise<ReachSavings[]> {
  return asPlatform(actor, async (q) => {
    if (!Period.safeParse({ from, to }).success) return [];
    return (await q.query<{ tenant_id: string; skipped: string; parts: string; charged_ucr: string; waived_ucr: string }>(
      "select tenant_id::text, skipped::text, parts::text, charged_ucr::text, waived_ucr::text from messaging.reach_savings($1, $2) order by skipped desc",
      [from, to])).rows.map((r) => ({ tenantId: r.tenant_id, skipped: Number(r.skipped),
      parts: Number(r.parts), chargedUcr: Number(r.charged_ucr), waivedUcr: Number(r.waived_ucr) }));
  });
}

// ---------- What a business sees ----------

/** The signed-in business's own figure: how many texts were skipped and what the free ones saved, over [from, to). */
export type MyReachSavings = { checked: boolean; chargeSkipped: boolean; skipped: number; chargedUcr: number; waivedUcr: number };

/**
 * For the business's own SMS reports (owner and marketing lead, sms.manage): whether it is checked, and its skipped
 * texts in a period of at most 93 days. Only its own messages, through its own row-level security; nothing about the
 * list itself.
 */
export function myReachSavings(actor: Actor, from: Date, to: Date): Promise<MyReachSavings> {
  return asBusiness(actor, "sms.manage", async (q, tenantId) => {
    const [s] = (await q.query<{ checked: boolean; charge_skipped: boolean }>("select checked, charge_skipped from messaging.my_reach_setting()")).rows;
    if (!Period.safeParse({ from, to }).success) return { checked: s.checked, chargeSkipped: s.charge_skipped, skipped: 0, chargedUcr: 0, waivedUcr: 0 };
    const [r] = (await q.query<{ n: string; charged: string; waived: string }>(`select count(*)::text n, coalesce(sum(price_ucr), 0)::text charged,
      coalesce(sum(waived_ucr), 0)::text waived from messaging.messages
      where tenant_id = $1 and accepted_at >= $2 and accepted_at < $3 and status = 'rejected' and error_code like 'skipped:%'`, [tenantId, from, to])).rows;
    return { checked: s.checked, chargeSkipped: s.charge_skipped, skipped: Number(r.n), chargedUcr: Number(r.charged), waivedUcr: Number(r.waived) };
  });
}

// ---------- The scheduled check ----------

/** Messages read per call: a bounded transaction (a few seconds at most). */
const ROLL_BATCH = 50_000;
/** Calls per tick: up to 200,000 finished messages a tick, enough for 20 million a month with ticks every few minutes. */
const ROLL_CALLS = 4;

/**
 * Learns the list from the latest delivery results (messaging.roll_number_reach), in the scheduled check's own system
 * context. Each batch is its own transaction, so a slow batch never holds the others. Returns the messages read.
 */
export async function rollNumberReach(): Promise<number> {
  let read = 0;
  for (let i = 0; i < ROLL_CALLS; i++) {
    const n = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
      await q.query("set local statement_timeout = '30s'");
      return (await q.query<{ n: number }>("select messaging.roll_number_reach($1) n", [ROLL_BATCH])).rows[0].n;
    });
    if (n <= 0) break;
    read += n;
    if (n < ROLL_BATCH) break;
  }
  return read;
}
