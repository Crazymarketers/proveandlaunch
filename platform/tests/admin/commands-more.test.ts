import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as C from "@/platform/admin/commands";
import { openSystemIncident, raiseAlert } from "@/platform/admin/alerts";
import { ForbiddenError } from "@/platform/identity/errors";
import { withPlatform } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";

/**
 * The super admin commands the first console tests didn't reach (QA review 2026-12-05, M2): each refuses anyone who isn't
 * platform staff, validates its input, and writes its audit entry with the staff member, in the same transaction.
 */
const meta = { ip: "203.0.113.21", userAgent: "vitest" };
let admin: Actor, owner: Actor, tenant: string, tenantName: string;

const sys = <T>(fn: Parameters<typeof withPlatform<T>>[1]) => withPlatform(PLATFORM_ACTOR, fn);
const lastAudit = (action: string) => sys(async (q) => (await q.query("select * from platform.audit_log where action = $1 order by id desc limit 1", [action])).rows[0]);
const one = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => sys(async (q) => (await q.query(sql, args)).rows[0] as T);

beforeAll(async () => {
  tenantName = "More Commands " + randomUUID().slice(0, 6);
  tenant = await makeTenant(tenantName);
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  owner = { userId: await makeUser(tenant, "owner"), tenantId: tenant, role: "owner" };
  await sys(async (q) => {
    await q.query("insert into admin.price_book(version, unit_price_cents, note, starts) values (1, 10, 'seed', 'now') on conflict do nothing");
    for (const [k, n, fee, seats, cr, s] of [["starter", "Starter", 9900, 15, 1000, 0], ["growth", "Growth", 49900, 75, 6000, 1]] as const)
      await q.query("insert into admin.plans(key, name, price_cents, seats_included, credits_included, version, sort) values ($1,$2,$3,$4,$5,1,$6) on conflict do nothing", [k, n, fee, seats, cr, s]);
    await q.query("insert into admin.operation_prices(version, key, name, description, credits, partner_cost_cents) values (1,'lookup','Contact lookup','x',2,9) on conflict do nothing");
    await q.query("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 500, 'seed', 'opening')", [tenant]);
    await q.query("insert into integrations.routing(tenant_id, choices) values ($1, '{}') on conflict do nothing", [tenant]);
  });
});

