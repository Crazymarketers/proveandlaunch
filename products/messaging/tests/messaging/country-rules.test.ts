import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * Country rules from the SMS industry research (migration 0108; IND-019, IND-021, IND-022): promotion hours per
 * country and weekday, countries we don't send to, partner licences, and sender names that are generic or look like
 * another business's protected name.
 */

const meta = { ip: "203.0.113.11", userAgent: "vitest country rules" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const no = <T>(r: M.Result<T>) => { if (r.ok) throw new Error("expected a refusal"); return r; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

let admin: Actor, owner: Actor, t: string;
beforeAll(async () => {
  process.env.SMS_PARTNER_KEY = Buffer.alloc(32, 7).toString("base64");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
});

describe("promotion hours and blocked countries", () => {
  it("start with Nigeria and South Africa's hours and the US and Canada blocked, and the gateway reads them", async () => {
    const r = await M.countryRules(admin);
    expect(r.hours.find((h) => h.country === "NG")?.days).toHaveLength(7);
    const za = r.hours.find((h) => h.country === "ZA")!;
    expect(za.days.find((d) => d.day === 6)).toEqual({ day: 6, opens: "09:00", closes: "13:00" });
    expect(za.days.find((d) => d.day === 7)).toBeUndefined();
    expect(r.blocked.map((b) => b.country)).toEqual(expect.arrayContaining(["US", "CA"]));
    const [cfg] = await asGateway<{ c: { promo_hours: { country: string; day: number; opens: string }[]; blocked_countries: string[] } }>("select messaging.gw_config() c");
    expect(cfg.c.promo_hours.find((h) => h.country === "NG" && h.day === 1)?.opens).toBe("08:00");
    expect(cfg.c.blocked_countries).toEqual(expect.arrayContaining(["US", "CA"]));
  });

  it("only the super admin changes them; each change is audited and checked", async () => {
    await expect(M.setPromoHours(owner, meta, { country: "GH", zone: "Africa/Accra", days: [] })).rejects.toThrow(ForbiddenError);
    no(await M.setPromoHours(admin, meta, { country: "GH", zone: "Mars/Olympus", days: [{ day: 1, opens: "08:00", closes: "20:00" }] }));
    no(await M.setPromoHours(admin, meta, { country: "GH", zone: "Africa/Accra", days: [{ day: 1, opens: "20:00", closes: "08:00" }] }));
    no(await M.setPromoHours(admin, meta, { country: "GH", zone: "Africa/Accra", days: [{ day: 1, opens: "08:00", closes: "20:00" }, { day: 1, opens: "09:00", closes: "10:00" }] }));
    ok(await M.setPromoHours(admin, meta, { country: "gh", zone: "Africa/Accra", days: [{ day: 1, opens: "08:00", closes: "20:00" }, { day: 2, opens: "08:00", closes: "18:00" }] }));
    expect((await M.countryRules(admin)).hours.find((h) => h.country === "GH")?.days).toHaveLength(2);
    // Removing a country's hours needs a reason (S-357): they are usually the law there.
    no(await M.setPromoHours(admin, meta, { country: "GH", zone: "Africa/Accra", days: [] }));
    ok(await M.setPromoHours(admin, meta, { country: "GH", zone: "Africa/Accra", days: [], reason: "Test country" }));
    expect((await M.countryRules(admin)).hours.find((h) => h.country === "GH")).toBeUndefined();
    expect((await db<{ n: number }>("select count(*)::int n from platform.audit_log where action = 'sms.promo_hours_set' and target_id = 'GH'"))[0].n).toBe(2);
    // The database refuses a time zone it doesn't know, whoever writes it.
    await expect(db("insert into messaging.promo_hours(country, zone, day, opens, closes) values ('GH', 'Africa/Nowhere', 3, '08:00', '20:00')")).rejects.toThrow();
    // 24:00 can't be read by the gateway (S-355), and one country has one zone (S-357).
    await expect(db("insert into messaging.promo_hours(country, zone, day, opens, closes) values ('GH', 'Africa/Accra', 3, '08:00', '24:00')")).rejects.toThrow();
    await expect(db("insert into messaging.promo_hours(country, zone, day, opens, closes) values ('ZA', 'Africa/Lagos', 7, '08:00', '20:00')")).rejects.toThrow(/one time zone/);


    await expect(M.setCountryBlocked(owner, meta, { country: "GH", blocked: true, reason: "test" })).rejects.toThrow(ForbiddenError);
    no(await M.setCountryBlocked(admin, meta, { country: "GH", blocked: true }));
    ok(await M.setCountryBlocked(admin, meta, { country: "GH", blocked: true, reason: "Pumping seen" }));
    expect((await M.countryRules(admin)).blocked.find((b) => b.country === "GH")?.reason).toBe("Pumping seen");
    // A new reason updates the block; the same one again changes and records nothing (S-358).
    ok(await M.setCountryBlocked(admin, meta, { country: "GH", blocked: true, reason: "Pumping seen twice" }));
    ok(await M.setCountryBlocked(admin, meta, { country: "GH", blocked: true, reason: "Pumping seen twice" }));
    expect((await M.countryRules(admin)).blocked.find((b) => b.country === "GH")?.reason).toBe("Pumping seen twice");
    ok(await M.setCountryBlocked(admin, meta, { country: "GH", blocked: false }));
    ok(await M.setCountryBlocked(admin, meta, { country: "GH", blocked: false }));
    expect((await M.countryRules(admin)).blocked.find((b) => b.country === "GH")).toBeUndefined();
    expect((await db<{ n: number }>("select count(*)::int n from platform.audit_log where action in ('sms.country_blocked','sms.country_opened') and target_id = 'GH'"))[0].n).toBe(3);
    // A text stopped at send time because its country was blocked after acceptance has a plain meaning (S-356).
    expect((await db<{ m: string }>("select messaging.gw_error_meaning('country_blocked', 'rejected') m"))[0].m).toMatch(/stopped sending to this country/);
  });
});

describe("partner licences", () => {
  it("are saved with the partner and alerted 30 days before they run out", async () => {
    const soon = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    const name = "Licensed " + randomBytes(3).toString("hex");
    const { id } = ok(await M.savePartner(admin, meta, { name, kind: "smpp", host: "smsc.example.test", port: 2775, tls: true, systemId: "plgw",
      binds: 1, tps: 10, windowSize: 10, currency: "NGN", status: "active", licenceKind: "international_aggregator", licenceRef: "NCC/IA2P/001", licenceExpires: soon }));
    const view = (await M.listPartners(admin)).find((p) => p.id === id)!;
    expect(view).toMatchObject({ licenceKind: "international_aggregator", licenceRef: "NCC/IA2P/001", licenceExpires: soon });
    no(await M.savePartner(admin, meta, { name, partnerId: id, kind: "smpp", host: "smsc.example.test", port: 2775, tls: true, systemId: "plgw",
      binds: 1, tps: 10, windowSize: 10, currency: "NGN", status: "active", licenceKind: "pirate" }));
    // A partner must be live to count: turn it on with a password first.
    ok(await M.setPartnerPassword(admin, meta, { partnerId: id, password: "pw1" }));
    ok(await M.savePartner(admin, meta, { name, partnerId: id, kind: "smpp", host: "smsc.example.test", port: 2775, tls: true, systemId: "plgw",
      binds: 1, tps: 10, windowSize: 10, currency: "NGN", status: "active", licenceKind: "international_aggregator", licenceExpires: soon }));
    await M.checkSmsPartners();
    const alerts = await db<{ n: number }>("select count(*)::int n from admin.security_alerts where kind = 'sms' and detail->>'ref' = $1", [`partner-licence:${id}:${soon}`]);
    expect(alerts[0].n).toBe(1);
  });
});

describe("sender names", () => {
  it("generic names are refused when asked for, whatever the look-alike spelling", async () => {
    for (const s of ["Info", "INF0", "Customer Service", "B4NK", "Verify", "InfoAlert", "Bank-Alert", "CBN Alerts", "Police NG", "MTN Promo"])
      no(await M.requestSenderId(owner, meta, { sender: s }));
    ok(await M.requestSenderId(owner, meta, { sender: "AcmeFoods" }));
    // A short network name inside a longer word is someone else's brand, not the network (S-359).
    ok(await M.requestSenderId(owner, meta, { sender: "GlobalBank" }));
    expect(M.genericSenderProblem("08031234567")).toBeNull();
  });

  it("a name that looks like another business's protected name can't be approved", async () => {
    const other = await makeTenant();
    await db("insert into messaging.protected_senders(sender_lower, owner_tenant_id) values ('globalbank', $1) on conflict do nothing", [other]);
    const { id } = ok(await M.requestSenderId(owner, meta, { sender: "G1obalBank" }));
    const r = no(await M.decideSenderId(admin, meta, { senderId: id, approve: true }));
    expect(r.error).toMatch(/looks like "globalbank"/);
    ok(await M.decideSenderId(admin, meta, { senderId: id, approve: false, note: "Looks like another brand." }));
    // An "I" for an "l", and the name inside a longer one, are caught too (S-354).
    for (const s of ["GLOBAIBANK", "GlobalBankN"]) {
      const r2 = ok(await M.requestSenderId(owner, meta, { sender: s }));
      expect(no(await M.decideSenderId(admin, meta, { senderId: r2.id, approve: true })).error).toMatch(/globalbank/);
    }
  });
});
