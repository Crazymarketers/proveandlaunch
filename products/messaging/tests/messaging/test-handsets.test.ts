import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Test handsets (migration 0119, IND-024 G9). Platform-only first: a business can't see handsets or probes and can't
 * call any of it, and judging is scheduled work only. Then the loop: the gateway takes due probes (once per handset,
 * partner and window, within the cap), records the partner's reference and report, the handset's app records what
 * arrived (by key, by code), and the judge marks ok / fake / lost and raises one alert per partner and network.
 * Uses Tanzania so other files' routes don't add pairs.
 */

const meta = { ip: "203.0.113.119", userAgent: "vitest test handsets" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}
type Due = { probe_id: string; partner_id: string; msisdn: string; country: string; network: string; sender: string; token: string };
const due = (n = 50) => asGateway<Due>("select probe_id::text, partner_id::text, msisdn, country, network, sender, token from messaging.gw_probes_due($1)", [n]);

let owner: Actor, admin: Actor, good: string, faker: string, paused: string, handset: string, key: string;

beforeAll(async () => {
  const t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  [good, faker, paused] = [randomUUID(), randomUUID(), randomUUID()];
  for (const [id, status] of [[good, "active"], [faker, "active"], [paused, "paused"]])
    await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', $3)", [id, `Probe ${id.slice(0, 8)}`, status]);
  await db("insert into messaging.routes(country, network, class, partner_ids) values ('TZ', 'tz_vodacom', 'marketing', $1)", [[good, faker, paused]]);
});

describe("test handsets: platform only", () => {
  it("adds a handset only on a network we route to, returns its key once and stores only its hash", async () => {
    await expect(M.addTestHandset(owner, meta, { label: "Voda SIM", number: "+255 700 000 119", country: "TZ", network: "tz_vodacom" })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await M.addTestHandset(admin, meta, { label: "Airtel SIM", number: "+255 680 000 119", country: "TZ", network: "tz_airtel" })).ok).toBe(false);
    const made = ok(await M.addTestHandset(admin, meta, { label: "Voda SIM", number: "+255 700 000 119", country: "tz", network: "TZ_Vodacom" }));
    handset = made.id; key = made.key;
    expect(key).toMatch(/^th_[A-Za-z0-9_-]{43}$/);
    expect((await M.addTestHandset(admin, meta, { label: "Again", number: "+255700000119", country: "TZ", network: "tz_vodacom" })).ok).toBe(false);
    const [row] = await db<{ h: string }>("select encode(key_hash, 'hex') h from messaging.test_handsets where id = $1", [handset]);
    expect(row.h).toBe(createHash("sha256").update(key).digest("hex"));
    const [a] = await db<{ m: string }>("select metadata::text m from platform.audit_log where target_id = $1 and action = 'sms.test_handset_added'", [handset]);
    expect(a.m).not.toContain(key);
  });
  it("hides handsets, settings and probes from a business, even reading the tables directly", async () => {
    await expect(M.testHandsets(owner)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.setProbeSettings(owner, meta, { enabled: true, everyHours: 6, dailyCap: 200, waitMinutes: 30, alertFakes: 2, senders: ["PLTest", "PL Alerts"] })).rejects.toBeInstanceOf(ForbiddenError);
    const seen = await withTenant({ tenantId: owner.tenantId!, userId: owner.userId, role: "owner" }, async (q) =>
      (await q.query("select (select count(*) from messaging.test_handsets) + (select count(*) from messaging.probes) + (select count(*) from messaging.probe_settings) n")).rows[0].n);
    expect(Number(seen)).toBe(0);
  });
  it("lets only scheduled work judge, and never lets the app call the gateway's functions", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.judge_probes()"))).rejects.toThrow(/scheduled work only/);
    await expect(db("select * from messaging.gw_probes_due(5)")).rejects.toThrow(/permission denied/);
  });
});

