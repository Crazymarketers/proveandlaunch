import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Client } from "pg";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { PLATFORM_ACTOR, asOwner, makeTenant } from "../../../../tests/helpers/fixtures";
import { withPlatform, withTenant } from "@/shared/db/tenant";

/*
 * Numbers that never receive texts (owner, 20 Dec 2026, migration 0094): the platform learns them from every
 * business's delivery results, the super admin can block numbers by hand, and for the businesses the super admin
 * turns it on for, a listed number is accepted but never queued for a partner, charged or free as the super admin
 * chose. Database-level tests: the check inside gw_accept, the learning roll-up, and who may read or change the list.
 */

const SMS = { prove: true, launch: true, run: false, sms: true };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

/** A Nigerian number nobody else in this run uses. */
const number = () => `23480${randomInt(10_000_000, 99_999_999)}`;
const PRICE = 1_500_000; // 1.5 credits a part, in micro-credits

let partner: string;
/** Makes a business that can text, with credits, a price and an API key; returns the business and its key. */
async function business(credits = 100): Promise<{ t: string; key: string }> {
  const t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  await db("insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, 'ShopNG', 'NG', 'approved')", [t]);
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', $2)", [t, PRICE]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, $2, 'test top-up', 'purchase', null)", [t, credits]);
  const key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode, classes) values ($1, 'k', $2, $3, 'live', '{marketing}') returning id",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
  return { t, key };
}
const item = (msisdn: string, parts = 1) => ({ ref: randomBytes(8).toString("hex"), msisdn, country: "NG", network: "mtn", class: "marketing",
  sender: "ShopNG", parts, encoding: "gsm7", expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc" });
type Accept = { ok: boolean; code?: string; ids: string[]; prices: number[]; skipped: (string | null)[]; test?: boolean };
async function accept(key: string, items: ReturnType<typeof item>[]): Promise<Accept> {
  return (await asGateway<{ r: Accept }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify(items)]))[0].r;
}
const credits = async (t: string) => Number((await db<{ n: string }>("select coalesce(sum(delta),0)::text n from billing.credit_ledger where tenant_id = $1", [t]))[0].n);
const carry = async (t: string) => Number((await asOwner<{ n: string }>("select coalesce((select ucr from messaging.charge_carry where tenant_id = $1), 0)::text n", [t]))[0].n);
const message = async (id: string) => (await asOwner<{ status: string; error_code: string | null; price_ucr: string; waived_ucr: string | null }>(
  "select status, error_code, price_ucr::text, waived_ucr::text from messaging.messages where id = $1", [id]))[0];

/** Puts a number on the list as unreachable by hand (as the roll-up would after enough failures). */
async function makeUnreachable(msisdn: string) {
  await asOwner(`insert into messaging.number_reach(msisdn, country, network, failure_days, failures, first_failed_at, last_failed_at)
    values ($1, 'NG', 'mtn', 5, 5, now() - interval '20 days', now() - interval '1 day')`, [msisdn]);
}
const check = (t: string, chargeSkipped: boolean) =>
  db("insert into messaging.reach_businesses(tenant_id, charge_skipped) values ($1, $2) on conflict (tenant_id) do update set charge_skipped = excluded.charge_skipped", [t, chargeSkipped]);

beforeAll(async () => {
  partner = randomUUID();
  await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')",
    [partner, `Reach ${partner.slice(0, 8)}`]);
});
beforeEach(async () => {
  // These older tests check the day rules (0094), so the text count (0126) is set to 1 here; its own tests set it.
  await asOwner("update messaging.reach_settings set min_failures = 1, min_failure_days = 4, min_span_days = 7, recheck_days = 90, count_expired = true, rebuilt = true");
});

