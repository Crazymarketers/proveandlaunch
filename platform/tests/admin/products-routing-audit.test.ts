import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as C from "@/platform/admin/commands";
import { auditPage, AUDIT_PAGE_SIZE, businesses, platformRoute } from "@/platform/admin/console";
import { ForbiddenError } from "@/platform/identity/errors";
import { FOLLOW_DEFAULT } from "@/platform/integrations/routing";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";

/**
 * Super admin update of 2026-12-08:
 * 1. Products: SMS is an add-on switch next to Prove, Launch and Run ("AI agents"). It needs Launch or Run, and only the
 *    platform turns it on or off, with a reason and an audit entry.
 * 2. Provider routing has two levels: one platform default, and per-business overrides that fall back to it.
 * 3. The audit log is read 10 entries a page, filtered in the database, not one endless list.
 */
const meta = { ip: "203.0.113.31", userAgent: "vitest" };
let admin: Actor, owner: Actor, tenant: string, other: string, ownerUser: string;

const sys = <T>(fn: Parameters<typeof withPlatform<T>>[1]) => withPlatform(PLATFORM_ACTOR, fn);
const lastAudit = (action: string) => sys(async (q) => (await q.query("select * from platform.audit_log where action = $1 order by id desc limit 1", [action])).rows[0]);
const products = async (t: string) => (await sys((q) => q.query<{ products: Record<string, boolean> }>("select products from identity.tenants where id = $1", [t]))).rows[0].products;
const asOwnerOf = <T>(t: string, user: string, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: t, userId: user, role: "owner" }, fn);
const routeFor = (t: string, user: string, cap: string) => asOwnerOf(t, user, async (q) => (await q.query<{ c: string | null }>("select integrations.route_for($1) c", [cap])).rows[0].c);

beforeAll(async () => {
  tenant = await makeTenant("Products " + randomUUID().slice(0, 6));
  other = await makeTenant("Routing other " + randomUUID().slice(0, 6));
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  ownerUser = await makeUser(tenant, "owner");
  owner = { userId: ownerUser, tenantId: tenant, role: "owner" };
});

afterAll(async () => {
  // Other suites expect the built-in default route.
  await sys((q) => q.query("update integrations.default_routing set choices = '{}'::jsonb"));
});

describe("the SMS add-on", () => {
  it("is turned on and off only by platform staff", async () => {
    await expect(C.setProduct(owner, meta, { tenantId: tenant, product: "sms", on: true })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("needs Launch or Run, asks for a reason to turn off, and audits each change", async () => {
    // makeTenant gets the database default: Launch only.
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "sms", on: true })).toMatchObject({ ok: true });
    expect(await products(tenant)).toMatchObject({ launch: true, sms: true });
    expect(await lastAudit("product.turned_on")).toMatchObject({ tenant_id: tenant, actor_user_id: admin.userId });
    // Turning Launch off would leave SMS with nothing to text from, unless Run is on.
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "prove", on: true })).toMatchObject({ ok: true });
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "launch", on: false, reason: "Moving to research" }))
      .toEqual({ ok: false, error: "SMS texts from Launch or Run. Turn SMS off first, or turn Run on." });
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "sms", on: false })).toMatchObject({ ok: false });
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "sms", on: false, reason: "Not texting yet" })).toMatchObject({ ok: true });
    expect(await products(tenant)).toMatchObject({ sms: false });
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "launch", on: false, reason: "Moving to research" })).toMatchObject({ ok: true });
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "sms", on: true }))
      .toEqual({ ok: false, error: "SMS texts from Launch or Run. Turn one of those on first." });
    await C.setProduct(admin, meta, { tenantId: tenant, product: "launch", on: true });
  });

  it("is kept to a boolean by the database, and SMS alone is never enough", async () => {
    const set = (v: string) => sys((q) => q.query("update identity.tenants set products = $2::jsonb where id = $1", [other, v]));
    await expect(set('{"prove":false,"launch":true,"run":false,"sms":"yes"}')).rejects.toThrow();
    await expect(set('{"prove":false,"launch":false,"run":false,"sms":true}')).rejects.toThrow();
    await expect(set('{"prove":false,"launch":true,"run":false,"texts":true}')).rejects.toThrow();
    await set('{"prove":false,"launch":true,"run":false,"sms":true}');
    await set('{"prove":false,"launch":true,"run":false}');
  });

  it("can be asked for from Billing like any other product", async () => {
    await sys((q) => q.query("insert into identity.product_requests(tenant_id, product, requested_by) values ($1,'sms',$2)", [tenant, ownerUser]));
    await sys((q) => q.query("update identity.product_requests set status = 'declined', decided_at = now() where tenant_id = $1", [tenant]));
  });
});

