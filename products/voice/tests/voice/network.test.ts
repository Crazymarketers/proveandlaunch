/**
 * The voice network's console commands against a real database: only the super admin can use them, every change is
 * audited in the same transaction, carrier passwords never come back, and no price is set below what a call costs us.
 */
import { describe, it, expect, beforeAll } from "vitest";
import * as V from "@/products/voice/voice/commands";
import * as N from "@/products/voice/voice/network";
import { ForbiddenError } from "@/platform/identity/errors";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";

const meta = { ip: "203.0.113.30", userAgent: "vitest" };
let admin: Actor, owner: Actor, tenant: string, other: string;
const tag = Math.random().toString(36).slice(2, 7);
const ids: Record<string, string> = {};

const lastAudit = (action: string) => withPlatform(PLATFORM_ACTOR, async (q) =>
  (await q.query("select * from platform.audit_log where action = $1 order by id desc limit 1", [action])).rows[0]);
const data = (r: V.Result) => (r.ok ? r.data ?? {} : {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- test reads loosely shaped command data

beforeAll(async () => {
  tenant = await makeTenant("Voice Co " + tag);
  other = await makeTenant("Other Voice " + tag);
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  owner = { userId: await makeUser(tenant, "owner"), tenantId: tenant, role: "owner" };
});

describe("voice network console", () => {
  it("refuses anyone who isn't platform staff, before touching data", async () => {
    await expect(V.saveTrunk(owner, meta, { name: "x", kind: "backup", hosts: ["1.2.3.4"], auth: "ip", channels: 1 })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(V.setLimits(owner, meta, { tenantId: tenant, channels: 999, callsPerSecond: 9, dailyCap: "1", currency: "USD", countries: [], priceListId: null, predictive: true, premiumBlocked: false, reason: "me" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(V.testRoute(owner, meta, { e164: "+2348031234567" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("adds trunks, encrypts the carrier password bound to the trunk, and never returns it", async () => {
    const mtn = await V.saveTrunk(admin, meta, { name: `MTN direct ${tag}`, kind: "direct_telco", countries: ["NG"], hosts: ["196.0.0.10:5060"], auth: "digest", username: "pal", secret: "s3cret-from-mtn", channels: 60 });
    expect(mtn).toMatchObject({ ok: true });
    ids.mtn = data(mtn).id;
    const stored = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select secret_ct from voice.trunks where id = $1", [ids.mtn])).rows[0].secret_ct);
    expect(stored).toBeTruthy();
    expect(stored).not.toContain("s3cret");
    const t = await withPlatform(PLATFORM_ACTOR, (q) => N.getTrunk(q, ids.mtn));
    expect(t).toMatchObject({ hasSecret: true, status: "draft" });
    expect(JSON.stringify(t)).not.toContain("s3cret");
    const a = await lastAudit("voice.trunk_added");
    expect(a).toMatchObject({ actor_user_id: admin.userId, target_id: ids.mtn, ip: meta.ip });
    expect(JSON.stringify(a.metadata)).not.toContain("s3cret");

    // Editing without a new password keeps the stored one.
    expect(await V.saveTrunk(admin, meta, { id: ids.mtn, name: `MTN direct ${tag}`, kind: "direct_telco", countries: ["NG"], hosts: ["196.0.0.10:5060"], auth: "digest", username: "pal", channels: 90 })).toMatchObject({ ok: true });
    expect(await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select secret_ct from voice.trunks where id = $1", [ids.mtn])).rows[0].secret_ct)).toBe(stored);

    ids.partner = data(await V.saveTrunk(admin, meta, { name: `Lagos partner ${tag}`, kind: "local_partner", countries: ["NG"], hosts: ["41.0.0.5"], auth: "ip", channels: 30 })).id;
    ids.az = data(await V.saveTrunk(admin, meta, { name: `A-Z wholesale ${tag}`, kind: "wholesale_az", countries: ["ZZ"], hosts: ["sip.example.net"], auth: "ip", channels: 200 })).id;
    expect(await V.saveTrunk(admin, meta, { name: `Lagos partner ${tag}`, kind: "backup", hosts: ["1.1.1.1"], auth: "ip", channels: 1 })).toEqual({ ok: false, error: `A trunk called “Lagos partner ${tag}” already exists.` });
    expect(await V.saveTrunk(admin, meta, { name: "No pass", kind: "backup", hosts: ["1.1.1.1"], auth: "digest", username: "u", channels: 1 })).toMatchObject({ ok: false, error: expect.stringMatching(/password/) });
  });

  it("never points a trunk at our own network, and keeps usernames safe for SIP config", async () => {
    for (const h of ["127.0.0.1", "10.0.0.5:5060", "169.254.169.254", "192.168.1.1", "localhost", "[::1]:5060", "db.internal"]) {
      expect(await V.saveTrunk(admin, meta, { name: `Bad ${tag}`, kind: "backup", hosts: [h], auth: "ip", channels: 1 })).toMatchObject({ ok: false, error: expect.stringMatching(/public SIP address/) });
    }
    expect(await V.saveTrunk(admin, meta, { name: `Bad ${tag}`, kind: "backup", hosts: ["8.8.8.8"], auth: "digest", username: "a\nb", secret: "x", channels: 1 })).toMatchObject({ ok: false, error: expect.stringMatching(/username/i) });
    expect(V.isPrivateHost("41.0.0.5")).toBe(false);
  });

  it("logs a trunk's SIP addresses before and after a change", async () => {
    expect(await V.saveTrunk(admin, meta, { id: ids.partner, name: `Lagos partner ${tag}`, kind: "local_partner", countries: ["NG"], hosts: ["41.0.0.6"], auth: "ip", channels: 30 })).toMatchObject({ ok: true });
    expect((await lastAudit("voice.trunk_updated")).metadata).toMatchObject({ hosts: ["41.0.0.6"], before: { hosts: ["41.0.0.5"] } });
  });

  it("won't put a trunk live before it has a live rate deck", async () => {
    expect(await V.setTrunkStatus(admin, meta, { id: ids.mtn, status: "live", reason: "Interconnect signed" })).toMatchObject({ ok: false, error: expect.stringMatching(/rate deck/) });
  });

  it("checks a rate deck whole, holds it pending, then makes it live", async () => {
    const bad = await V.uploadRateDeck(admin, meta, { trunkId: ids.mtn, currency: "NGN", startsAt: "2026-12-20", csv: "prefix,rate\n234,abc\n" });
    expect(bad).toMatchObject({ ok: false });
    expect((bad as { errors?: unknown[] }).errors).toHaveLength(1);

    const up = await V.uploadRateDeck(admin, meta, { trunkId: ids.mtn, currency: "NGN", startsAt: "2026-12-20", fileName: "mtn.csv", csv: "Dial Code;Destination;Rate\n234803;Nigeria MTN;4.10\n234;Nigeria other;6.00\n" });
    expect(up).toMatchObject({ ok: true });
    expect(data(up).diff).toEqual({ up: 0, down: 0, added: 2, removed: 0, same: 0 });
    expect(await V.decideRateDeck(admin, meta, { deckId: data(up).id, accept: true, reason: "Matches contract" })).toMatchObject({ ok: true });
    expect(await V.decideRateDeck(admin, meta, { deckId: data(up).id, accept: false, reason: "again" })).toMatchObject({ ok: false });
    expect(await lastAudit("voice.deck_accepted")).toMatchObject({ reason: "Matches contract", target_id: data(up).id });

    for (const [k, csv] of [["partner", "prefix,price\n234,0.0040\n"], ["az", "prefix,price\n234,0.061\n1,0.0049\n"]] as const) {
      const d = await V.uploadRateDeck(admin, meta, { trunkId: ids[k], currency: "USD", startsAt: "2026-12-20", csv });
      await V.decideRateDeck(admin, meta, { deckId: data(d).id, accept: true, reason: "ok" });
    }
    for (const k of ["mtn", "partner", "az"]) expect(await V.setTrunkStatus(admin, meta, { id: ids[k], status: "live", reason: "Tested" })).toMatchObject({ ok: true });

    // A second deck for the same trunk replaces the first only when accepted.
    const next = await V.uploadRateDeck(admin, meta, { trunkId: ids.partner, currency: "USD", startsAt: "2027-01-01", csv: "prefix,price\n234,0.0035\n44,0.01\n" });
    expect(data(next).diff).toEqual({ up: 0, down: 1, added: 1, removed: 0, same: 0 });
    await V.decideRateDeck(admin, meta, { deckId: data(next).id, accept: false, reason: "Wrong start date" });
    const rows = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select count(*)::int n from voice.rates where deck_id = $1", [data(next).id])).rows[0].n);
    expect(rows).toBe(0);
  });

  it("routes cheapest first and can't price a naira trunk until the rate is set", async () => {
    const before = await V.testRoute(admin, meta, { e164: "+2348031234567" });
    expect(data(before).plan.map((p: { name: string }) => p.name)).toEqual([`Lagos partner ${tag}`, `A-Z wholesale ${tag}`]);
    expect(await V.setFxRate(admin, meta, { currency: "NGN", usdPerUnit: "0.00065", asOf: "2026-12-01" })).toMatchObject({ ok: true });
    const after = await V.testRoute(admin, meta, { e164: "+2348031234567" });
    expect(data(after).plan).toEqual([
      { name: `MTN direct ${tag}`, cost: "$0.002665" }, { name: `Lagos partner ${tag}`, cost: "$0.004" }, { name: `A-Z wholesale ${tag}`, cost: "$0.061" },
    ]);
    expect(await V.setRouteRule(admin, meta, { prefix: "234803", strategy: "least_cost", excluded: ["00000000-0000-4000-8000-000000000000"] })).toMatchObject({ ok: false, error: expect.stringMatching(/no longer exists/) });
    expect(await V.setRouteRule(admin, meta, { prefix: "234803", strategy: "least_cost", excluded: [ids.az] })).toMatchObject({ ok: true });
    expect(await V.setFxRate(admin, meta, { currency: "NGN", usdPerUnit: "0.00065", asOf: "2026-13-45" })).toMatchObject({ ok: false });
    expect(await V.testRoute(admin, meta, { e164: 5 as unknown as string })).toMatchObject({ ok: false });
    expect(data(await V.testRoute(admin, meta, { e164: "+2348031234567" })).plan).toHaveLength(2);
  });

  it("refuses a sell price that a fail-over could turn into a loss", async () => {
    const list = await V.savePriceList(admin, meta, { name: `Standard USD ${tag}`, currency: "USD", isDefault: false });
    ids.list = data(list).id;
    // 234 can fail over to the A-Z trunk at $0.061, so $0.05 would lose money on that call.
    expect(await V.setPrice(admin, meta, { listId: ids.list, prefix: "234", sell: "0.05" })).toMatchObject({ ok: false, error: expect.stringMatching(/\$0\.061/) });
    expect(await V.setPrice(admin, meta, { listId: ids.list, prefix: "234", destination: "Nigeria", sell: "0.09" })).toMatchObject({ ok: true });
    // 234803 excludes the A-Z trunk, so a lower price is safe there.
    expect(await V.setPrice(admin, meta, { listId: ids.list, prefix: "234803", sell: "0.02" })).toMatchObject({ ok: true });
    expect(await V.setPrice(admin, meta, { listId: ids.list, prefix: "33", sell: "0.5" })).toMatchObject({ ok: false, error: expect.stringMatching(/No live trunk/) });
    expect((await lastAudit("voice.price_set")).metadata).toMatchObject({ prefix: "234803", after: 20_000 });
  });

  it("adds numbers once and assigns them to a business", async () => {
    const n = `+23480${Date.now().toString().slice(-8)}`;
    const add = await V.addNumbers(admin, meta, { trunkId: ids.mtn, country: "NG", kind: "mobile", currency: "NGN", monthlyCost: "1500", numbers: `${n}\n${n}` });
    expect(data(add)).toMatchObject({ added: 1, skipped: [] });
    expect(data(await V.addNumbers(admin, meta, { trunkId: ids.mtn, country: "NG", kind: "mobile", currency: "NGN", monthlyCost: "1500", numbers: n }))).toMatchObject({ added: 0, skipped: [n] });
    expect(await V.addNumbers(admin, meta, { trunkId: ids.mtn, country: "NG", kind: "mobile", currency: "NGN", monthlyCost: "1", numbers: "08031234567" })).toMatchObject({ ok: false });
    const row = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select id from voice.numbers where e164 = $1", [n])).rows[0].id);
    expect(await V.assignNumber(admin, meta, { id: row, tenantId: tenant, reason: "Sales line" })).toMatchObject({ ok: true });
    expect(await V.assignNumber(admin, meta, { id: row, tenantId: other, reason: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/already in use/) });
    expect(await lastAudit("voice.number_assigned")).toMatchObject({ tenant_id: tenant });
  });

  it("sets a business's limits, which only that business can read and nobody but the console can change", async () => {
    expect(await V.setLimits(admin, meta, { tenantId: tenant, channels: 40, callsPerSecond: 5, dailyCap: "200", currency: "NGN", countries: ["NG"], priceListId: ids.list, predictive: false, premiumBlocked: true, reason: "Pilot" }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/USD/) });
    expect(await V.setLimits(admin, meta, { tenantId: tenant, channels: 40, callsPerSecond: 5, dailyCap: "200", currency: "USD", countries: ["NG", "GB"], priceListId: ids.list, predictive: false, premiumBlocked: true, reason: "Pilot" })).toMatchObject({ ok: true });
    expect(await lastAudit("voice.limits_set")).toMatchObject({ tenant_id: tenant, reason: "Pilot" });
    const asOwner = { tenantId: tenant, userId: owner.userId, role: "owner" as const };
    expect(await withTenant(asOwner, (q) => N.businessLimits(q, tenant))).toMatchObject({ channels: 40, countries: ["NG", "GB"] });
    expect(await withTenant(asOwner, (q) => N.listTrunks(q))).toEqual([]);
    const upd = await withTenant(asOwner, (q) => q.query("update voice.limits set channels = 9999 where tenant_id = $1", [tenant]));
    expect(upd.rowCount).toBe(0);
    await expect(withTenant(asOwner, (q) => q.query("insert into voice.limits(tenant_id, channels) values ($1, 9999)", [other]))).rejects.toThrow(/row-level security/);
  });
});