describe("skipping listed numbers when sending", () => {
  it("sends to a listed number as usual for a business that isn't checked (the default)", async () => {
    const { key } = await business();
    const n = number();
    await makeUnreachable(n);
    const r = await accept(key, [item(n)]);
    expect(r.ok).toBe(true);
    expect(r.skipped).toEqual([null]);
    expect(await message(r.ids[0])).toMatchObject({ status: "queued", error_code: null, price_ucr: String(PRICE), waived_ucr: null });
  });

  it("charged skip: accepted with an id, rejected as skipped:unreachable, never claimable, charged the normal price", async () => {
    const { t, key } = await business();
    await check(t, true);
    const dead = number(), live = number();
    await makeUnreachable(dead);
    const before = await credits(t);
    const r = await accept(key, [item(live), item(dead, 2)]);
    expect(r.ok).toBe(true);
    expect(r.ids).toHaveLength(2);
    expect(r.skipped).toEqual([null, "unreachable"]);
    expect(r.prices).toEqual([PRICE, PRICE * 2]);
    expect(await message(r.ids[0])).toMatchObject({ status: "queued", error_code: null });
    expect(await message(r.ids[1])).toMatchObject({ status: "rejected", error_code: "skipped:unreachable", price_ucr: String(PRICE * 2), waived_ucr: null });
    // 3 parts at 1.5 credits = 4.5 credits: 4 whole credits on the ledger, half a credit carried.
    expect(before - (await credits(t))).toBe(4);
    expect(await carry(t)).toBe(500_000);
    // The gateway can never claim it for sending.
    expect((await asGateway<{ c: string[] }>("select messaging.gw_claim($1::bigint[]) c", [[r.ids[1]]]))[0].c).toEqual([]);
  });

  it("free skip: nothing charged for it, and what it would have cost kept as the saving", async () => {
    const { t, key } = await business();
    await check(t, false);
    const dead = number();
    await makeUnreachable(dead);
    const before = await credits(t);
    const r = await accept(key, [item(dead, 3)]);
    expect(r.skipped).toEqual(["unreachable"]);
    expect(r.prices).toEqual([0]);
    expect(await message(r.ids[0])).toMatchObject({ status: "rejected", price_ucr: "0", waived_ucr: String(PRICE * 3) });
    expect(await credits(t)).toBe(before);
    expect(await carry(t)).toBe(0);
  });

  it("a spam text (0093) to a listed number is never skipped or free: charged and finished as a blocked word", async () => {
    const { t, key } = await business();
    await check(t, false);
    const dead = number();
    await makeUnreachable(dead);
    const before = await credits(t);
    const r = await accept(key, [{ ...item(dead, 2), spam: true } as ReturnType<typeof item>]);
    expect(r.skipped).toEqual([null]);
    expect(r.prices).toEqual([PRICE * 2]);
    expect(await message(r.ids[0])).toMatchObject({ status: "failed", error_code: "1026", price_ucr: String(PRICE * 2), waived_ucr: null });
    expect(before - (await credits(t))).toBe(3);
  });

  it("free skips go through even with no credit left, but every other rule still applies", async () => {
    const { t, key } = await business(0);
    await check(t, false);
    const dead = number();
    await makeUnreachable(dead);
    expect((await accept(key, [item(dead)])).ok).toBe(true);
    // A sender name that can't be used is refused, not skipped: the list can't be probed without a real send.
    expect(await accept(key, [{ ...item(dead), sender: "Not!Mine" }])).toMatchObject({ ok: false, code: "bad_sender" });
    // A live number in the same batch still needs credit.
    expect(await accept(key, [item(dead), item(number())])).toMatchObject({ ok: false, code: "no_credit" });
  });

  it("skips a blocked number (told to the business as unreachable), even with a delivery on record", async () => {
    const { t, key } = await business();
    await check(t, true);
    const n = number();
    await db("select messaging.reach_block($1::bigint[], 'Owner asked', null)", [[n]]);
    await asOwner("update messaging.number_reach set last_delivered_at = now() where msisdn = $1", [n]);
    const r = await accept(key, [item(n)]);
    // The business is told "unreachable", never that someone blocked it by hand (S-238).
    expect(r.skipped).toEqual(["unreachable"]);
    expect(await message(r.ids[0])).toMatchObject({ status: "rejected", error_code: "skipped:unreachable" });
  });

  it("sends to a number still being watched, or one whose last failure is older than the recheck window", async () => {
    const { t, key } = await business();
    await check(t, true);
    const watching = number(), old = number(), tooQuick = number();
    await asOwner(`insert into messaging.number_reach(msisdn, failure_days, failures, first_failed_at, last_failed_at) values
      ($1, 3, 3, now() - interval '20 days', now() - interval '1 day'),
      ($2, 9, 9, now() - interval '200 days', now() - interval '100 days'),
      ($3, 5, 5, now() - interval '3 days', now() - interval '1 day')`, [watching, old, tooQuick]);
    expect((await accept(key, [item(watching), item(old), item(tooQuick)])).skipped).toEqual([null, null, null]);
  });

  it("a one-time code is skipped only when the number was blocked by hand (S-234)", async () => {
    const { t } = await business();
    await check(t, true);
    const dead = number(), blocked = number();
    await makeUnreachable(dead);
    await db("select messaging.reach_block($1::bigint[], 'Owner asked', null)", [[blocked]]);
    expect((await asOwner<{ s: string | null }>("select messaging.number_state($1, 'otp') s", [dead]))[0].s).toBeNull();
    expect((await asOwner<{ s: string | null }>("select messaging.number_state($1, 'otp') s", [blocked]))[0].s).toBe("blocked");
    expect((await asOwner<{ s: string | null }>("select messaging.number_state($1, 'transactional') s", [dead]))[0].s).toBe("unreachable");
  });

  it("answers a lost save with whether it was skipped, and a test key checks without saving", async () => {
    const { t, key } = await business();
    await check(t, true);
    const dead = number();
    await makeUnreachable(dead);
    const it1 = item(dead);
    await accept(key, [it1]);
    const again = (await asGateway<{ r: Accept }>("select messaging.gw_accepted('http', $1, $2) r", [key, it1.ref]))[0].r;
    expect(again).toMatchObject({ ok: true, skipped: ["unreachable"] });
    await asOwner("update messaging.api_keys set mode = 'test' where id = $1", [key]);
    const r = await accept(key, [item(dead)]);
    // A test key costs nothing, so it never says whether a number is listed (S-233), and its price is the live one.
    expect(r).toMatchObject({ ok: true, test: true, ids: [], skipped: [null], prices: [PRICE] });
    await check(t, false);
    expect(await accept(key, [item(dead)])).toMatchObject({ skipped: [null], prices: [PRICE] });
  });

  it("queues the business's usual webhook report for a skipped API message, with the plain meaning", async () => {
    const { t, key } = await business();
    await check(t, true);
    await asOwner("insert into messaging.webhook_settings(tenant_id, url) values ($1, 'https://hooks.example.com/sms')", [t]);
    const dead = number();
    await makeUnreachable(dead);
    const r = await accept(key, [item(dead)]);
    const [w] = await asOwner<{ body: string }>("select body from messaging.webhook_deliveries where message_id = $1", [r.ids[0]]);
    const body = JSON.parse(w.body);
    expect(body).toMatchObject({ status: "rejected", error_code: "skipped:unreachable" });
    expect(body.error_meaning).toMatch(/^Not sent/);
  });
});

