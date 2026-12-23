/**
 * Per-account, expiring two-step exemption (identity.users.mfa_exempt_until).
 *
 * For test accounts only: the database owner (Supabase SQL editor) can let one account sign in without two-step until a
 * set time, at most 30 days ahead. The app itself can never set it, the rule for every other account stays as it is, and
 * every exempt sign-in is written to the audit log.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { signIn, beginMfaEnrollment, confirmMfa } from "@/platform/identity/login";
import { getSession } from "@/platform/identity/sessions";
import { hashPassword } from "@/platform/identity/passwords";
import { totpAt } from "@/platform/identity/totp";
import { makeTenant, PLATFORM_ACTOR, asOwner } from "../../../tests/helpers/fixtures";
import { withPlatform, withTenant } from "@/shared/db/tenant";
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
const exempt = (id: string, interval: string) =>
  asOwner(`update identity.users set mfa_exempt_until = now() + $2::interval where id = $1`, [id, interval]);
const ip = () => `198.51.100.${Math.floor(Math.random() * 250)}`;
const ua = "vitest";

describe("two-step exemption for a test account", () => {
  it("lets an exempt super admin sign in without two-step, and audits it", async () => {
    const u = await user("super_admin", null);
    await exempt(u.id, "1 day");
    const r = await signIn({ email: u.email, password: PW, ip: ip(), ua, audience: "staff" });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(await getSession(r.token)).toMatchObject({ userId: u.id, role: "super_admin" });
    const rows = await asOwner<{ metadata: { method: string } }>(
      "select metadata from platform.audit_log where actor_user_id = $1 and action = 'auth.signed_in'", [u.id]);
    expect(rows.map((x) => x.metadata.method)).toEqual(["password_mfa_exempt"]);
  });

  it("lets an exempt owner sign in even with an authenticator already set up", async () => {
    const t = await makeTenant();
    const u = await user("owner", t);
    const first = await signIn({ email: u.email, password: PW, ip: ip(), ua });
    if (first.status !== "mfa_setup_required") throw new Error("expected setup");
    const { secret } = await beginMfaEnrollment(u.id);
    await confirmMfa(u.id, first.pendingToken, totpAt(secret, Date.now()));
    await exempt(u.id, "2 hours");
    const r = await signIn({ email: u.email, password: PW, ip: ip(), ua });
    expect(r.status).toBe("ok");
  });

  it("lets an exempt salesperson in a business that requires two-step sign in without it", async () => {
    const t = await makeTenant();
    await asOwner("update identity.tenants set require_mfa = true where id = $1", [t]);
    const u = await user("sales", t);
    expect((await signIn({ email: u.email, password: PW, ip: ip(), ua })).status).toBe("mfa_setup_required");
    await exempt(u.id, "1 day");
    expect((await signIn({ email: u.email, password: PW, ip: ip(), ua })).status).toBe("ok");
  });

  it("asks for two-step again once the exemption has passed", async () => {
    const u = await user("super_admin", null);
    await exempt(u.id, "-1 minute");
    expect((await signIn({ email: u.email, password: PW, ip: ip(), ua })).status).toBe("mfa_setup_required");
  });

  it("does not change the rule for anyone who is not exempt", async () => {
    const t = await makeTenant();
    const owner = await user("owner", t);
    const other = await user("owner", t);
    await exempt(other.id, "1 day");
    expect((await signIn({ email: owner.email, password: PW, ip: ip(), ua })).status).toBe("mfa_setup_required");
  });

  it("refuses an exemption more than 30 days ahead", async () => {
    const u = await user("owner", await makeTenant());
    await expect(exempt(u.id, "31 days")).rejects.toThrow(/30 days/);
  });

  it("can never be set by the app, not even with platform rights", async () => {
    const t = await makeTenant();
    const u = await user("sales", t);
    await expect(withPlatform(PLATFORM_ACTOR, (q) =>
      q.query("update identity.users set mfa_exempt_until = now() + interval '1 day' where id = $1", [u.id]))).rejects.toThrow();
    const ownerId = (await user("owner", t)).id;
    await expect(withTenant({ tenantId: t, userId: ownerId, role: "owner" }, (q) =>
      q.query("update identity.users set mfa_exempt_until = now() + interval '1 day' where id = $1", [u.id]))).rejects.toThrow();
    const rows = await asOwner<{ mfa_exempt_until: Date | null }>("select mfa_exempt_until from identity.users where id = $1", [u.id]);
    expect(rows[0].mfa_exempt_until).toBeNull();
  });
});
