import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import * as P from "@/platform/identity/profile";
import { hashPassword } from "@/platform/identity/passwords";
import { hashToken } from "@/shared/security/crypto";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/** My profile (3.16): own details only, password change with the current password, signing out other devices. */
const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, rep: Actor, rep2: Actor;
const session = async (userId: string, ua: string) => {
  const token = randomBytes(24).toString("base64url");
  await db("insert into identity.sessions(tenant_id, user_id, token_hash, mfa_passed, user_agent, expires_at) values ($1,$2,$3,true,$4, now() + interval '1 hour')", [t, userId, hashToken(token), ua]);
  return token;
};

beforeAll(async () => {
  process.env.BREACHED_PASSWORD_CHECK = "false";
  t = await makeTenant();
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  await db("update identity.users set password_hash = $2 where id = $1", [rep.userId, await hashPassword("correct horse battery")]);
});

describe("My profile", () => {
  it("saves own details, audited, and checks the fields", async () => {
    expect(await P.saveMyProfile(rep, meta, { name: "Priya Raman", jobTitle: "AE", phone: "+1 555 0100", timeZone: "Africa/Lagos", workStart: "09:00", workEnd: "08:00", signature: "" }))
      .toMatchObject({ ok: false, field: "workEnd" });
    expect(await P.saveMyProfile(rep, meta, { name: "Priya Raman", jobTitle: "AE", phone: "call me", timeZone: "UTC", workStart: "09:00", workEnd: "17:00", signature: "" })).toMatchObject({ ok: false, field: "phone" });
    expect(await P.saveMyProfile(rep, meta, { name: "Priya Raman", jobTitle: "Account executive", phone: "+1 555 0100", timeZone: "Africa/Lagos", workStart: "08:30", workEnd: "17:00",
      signature: "Priya · Northlake", notify: { replies: { email: true } } })).toEqual({ ok: true });
    const me = await P.myProfile(rep);
    expect(me).toMatchObject({ name: "Priya Raman", jobTitle: "Account executive", timeZone: "Africa/Lagos", workStart: "08:30", signature: "Priya · Northlake" });
    expect(me.notify.replies).toEqual({ app: true, email: true, text: false });
    expect(await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, (q) => P.mySignature(q))).toBe("Priya · Northlake");
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'profile.updated'", [t])).length).toBe(1);
  });

  it("keeps each person's profile private, even from a teammate in the same business", async () => {
    const rows = await withTenant({ tenantId: t, userId: rep2.userId, role: "sales" }, (q) => q.query("select user_id from identity.user_profiles"));
    expect(rows.rows).toEqual([]);
    expect((await P.myProfile(rep2)).signature).toBe("");
    await expect(withTenant({ tenantId: t, userId: rep2.userId, role: "sales" }, (q) => q.query(
      "insert into identity.user_profiles(user_id, tenant_id, signature) values ($1, $2, 'hijack')", [rep.userId, t]))).rejects.toThrow(/row-level security/);
  });

  it("changes the password only with the current one, and signs out the other devices", async () => {
    const here = await session(rep.userId, "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit Chrome/120 Safari/537");
    await session(rep.userId, "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit Version/17 Mobile Safari/604");
    const before = await P.myProfile(rep, here);
    expect(before.devices.map((d) => [d.label, d.current]).sort()).toEqual([["Chrome on Mac", true], ["Safari on iPhone", false]]);
    expect(await P.changeMyPassword(rep, meta, { current: "wrong password here", next: "a brand new sentence" }, here)).toMatchObject({ ok: false, field: "current" });
    expect(await P.changeMyPassword(rep, meta, { current: "correct horse battery", next: "short" }, here)).toMatchObject({ ok: false, field: "next" });
    expect(await P.changeMyPassword(rep, meta, { current: "correct horse battery", next: "a brand new sentence" }, here)).toEqual({ ok: true });
    expect((await P.myProfile(rep, here)).devices.map((d) => d.current)).toEqual([true]);
    const a = await db<{ metadata: unknown }>("select metadata from platform.audit_log where tenant_id = $1 and action = 'auth.password_changed'", [t]);
    expect(a).toHaveLength(1);
    expect(JSON.stringify(a)).not.toContain("brand new");
  });

  it("limits wrong current-password guesses on My profile, like sign-in (security review L3)", async () => {
    const { LOCK } = await import("@/shared/security/rate-limit");
    const guesser: Actor = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
    await db("update identity.users set password_hash = $2 where id = $1", [guesser.userId, await hashPassword("correct horse battery")]);
    const here = await session(guesser.userId, "Firefox/120 (Windows)");
    const from = { ip: "198.51.100.77", userAgent: "vitest" };
    for (let i = 0; i < LOCK.maxPerPair; i++)
      expect(await P.changeMyPassword(guesser, from, { current: "wrong guess number " + i, next: "a brand new sentence" }, here)).toMatchObject({ ok: false, field: "current" });
    const locked = await P.changeMyPassword(guesser, from, { current: "correct horse battery", next: "a brand new sentence" }, here);
    expect(locked).toMatchObject({ ok: false, field: "current" });
    expect(!locked.ok && locked.error).toMatch(/too many/i);
  });

  it("signs out every other device on request, keeping this one", async () => {
    const here = await session(rep2.userId, "Firefox/120 (Windows)");
    await session(rep2.userId, "Chrome/120 Android");
    expect(await P.signOutOtherDevices(rep2, meta, here)).toEqual({ ended: 1 });
    expect((await P.myProfile(rep2, here)).devices).toHaveLength(1);
  });
});