// ---------- Learning the list ----------

/** A message that finished `daysAgo` days back with `status`, taken by the partner (partner reference) unless told not. */
async function finished(key: string, msisdn: string, status: string, daysAgo: number, taken = true, code: string | null = status === "failed" ? "dlr:1" : null): Promise<void> {
  const r = await accept(key, [item(msisdn)]);
  const id = r.ids[0];
  await asOwner("update messaging.messages set status = $2, error_code = $4, done_at = now() - make_interval(secs => $3::float8 * 86400) where id = $1", [id, status, daysAgo, code]);
  if (taken) await asOwner("insert into messaging.message_routes(message_id, partner_id, partner_ref) values ($1, $2, $3)", [id, partner, `p${id}`]);
}
/** Runs the roll-up from just before `since` until it has read everything. */
async function roll(sinceDays: number) {
  await asOwner("update messaging.reach_settings set rolled_to = now() - make_interval(secs => $1::float8 * 86400 + 60), rolled_id = 0", [sinceDays]);
  for (let i = 0; i < 20; i++) {
    const [{ n }] = await db<{ n: number }>("select messaging.roll_number_reach(50000) n");
    if (n < 50000) return;
  }
}
/** Runs the roll-up on from where it last stopped, without moving its cursor back. */
async function rollOn() {
  for (let i = 0; i < 20; i++) {
    const [{ n }] = await db<{ n: number }>("select messaging.roll_number_reach(50000) n");
    if (n < 50000) return;
  }
}
const row = async (msisdn: string) => (await asOwner<{ failure_days: number; failures: number; delivered_count: number; failed_count: number; blocked: boolean; last_delivered_at: Date | null }>(
  "select failure_days, failures, delivered_count, failed_count, blocked, last_delivered_at from messaging.number_reach where msisdn = $1", [msisdn]))[0];
