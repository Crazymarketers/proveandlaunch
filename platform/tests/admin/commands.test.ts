import { describe, it, expect, beforeAll } from "vitest";
import * as C from "@/platform/admin/commands";
import { ForbiddenError } from "@/platform/identity/errors";
import { withPlatform } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";
import { codeFor } from "../../../tests/helpers/authenticator";

const meta = { ip: "203.0.113.20", userAgent: "vitest" };
let admin: Actor, owner: Actor, tenant: string;

beforeAll(async () => {
  tenant = await makeTenant("Commands Co");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  owner = { userId: await makeUser(tenant, "owner"), tenantId: tenant, role: "owner" };
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    await q.query("insert into admin.price_book(version, unit_price_cents, note, starts) values (1, 10, 'seed', 'now') on conflict do nothing");
    for (const [k, n, fee, seats, cr, s] of [["starter", "Starter", 9900, 15, 1000, 0], ["growth", "Growth", 49900, 75, 6000, 1]] as const)
      await q.query("insert into admin.plans(key, name, price_cents, seats_included, credits_included, version, sort) values ($1,$2,$3,$4,$5,1,$6) on conflict do nothing", [k, n, fee, seats, cr, s]);
    await q.query("insert into admin.operation_prices(version, key, name, description, credits, partner_cost_cents) values (1,'lookup','Contact lookup','x',2,9) on conflict do nothing");
    await q.query("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 500, 'seed', 'opening')", [tenant]);
    await q.query("insert into integrations.routing(tenant_id, choices) values ($1, '{}') on conflict do nothing", [tenant]);
  });
});

const lastAudit = (action: string) => withPlatform(PLATFORM_ACTOR, async (q) =>
  (await q.query("select * from platform.audit_log where action = $1 order by id desc limit 1", [action])).rows[0]);

describe("console commands", () => {
  it("refuses anyone who isn't platform staff, before touching data", async () => {
    await expect(C.setSuspended(owner, meta, { tenantId: tenant, suspend: true, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(C.adjustCredits(owner, meta, { tenantId: tenant, kind: "add", amount: 5, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(C.exportAudit(owner, meta, { reason: "x", filter: {} })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("suspends with a reason and writes the audit entry with the staff member and IP", async () => {
    expect(await C.setSuspended(admin, meta, { tenantId: tenant, suspend: true, reason: "Payment overdue" })).toMatchObject({ ok: true });
    const a = await lastAudit("business.suspended");
    expect(a).toMatchObject({ tenant_id: tenant, actor_user_id: admin.userId, actor_role: "super_admin", reason: "Payment overdue", ip: meta.ip });
    expect(a.metadata).toMatchObject({ field: "Status", before: "Active", after: "Suspended" });
    expect((await C.setSuspended(admin, meta, { tenantId: tenant, suspend: false, reason: "Paid" })).ok).toBe(true);
  });

  it("needs a reason for sensitive actions", async () => {
    expect(await C.setSuspended(admin, meta, { tenantId: tenant, suspend: true, reason: "  " })).toEqual({ ok: false, error: "Add a short reason. It’s saved in the audit log." });
  });

  it("asks for the business name before removing credits, and never goes below zero", async () => {
    expect(await C.adjustCredits(admin, meta, { tenantId: tenant, kind: "fix", amount: 100, reason: "Double charge", code: await codeFor(admin.userId) }))
      .toEqual({ ok: false, error: "Type “Commands Co” exactly to confirm." });
    expect(await C.adjustCredits(admin, meta, { tenantId: tenant, kind: "refund", amount: 99999, reason: "x", typed: "Commands Co", code: await codeFor(admin.userId) }))
      .toEqual({ ok: false, error: "They have 500 credits. Enter that or less." });
    const r = await C.adjustCredits(admin, meta, { tenantId: tenant, kind: "add", amount: 250, reason: "Goodwill", code: await codeFor(admin.userId) });
    expect(r).toMatchObject({ ok: true, message: "250 credits added" });
    const bal = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select sum(delta)::int b from billing.credit_ledger where tenant_id = $1", [tenant])).rows[0].b);
    expect(bal).toBe(750);
  });

  it("rolls the audit entry back when the command fails half way", async () => {
    const before = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select count(*)::int n from platform.audit_log")).rows[0].n);
    expect((await C.changeRouting(admin, meta, { tenantId: tenant, patch: { con: "Evil provider" }, reason: "x" })).ok).toBe(false);
    const after = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select count(*)::int n from platform.audit_log")).rows[0].n);
    expect(after).toBe(before);
  });

  it("changes routing only to listed sources and records each change", async () => {
    const r = await C.changeRouting(admin, meta, { tenantId: tenant, patch: { ver: "ZeroBounce" }, reason: "Costs" });
    expect(r).toMatchObject({ ok: true });
    expect((await lastAudit("routing.changed")).metadata).toMatchObject({ field: "Verification", before: "Platform default (treg)", after: "ZeroBounce" });
  });

  it("won't make someone from another business the owner", async () => {
    const other = await makeTenant();
    const stranger = await makeUser(other, "sales");
    const r = await C.changeOwner(admin, meta, { tenantId: tenant, newOwnerId: stranger, reason: "x", typed: "Commands Co" });
    expect(r).toEqual({ ok: false, error: "That person isn’t in your business" });
  });

  it("allows one open support request per business", async () => {
    expect((await C.requestAccess(admin, meta, { tenantId: tenant, reason: "Calls not syncing" })).ok).toBe(true);
    expect(await C.requestAccess(admin, meta, { tenantId: tenant, reason: "Another reason here" })).toEqual({ ok: false, error: "There is already an open request for this business." });
  });

  it("builds the audit export on the server from the filters, escapes formulas and records the export", async () => {
    await withPlatform(PLATFORM_ACTOR, (q) => q.query(
      "insert into platform.audit_log(tenant_id, actor_role, action, reason, ip, metadata) values ($1,'super_admin','credits.added',$2,'1.2.3.4',$3)",
      [tenant, "=HYPERLINK(\"x\") zebra-export", JSON.stringify({ field: "Credits", before: "-2", after: "+1" })]));
    const r = await C.exportAudit(admin, meta, { reason: "Review", filter: { q: "zebra-export" } });
    if (!r.ok) throw new Error(r.error);
    const csv = String(r.data!.csv);
    expect(csv.split("\n")).toHaveLength(2);
    expect(csv).toContain(`"'=HYPERLINK(""x"") zebra-export"`);
    expect(csv).toContain(`"'+1"`);
    expect(csv).toContain(`"'-2"`);
    expect(csv).toContain("Commands Co");
    expect((await lastAudit("audit.exported")).metadata.after).toBe("1");
  });

  it("refuses an export when no entry matches the filters", async () => {
    expect(await C.exportAudit(admin, meta, { reason: "Review", filter: { q: "no-such-entry-anywhere" } }))
      .toEqual({ ok: false, error: "There is nothing to export. Clear the filters first." });
  });
});
