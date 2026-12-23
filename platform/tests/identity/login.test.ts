import { describe, it, expect, beforeAll } from "vitest";
import { signIn, completeMfa, beginMfaEnrollment, confirmMfa, useRecoveryCode, MFA_CODE_LOCK } from "@/platform/identity/login";
import { getSession } from "@/platform/identity/sessions";
import { hashPassword } from "@/platform/identity/passwords";
import { totpAt } from "@/platform/identity/totp";
import { makeTenant, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";
import { withPlatform } from "@/shared/db/tenant";
import { randomUUID } from "node:crypto";

const PW = "correct horse battery staple";
let hash: string;
beforeAll(async () => { hash = await hashPassword(PW); });

async function user(role: "super_admin" | "owner" | "sales", tenantId: string | null) {
  const email = `${role}-${randomUUID().slice(0, 8)}@example.test`;
  const id = await withPlatform(PLATFORM_ACTOR, async (q) =>
    (await q.query<{ id: string }>(
      "insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1,$2,'T',$3,$4,'active') returning id",
      [tenantId, email, role, hash])).rows[0].id);
  return { id, email };
}
const ip = () => `198.51.100.${Math.floor(Math.random() * 250)}`;
const ua = "vitest";

async function enroll(userId: string, pendingToken: string) {
  const { secret } = await beginMfaEnrollment(userId);
  const r = await confirmMfa(userId, pendingToken, totpAt(secret, Date.now()));
  return { secret, ...r };
}

describe("signIn", () => {
  it("gives the same answer for an unknown email and a wrong password", async () => {
    const t = await makeTenant();
    const u = await user("sales", t);
    const a = await signIn({ email: "nobody-" + randomUUID() + "@example.test", password: PW, ip: ip(), ua });
    const b = await signIn({ email: u.email, password: "wrong password here", ip: ip(), ua });
    expect(a).toEqual({ status: "invalid" });
    expect(b).toEqual({ status: "invalid" });
  });

  it("signs in a salesperson without MFA", async () => {
    const t = await makeTenant();
    const u = await user("sales", t);
    const r = await signIn({ email: u.email.toUpperCase(), password: PW, ip: ip(), ua });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(await getSession(r.token)).toMatchObject({ userId: u.id });
  });

  it("asks a super admin without MFA to set it up, and the pending token is not a session", async () => {
    const u = await user("super_admin", null);
    const r = await signIn({ email: u.email, password: PW, ip: ip(), ua });
    expect(r.status).toBe("mfa_setup_required");
    if (r.status !== "mfa_setup_required") return;
    expect(await getSession(r.pendingToken)).toBeNull();
    const done = await enroll(u.id, r.pendingToken);
    expect(done.status).toBe("ok");
    if (done.status !== "ok") return;
    expect(await getSession(done.token)).toMatchObject({ role: "super_admin" });
    expect(await getSession(r.pendingToken)).toBeNull();
  });

  it("requires a TOTP code once MFA is on, refuses a wrong one, and counts it as a failure", async () => {
    const t = await makeTenant();
    const u = await user("owner", t);
    const first = await signIn({ email: u.email, password: PW, ip: ip(), ua });
    if (first.status !== "mfa_setup_required") throw new Error(first.status);
    const { secret } = await enroll(u.id, first.pendingToken);

    const addr = ip();
    const second = await signIn({ email: u.email, password: PW, ip: addr, ua });
    expect(second.status).toBe("mfa_required");
    if (second.status !== "mfa_required") return;
    expect(await completeMfa(second.pendingToken, "000000", { ip: addr, ua })).toMatchObject({ status: "invalid_code" });
    const fails = await withPlatform(PLATFORM_ACTOR, (q) =>
      q.query("select count(*)::int n from identity.login_attempts where email = $1 and not success", [u.email]));
    expect(fails.rows[0].n).toBeGreaterThanOrEqual(1);
    // The next step's code: the enrolment code already used the current one.
    const ok = await completeMfa(second.pendingToken, totpAt(secret, Date.now() + 30_000), { ip: addr, ua });
    expect(ok.status).toBe("ok");
  });

  it("locks an email after 5 failures from one address, but not for the real person elsewhere", async () => {
    const t = await makeTenant();
    const u = await user("sales", t);
    const attacker = ip();
    for (let i = 0; i < 5; i++) await signIn({ email: u.email, password: "wrong password " + i, ip: attacker, ua });
    expect(await signIn({ email: u.email, password: PW, ip: attacker, ua })).toMatchObject({ status: "locked" });
    expect(await signIn({ email: u.email, password: PW, ip: "203.0.113.7", ua })).toMatchObject({ status: "ok" });
  });

  it("refuses a user whose business is suspended", async () => {
    const t = await makeTenant();
    const u = await user("sales", t);
    await withPlatform(PLATFORM_ACTOR, (q) => q.query("update identity.tenants set status='suspended' where id=$1", [t]));
    expect(await signIn({ email: u.email, password: PW, ip: ip(), ua })).toEqual({ status: "suspended" });
  });

  it("refuses a disabled user with the generic answer", async () => {
    const t = await makeTenant();
    const u = await user("sales", t);
    await withPlatform(PLATFORM_ACTOR, (q) => q.query("update identity.users set status='disabled' where id=$1", [u.id]));
    expect(await signIn({ email: u.email, password: PW, ip: ip(), ua })).toEqual({ status: "invalid" });
  });});

describe("second factor details from the design", () => {
  async function enrolledOwner() {
    const t = await makeTenant();
    const u = await user("owner", t);
    const first = await signIn({ email: u.email, password: PW, ip: ip(), ua });
    if (first.status !== "mfa_setup_required") throw new Error(first.status);
    const { secret } = await beginMfaEnrollment(u.id);
    const done = await confirmMfa(u.id, first.pendingToken, totpAt(secret, Date.now()));
    if (done.status !== "ok") throw new Error(done.status);
    return { ...u, secret, recoveryCodes: done.recoveryCodes! };
  }

  it("enrolment hands out 8 recovery codes once", async () => {
    const u = await enrolledOwner();
    expect(u.recoveryCodes).toHaveLength(8);
    expect(new Set(u.recoveryCodes).size).toBe(8);
    for (const c of u.recoveryCodes) expect(c).toMatch(/^[a-z0-9]{4}-[a-z0-9]{4}$/);
  });

  it("a recovery code signs in once and is then spent", async () => {
    const u = await enrolledOwner();
    const a = await signIn({ email: u.email, password: PW, ip: ip(), ua });
    if (a.status !== "mfa_required") throw new Error(a.status);
    expect((await useRecoveryCode(a.pendingToken, u.recoveryCodes[0].toUpperCase(), { ip: ip(), ua })).status).toBe("ok");
    const b = await signIn({ email: u.email, password: PW, ip: ip(), ua });
    if (b.status !== "mfa_required") throw new Error(b.status);
    expect(await useRecoveryCode(b.pendingToken, u.recoveryCodes[0], { ip: ip(), ua })).toMatchObject({ status: "invalid_code" });
  });

  it(`${MFA_CODE_LOCK.max} wrong codes pause sign-in for ${MFA_CODE_LOCK.minutes} minutes`, async () => {
    const u = await enrolledOwner();
    const a = await signIn({ email: u.email, password: PW, ip: ip(), ua });
    if (a.status !== "mfa_required") throw new Error(a.status);
    expect(await completeMfa(a.pendingToken, "000000", { ip: ip(), ua })).toEqual({ status: "invalid_code", triesLeft: 2 });
    expect(await completeMfa(a.pendingToken, "000000", { ip: ip(), ua })).toEqual({ status: "invalid_code", triesLeft: 1 });
    const third = await completeMfa(a.pendingToken, "000000", { ip: ip(), ua });
    expect(third.status).toBe("locked");
    // Even the right password is refused while paused.
    expect((await signIn({ email: u.email, password: PW, ip: ip(), ua })).status).toBe("locked");
  });
});
