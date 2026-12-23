import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { startSignup, verifySignupCode, resendSignupCode, signupState, SIGNUP } from "@/platform/identity/signup";
import { completeSignup } from "@/platform/business/signup";
import { lastMailTo } from "@/shared/mail/mailer";
import { withPlatform } from "@/shared/db/tenant";
import { lookupToken } from "@/platform/identity/sessions";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

const meta = { ip: "198.51.100.7", userAgent: "vitest" };
const email = () => `owner-${randomUUID().slice(0, 8)}@newbiz.test`;
const codeFrom = (to: string) => /\b(\d{6})\b/.exec(lastMailTo(to)!.text)![1];
const db = <T>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

async function verified(addr = email(), ip = `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`) {
  const s = await startSignup({ name: "Ngozi Bello", email: addr, password: "a long sentence for a password", ip });
  if (s.status !== "code_sent") throw new Error("expected code_sent, got " + s.status);
  expect(await verifySignupCode(s.token, codeFrom(addr))).toBe("ok");
  return { token: s.token, email: addr };
}

beforeAll(seedPriceBook);

describe("sign up", () => {
  it("checks the form on the server with the design's messages", async () => {
    expect(await startSignup({ name: " ", email: "nope", password: "short", ip: meta.ip })).toEqual({
      status: "invalid",
      errors: { name: "Enter your full name.", email: "Enter an email like name@business.com.", password: "Use 12 characters or more. A short sentence works well." },
    });
  });

  it("emails a 6-digit code and stores only hashes", async () => {
    const addr = email();
    const s = await startSignup({ name: "Ngozi Bello", email: addr, password: "a long sentence for a password", ip: "10.9.9.1" });
    expect(s.status).toBe("code_sent");
    const code = codeFrom(addr);
    const [row] = await asOwner<{ code_hash: string; password_hash: string; token_hash: string }>(
      "select code_hash, password_hash, token_hash from identity.signups where email = $1", [addr]);
    expect(row.code_hash).not.toContain(code);
    expect(row.password_hash).toMatch(/^\$argon2id\$/);
    expect(row.token_hash).not.toBe((s as { token: string }).token);
  });

  it("never reveals that an email already has an account; the holder is emailed instead (ASVS 2.x enumeration)", async () => {
    const t = await makeTenant();
    const addr = email();
    await makeUser(t, "sales", addr);
    const s = await startSignup({ name: "Someone", email: addr, password: "a long sentence for a password", ip: "10.9.9.2" });
    expect(s.status).toBe("code_sent");
    if (s.status !== "code_sent") throw new Error();
    const m = lastMailTo(addr)!;
    expect(m.template).toBe("account_exists");
    expect(m.text).not.toMatch(/\b\d{6}\b/);
    // No code can finish it: every guess is "wrong", as for a mistyped code, then locked.
    expect(await verifySignupCode(s.token, "123456")).toBe("wrong");
    const [row] = await asOwner<{ password_hash: string }>("select password_hash from identity.signups where email = $1 and existing", [addr]);
    expect(row.password_hash).toBe("");
    await asOwner("update identity.signups set last_sent_at = now() - interval '1 minute' where email = $1", [addr]);
    expect(await resendSignupCode(s.token)).toBe("ok");
    expect(lastMailTo(addr)!.template).toBe("account_exists");
  });

  it("locks the code after too many wrong tries, and a new code unlocks it", async () => {
    const addr = email();
    const s = await startSignup({ name: "Ngozi Bello", email: addr, password: "a long sentence for a password", ip: "10.9.9.3" });
    if (s.status !== "code_sent") throw new Error();
    const wrong = codeFrom(addr) === "111111" ? "222222" : "111111";
    for (let i = 1; i < SIGNUP.maxAttempts; i++) expect(await verifySignupCode(s.token, wrong)).toBe("wrong");
    expect(await verifySignupCode(s.token, wrong)).toBe("locked");
    expect(await verifySignupCode(s.token, codeFrom(addr))).toBe("locked");
    await asOwner("update identity.signups set last_sent_at = now() - interval '1 minute' where email = $1", [addr]);
    expect(await resendSignupCode(s.token)).toBe("ok");
    expect(await verifySignupCode(s.token, codeFrom(addr))).toBe("ok");
    expect((await signupState(s.token))?.verified).toBe(true);
  });

  it("waits between new codes and stops after the limit", async () => {
    const addr = email();
    const s = await startSignup({ name: "Ngozi Bello", email: addr, password: "a long sentence for a password", ip: "10.9.9.4" });
    if (s.status !== "code_sent") throw new Error();
    expect(await resendSignupCode(s.token)).toBe("wait");
    await asOwner("update identity.signups set sends = $2, last_sent_at = now() - interval '1 minute' where email = $1", [addr, SIGNUP.maxSends]);
    expect(await resendSignupCode(s.token)).toBe("limit");
  });

  it("rejects a malformed code without touching the database, and an unknown token", async () => {
    expect(await verifySignupCode("nope", "12a")).toBe("invalid");
    expect(await verifySignupCode("not-a-real-token", "123456")).toBe("gone");
  });

  it("limits sign-ups from one address", async () => {
    const ip = "10.77.0.1";
    for (let i = 0; i < SIGNUP.maxPerIpHour; i++)
      expect((await startSignup({ name: "N", email: email(), password: "a long sentence for a password", ip })).status).toBe("code_sent");
    expect((await startSignup({ name: "N", email: email(), password: "a long sentence for a password", ip })).status).toBe("limited");
  });
});