const state = async (msisdn: string) => (await asOwner<{ s: string | null }>("select messaging.number_state($1, 'marketing') s", [msisdn]))[0].s;

describe("learning the list from delivery results", () => {
  it("lists a number after failures on 4 different days over a week, counting one bad day once", async () => {
    const { key } = await business();
    const n = number();
    // Three failures on the same day (an outage) count as one day.
    for (const d of [20, 20, 20, 14, 8]) await finished(key, n, "failed", d + 0.01);
    await roll(21);
    expect((await row(n)).failure_days).toBe(3);
    expect(await state(n)).toBeNull();
    await finished(key, n, "expired", 2);
    await roll(3);
    expect((await row(n)).failure_days).toBe(4);
    expect(await state(n)).toBe("unreachable");
  });

  it("a delivery takes a number off the list at once, and only later failures count again", async () => {
    const { key } = await business();
    const n = number();
    for (const d of [30, 25, 20, 15]) await finished(key, n, "failed", d);
    await roll(31);
    expect(await state(n)).toBe("unreachable");
    await finished(key, n, "delivered", 5);
    await finished(key, n, "failed", 4);
    await roll(6);
    expect(await row(n)).toMatchObject({ failure_days: 1, failures: 1, delivered_count: 1, failed_count: 5 });
    expect((await row(n)).last_delivered_at).not.toBeNull();
    expect(await state(n)).toBeNull();
    // A number that only delivers is kept in the book too (0126), as delivering.
    const fine = number();
    await finished(key, fine, "delivered", 1);
    await roll(2);
    expect(await row(fine)).toMatchObject({ failure_days: 0, failures: 0, delivered_count: 1, failed_count: 0 });
    expect(await state(fine)).toBeNull();
  });

  it("ignores rejected, unknown, never-taken and (when switched off) expired messages, and our own skips", async () => {
    const { t, key } = await business();
    const n = number();
    await finished(key, n, "rejected", 10);
    await finished(key, n, "unknown", 9);
    await finished(key, n, "failed", 8, false);
    // Codes that say nothing about the number (a network fault, a refused sender, none at all) never count (S-234).
    await finished(key, n, "failed", 6, true, "dlr:34");
    await finished(key, n, "failed", 5, true, null);
    await asOwner("update messaging.reach_settings set count_expired = false");
    await finished(key, n, "expired", 7);
    await roll(11);
    // In the book with its totals (a partner took three of them), but none of them counts against it.
    expect(await row(n)).toMatchObject({ failure_days: 0, failures: 0, delivered_count: 0, failed_count: 3 });
    // A skipped message never counts: it has no partner.
    await check(t, true);
    await db("select messaging.reach_block($1::bigint[], 'x', null)", [[n]]);
    await accept(key, [item(n)]);
    await roll(1);
    expect(await row(n)).toMatchObject({ failure_days: 0, failed_count: 3, blocked: true });
  });

  it("waits for messages that finished in the last fifteen minutes (S-235), and runs one at a time", async () => {
    const { key } = await business();
    const n = number();
    await finished(key, n, "failed", 0);
    await roll(1);
    expect(await row(n)).toBeUndefined();
  });

  it("stops after the fifth failed text (the owner's rule), on at least two days; a phone that is only off never counts", async () => {
    await asOwner("update messaging.reach_settings set min_failures = 5, min_failure_days = 2, min_span_days = 0, count_expired = false");
    const { key } = await business();
    const dead = number(), off = number(), badHour = number();
    // Four failed texts on two days.
    for (const d of [6, 6, 5, 5]) await finished(key, dead, "failed", d);
    // A phone that is switched off: its texts expire. Eight of them never count while expiries are off.
    for (const d of [8, 7, 6, 5, 4, 3, 2, 1]) await finished(key, off, "expired", d);
    // Five failures in one bad hour on a partner: one day, so not listed while the day rule is 2.
    for (let i = 0; i < 5; i++) await finished(key, badHour, "failed", 3 + i * 0.001);
    await roll(9);
    expect(await row(dead)).toMatchObject({ failures: 4, failure_days: 2 });
    expect(await state(dead)).toBeNull();
    expect(await row(off)).toMatchObject({ failures: 0, failed_count: 8 });
    expect(await state(off)).toBeNull();
    expect(await row(badHour)).toMatchObject({ failures: 5, failure_days: 1 });
    expect(await state(badHour)).toBeNull();
    // The fifth failed text: stopped. (Read on from where the last run stopped, so nothing is read twice.)
    await finished(key, dead, "failed", 0.5);
    await rollOn();
    expect(await row(dead)).toMatchObject({ failures: 5, failure_days: 3, failed_count: 5 });
    expect(await state(dead)).toBe("unreachable");
    // One delivery clears the count; the totals stay.
    await finished(key, dead, "delivered", 0.25);
    await rollOn();
    expect(await row(dead)).toMatchObject({ failures: 0, failure_days: 0, delivered_count: 1, failed_count: 5 });
    expect(await state(dead)).toBeNull();
    // The console's book lists it as delivering, masked; the bad-hour number as watched.
    const masked = (x: string) => `${x.slice(0, -4)}xxxx`;
    const kind = async (k: string) => (await withPlatform({ userId: randomUUID() }, (q) =>
      q.query<{ number_masked: string; state: string }>("select number_masked, state from messaging.reach_list($1, null, 0, 100)", [k]))).rows;
    expect(await kind("delivering")).toContainEqual({ number_masked: masked(dead), state: "delivering" });
    expect((await kind("watching")).map((r) => r.number_masked)).toContain(masked(badHour));
    expect((await kind("all")).length).toBeGreaterThan(0);
  });

  it("while the book is being rebuilt, only numbers blocked by hand are skipped (S-433)", async () => {
    const dead = number(), blocked = number();
    await makeUnreachable(dead);
    await db("select messaging.reach_block($1::bigint[], 'x', null)", [[blocked]]);
    await asOwner("update messaging.reach_settings set rebuilt = false");
    expect(await state(dead)).toBeNull();
    expect(await state(blocked)).toBe("blocked");
    await asOwner("update messaging.reach_settings set rebuilt = true");
    expect(await state(dead)).toBe("unreachable");
  });

  it("forgetting a number sends to it again; unblocking keeps its learned failures", async () => {
    const n = number();
    await makeUnreachable(n);
    await db("select messaging.reach_block($1::bigint[], 'x', null)", [[n]]);
    expect(await state(n)).toBe("blocked");
    expect((await db<{ ok: boolean }>("select messaging.reach_unblock($1) ok", [n]))[0].ok).toBe(true);
    expect(await state(n)).toBe("unreachable");
    expect((await db<{ ok: boolean }>("select messaging.reach_forget($1) ok", [n]))[0].ok).toBe(true);
    // Its record stays in the book (0126), with no failures, so it is sent to again.
    expect(await row(n)).toMatchObject({ failures: 0, failure_days: 0, blocked: false });
    expect(await state(n)).toBeNull();
  });
});

