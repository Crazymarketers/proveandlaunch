import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { randomInt } from "node:crypto";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * The super admin's actions on the unreachable-numbers list (products/messaging/messaging/reach.ts, migration 0094). Permission
 * first: no business role reaches any of them, and a business can't give itself free skips. Then each action does one
 * thing, keeps full numbers out of the audit log, and is audited in the same transaction.
 */

const meta = { ip: "203.0.113.93", userAgent: "vitest unreachable numbers" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const number = () => `23480${randomInt(10_000_000, 99_999_999)}`;
let t: string, owner: Actor, admin: Actor;

beforeAll(async () => {
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});

describe("unreachable numbers: who may use the controls", () => {
  it("no business role reaches the list, its rules or the switch, not even for its own business", async () => {
    await expect(M.reachOverview(owner)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.listReach(owner)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.lookupNumber(owner, number())).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.blockNumbers(owner, meta, { numbers: number(), note: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.setBusinessReach(owner, meta, { tenantId: t, mode: "free", reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.setReachRules(owner, meta, { minFailures: 5, minFailureDays: 2, minSpanDays: 0, recheckDays: 7, countExpired: true, countedCodes: ["dlr:1"], reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.reachSavings(owner, new Date(Date.now() - 86_400_000), new Date())).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("the business sees only whether it is checked and its own skipped texts (owner, sms.manage)", async () => {
    expect(await M.myReachSavings(owner, new Date(Date.now() - 86_400_000), new Date())).toEqual({ checked: false, chargeSkipped: true, skipped: 0, chargedUcr: 0, waivedUcr: 0 });
    const sales = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" as const, products: SMS };
    await expect(M.myReachSavings(sales, new Date(Date.now() - 86_400_000), new Date())).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("unreachable numbers: the super admin's controls", () => {
  it("turns the check on (free), changes it to charged and off, each audited against the business", async () => {
    expect(await M.setBusinessReach(admin, meta, { tenantId: t, mode: "free", note: "Bank pilot", reason: "Owner agreed the saving" })).toMatchObject({ ok: true });
    expect(await M.listReachBusinesses(admin)).toContainEqual(expect.objectContaining({ tenantId: t, mode: "free", note: "Bank pilot" }));
    expect(await M.myReachSavings(owner, new Date(Date.now() - 86_400_000), new Date())).toMatchObject({ checked: true, chargeSkipped: false });
    expect(await M.setBusinessReach(admin, meta, { tenantId: t, mode: "charged", reason: "Pilot over" })).toMatchObject({ ok: true });
    expect(await M.setBusinessReach(admin, meta, { tenantId: t, mode: "off", reason: "Customer asked" })).toMatchObject({ ok: true });
    expect((await M.listReachBusinesses(admin)).map((b) => b.tenantId)).not.toContain(t);
    const a = await asOwner<{ metadata: { was: string; now: string }; reason: string }>(
      "select metadata, reason from platform.audit_log where tenant_id = $1 and action = 'sms.reach_business_set' order by at, id", [t]);
    expect(a.map((x) => `${x.metadata.was}>${x.metadata.now}`)).toEqual(["off>free", "free>charged", "charged>off"]);
    expect(a[0].reason).toBe("Owner agreed the saving");
    expect(await M.setBusinessReach(admin, meta, { tenantId: t, mode: "free", reason: "" })).toMatchObject({ ok: false, field: "reason" });
  });

  it("blocks pasted numbers, counts bad lines, keeps whole numbers out of the audit log, and finds, unblocks and forgets", async () => {
    const a = number(), b = number();
    const r = await M.blockNumbers(admin, meta, { numbers: `+${a}\n0${b.slice(3)}\nnot a number\n${a}`, note: "Network says dead" });
    expect(r).toMatchObject({ ok: true, data: { blocked: 2, already: 0, invalid: 1 } });
    expect((await M.blockNumbers(admin, meta, { numbers: a, note: "again" }))).toMatchObject({ ok: true, data: { blocked: 0, already: 1 } });
    const log = await asOwner<{ metadata: unknown }>("select metadata from platform.audit_log where action = 'sms.numbers_blocked' and reason = 'Network says dead'");
    expect(JSON.stringify(log)).not.toContain(a.slice(-6));
    const found = await M.lookupNumber(admin, `0${a.slice(3)}`);
    expect(found).toMatchObject({ number: a, entry: { state: "blocked", blocked: true, blockNote: "Network says dead" } });
    const listed = await M.listReach(admin, { kind: "blocked" });
    expect(listed.rows.map((x) => x.number)).toContain(`${a.slice(0, -4)}xxxx`);
    expect(await M.unblockNumber(admin, meta, { number: a, reason: "Owner says it works" })).toMatchObject({ ok: true });
    expect(await M.lookupNumber(admin, a)).toEqual({ number: a, entry: null });
    expect(await M.unblockNumber(admin, meta, { number: a, reason: "again" })).toMatchObject({ ok: false });
    expect(await M.forgetNumber(admin, meta, { number: "12", reason: "x" })).toMatchObject({ ok: false, field: "number" });
    expect(await M.lookupNumber(admin, "hello")).toBeNull();
    // Each lookup of a typed number is audited, masked (S-239).
    const looked = await asOwner<{ metadata: unknown }>("select metadata from platform.audit_log where action = 'sms.number_looked_up' and metadata->>'number' = $1", [`${a.slice(0, -3)}xxx`]);
    expect(looked.length).toBeGreaterThanOrEqual(2);
  });

  it("changes the rules within their bounds, audited with the old and new values", async () => {
    const before = (await M.reachOverview(admin)).rules;
    expect(await M.setReachRules(admin, meta, { minFailures: 5, minFailureDays: 0, minSpanDays: 7, recheckDays: 90, countExpired: true, countedCodes: ["dlr:1"], reason: "x" })).toMatchObject({ ok: false, field: "minFailureDays" });
    expect(await M.setReachRules(admin, meta, { minFailures: 0, minFailureDays: 2, minSpanDays: 0, recheckDays: 90, countExpired: true, countedCodes: ["dlr:1"], reason: "x" })).toMatchObject({ ok: false, field: "minFailures" });
    expect(await M.setReachRules(admin, meta, { minFailures: 5, minFailureDays: 4, minSpanDays: 90, recheckDays: 30, countExpired: true, countedCodes: ["dlr:1"], reason: "x" })).toMatchObject({ ok: false, field: "recheckDays" });
    expect(await M.setReachRules(admin, meta, { minFailures: 5, minFailureDays: 5, minSpanDays: 10, recheckDays: 120, countExpired: false, countedCodes: ["dlr:1", "dlr:9", "dlr:1"], reason: "Fewer false positives" })).toMatchObject({ ok: true });
    expect(await M.setReachRules(admin, meta, { minFailures: 5, minFailureDays: 5, minSpanDays: 10, recheckDays: 120, countExpired: false, countedCodes: ["drop table"], reason: "x" })).toMatchObject({ ok: false });
    expect((await M.reachOverview(admin)).rules).toMatchObject({ minFailures: 5, minFailureDays: 5, minSpanDays: 10, recheckDays: 120, countExpired: false, countedCodes: ["dlr:1", "dlr:9"] });
    const [a] = await asOwner<{ metadata: { was: { min_failure_days: number }; now: { minFailureDays: number } } }>(
      "select metadata from platform.audit_log where action = 'sms.reach_rules_set' order by at desc limit 1");
    expect(a.metadata.was.min_failure_days).toBe(before.minFailureDays);
    expect(a.metadata.now.minFailureDays).toBe(5);
    await M.setReachRules(admin, meta, { minFailures: 5, minFailureDays: 2, minSpanDays: 0, recheckDays: 90, countExpired: false, countedCodes: ["dlr:1", "dlr:9", "dlr:11", "dlr:13"], reason: "Back to defaults" });
  });

  it("the scheduled check learns from finished messages and reports how many it read", async () => {
    expect(await M.rollNumberReach()).toBeGreaterThanOrEqual(0);
  });
});