describe("platform default routing", () => {
  it("is changed only by platform staff, only to listed sources, with a reason, and audited", async () => {
    await expect(C.setDefaultRouting(owner, meta, { patch: { con: "Apollo only" }, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await C.setDefaultRouting(admin, meta, { patch: { con: "Evil provider" }, reason: "Costs" })).toMatchObject({ ok: false });
    expect(await C.setDefaultRouting(admin, meta, { patch: { con: "Apollo only" }, reason: "" })).toMatchObject({ ok: false });
    // Calls and texts are each business's own choice (their own phone system or our lines).
    expect(await C.setDefaultRouting(admin, meta, { patch: { voice: "Customer RingCentral" }, reason: "Costs" })).toMatchObject({ ok: false });
    const r = await C.setDefaultRouting(admin, meta, { patch: { con: "Apollo only", ver: "MillionVerifier" }, reason: "Lower costs" });
    expect(r).toMatchObject({ ok: true, data: { previous: { con: "Apollo → Lusha → treg", ver: "treg" } } });
    expect(await lastAudit("routing.default_changed")).toMatchObject({ actor_user_id: admin.userId, tenant_id: null, reason: "Lower costs" });
    expect(await sys((q) => platformRoute(q))).toMatchObject({ con: "Apollo only", ver: "MillionVerifier", sig: "TheirStack" });
  });

  it("is what a business without its own choice uses, and an override wins over it", async () => {
    const otherOwner = await makeUser(other, "owner");
    await sys((q) => q.query("delete from integrations.routing where tenant_id = any($1::uuid[])", [[tenant, other]]));
    expect(await routeFor(other, otherOwner, "con")).toBe("Apollo only");
    expect(await routeFor(other, otherOwner, "ver")).toBe("MillionVerifier");
    expect(await routeFor(other, otherOwner, "sig")).toBe("TheirStack");

    expect(await C.changeRouting(admin, meta, { tenantId: tenant, patch: { con: "Lusha → Apollo" }, reason: "Better coverage for them" })).toMatchObject({ ok: true });
    expect(await routeFor(tenant, ownerUser, "con")).toBe("Lusha → Apollo");
    expect(await routeFor(tenant, ownerUser, "ver")).toBe("MillionVerifier");

    const list = await sys((q) => businesses(q));
    const mine = list.find((b) => b.id === tenant)!, theirs = list.find((b) => b.id === other)!;
    expect(mine.route).toMatchObject({ con: "Lusha → Apollo", ver: "MillionVerifier" });
    expect(mine.overrides).toEqual(["con"]);
    expect(theirs.overrides).toEqual([]);

    // Back to the platform default for one kind of data.
    expect(await C.changeRouting(admin, meta, { tenantId: tenant, patch: { con: FOLLOW_DEFAULT }, reason: "Follow the platform" })).toMatchObject({ ok: true });
    expect(await routeFor(tenant, ownerUser, "con")).toBe("Apollo only");
    expect(await lastAudit("routing.changed")).toMatchObject({ metadata: expect.objectContaining({ before: "Lusha → Apollo", after: "Platform default (Apollo only)" }) });
  });

  it("moves every business that follows it, but not one with its own choice", async () => {
    const otherOwner = await makeUser(other, "owner");
    await C.changeRouting(admin, meta, { tenantId: tenant, patch: { con: "Apollo → Lusha" }, reason: "Their own" });
    await C.setDefaultRouting(admin, meta, { patch: { con: "Apollo → Lusha → treg" }, reason: "Back to standard" });
    expect(await routeFor(other, otherOwner, "con")).toBe("Apollo → Lusha → treg");
    expect(await routeFor(tenant, ownerUser, "con")).toBe("Apollo → Lusha");
  });

  it("is cleared for everyone with 'Use the default for everyone', keeping each business's own calling", async () => {
    await C.changeRouting(admin, meta, { tenantId: tenant, patch: { voice: "Customer RingCentral" }, reason: "Own phones" });
    expect(await C.applyDefaultRouting(admin, meta, { reason: "Tidy up" })).toMatchObject({ ok: true });
    const mine = (await sys((q) => businesses(q))).find((b) => b.id === tenant)!;
    expect(mine.overrides).toEqual(["voice"]);
    expect(mine.route.con).toBe("Apollo → Lusha → treg");
  });

  it("is never readable by a business", async () => {
    expect((await asOwnerOf(tenant, ownerUser, (q) => q.query("select * from integrations.default_routing"))).rows).toEqual([]);
    await expect(asOwnerOf(tenant, ownerUser, (q) => q.query("update integrations.default_routing set choices = '{\"con\":\"Apollo only\"}'"))).resolves.toMatchObject({ rowCount: 0 });
  });
});

describe("audit log pages", () => {
  let paged: string;
  beforeAll(async () => {
    paged = await makeTenant("Paged " + randomUUID().slice(0, 6));
    await sys(async (q) => {
      for (let i = 0; i < 23; i++) {
        await q.query("insert into platform.audit_log(tenant_id, actor_role, action, reason, at) values ($1,'system','business.suspended',$2, now() - ($3 || ' minutes')::interval)",
          [paged, `paged entry ${i}`, String(i)]);
      }
      await q.query("insert into platform.audit_log(tenant_id, actor_role, action, reason, at) values ($1,'system','credits.added','an old one', now() - interval '20 days')", [paged]);
    });
  });

  it("returns 10 entries a page, newest first, with the total and page count", async () => {
    const p1 = await sys((q) => auditPage(q, { filter: { tenantId: paged }, page: 1 }));
    expect(AUDIT_PAGE_SIZE).toBe(10);
    expect(p1.rows).toHaveLength(10);
    expect(p1).toMatchObject({ total: 24, page: 1, pages: 3 });
    expect(p1.rows[0].reason).toBe("paged entry 0");
    const p3 = await sys((q) => auditPage(q, { filter: { tenantId: paged }, page: 3 }));
    expect(p3.rows).toHaveLength(4);
    expect(p3.rows.at(-1)!.reason).toBe("an old one");
    // No entry shows twice across pages.
    const p2 = await sys((q) => auditPage(q, { filter: { tenantId: paged }, page: 2 }));
    expect(new Set([...p1.rows, ...p2.rows, ...p3.rows].map((r) => r.id)).size).toBe(24);
  });

  it("keeps a page number in range", async () => {
    expect(await sys((q) => auditPage(q, { filter: { tenantId: paged }, page: 99 }))).toMatchObject({ page: 3 });
    expect(await sys((q) => auditPage(q, { filter: { tenantId: paged }, page: -4 }))).toMatchObject({ page: 1 });
    const none = await sys((q) => auditPage(q, { filter: { tenantId: paged, q: "nothing like this" }, page: 2 }));
    expect(none).toMatchObject({ total: 0, page: 1, pages: 1, rows: [] });
  });

  it("filters in the database: words, who, business, period and dates", async () => {
    const f = (filter: Parameters<typeof auditPage>[1]["filter"]) => sys((q) => auditPage(q, { filter: { tenantId: paged, ...filter }, page: 1 }));
    expect((await f({ q: "entry 17" })).total).toBe(1);
    expect((await f({ q: "credits added" })).total).toBe(1); // the readable label, not the key
    expect((await f({ q: "paged " })).total).toBe(24); // the business name ("Paged …")
    expect((await f({ kind: "Staff" })).total).toBe(0);
    expect((await f({ kind: "System" })).total).toBe(24);
    expect((await f({ period: "Last 7 days" })).total).toBe(23);
    const d = new Date(Date.now() - 20 * 86_400_000), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    expect((await f({ period: "Custom", from: day, to: day })).total).toBe(1);
    expect((await f({ period: "Custom", from: "2030-01-02", to: "2030-01-01" })).total).toBe(0);
    // Wildcards in the search are matched as plain text.
    expect((await f({ q: "%" })).total).toBe(0);
  });

  it("finds entries by the person's name", async () => {
    const who = await makeUser(paged, "owner");
    await sys((q) => q.query("update identity.users set name = 'Zebulon Quartz' where id = $1", [who]));
    await sys((q) => q.query("insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, reason) values ($1,$2,'owner','team.invited','by name')", [paged, who]));
    const r = await sys((q) => auditPage(q, { filter: { tenantId: paged, q: "zebulon" }, page: 1 }));
    expect(r.total).toBe(1);
    expect(r.rows[0]).toMatchObject({ who: "Zebulon Quartz", kind: "Business" });
  });

  it("exports with the same filters, read on the server", async () => {
    const r = await C.exportAudit(admin, meta, { reason: "Review", filter: { tenantId: paged, q: "entry 1" } });
    expect(r.ok).toBe(true);
    const lines = String((r as unknown as { data: { csv: string } }).data.csv).split("\n");
    expect(lines).toHaveLength(1 + 11); // header + entry 1 and 10–19
  });
});