describe("only platform staff", () => {
  it("are let through, before any data is touched", async () => {
    const calls = [
      () => C.setProduct(owner, meta, { tenantId: tenant, product: "prove", on: true }),
      () => C.startDeletion(owner, meta, { tenantId: tenant, reason: "x", typed: tenantName }),
      () => C.restoreBusiness(owner, meta, { tenantId: tenant }),
      () => C.setSeats(owner, meta, { tenantId: tenant, seats: 5 }),
      () => C.reverseCredits(owner, meta, { tenantId: tenant, entryId: "1" }),
      () => C.setSpendCap(owner, meta, { key: "saleshandy", dollars: 5 }),
      () => C.retryJobs(owner, meta, {}),
      () => C.resendDeliveries(owner, meta, {}),
      () => C.setRoutingRule(owner, meta, { rule: "failover", on: false }),
      () => C.setAlertStatus(owner, meta, { id: randomUUID(), to: "investigating" }),
      () => C.advanceIncident(owner, meta, { id: randomUUID() }),
    ];
    for (const call of calls) await expect(call()).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("business commands", () => {
  it("asks for a reason to turn a product off, keeps at least one on, and audits each change", async () => {
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "prove", on: true })).toMatchObject({ ok: true });
    expect((await lastAudit("product.turned_on"))).toMatchObject({ tenant_id: tenant, actor_user_id: admin.userId });
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "launch", on: false })).toMatchObject({ ok: false });
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "launch", on: false, reason: "Asked by owner" })).toMatchObject({ ok: true });
    expect(await C.setProduct(admin, meta, { tenantId: tenant, product: "prove", on: false, reason: "Asked by owner" }))
      .toEqual({ ok: false, error: "A business needs at least one product. Turn another one on first." });
    await C.setProduct(admin, meta, { tenantId: tenant, product: "launch", on: true });
  });

  it("deletes only with the exact name typed, keeps 30 days, and restores", async () => {
    expect(await C.startDeletion(admin, meta, { tenantId: tenant, reason: "Closing", typed: "wrong" })).toEqual({ ok: false, error: `Type “${tenantName}” exactly to confirm.` });
    expect(await C.startDeletion(admin, meta, { tenantId: tenant, reason: "Closing", typed: tenantName })).toMatchObject({ ok: true });
    const t = await one<{ status: string; delete_after: Date }>("select status, delete_after from identity.tenants where id = $1", [tenant]);
    expect(t.status).toBe("deleting");
    expect(new Date(t.delete_after).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
    expect(await lastAudit("business.deletion_started")).toMatchObject({ tenant_id: tenant, reason: "Closing" });
    expect(await C.restoreBusiness(admin, meta, { tenantId: tenant })).toMatchObject({ ok: true });
    expect((await one<{ status: string }>("select status from identity.tenants where id = $1", [tenant])).status).toBe("active");
    expect(await C.restoreBusiness(admin, meta, { tenantId: tenant })).toMatchObject({ ok: true, message: `${tenantName} isn’t being deleted` });
  });

  it("never sets seats below the people already using them", async () => {
    await makeUser(tenant, "sales");
    expect(await C.setSeats(admin, meta, { tenantId: tenant, seats: 1 })).toMatchObject({ ok: false });
    expect(await C.setSeats(admin, meta, { tenantId: tenant, seats: 0 })).toMatchObject({ ok: false, error: "Enter a number of seats, like 25." });
    expect(await C.setSeats(admin, meta, { tenantId: tenant, seats: 30 })).toMatchObject({ ok: true });
    expect(await lastAudit("seats.changed")).toMatchObject({ tenant_id: tenant, actor_user_id: admin.userId });
  });

  it("undoes the person's own credit line once, by its id, audited (S-248)", async () => {
    const line = await one<{ id: string }>("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 20, 'Credits added · test', 'purchase', $2) returning id::text", [tenant, admin.userId]);
    const before = (await one<{ b: number }>("select sum(delta)::int b from billing.credit_ledger where tenant_id = $1", [tenant])).b;
    const someoneElse = { userId: randomUUID(), tenantId: null, role: "super_admin" as const };
    expect(await C.reverseCredits(someoneElse, meta, { tenantId: tenant, entryId: line.id })).toMatchObject({ ok: false });
    expect(await C.reverseCredits(admin, meta, { tenantId: tenant, entryId: line.id })).toMatchObject({ ok: true });
    expect(await C.reverseCredits(admin, meta, { tenantId: tenant, entryId: line.id })).toMatchObject({ ok: false });
    expect((await one<{ b: number }>("select sum(delta)::int b from billing.credit_ledger where tenant_id = $1", [tenant])).b).toBe(before - 20);
    expect(await lastAudit("action.undone")).toMatchObject({ tenant_id: tenant });
  });

  it("creates a business only on a real plan, with a real website, and never twice with one name", async () => {
    const base = { name: "New Biz " + randomUUID().slice(0, 6), website: "https://newbiz.example", country: "Kenya", industry: "", ownerName: "Ada Owner",
      ownerEmail: `ada-${randomUUID().slice(0, 6)}@newbiz.example`, planKey: "growth", prove: false, launch: true, run: false, credits: 6000, route: "Standard" as const };
    expect(await C.createBusiness(admin, meta, { ...base, planKey: "nope" })).toEqual({ ok: false, error: "That plan isn’t available any more." });
    expect(await C.createBusiness(admin, meta, { ...base, website: "not a url" })).toEqual({ ok: false, error: "Enter the website, like company.com, or leave it empty." });
    expect(await C.createBusiness(admin, meta, { ...base, prove: false, launch: false, run: false })).toMatchObject({ ok: false });
    expect(await C.createBusiness(admin, meta, base)).toMatchObject({ ok: true });
    expect(await lastAudit("business.created")).toMatchObject({ actor_user_id: admin.userId });
    expect(await C.createBusiness(admin, meta, { ...base, ownerEmail: "other@newbiz.example" })).toEqual({ ok: false, error: "A business with that name already exists." });
  });
});

describe("partners, queues and routing", () => {
  it("saves a spending cap in cents and audits it", async () => {
    expect(await C.setSpendCap(admin, meta, { key: "saleshandy", dollars: 0 })).toMatchObject({ ok: false });
    expect(await C.setSpendCap(admin, meta, { key: "saleshandy", dollars: 1200 })).toMatchObject({ ok: true, message: "Cap saved" });
    expect((await one<{ c: number }>("select spend_cap_cents::int c from integrations.providers where key = 'saleshandy'")).c).toBe(120000);
    expect(await lastAudit("cap.set")).toMatchObject({ actor_user_id: admin.userId });
  });

  it("retries failed jobs and resends failed deliveries, one or all, and says when there's nothing to do", async () => {
    const id = "job-" + randomUUID().slice(0, 8), del = "del-" + randomUUID().slice(0, 8);
    await sys(async (q) => {
      await q.query("insert into platform.failed_jobs(id, tenant_id, provider_key, error, attempts, status) values ($1, $2, 'saleshandy', 'timeout', 1, 'failed')", [id, tenant]);
      await q.query("insert into platform.webhook_deliveries(id, tenant_id, event, target, error, attempts, status) values ($1, $2, 'lead.created', 'https://hooks.example', '500', 1, 'failed')", [del, tenant]);
    });
    expect(await C.retryJobs(admin, meta, { id })).toMatchObject({ ok: true });
    expect((await one<{ status: string }>("select status from platform.failed_jobs where id = $1", [id])).status).toBe("retrying");
    expect(await C.retryJobs(admin, meta, { id })).toMatchObject({ ok: true, message: "Nothing is waiting to retry" });
    expect(await C.resendDeliveries(admin, meta, {})).toMatchObject({ ok: true });
    expect(await C.resendDeliveries(admin, meta, {})).toMatchObject({ ok: true, message: "Nothing is waiting to be sent" });
  });

  it("switches a routing rule and keeps the other as it was", async () => {
    expect(await C.setRoutingRule(admin, meta, { rule: "weekly", on: false })).toMatchObject({ ok: true });
    const v = (await one<{ value: { failover: boolean; weekly: boolean } }>("select value from admin.platform_settings where key = 'routing_rules'")).value;
    expect(v).toMatchObject({ weekly: false });
    expect(v.failover).not.toBe(false);
  });
});

