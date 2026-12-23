import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Number lookups (migration 0120, IND-024 G10). Platform-only first: a business can't see or change lookups or read
 * the answers, only scheduled work picks numbers, and only the gateway reads the moved list. Then the loop: numbers
 * waiting in a running campaign are looked up (the demo partner says numbers ending 07 moved to Glo), kept, given to
 * the gateway when they moved, never more than the daily cap, and dropped when they expire.
 */

const meta = { ip: "203.0.113.120", userAgent: "vitest number lookups" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}
// An MTN prefix (803): the one ending 07 moved to Glo, the other stayed.
const MOVED = "2348031200107", STAYED = "2348031200111";
let owner: Actor, admin: Actor;
const settings = (o: Partial<M.LookupSettings> = {}) => ({ enabled: true, countries: ["NG"], dailyCap: 20000, keepDays: 30, ...o });

beforeAll(async () => {
  const t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  const [c] = await asOwner<{ id: string }>(`insert into messaging.campaigns(tenant_id, name, sender, class, text_enc, parts, encoding, status, recipients)
    values ($1, 'Lookups', 'ShopLK', 'marketing', 'v1.x', 1, 'gsm7', 'draft', 2) returning id::text`, [t]);
  await asOwner("insert into messaging.campaign_recipients(campaign_id, seq, tenant_id, msisdn) values ($1, 1, $2, $3::bigint), ($1, 2, $2, $4::bigint)", [c.id, t, MOVED, STAYED]);
  await asOwner("update messaging.campaigns set status = 'running', started_at = now() where id = $1", [c.id]);
  await asOwner("delete from messaging.number_networks where msisdn = any($1::bigint[])", [[MOVED, STAYED]]);
});

describe("number lookups: platform only", () => {
  it("keeps settings and answers from businesses", async () => {
    await expect(M.lookupConsole(owner)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.setLookupSettings(owner, meta, settings())).rejects.toBeInstanceOf(ForbiddenError);
    const seen = await withTenant({ tenantId: owner.tenantId!, userId: owner.userId, role: "owner" }, async (q) =>
      (await q.query("select (select count(*) from messaging.number_networks) + (select count(*) from messaging.lookup_settings) n")).rows[0].n);
    expect(Number(seen)).toBe(0);
  });
  it("lets only scheduled work pick numbers and only the gateway read the moved list", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.lookup_candidates(5, '{234}')"))).rejects.toThrow(/scheduled work only/);
    await expect(db("select * from messaging.gw_ported_numbers()")).rejects.toThrow(/permission denied/);
    expect(Array.isArray(await asGateway("select * from messaging.gw_ported_numbers()"))).toBe(true);
  });
  it("checks the settings and audits a change", async () => {
    expect((await M.setLookupSettings(admin, meta, settings({ countries: ["Nigeria"] }))).ok).toBe(false);
    expect((await M.setLookupSettings(admin, meta, settings({ keepDays: 31 }))).ok).toBe(false);
    expect((await M.setLookupSettings(admin, meta, settings({ countries: ["GH"] }))).ok).toBe(false);
    ok(await M.setLookupSettings(admin, meta, settings({ enabled: false, countries: ["ng", "NG"] })));
    expect((await M.lookupConsole(admin)).settings).toMatchObject({ enabled: false, countries: ["NG"] });
    const [a] = await db<{ n: number }>("select count(*)::int n from platform.audit_log where action = 'sms.lookup_settings_set' and actor_user_id = $1", [admin.userId]);
    expect(a.n).toBe(1);
  });
});

describe("number lookups: the loop", () => {
  it("does nothing while off, then looks up waiting numbers and gives the gateway the moved ones", async () => {
    expect(await M.checkNumberLookups()).toEqual({ looked: 0, moved: 0 });
    ok(await M.setLookupSettings(admin, meta, settings()));
    const r = await M.checkNumberLookups();
    expect(r.looked).toBeGreaterThanOrEqual(2);
    const rows = await db<{ msisdn: string; prefix_network: string; network: string | null; moved: boolean }>(
      "select msisdn::text, prefix_network, network, moved from messaging.number_networks where msisdn = any($1::bigint[]) order by msisdn", [[MOVED, STAYED]]);
    expect(rows).toEqual([
      { msisdn: MOVED, prefix_network: "mtn", network: "glo", moved: true },
      { msisdn: STAYED, prefix_network: "mtn", network: null, moved: false },
    ]);
    const ported = await asGateway<{ msisdn: string; network: string }>("select msisdn::text, network from messaging.gw_ported_numbers()");
    expect(ported).toContainEqual({ msisdn: MOVED, network: "glo" });
    expect(ported.find((p) => p.msisdn === STAYED)).toBeUndefined();
    const page = await M.lookupConsole(admin);
    expect(page.moves).toContainEqual(expect.objectContaining({ country: "NG", from: "mtn", to: "glo" }));
    expect(JSON.stringify(page)).not.toContain(MOVED);
  });
  it("doesn't look a number up again while its answer is fresh, and keeps to the daily cap", async () => {
    expect((await withPlatform(PLATFORM_ACTOR, (q) => q.query("select msisdn from messaging.lookup_candidates(5000, '{234}') where msisdn = any($1::bigint[])", [[MOVED, STAYED]]))).rowCount).toBe(0);
    await asOwner("update messaging.number_networks set expires_at = now() - interval '1 minute' where msisdn = any($1::bigint[])", [[MOVED, STAYED]]);
    // Today's lookups were counted before each partner call, so a cap below them leaves no room.
    const { today } = await M.lookupConsole(admin);
    expect(today).toBeGreaterThanOrEqual(2);
    ok(await M.setLookupSettings(admin, meta, settings({ dailyCap: 1 })));
    expect(await M.checkNumberLookups()).toEqual({ looked: 0, moved: 0 });
    // One run at a time: while another run holds the lease, nothing happens.
    ok(await M.setLookupSettings(admin, meta, settings()));
    await asOwner("update messaging.lookup_settings set run_until = now() + interval '5 minutes'");
    expect(await M.checkNumberLookups()).toEqual({ looked: 0, moved: 0 });
    await asOwner("update messaging.lookup_settings set run_until = null");
    // Expired answers were dropped, so the gateway no longer routes the number as moved.
    expect((await asGateway<{ msisdn: string }>("select msisdn::text from messaging.gw_ported_numbers()")).find((p) => p.msisdn === MOVED)).toBeUndefined();
    ok(await M.setLookupSettings(admin, meta, settings({ enabled: false })));
  });
});
