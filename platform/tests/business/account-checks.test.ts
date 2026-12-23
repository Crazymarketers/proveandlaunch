/**
 * S-203: an owner's "already has an account" answers are a way to test whether any address on the platform has an
 * account. Each refusal is now audited (in its own committed transaction, so a rolled-back command can't hide it), and
 * after ACCOUNT_CHECKS.perHour refusals in an hour the owner gets one plain answer for every new invite or login, so the
 * form stops telling them anything until the hour is up.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as B from "@/platform/business/commands";
import { withPlatform } from "@/shared/db/tenant";
import type { Actor } from "@/platform/identity/permissions";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.40", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const mail = () => `p-${randomUUID().slice(0, 8)}@team.test`;

async function owner(): Promise<Actor> {
  const t = await makeTenant();
  await db("update identity.tenants set plan_key = 'starter', seats = 100 where id = $1", [t]);
  return { userId: await makeUser(t, "owner", mail()), tenantId: t, role: "owner" };
}
const refusals = (a: Actor) => db<{ n: number }>("select count(*)::int n from platform.audit_log where actor_user_id = $1 and action = 'team.account_check_refused'", [a.userId]).then((r) => r[0].n);

beforeAll(seedPriceBook);

describe("owners can't use invites and logins to test which addresses have accounts", () => {
  it("audits each 'already has an account' answer, even though nothing else is saved", async () => {
    const o = await owner();
    const taken = mail();
    await makeUser(await makeTenant(), "sales", taken);
    expect(await B.inviteMember(o, meta, { name: "X", email: taken, role: "sales" })).toMatchObject({ ok: false, field: "email" });
    expect(await B.createMemberLogin(o, meta, { name: "X", login: taken, role: "sales" })).toMatchObject({ ok: false, field: "login" });
    expect(await refusals(o)).toBe(2);
    const [row] = await db<{ tenant_id: string; target_id: string | null; metadata: Record<string, string> }>(
      "select tenant_id, target_id, metadata from platform.audit_log where actor_user_id = $1 and action = 'team.account_check_refused' limit 1", [o.userId]);
    expect(row.tenant_id).toBe(o.tenantId);
    // The address itself stays out of the log: it may be someone else's, at another business.
    expect(JSON.stringify(row)).not.toContain(taken);
  });

  it(`after ${B.ACCOUNT_CHECKS.perHour} such answers in an hour, every new invite or login gets the same plain answer`, async () => {
    const o = await owner();
    const taken = mail();
    await makeUser(await makeTenant(), "sales", taken);
    for (let i = 0; i < B.ACCOUNT_CHECKS.perHour; i++) {
      expect(await B.inviteMember(o, meta, { name: "X", email: taken, role: "sales" })).toMatchObject({ ok: false, error: expect.stringContaining("already has") });
    }
    const limited = { ok: false, error: B.ACCOUNT_CHECKS.message };
    // Taken or free, the answer is the same and nothing is created.
    expect(await B.inviteMember(o, meta, { name: "X", email: taken, role: "sales" })).toEqual(limited);
    const free = mail();
    expect(await B.inviteMember(o, meta, { name: "X", email: free, role: "sales" })).toEqual(limited);
    expect(await B.createMemberLogin(o, meta, { name: "X", login: `u${randomUUID().slice(0, 6)}`, role: "sales" })).toEqual(limited);
    expect(await db("select 1 from identity.invitations where email = $1", [free])).toHaveLength(0);
    expect((await db("select 1 from platform.audit_log where actor_user_id = $1 and action = 'team.account_check_limited'", [o.userId])).length).toBeGreaterThan(0);
  });

  it("holds the ceiling when many requests arrive at once (S-207), and logs the ceiling once (S-208)", async () => {
    const o = await owner();
    const taken = mail();
    await makeUser(await makeTenant(), "sales", taken);
    const answers = await Promise.all(Array.from({ length: B.ACCOUNT_CHECKS.perHour + 15 }, () => B.inviteMember(o, meta, { name: "X", email: taken, role: "sales" })));
    expect(answers.filter((a) => !a.ok && a.error.includes("already has")).length).toBe(B.ACCOUNT_CHECKS.perHour);
    expect(answers.filter((a) => !a.ok && a.error === B.ACCOUNT_CHECKS.message).length).toBe(15);
    expect(await db("select 1 from platform.audit_log where actor_user_id = $1 and action = 'team.account_check_limited'", [o.userId])).toHaveLength(1);
  });

  it("counts only this owner's answers", async () => {
    const o = await owner();
    const other = await owner();
    const taken = mail();
    await makeUser(await makeTenant(), "sales", taken);
    for (let i = 0; i < B.ACCOUNT_CHECKS.perHour; i++) await B.inviteMember(o, meta, { name: "X", email: taken, role: "sales" });
    expect(await B.inviteMember(other, meta, { name: "X", email: mail(), role: "sales" })).toMatchObject({ ok: true });
  });
});
