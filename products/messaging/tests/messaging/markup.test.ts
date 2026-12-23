import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Cost-plus prices (owner, 13 Dec 2026): each partner on a route has a buying price and its own markup, and the sell
 * price follows the partner that will carry the message. When the first partner can't carry (paused), the backup's
 * buying price plus the backup's markup is charged. Business and plan prices still win; the platform's list price is
 * the last level. Only the super admin sets markups, the credit's value and exchange rates, and each is audited.
 *
 * Lesotho (LS) is used so no other test's prices or routes get in the way.
 */

const meta = { ip: "203.0.113.14", userAgent: "vitest markup" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const today = () => new Date().toISOString().slice(0, 10);

let t: string, u: string, owner: Actor, other: Actor, admin: Actor, a: string, b: string, c: string;
const price = (who: Actor, network = "vcl", cls: "otp" | "transactional" | "marketing" = "marketing") =>
  M.priceFor(who, { country: "LS", network, class: cls });
const partner = async (label: string, currency: string) => {
  const id = randomUUID();
  await db(`insert into messaging.partners(id, name, kind, host, port, tls, system_id, currency, status)
            values ($1, $2, 'smpp', 'smsc.example.test', 2775, true, 'plgw', $3, 'active')`, [id, `${label} ${id.slice(0, 8)}`, currency]);
  return id;
};
const setStatus = (id: string, status: string) => asOwner("update messaging.partners set status = $2 where id = $1", [id, status]);

beforeAll(async () => {
  t = await makeTenant(); u = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, u], JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  other = { userId: await makeUser(u, "owner"), tenantId: u, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  a = await partner("Main", "USD");
  b = await partner("Backup", "ZAR");
  c = await partner("Third", "USD");
  // Main charges 0.2¢ a part, Backup 3 cents (ZAR), Third 0.5¢; prices are in thousandths of the minor unit.
  ok(await M.publishPartnerPrice(admin, meta, { partnerId: a, country: "LS", network: "*", class: "*", costMilliMinor: 200 }));
  ok(await M.publishPartnerPrice(admin, meta, { partnerId: b, country: "LS", network: "vcl", class: "*", costMilliMinor: 3000 }));
  ok(await M.publishPartnerPrice(admin, meta, { partnerId: c, country: "LS", network: "*", class: "*", costMilliMinor: 500 }));
});
afterAll(async () => {
  await asOwner("delete from messaging.credit_value");
  await asOwner("delete from messaging.fx_rates where base = 'ZAR' or quote = 'ZAR'");
});

describe("cost-plus prices", () => {
  it("are set by the super admin only, and audited", async () => {
    await expect(M.setCreditValue(owner, meta, { currency: "USD", minorPerCredit: 10 })).rejects.toThrow(ForbiddenError);
    await expect(M.publishFxRate(owner, meta, { day: today(), base: "ZAR", quote: "USD", rate: 0.05 })).rejects.toThrow(ForbiddenError);
    await expect(M.saveRoute(owner, meta, { country: "LS", network: "*", class: "*", partnerIds: [a], markups: [{ pct: 0, ucr: 0 }] }))
      .rejects.toThrow(ForbiddenError);
    await expect(M.routePrices(owner, { country: "LS", network: "vcl", class: "marketing" })).rejects.toThrow(ForbiddenError);
    expect((await M.setCreditValue(admin, meta, { currency: "usd", minorPerCredit: 10 })).ok).toBe(false);
    expect((await M.setCreditValue(admin, meta, { currency: "USD", minorPerCredit: 0 })).ok).toBe(false);
    // One credit nets us 10 cents.
    ok(await M.setCreditValue(admin, meta, { currency: "USD", minorPerCredit: 10 }));
    expect(await M.creditValue(admin)).toEqual({ currency: "USD", minorPerCredit: 10 });
    expect((await db("select 1 from platform.audit_log where action = 'sms.credit_value_set' and actor_user_id = $1", [admin.userId])).length).toBe(1);
  });

  it("refuse markups that don't match the partners or are negative", async () => {
    const base = { country: "LS", network: "*", class: "*", partnerIds: [a, b, c] };
    expect((await M.saveRoute(admin, meta, { ...base, markups: [{ pct: 10, ucr: 0 }] })).ok).toBe(false);
    expect((await M.saveRoute(admin, meta, { ...base, markups: [{ pct: -1, ucr: 0 }, { pct: 0, ucr: 0 }, { pct: 0, ucr: 0 }] })).ok).toBe(false);
    expect((await M.saveRoute(admin, meta, { ...base, markups: [{ pct: 1, ucr: -5 }, { pct: 0, ucr: 0 }, { pct: 0, ucr: 0 }] })).ok).toBe(false);
    // The database holds the same rule, whatever the app checked first.
    await expect(asOwner(`insert into messaging.routes(country, network, class, partner_ids, markup_pct, markup_ucr)
      values ('LS', 'econet', 'otp', $1, '{-1}', '{0}')`, [[a]])).rejects.toThrow();
  });

  it("charge the highest sell price of the partners that can carry, and only when all can be priced", async () => {
    // No route markups yet: the platform's list price.
    ok(await M.publishRate(admin, meta, { country: "LS", network: "*", class: "*", priceUcr: 9_000_000 }));
    ok(await M.saveRoute(admin, meta, { country: "LS", network: "*", class: "*", partnerIds: [a, b, c] }));
    expect(await price(owner)).toBe(9_000_000);
    ok(await M.saveRoute(admin, meta, { country: "LS", network: "*", class: "*", partnerIds: [a, b, c],
      markups: [{ pct: 50, ucr: 1000 }, { pct: 20, ucr: 0 }, { pct: 10, ucr: 500 }] }));
    // Backup bills in rand and there is no exchange rate yet: it can't be priced, so the route has no cost-plus price
    // and the list price applies (finding S-129: the gateway could still send through it).
    expect(await price(owner)).toBe(9_000_000);
    ok(await M.publishFxRate(admin, meta, { day: today(), base: "ZAR", quote: "USD", rate: 0.05 }));
    // Main: 0.2¢ = 20,000 µcr → +50% +1,000 = 31,000. Backup: 3 ZAR cents × 0.05 = 15,000 → +20% = 18,000.
    // Third: 0.5¢ = 50,000 → +10% +500 = 55,500. The highest is charged, so a failover never runs at a loss.
    expect(await price(owner)).toBe(55_500);
    expect(await price(other, "vcl", "otp")).toBe(55_500);
    // Backup has no buying price for another network: no cost-plus price there.
    expect(await price(owner, "econet")).toBe(9_000_000);
    const audited = await db<{ metadata: { markups: unknown; was: { markups: unknown } } }>(
      "select metadata from platform.audit_log where action = 'sms.route_saved' and actor_user_id = $1 order by id desc limit 1", [admin.userId]);
    expect(audited[0].metadata.markups).toEqual([{ pct: 50, ucr: 1000 }, { pct: 20, ucr: 0 }, { pct: 10, ucr: 500 }]);
    expect(audited[0].metadata.was.markups).toBeNull();
  });

  it("follow the partners that can carry: paused never, demoted still", async () => {
    await setStatus(c, "paused");
    try {
      expect(await price(owner)).toBe(31_000);
      await setStatus(a, "paused");
      expect(await price(owner)).toBe(18_000);
      await setStatus(b, "demoted");
      expect(await price(owner)).toBe(18_000);
      await setStatus(b, "paused");
      expect(await price(owner)).toBe(9_000_000);
    } finally {
      await setStatus(a, "active"); await setStatus(b, "active"); await setStatus(c, "active");
    }
    expect(await price(owner)).toBe(55_500);
  });

  it("correct a wrong exchange rate the same day, and ask before a big move", async () => {
    expect((await M.publishFxRate(admin, meta, { day: today(), base: "ZAR", quote: "ZAR", rate: 1 })).ok).toBe(false);
    // An inverted rate (20 instead of 0.05) is caught.
    const big = await M.publishFxRate(admin, meta, { day: today(), base: "ZAR", quote: "USD", rate: 20 });
    expect(big.ok === false && big.field).toBe("confirmMove");
    // A small correction the same day takes over: 3 × 0.06 = 18,000 µcr → +20% = 21,600 (Third is still higher).
    ok(await M.publishFxRate(admin, meta, { day: today(), base: "ZAR", quote: "USD", rate: 0.06 }));
    await setStatus(c, "paused"); await setStatus(a, "paused");
    try { expect(await price(owner)).toBe(21_600); } finally { await setStatus(a, "active"); await setStatus(c, "active"); }
    ok(await M.publishFxRate(admin, meta, { day: today(), base: "ZAR", quote: "USD", rate: 0.05 }));
  });

  it("never charge nothing: a free buying price with no markup is no price", async () => {
    const free = await partner("Free", "USD");
    ok(await M.publishPartnerPrice(admin, meta, { partnerId: free, country: "LS", network: "*", class: "*", costMilliMinor: 0 }));
    ok(await M.saveRoute(admin, meta, { country: "LS", network: "*", class: "otp", partnerIds: [free], markups: [{ pct: 50, ucr: 0 }] }));
    expect(await price(owner, "vcl", "otp")).toBe(9_000_000);
    await asOwner("delete from messaging.routes where country = 'LS' and class = 'otp' and tenant_id is null");
    // A currency we don't know the minor unit of is never guessed.
    expect((await asOwner("select messaging.minor_digits('CLF') d") as unknown as { d: number | null }[])[0].d).toBeNull();
  });

  it("show the super admin each partner's sell price and what a failover leaves us", async () => {
    const r = await M.routePrices(admin, { country: "LS", network: "vcl", class: "marketing" });
    expect(r.chargedUcr).toBe(55_500);
    expect(r.slots.map((x) => [x.position, x.costUcr, x.sellUcr, x.keepUcr])).toEqual([
      [1, 20_000, 31_000, 35_500], [2, 15_000, 18_000, 40_500], [3, 50_000, 55_500, 5_500]]);
    expect(r.slots[1]).toMatchObject({ partnerId: b, currency: "ZAR", costMilliMinor: 3000, markupPct: 20, markupUcr: 0 });
  });

  it("sit under a business's own price and its plan's, and a business's own route wins", async () => {
    ok(await M.publishRate(admin, meta, { tenantId: u, country: "LS", network: "*", class: "otp", priceUcr: 25_000 }));
    expect(await price(other, "vcl", "otp")).toBe(25_000);
    expect(await price(other, "vcl", "marketing")).toBe(55_500);
    // The business's own route, with its own markup on Main only.
    ok(await M.saveRoute(admin, meta, { tenantId: t, country: "LS", network: "vcl", class: "*", partnerIds: [a], markups: [{ pct: 0, ucr: 2000 }] }));
    expect(await price(owner)).toBe(22_000);
    expect(await price(other)).toBe(55_500);
    // A business's own route with no markups uses the list price.
    ok(await M.saveRoute(admin, meta, { tenantId: t, country: "LS", network: "vcl", class: "*", partnerIds: [a] }));
    expect(await price(owner)).toBe(9_000_000);
  });

  it("need a credit value: without one, the list price applies and nothing is free", async () => {
    await asOwner("delete from messaging.credit_value");
    expect(await price(other)).toBe(9_000_000);
    ok(await M.setCreditValue(admin, meta, { currency: "USD", minorPerCredit: 10 }));
    expect(await price(other)).toBe(55_500);
  });

  it("reach the gateway's early price list, and a business can't read costs", async () => {
    const lines = await asOwner("select tenant_id, network, class, price_ucr::int p from messaging.gw_markup_prices() where country = 'LS'");
    const rows = lines as unknown as { tenant_id: string | null; network: string; class: string; p: number }[];
    expect(rows.find((l) => l.tenant_id === null && l.network === "vcl" && l.class === "marketing")?.p).toBe(55_500);
    // Backup has no '*' buying price: the route is listed with no price, so the gateway stops there (S-131).
    const star = rows.find((l) => l.tenant_id === null && l.network === "*" && l.class === "*");
    expect(star).toBeDefined();
    expect(star?.p).toBeNull();
    // The business's own route without markups is listed too, so its estimate falls to the list price.
    expect(rows.find((l) => l.tenant_id === t && l.network === "vcl" && l.class === "marketing")).toMatchObject({ p: null });
    const seen = await import("@/shared/db/tenant").then(({ withTenant }) => withTenant(owner as Parameters<typeof withTenant>[0], async (q) =>
      (await q.query("select * from messaging.partner_cost_ucr($1, 'LS', 'vcl', 'marketing')", [a])).rows));
    expect(seen).toEqual([]);
  });
});