describe("who may see and change the list", () => {
  it("a business sees none of the list or the switches, and can't turn the saving on for itself", async () => {
    const { t } = await business();
    const n = number();
    await makeUnreachable(n);
    await check(t, false);
    await withTenant({ tenantId: t, userId: randomUUID(), role: "owner" }, async (q) => {
      expect((await q.query("select count(*)::int n from messaging.number_reach")).rows[0].n).toBe(0);
      expect((await q.query("select count(*)::int n from messaging.reach_businesses")).rows[0].n).toBe(0);
      expect((await q.query("select count(*)::int n from messaging.reach_settings")).rows[0].n).toBe(0);
      // Its own setting only, through the one function made for it.
      expect((await q.query("select * from messaging.my_reach_setting()")).rows[0]).toEqual({ checked: true, charge_skipped: false });
    });
    for (const sql of ["select * from messaging.reach_list('unreachable', null, 0, 10)", `select * from messaging.reach_lookup(${n})`,
      "select * from messaging.reach_counts()", `select messaging.reach_block(array[${n}]::bigint[], 'x', null)`, `select messaging.reach_forget(${n})`,
      "select * from messaging.reach_savings(now() - interval '1 day', now())", "select messaging.roll_number_reach(10)"]) {
      await expect(withTenant({ tenantId: t, userId: randomUUID(), role: "owner" }, (q) => q.query(sql))).rejects.toThrow();
    }
    await expect(withTenant({ tenantId: t, userId: randomUUID(), role: "owner" },
      (q) => q.query("insert into messaging.reach_businesses(tenant_id, charge_skipped) values ($1, false)", [t]))).rejects.toThrow();
  });

  it("another business's setting never shows through my_reach_setting", async () => {
    const a = await business(), b = await business();
    await check(a.t, false);
    const mine = await withTenant({ tenantId: b.t, userId: randomUUID(), role: "owner" }, async (q) => (await q.query("select * from messaging.my_reach_setting()")).rows[0]);
    expect(mine).toEqual({ checked: false, charge_skipped: true });
  });

  it("the app can never read the number column, even as the super admin; the list comes back masked", async () => {
    const n = number();
    await makeUnreachable(n);
    await expect(db("select msisdn from messaging.number_reach limit 1")).rejects.toThrow(/permission denied/);
    const listed = await db<{ number_masked: string }>("select number_masked from messaging.reach_list('unreachable', 'NG', 0, 100)");
    expect(listed.map((x) => x.number_masked)).toContain(`${n.slice(0, -4)}xxxx`);
    expect(JSON.stringify(listed)).not.toContain(n);
    // The roll-up is for the scheduled check only, never a person's session.
    await expect(withPlatform({ userId: randomUUID() }, (q) => q.query("select messaging.roll_number_reach(10)"))).rejects.toThrow(/scheduled check/);
  });

  it("reports what each business saved", async () => {
    const { t, key } = await business();
    await check(t, false);
    const dead = number();
    await makeUnreachable(dead);
    await accept(key, [item(dead, 2), item(dead)]);
    const [s] = await db<{ skipped: string; parts: string; charged_ucr: string; waived_ucr: string }>(
      "select skipped::text, parts::text, charged_ucr::text, waived_ucr::text from messaging.reach_savings(now() - interval '1 hour', now() + interval '1 minute') where tenant_id = $1", [t]);
    expect(s).toEqual({ skipped: "2", parts: "3", charged_ucr: "0", waived_ucr: String(PRICE * 3) });
  });
});
