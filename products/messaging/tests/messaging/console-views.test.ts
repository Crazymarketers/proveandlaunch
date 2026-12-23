import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { Client } from "pg";
import { withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * What the console's SMS gateway screens read (owner, 13 Dec 2026: build the screens). Platform only, because they
 * name partners and costs; the queue figures are counts only, so no business's numbers or texts reach the console.
 * Malawi (MW) is used so no other test's routes get in the way.
 */

const SMS = { prove: true, launch: true, run: false, sms: true };

let t: string, owner: Actor, admin: Actor, partner: string, name: string;

beforeAll(async () => {
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  partner = randomUUID();
  name = `MW ${partner.slice(0, 8)}`;
  await asOwner("insert into messaging.partners(id, name, kind, host, port, currency, status, system_id) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'MWK', 'active', 'mwsys')", [partner, name]);
  await asOwner("insert into messaging.partner_status(partner_id, binds, binds_up) values ($1, 2, 1)", [partner]);
  await asOwner("insert into messaging.partner_health(partner_id, network, hour, sent, delivered, failed, report_delay_s) values ($1, 'mw_tnm', date_trunc('hour', now()), 100, 90, 10, 4.5)", [partner]);
  await asOwner(`insert into messaging.routes(country, network, class, partner_ids, markup_pct, markup_ucr, sender_mode) values ('MW', 'mw_tnm', 'marketing', $1, '{12.5}', '{1000}', 'listed')`, [[partner]]);
  await asOwner("insert into messaging.route_senders(route_id, sender_lower) select id, 'shopmw' from messaging.routes where country = 'MW' and network = 'mw_tnm'");
  await asOwner("insert into messaging.sender_ids(tenant_id, sender, country, wants_transactional) values ($1, 'ShopMW', 'MW', true)", [t]);
});

describe("console SMS views", () => {
  it("are for the super admin only", async () => {
    for (const f of [M.gatewayOverview, M.listPartners, M.listRoutes, M.listSenderIds, M.listTransactionalBusinesses, M.listFxRates])
      await expect(f(owner)).rejects.toThrow(ForbiddenError);
  });

  it("show partners with live binds and the last day, never a password", async () => {
    const p = (await M.listPartners(admin)).find((x) => x.id === partner)!;
    expect(p).toMatchObject({ name, status: "active", bindsUp: 1, binds: 1, sent24: 100, delivered24: 90, failed24: 10, hasPassword: false, systemId: "mwsys" });
    expect(JSON.stringify(p)).not.toMatch(/credentials/);
  });

  it("show each route's partners in order with their markups and listed senders", async () => {
    const r = (await M.listRoutes(admin)).find((x) => x.country === "MW" && x.network === "mw_tnm")!;
    expect(r.partners).toEqual([{ id: partner, name, status: "active", markupPct: 12.5, markupUcr: 1000 }]);
    expect(r).toMatchObject({ tenantId: null, class: "marketing", senderMode: "listed", senders: ["shopmw"] });
  });

  it("put sender requests waiting first", async () => {
    const s = await M.listSenderIds(admin);
    const i = s.findIndex((x) => x.tenantId === t && x.sender === "ShopMW");
    expect(s[i]).toMatchObject({ status: "requested", wantsTransactional: true, transactional: false, documents: [] });
    expect(s.slice(0, i).every((x) => x.status === "requested")).toBe(true);
  });

  it("give the queue as counts only, with delivery per network", async () => {
    const o = await M.gatewayOverview(admin);
    expect(o.senderRequests).toBeGreaterThanOrEqual(1);
    expect(o.partners.active).toBeGreaterThanOrEqual(1);
    expect(typeof o.waiting).toBe("number");
    expect(o.networks.find((n) => n.network === "mw_tnm")).toEqual({ network: "mw_tnm", sent: 100, delivered: 90, failed: 10, reportDelayS: 4.5 });
    expect(await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select * from messaging.platform_overview()")).rowCount)).toBe(1);
  });

  it("give a business, the system and the gateway no traffic figures (finding S-157)", async () => {
    // Security definer: reads every business's messages, so its platform check is the only guard. A business owner
    // and a system job for one business get no row at all; the gateway's role may not call it.
    const sql = "select * from messaging.platform_overview()";
    expect(await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, async (q) => (await q.query(sql)).rowCount)).toBe(0);
    expect(await withSystem(t, async (q) => (await q.query(sql)).rowCount)).toBe(0);
    const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
    await c.connect();
    try { await expect(c.query(sql)).rejects.toThrow(/permission denied/); } finally { await c.end(); }
  });
});
