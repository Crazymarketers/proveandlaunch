import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { signIn } from "@/platform/identity/login";
import { lookupToken } from "@/platform/identity/sessions";
import { hashPassword } from "@/platform/identity/passwords";
import { requestPasswordReset, resetLinkState, completePasswordReset, RESET } from "@/platform/identity/password-reset";
import { lastMailTo, sentMail, setMailTransport } from "@/shared/mail/mailer";
import { withPlatform } from "@/shared/db/tenant";
import { makeTenant, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";

const PW = "correct horse battery staple";
const meta = { ip: "198.51.100.40", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let hash: string;
beforeAll(async () => { hash = await hashPassword(PW); });

async function person(role: "super_admin" | "owner" | "sales", tenantId: string | null) {
  const email = `${role}-${randomUUID().slice(0, 8)}@biz.test`;
  const [r] = await db<{ id: string }>("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1,$2,'T',$3,$4,'active') returning id", [tenantId, email, role, hash]);
  return { id: r.id, email };
}
const ip = () => `192.0.2.${Math.floor(Math.random() * 250)}`;

describe("business sign-in", () => {
  it("refuses platform staff on the business page with the same answer as a wrong password", async () => {
    const staff = await person("super_admin", null);
    expect(await signIn({ email: staff.email, password: PW, ip: ip(), ua: "v", audience: "business" })).toEqual({ status: "invalid" });
  });

  it("refuses business people on the staff page", async () => {
    const t = await makeTenant();
    const s = await person("sales", t);
    expect(await signIn({ email: s.email, password: PW, ip: ip(), ua: "v", audience: "staff" })).toEqual({ status: "invalid" });
  });

  it("asks a salesperson for two-step setup when the business requires it", async () => {
    const t = await makeTenant();
    const s = await person("sales", t);
    expect((await signIn({ email: s.email, password: PW, ip: ip(), ua: "v", audience: "business" })).status).toBe("ok");
    await db("update identity.tenants set require_mfa = true where id = $1", [t]);
    expect((await signIn({ email: s.email, password: PW, ip: ip(), ua: "v", audience: "business" })).status).toBe("mfa_setup_required");
  });

  it("ends sessions at the business's sign-out time", async () => {
    const t = await makeTenant();
    await db("update identity.tenants set session_hours = 1 where id = $1", [t]);
    const s = await person("sales", t);
    const r = await signIn({ email: s.email, password: PW, ip: ip(), ua: "v", audience: "business" });
    if (r.status !== "ok") throw new Error(r.status);
    const row = await lookupToken(r.token);
    const hours = (new Date(row!.expires_at).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeLessThanOrEqual(1.01);
  });
});

describe("password reset", () => {
  it("emails a one-time link, sets the password, and signs out everywhere", async () => {
    const t = await makeTenant();
    const s = await person("sales", t);
    await db("insert into identity.sessions(tenant_id, user_id, token_hash, expires_at) values ($1,$2,$3, now() + interval '1 hour')", [t, s.id, randomUUID()]);
    await requestPasswordReset(s.email);
    const token = /\/reset\/([\w-]+)/.exec(lastMailTo(s.email)!.text)![1];
    expect(await resetLinkState(token)).toEqual({ email: s.email });
    expect(await completePasswordReset(token, "short", meta)).toEqual({ status: "invalid", error: "Use 12 characters or more. A short sentence works well." });
    expect(await completePasswordReset(token, "a brand new long password", meta)).toEqual({ status: "ok" });
    expect(await completePasswordReset(token, "a brand new long password", meta)).toEqual({ status: "gone" });
    expect(await resetLinkState(token)).toBeNull();
    expect((await db<{ n: number }>("select count(*)::int n from identity.sessions where user_id = $1 and revoked_at is null", [s.id]))[0].n).toBe(0);
    expect((await signIn({ email: s.email, password: "a brand new long password", ip: ip(), ua: "v", audience: "business" })).status).toBe("ok");
    const [a] = await db<{ actor_user_id: string; ip: string }>("select * from platform.audit_log where action = 'auth.password_reset' and target_id = $1", [s.id]);
    expect(a).toMatchObject({ actor_user_id: s.id, ip: meta.ip });
  });

  it("does nothing visible for unknown emails or staff, and limits requests", async () => {
    const before = sentMail().length;
    await requestPasswordReset("nobody-" + randomUUID() + "@biz.test");
    const staff = await person("super_admin", null);
    await requestPasswordReset(staff.email);
    expect(sentMail().length).toBe(before);
    const t = await makeTenant();
    const s = await person("sales", t);
    for (let i = 0; i < RESET.maxPerHour + 2; i++) await requestPasswordReset(s.email);
    expect(sentMail().filter((m) => m.to === s.email)).toHaveLength(RESET.maxPerHour);
  });

  it("answers the same way for a real account when the email can't be sent (no account-existence oracle)", async () => {
    const t = await makeTenant();
    const s = await person("sales", t);
    setMailTransport(async () => { throw new Error("mail provider down"); });
    try {
      await expect(requestPasswordReset(s.email)).resolves.toBeUndefined();
      await expect(requestPasswordReset("nobody-" + randomUUID() + "@biz.test")).resolves.toBeUndefined();
    } finally {
      setMailTransport(null);
    }
  });
});

describe("reset timing (QA review M4)", () => {
  it("hands the email to the deferred step on the public form, so a known email answers as fast as an unknown one", async () => {
    const { requestPasswordReset } = await import("@/platform/identity/password-reset");
    const t = await (await import("../../../tests/helpers/fixtures")).makeTenant("Reset Timing Co");
    const email = `timing-${Date.now()}@biz.test`;
    await (await import("../../../tests/helpers/fixtures")).makeUser(t, "sales", email);
    const deferred: (() => Promise<void>)[] = [];
    await requestPasswordReset(email, "forgot", { defer: (w) => { deferred.push(w); } });
    expect(deferred).toHaveLength(1); // nothing was sent while the person waited
    await deferred[0]();
    const unknown: (() => Promise<void>)[] = [];
    await requestPasswordReset(`nobody-${Date.now()}@biz.test`, "forgot", { defer: (w) => { unknown.push(w); } });
    expect(unknown).toHaveLength(0);
  });
});
