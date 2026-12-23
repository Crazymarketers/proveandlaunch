import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import * as T from "@/platform/identity/two-step";
import { newRecoveryCodes, signIn } from "@/platform/identity/login";
import { hashPassword } from "@/platform/identity/passwords";
import { getSession } from "@/platform/identity/sessions";
import { newTotpSecret, totpAt, TOTP } from "@/platform/identity/totp";
import { encryptSecret, hashToken } from "@/shared/security/crypto";
import { lastMailTo } from "@/shared/mail/mailer";
import type { Actor, Role } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/**
 * Turning off two-step sign-in from your own settings (every role). It takes the current password and a current
 * authenticator or recovery code, is audited in the same transaction, signs out the other devices and sends a notice.
 * Roles that must use two-step (super admin, owner, or everyone in a business that requires it) are told they will
 * set it up again at their next sign-in, and they are.
 */
const PASSWORD = "correct horse battery";
const db = <R = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as R[]);
let t: string;
let ip = 0;
/** A fresh address per call, so the address-wide throttle never carries over between tests. */
const meta = () => ({ ip: `198.18.${Math.floor(++ip / 250)}.${ip % 250}`, userAgent: "vitest" });

type Person = { actor: Actor; secret: string; codes: string[]; email: string };
async function person(role: Role, tenantId: string | null = t): Promise<Person> {
  const email = `${role}-${randomBytes(4).toString("hex")}@example.test`;
  const userId = await makeUser(tenantId, role, email);
  const secret = newTotpSecret();
  await db("update identity.users set password_hash = $2, mfa_secret_enc = $3, mfa_enabled = true where id = $1", [userId, await hashPassword(PASSWORD), encryptSecret(secret)]);
  const codes = await newRecoveryCodes(userId);
  return { actor: { userId, tenantId, role }, secret, codes, email };
}
async function session(p: Person, mfa = true) {
  const token = randomBytes(24).toString("base64url");
  await db("insert into identity.sessions(tenant_id, user_id, token_hash, mfa_passed, user_agent, expires_at) values ($1,$2,$3,$4,'vitest', now() + interval '1 hour')",
    [p.actor.tenantId, p.actor.userId, hashToken(token), mfa]);
  return token;
}
const now = (p: Person) => totpAt(p.secret, Date.now());
const userRow = (id: string) => db<{ mfa_enabled: boolean; mfa_secret_enc: string | null }>("select mfa_enabled, mfa_secret_enc from identity.users where id = $1", [id]).then((r) => r[0]);

beforeAll(async () => {
  process.env.BREACHED_PASSWORD_CHECK = "false";
  t = await makeTenant();
});

describe("Two-step status for the signed-in person", () => {
  it("says on or off, and whether the role or the business requires it", async () => {
    const rep = await person("sales");
    expect(await T.myTwoStep(rep.actor)).toEqual({ on: true, required: false, why: null, recoveryLeft: 8 });
    const owner = await person("owner");
    expect(await T.myTwoStep(owner.actor)).toMatchObject({ on: true, required: true, why: "role" });
    const admin = await person("super_admin", null);
    expect(await T.myTwoStep(admin.actor)).toMatchObject({ on: true, required: true, why: "role" });
  });
});