describe("test handsets: the loop", () => {
  // The first test text goes to a random partner (S-382); the second partner's text plays the faker below.
  let g: Due, f: Due;
  it("sends nothing while switched off, one a day until the handset proves it is ours, then one per partner per window", async () => {
    expect(await due()).toEqual([]);
    expect((await M.setProbeSettings(admin, meta, { enabled: true, everyHours: 6, dailyCap: 200, waitMinutes: 5, alertFakes: 1, senders: ["Bad-Name!"] })).ok).toBe(false);
    ok(await M.setProbeSettings(admin, meta, { enabled: true, everyHours: 6, dailyCap: 200, waitMinutes: 5, alertFakes: 1, senders: ["PLTest", "PL Alerts"] }));
    const first = await due();
    expect(first).toHaveLength(1);
    expect(await due()).toEqual([]);
    const d = first[0];
    expect(d.msisdn === "255700000119" && d.network === "tz_vodacom" && ["PLTest", "PL Alerts"].includes(d.sender) && /^[A-HJ-NP-Z2-9]{8}$/.test(d.token)).toBe(true);
    await asGateway("select messaging.gw_probe_sent($1, $2)", [d.probe_id, `x-${d.probe_id}`]);
    // Any wording works: the code is any 8-character word of the code's letters ("RECEIVED" has an I, so it isn't one).
    expect(await M.recordHandsetText(key, `Receipt ${d.token}: payment RECEIVED, thanks.`, d.sender)).toBe(true);
    const [h] = await db<{ v: Date | null }>("select verified_at v from messaging.test_handsets where id = $1", [handset]);
    expect(h.v).toBeTruthy();
    const second = await due();
    expect(second).toHaveLength(1);
    expect(second[0].partner_id).not.toBe(d.partner_id);
    expect(await due()).toEqual([]);
    g = d; f = second[0];
  });
  it("keeps to the daily cap", async () => {
    ok(await M.setProbeSettings(admin, meta, { enabled: true, everyHours: 6, dailyCap: 3, waitMinutes: 5, alertFakes: 1, senders: ["PLTest"] }));
    await asOwner("update messaging.probes set created_at = now() - interval '7 hours' where handset_id = $1", [handset]);
    const more = await due();
    expect(more).toHaveLength(1);
    expect(more[0].sender).toBe("PLTest");
    await asGateway("select messaging.gw_probe_sent($1, '')", [more[0].probe_id]);
    const [v] = await db<{ verdict: string }>("select verdict from messaging.probes where id = $1", [more[0].probe_id]);
    expect(v.verdict).toBe("not_sent");
    await asOwner("update messaging.probes set created_at = now() where handset_id = $1", [handset]);
  });
  it("records reports, keeps the first final one, and counts wrong keys", async () => {
    await asGateway("select messaging.gw_probe_sent($1, $2)", [f.probe_id, "f-1"]);
    expect((await asGateway<{ r: boolean }>("select messaging.gw_probe_report($1, 'f-1', 'delivered') r", [f.partner_id]))[0].r).toBe(true);
    expect((await asGateway<{ r: boolean }>("select messaging.gw_probe_report($1, 'f-1', 'failed') r", [f.partner_id]))[0].r).toBe(true);
    expect((await asGateway<{ r: boolean }>("select messaging.gw_probe_report($1, 'nope', 'delivered') r", [f.partner_id]))[0].r).toBe(false);
    const [row] = await db<{ reported: string }>("select reported from messaging.probes where id = $1", [f.probe_id]);
    expect(row.reported).toBe("delivered");
    const misses = async () => (await db<{ n: number }>("select coalesce(sum(n), 0)::int n from messaging.handset_key_misses where day = current_date"))[0].n;
    const before = await misses();
    expect(await M.recordHandsetText(`th_${randomBytes(32).toString("base64url")}`, `Test ${g.token}`)).toBe(false);
    expect(await M.recordHandsetText("not-a-key", `Test ${g.token}`)).toBe(false);
    expect(await misses()).toBe(before + 1);
    expect(await M.recordHandsetText(key, "Hello, no code here")).toBe(false);
  });
  it("judges fake once the wait is over, alerts once a day, calls a slow arrival late and another sender wrong", async () => {
    await asOwner("update messaging.probes set sent_at = now() - interval '10 minutes' where id = $1", [f.probe_id]);
    const count = async () => (await db<{ n: number }>("select count(*)::int n from admin.security_alerts where kind = 'sms' and detail->>'ref' like $1", [`sms-fake-dlr:${f.partner_id}:%`]))[0].n;
    const before = await count();
    expect((await M.checkSmsProbes()).alerts).toBeGreaterThanOrEqual(1);
    expect((await M.checkSmsProbes()).alerts).toBe(0);
    expect(await count()).toBe(before + 1);
    const [a] = await db<{ s: string }>("select summary s from admin.security_alerts where kind = 'sms' and detail->>'ref' like $1", [`sms-fake-dlr:${f.partner_id}:%`]);
    expect(a.s.length).toBeLessThanOrEqual(300);
    const verdict = async (id: string) => (await db<{ v: string }>("select verdict v from messaging.probes where id = $1", [id]))[0].v;
    expect(await verdict(f.probe_id)).toBe("fake");
    const page = await M.testHandsets(admin);
    expect(page.results.find((r) => r.partnerId === f.partner_id)).toMatchObject({ fake: 1, network: "tz_vodacom" });
    expect(page.settings).toMatchObject({ enabled: true, dailyCap: 3, senders: ["PLTest"] });

    expect(await M.recordHandsetText(key, `Order ${f.token} is on its way.`, "PLTest")).toBe(true);
    await M.checkSmsProbes();
    expect(await verdict(f.probe_id)).toBe("late");

    const [w] = await asOwner<{ id: string; token: string }>(`insert into messaging.probes(handset_id, partner_id, token, sender, sent_at, partner_ref)
      values ($1, $2, 'WWWW2345', 'PLTest', now() - interval '1 minute', 'w-1') returning id::text, token`, [handset, good]);
    expect(await M.recordHandsetText(key, `Your reference is ${w.token}. Thank you.`, "PROMO-99")).toBe(true);
    await M.checkSmsProbes();
    expect(await verdict(w.id)).toBe("wrong_sender");
  });
  it("stops a handset's old key when a new one is made, and switches a handset off", async () => {
    const { key: fresh } = ok(await M.changeTestHandset(admin, meta, { id: handset, newKey: true }));
    expect(fresh).toBeTruthy();
    const [p] = await asOwner<{ token: string }>("insert into messaging.probes(handset_id, partner_id, token, sender, sent_at) values ($1, $2, 'KKKK2345', 'PLTest', now()) returning token", [handset, good]);
    expect(await M.recordHandsetText(key, `Test ${p.token}`)).toBe(false);
    expect(await M.recordHandsetText(fresh!, `Test ${p.token}`)).toBe(true);
    ok(await M.changeTestHandset(admin, meta, { id: handset, active: false }));
    expect(await M.recordHandsetText(fresh!, `Test ${p.token}`)).toBe(false);
    await asOwner("update messaging.probes set created_at = now() - interval '2 days' where handset_id = $1", [handset]);
    expect(await due()).toEqual([]);
    ok(await M.setProbeSettings(admin, meta, { enabled: false, everyHours: 6, dailyCap: 200, waitMinutes: 30, alertFakes: 2, senders: ["PLTest"] }));
  });
});