describe("alerts and incidents", () => {
  it("raises one alert per cause, closes it only with a reason, and signs the person out", async () => {
    const ref = "ref-" + randomUUID().slice(0, 8);
    expect(await sys((q) => raiseAlert(q, { kind: "privacy_deadline", severity: "high", summary: "Deletion due soon", ref, label: "Deletion", tenantId: tenant }))).toBe(true);
    expect(await sys((q) => raiseAlert(q, { kind: "privacy_deadline", severity: "high", summary: "Deletion due soon", ref, label: "Deletion", tenantId: tenant }))).toBe(false);
    const a = await one<{ id: string }>("select id from admin.security_alerts where detail->>'ref' = $1", [ref]);
    expect(await C.setAlertStatus(admin, meta, { id: a.id, to: "closed" })).toMatchObject({ ok: false });
    expect(await C.setAlertStatus(admin, meta, { id: a.id, to: "investigating" })).toMatchObject({ ok: true });
    expect(await C.setAlertStatus(admin, meta, { id: a.id, to: "investigating" })).toMatchObject({ ok: true, message: "Nothing to change" });
    expect(await C.setAlertStatus(admin, meta, { id: a.id, to: "closed", reason: "Handled" })).toMatchObject({ ok: true });
    expect(await lastAudit("security.alert_closed")).toMatchObject({ reason: "Handled", actor_user_id: admin.userId });
    // Closed: the same cause stays quiet by default, and comes back only for alerts raised with `again`.
    expect(await sys((q) => raiseAlert(q, { kind: "privacy_deadline", severity: "high", summary: "Deletion due soon", ref, label: "Deletion", tenantId: tenant }))).toBe(false);
    expect(await sys((q) => raiseAlert(q, { kind: "privacy_deadline", severity: "high", summary: "Deletion due soon", ref, label: "Deletion", tenantId: tenant, again: true }))).toBe(true);
    expect(await sys((q) => raiseAlert(q, { kind: "privacy_deadline", severity: "high", summary: "Deletion due soon", ref, label: "Deletion", tenantId: tenant, again: true }))).toBe(false);

    const victim = await makeUser(tenant, "sales");
    await sys((q) => q.query("insert into identity.sessions(tenant_id, user_id, token_hash, expires_at) values ($1, $2, $3, now() + interval '1 hour')", [tenant, victim, randomUUID()]));
    const s = await one<{ id: string }>("insert into admin.security_alerts(tenant_id, kind, severity, summary, detail) values ($1, 'failed_permission_check', 'medium', 'x', $2::jsonb) returning id", [tenant, JSON.stringify({ userId: victim })]);
    expect(await C.signOutPerson(admin, meta, { alertId: s.id, reason: "Suspicious" })).toMatchObject({ ok: true, message: "Signed out everywhere" });
    expect((await one<{ n: number }>("select count(*)::int n from identity.sessions where user_id = $1 and revoked_at is null", [victim])).n).toBe(0);
  });

  it("opens one incident per failure and walks it through its stages with an update each time", async () => {
    const title = "Partner down " + randomUUID().slice(0, 6);
    await sys((q) => openSystemIncident(q, { title, summary: "Breaker open", affected: ["Contacts"] }));
    await sys((q) => openSystemIncident(q, { title, summary: "Breaker open", affected: ["Contacts"] }));
    expect((await one<{ n: number }>("select count(*)::int n from admin.incidents where title = $1", [title])).n).toBe(1);
    const inc = await one<{ id: string }>("select id from admin.incidents where title = $1", [title]);
    expect(await C.postIncidentUpdate(admin, meta, { id: inc.id, body: " " })).toMatchObject({ ok: false });
    expect(await C.postIncidentUpdate(admin, meta, { id: inc.id, body: "Looking into it" })).toMatchObject({ ok: true });
    expect(await C.setIncidentNotify(admin, meta, { id: inc.id, notify: true })).toMatchObject({ ok: true });
    expect(await C.advanceIncident(admin, meta, { id: inc.id })).toMatchObject({ ok: true });
    expect((await one<{ status: string }>("select status from admin.incidents where id = $1", [inc.id])).status).toBe("monitoring");
    // The note names no partner: incidents can be about anything.
    const note = await one<{ body: string }>("select body from admin.incident_updates where incident_id = $1 order by at desc limit 1", [inc.id]);
    expect(note.body).not.toMatch(/Apollo/);
    await C.advanceIncident(admin, meta, { id: inc.id });
    expect((await one<{ status: string }>("select status from admin.incidents where id = $1", [inc.id])).status).toBe("resolved");
  });
});