describe("Turning off two-step sign-in", () => {
  let rep: Person;
  beforeEach(async () => { rep = await person("sales"); });

  it("refuses a wrong password, and changes nothing", async () => {
    expect(await T.turnOffMyTwoStep(rep.actor, meta(), { password: "not my password!", code: now(rep) })).toMatchObject({ ok: false, field: "password" });
    expect((await userRow(rep.actor.userId)).mfa_enabled).toBe(true);
  });

  it("refuses a wrong or missing code, and changes nothing", async () => {
    expect(await T.turnOffMyTwoStep(rep.actor, meta(), { password: PASSWORD, code: "" })).toMatchObject({ ok: false, field: "code" });
    const wrong = String((Number(now(rep)) + 1) % 1_000_000).padStart(6, "0");
    expect(await T.turnOffMyTwoStep(rep.actor, meta(), { password: PASSWORD, code: wrong })).toMatchObject({ ok: false, field: "code" });
    expect(await T.turnOffMyTwoStep(rep.actor, meta(), { password: PASSWORD, code: "zzzz-zzzz" })).toMatchObject({ ok: false, field: "code" });
    expect((await userRow(rep.actor.userId)).mfa_enabled).toBe(true);
  });

  it("turns it off with password + authenticator code: secret and recovery codes gone, audited, others signed out, notice sent", async () => {
    const here = await session(rep);
    const other = await session(rep);
    const r = await T.turnOffMyTwoStep(rep.actor, meta(), { password: PASSWORD, code: now(rep) }, here);
    expect(r).toEqual({ ok: true, required: false });
    expect(await userRow(rep.actor.userId)).toEqual({ mfa_enabled: false, mfa_secret_enc: null });
    expect(await db("select 1 from identity.recovery_codes where user_id = $1", [rep.actor.userId])).toHaveLength(0);
    expect(await getSession(here)).not.toBeNull();
    expect(await getSession(other)).toBeNull();
    const a = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where tenant_id = $1 and action = 'auth.mfa_turned_off' and target_id = $2", [t, rep.actor.userId]);
    expect(a).toHaveLength(1);
    expect(a[0].metadata).toMatchObject({ method: "authenticator code", stillRequired: false });
    expect(JSON.stringify(a)).not.toContain(PASSWORD);
    expect(lastMailTo(rep.email)?.template).toBe("two_step_off");
    // The next sign-in is password only.
    expect((await signIn({ email: rep.email, password: PASSWORD, ip: meta().ip, ua: "vitest", audience: "business" })).status).toBe("ok");
    expect(await T.myTwoStep(rep.actor)).toMatchObject({ on: false, recoveryLeft: 0 });
  });

  it("accepts a recovery code instead, and spends it", async () => {
    expect(await T.turnOffMyTwoStep(rep.actor, meta(), { password: PASSWORD, code: rep.codes[3].toUpperCase() })).toEqual({ ok: true, required: false });
    const a = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where action = 'auth.mfa_turned_off' and target_id = $1", [rep.actor.userId]);
    expect(a[0].metadata).toMatchObject({ method: "recovery code" });
  });

  it("won't reuse an authenticator code that was already used", async () => {
    const code = now(rep);
    const step = Math.floor(Date.now() / 1000 / TOTP.stepSeconds);
    await db("update identity.users set mfa_last_step = $2 where id = $1", [rep.actor.userId, step + 1]);
    expect(await T.turnOffMyTwoStep(rep.actor, meta(), { password: PASSWORD, code })).toMatchObject({ ok: false, field: "code" });
  });

  it("says so when it is already off", async () => {
    await db("update identity.users set mfa_enabled = false, mfa_secret_enc = null where id = $1", [rep.actor.userId]);
    expect(await T.turnOffMyTwoStep(rep.actor, meta(), { password: PASSWORD, code: "123456" })).toMatchObject({ ok: false });
  });

  it("pauses after too many wrong tries, even with the right details", async () => {
    const { LOCK } = await import("@/shared/security/rate-limit");
    const from = meta();
    for (let i = 0; i < LOCK.maxPerPair; i++) await T.turnOffMyTwoStep(rep.actor, from, { password: "wrong guess " + i + "!!", code: "000000" });
    const r = await T.turnOffMyTwoStep(rep.actor, from, { password: PASSWORD, code: now(rep) });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/too many/i);
    expect((await userRow(rep.actor.userId)).mfa_enabled).toBe(true);
  });

  it("only ever changes the caller's own account", async () => {
    const colleague = await person("sales");
    await T.turnOffMyTwoStep(rep.actor, meta(), { password: PASSWORD, code: now(rep) });
    expect((await userRow(colleague.actor.userId)).mfa_enabled).toBe(true);
  });
});

describe("Roles that must use two-step", () => {
  it("an owner can turn it off, and is asked to set it up again at the next sign-in", async () => {
    const owner = await person("owner");
    const here = await session(owner);
    expect(await T.turnOffMyTwoStep(owner.actor, meta(), { password: PASSWORD, code: now(owner) }, here)).toEqual({ ok: true, required: true });
    expect(await getSession(here)).not.toBeNull();
    expect((await signIn({ email: owner.email, password: PASSWORD, ip: meta().ip, ua: "vitest", audience: "business" })).status).toBe("mfa_setup_required");
  });

  it("a super admin can turn it off from the console, audited on the platform log, and sets it up again at next sign-in", async () => {
    const admin = await person("super_admin", null);
    expect(await T.turnOffMyTwoStep(admin.actor, meta(), { password: PASSWORD, code: now(admin) })).toEqual({ ok: true, required: true });
    expect(await db("select 1 from platform.audit_log where tenant_id is null and action = 'auth.mfa_turned_off' and target_id = $1", [admin.actor.userId])).toHaveLength(1);
    expect((await signIn({ email: admin.email, password: PASSWORD, ip: meta().ip, ua: "vitest", audience: "staff" })).status).toBe("mfa_setup_required");
  });

  it("in a business that requires two-step, a marketing member is told it comes back at next sign-in", async () => {
    const strict = await makeTenant();
    await db("update identity.tenants set require_mfa = true where id = $1", [strict]);
    const m = await person("marketing_member", strict);
    expect(await T.myTwoStep(m.actor)).toMatchObject({ required: true, why: "business" });
    expect(await T.turnOffMyTwoStep(m.actor, meta(), { password: PASSWORD, code: now(m) })).toEqual({ ok: true, required: true });
    expect((await signIn({ email: m.email, password: PASSWORD, ip: meta().ip, ua: "vitest", audience: "business" })).status).toBe("mfa_setup_required");
  });

  it("works for a marketing lead in a business that doesn't require it", async () => {
    const lead = await person("marketing_lead");
    expect(await T.turnOffMyTwoStep(lead.actor, meta(), { password: PASSWORD, code: now(lead) })).toEqual({ ok: true, required: false });
    const rows = await withTenant({ tenantId: t, userId: lead.actor.userId, role: "marketing_lead" }, (q) => q.query("select mfa_enabled from identity.users where id = $1", [lead.actor.userId]));
    expect(rows.rows[0].mfa_enabled).toBe(false);
  });
});