describe("set up the business", () => {
  it("needs a verified email", async () => {
    const addr = email();
    const s = await startSignup({ name: "Ngozi Bello", email: addr, password: "a long sentence for a password", ip: "10.9.9.5" });
    if (s.status !== "code_sent") throw new Error();
    expect(await completeSignup(s.token, { business: "Unverified Co", industry: "Retail", teamSize: "2–10", inviteEmail: null }, meta)).toEqual({ status: "gone" });
  });

  it("validates the three steps", async () => {
    const { token } = await verified();
    expect(await completeSignup(token, { business: "", industry: "", teamSize: "", inviteEmail: "x" }, meta)).toEqual({
      status: "invalid",
      errors: { business: "Enter your business name.", industry: "Choose an industry. Pick Other if none fits.", teamSize: "Choose a team size.",
        inviteEmail: "Enter an email like name@business.com, or skip for now." },
    });
  });

  it("creates the business, its owner, a Starter trial with its credits, and audits it", async () => {
    const { token, email: addr } = await verified();
    const name = "Kestrel Logistics " + randomUUID().slice(0, 4);
    const invitee = email();
    const r = await completeSignup(token, { business: name, industry: "Transport", teamSize: "11–50", inviteEmail: invitee }, meta);
    if (r.status !== "ok") throw new Error(JSON.stringify(r));
    expect(r).toMatchObject({ business: name, invited: true });

    const [t] = await db<{ id: string; plan_key: string; seats: number; industry: string; team_size: string }>("select * from identity.tenants where id = $1", [r.tenantId]);
    expect(t).toMatchObject({ plan_key: "starter", seats: 15, industry: "Transport", team_size: "11–50" });
    const [u] = await db<{ role: string; status: string; mfa_enabled: boolean }>("select * from identity.users where email = $1", [addr]);
    expect(u).toMatchObject({ role: "owner", status: "active", mfa_enabled: false });
    const [acct] = await db<{ trial_ends_at: Date }>("select * from billing.accounts where tenant_id = $1", [r.tenantId]);
    const days = (new Date(acct.trial_ends_at).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(SIGNUP.trialDays - 1);
    expect(days).toBeLessThanOrEqual(SIGNUP.trialDays);
    const [bal] = await db<{ b: number }>("select sum(delta)::int b from billing.credit_ledger where tenant_id = $1", [r.tenantId]);
    expect(bal.b).toBe(1000);
    expect(await db("select 1 from business.settings where tenant_id = $1", [r.tenantId])).toHaveLength(1);
    const [inv] = await db<{ role: string; invited_by: string }>("select * from identity.invitations where tenant_id = $1", [r.tenantId]);
    expect(inv.role).toBe("sales");
    expect(lastMailTo(invitee)?.text).toContain("/invite/");
    const actions = (await db<{ action: string; actor_role: string; ip: string }>("select action, actor_role, ip from platform.audit_log where tenant_id = $1 order by id", [r.tenantId]));
    expect(actions.map((a) => a.action)).toEqual(["business.signed_up", "team.invited"]);
    expect(actions[0]).toMatchObject({ actor_role: "owner", ip: meta.ip });
    // The owner still has to set up two-step sign-in before the dashboard opens.
    const pending = await lookupToken(r.pendingToken);
    expect(pending).toMatchObject({ role: "owner", mfa_passed: false });
  });

  it("works once: the same sign-up can't make a second business", async () => {
    const { token } = await verified();
    const first = await completeSignup(token, { business: "Once Co " + randomUUID().slice(0, 4), industry: "Retail", teamSize: "Just me", inviteEmail: null }, meta);
    expect(first.status).toBe("ok");
    expect(await completeSignup(token, { business: "Twice Co " + randomUUID().slice(0, 4), industry: "Retail", teamSize: "Just me", inviteEmail: null }, meta)).toEqual({ status: "gone" });
  });

  it("refuses a business name that's taken", async () => {
    const taken = "Taken Name " + randomUUID().slice(0, 4);
    await makeTenant(taken);
    const { token } = await verified();
    expect(await completeSignup(token, { business: taken.toUpperCase(), industry: "Retail", teamSize: "Just me", inviteEmail: null }, meta))
      .toEqual({ status: "invalid", errors: { business: "A business with this name already uses Prove and Launch. Add your city or trading name." } });
  });
});

describe("What are you here for? (Run Stage 1)", () => {
  const products = (id: string) => db<{ products: Record<string, boolean>; run_intake: { industry: string; result: string } | null }>("select products, run_intake from identity.tenants where id = $1", [id]).then((r) => r[0]);
  const base = () => ({ business: "Here For " + randomUUID().slice(0, 6), industry: "Healthcare", teamSize: "2–10", inviteEmail: null });

  it("needs at least one product, and with Agents, an industry and one of its results", async () => {
    const { token } = await verified();
    expect(await completeSignup(token, { ...base(), hereFor: [] }, meta)).toEqual({ status: "invalid", errors: { hereFor: "Choose at least one: Research, Sales or Agents." } });
    expect(await completeSignup(token, { ...base(), hereFor: ["run"], run: null }, meta))
      .toEqual({ status: "invalid", errors: { runIndustry: "Choose your industry. Pick General business if none fits." } });
    expect(await completeSignup(token, { ...base(), hereFor: ["run"], run: { industry: "Dental", result: "Recover abandoned carts" } }, meta))
      .toEqual({ status: "invalid", errors: { runResult: "Choose the result you want your agents to deliver." } });
    expect(await completeSignup(token, { ...base(), hereFor: ["prove"], inviteEmail: email() }, meta))
      .toEqual({ status: "invalid", errors: { inviteEmail: "Invites to salespeople come with Sales. Skip this for now." } });
  });

  it("switches on exactly what was chosen: a Run-only business with its industry and result", async () => {
    const { token } = await verified();
    const r = await completeSignup(token, { ...base(), hereFor: ["run"], run: { industry: "Dental", result: "Fill empty chairs (fewer no-shows and late cancellations)" } }, meta);
    if (r.status !== "ok") throw new Error(JSON.stringify(r));
    expect(await products(r.tenantId)).toEqual({ products: { prove: false, launch: false, run: true, sms: false },
      run_intake: { industry: "Dental", result: "Fill empty chairs (fewer no-shows and late cancellations)" } });
  });

  it("allows any combination, and keeps no Run answers without Run", async () => {
    const { token } = await verified();
    const r = await completeSignup(token, { ...base(), hereFor: ["prove", "launch"], run: { industry: "Dental", result: "Bring back overdue patients for recall" } }, meta);
    if (r.status !== "ok") throw new Error(JSON.stringify(r));
    expect(await products(r.tenantId)).toEqual({ products: { prove: true, launch: true, run: false, sms: false }, run_intake: null });
  });

  it("gives an older form that doesn't ask the question Sales, as before", async () => {
    const { token } = await verified();
    const r = await completeSignup(token, base(), meta);
    if (r.status !== "ok") throw new Error(JSON.stringify(r));
    expect((await products(r.tenantId)).products).toEqual({ prove: false, launch: true, run: false, sms: false });
  });

  it("refuses an empty set of products in the database too", async () => {
    const { token } = await verified();
    await expect(db("select * from identity.signup_complete($1,'X','x-1','Retail','Just me','starter',null,1,null,null,$2,null)",
      ["unused", { prove: false, launch: false, run: false }])).rejects.toThrow(/at least one product/);
    void token;
  });
});

