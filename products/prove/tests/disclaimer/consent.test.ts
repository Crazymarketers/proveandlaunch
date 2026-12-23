import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as Disclaimer from "@/products/prove/disclaimer";
import { DISCLAIMER } from "@/products/prove/disclaimer/text";
import { fingerprint } from "@/products/prove/disclaimer/fingerprint";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.9", userAgent: "vitest consent" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Disclaimer.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = <T>(r: Disclaimer.Result<T>) => { if (r.ok) throw new Error("expected a refusal"); return r; };
const ACCEPT = { version: DISCLAIMER.version, understood: true as const };

let t: string, o: string, owner: Actor, mlead: Actor, rep: Actor, otherOwner: Actor, admin: Actor;
async function person(tenant: string, role: "owner" | "marketing_lead" | "sales"): Promise<Actor> {
  return { userId: await makeUser(tenant, role), tenantId: tenant, role };
}

beforeAll(async () => {
  t = await makeTenant(`Consent Co ${randomUUID().slice(0, 4)}`);
  o = await makeTenant(`Other Co ${randomUUID().slice(0, 4)}`);
  owner = await person(t, "owner");
  mlead = await person(t, "marketing_lead");
  rep = await person(t, "sales");
  otherOwner = await person(o, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});
afterEach(() => Disclaimer.setDisclaimerForTests(null));

describe("accepting the disclaimer", () => {
  it("starts out required, with the full wording to show", async () => {
    const s = ok(await Disclaimer.consentStatus(await person(t, "owner")));
    expect(s).toMatchObject({ required: true, version: DISCLAIMER.version, acceptedVersion: null, acceptedAt: null });
  });

  it("stores who, which business, when, which version and the wording's fingerprint, and audits it in the same transaction", async () => {
    const me = await person(t, "owner");
    const before = Date.now();
    ok(await Disclaimer.acceptDisclaimer(me, meta, ACCEPT));
    const [row] = await db<{ tenant_id: string; user_id: string; version: number; text_sha256: string; accepted_at: Date; ip: string; user_agent: string }>(
      "select * from disclaimer.acceptances where user_id = $1", [me.userId]);
    expect(row).toMatchObject({ tenant_id: t, user_id: me.userId, version: DISCLAIMER.version, text_sha256: fingerprint(), ip: meta.ip, user_agent: meta.userAgent });
    expect(row.accepted_at.getTime()).toBeGreaterThanOrEqual(before - 1000);
    const audit = await db<{ action: string; actor_user_id: string; tenant_id: string; metadata: Record<string, unknown> }>(
      "select action, actor_user_id, tenant_id, metadata from platform.audit_log where action = 'disclaimer.accepted' and actor_user_id = $1", [me.userId]);
    expect(audit).toEqual([{ action: "disclaimer.accepted", actor_user_id: me.userId, tenant_id: t, metadata: { version: DISCLAIMER.version, fingerprint: fingerprint() } }]);
    expect(ok(await Disclaimer.consentStatus(me))).toMatchObject({ required: false, acceptedVersion: DISCLAIMER.version });
  });

  it("refuses unless the box was ticked, even if the form is posted by hand", async () => {
    const me = await person(t, "owner");
    for (const bad of [{ version: DISCLAIMER.version }, { version: DISCLAIMER.version, understood: false }, { version: DISCLAIMER.version, understood: "yes" }]) {
      const r = err(await Disclaimer.acceptDisclaimer(me, meta, bad as never));
      expect(r.field).toBe("understood");
      expect(r.error).toContain(DISCLAIMER.checkbox);
    }
    expect(await db("select 1 from disclaimer.acceptances where user_id = $1", [me.userId])).toHaveLength(0);
  });

  it("refuses an old version accepted from a stale page, and says the wording changed", async () => {
    const me = await person(t, "owner");
    Disclaimer.setDisclaimerForTests({ version: DISCLAIMER.version + 1, fingerprint: "f".repeat(64) });
    const r = err(await Disclaimer.acceptDisclaimer(me, meta, ACCEPT));
    expect(r.field).toBe("version");
    expect(r.error).toMatch(/changed/i);
  });

  it("accepting twice (a double click) keeps one record and succeeds both times", async () => {
    const me = await person(t, "marketing_lead");
    const [a, b] = await Promise.all([Disclaimer.acceptDisclaimer(me, meta, ACCEPT), Disclaimer.acceptDisclaimer(me, meta, ACCEPT)]);
    expect(a.ok && b.ok).toBe(true);
    expect(await db("select 1 from disclaimer.acceptances where user_id = $1", [me.userId])).toHaveLength(1);
    expect(await db("select 1 from platform.audit_log where action = 'disclaimer.accepted' and actor_user_id = $1", [me.userId])).toHaveLength(1);
  });

  it("is per person: the owner accepting doesn't cover the CMO", async () => {
    ok(await Disclaimer.acceptDisclaimer(owner, meta, ACCEPT));
    expect(ok(await Disclaimer.consentStatus(mlead)).required).toBe(true);
  });

  it("asks again when the version changes", async () => {
    const me = await person(t, "owner");
    ok(await Disclaimer.acceptDisclaimer(me, meta, ACCEPT));
    Disclaimer.setDisclaimerForTests({ version: DISCLAIMER.version + 1, fingerprint: "e".repeat(64) });
    expect(ok(await Disclaimer.consentStatus(me))).toMatchObject({ required: true, version: DISCLAIMER.version + 1, acceptedVersion: DISCLAIMER.version });
    ok(await Disclaimer.acceptDisclaimer(me, meta, { version: DISCLAIMER.version + 1, understood: true }));
    expect(ok(await Disclaimer.consentStatus(me)).required).toBe(false);
    expect(await db("select version from disclaimer.acceptances where user_id = $1 order by version", [me.userId])).toEqual([{ version: 1 }, { version: 2 }]);
  });

  it("assertCurrentConsent throws ConsentRequired until the current version is accepted", async () => {
    const me = await person(t, "owner");
    const check = () => withTenant({ tenantId: t, userId: me.userId, role: "owner" }, (q) => Disclaimer.assertCurrentConsent(q, t, me.userId));
    await expect(check()).rejects.toBeInstanceOf(Disclaimer.ConsentRequired);
    ok(await Disclaimer.acceptDisclaimer(me, meta, ACCEPT));
    await expect(check()).resolves.toBeUndefined();
  });
});

describe("who can see and write acceptances", () => {
  it("salespeople and platform staff can't accept (research isn't theirs)", async () => {
    await expect(Disclaimer.acceptDisclaimer(rep, meta, ACCEPT)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Disclaimer.consentStatus(rep)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Disclaimer.acceptDisclaimer(admin, meta, ACCEPT)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("a salesperson can't read acceptances even with raw SQL (row-level security)", async () => {
    ok(await Disclaimer.acceptDisclaimer(mlead, meta, ACCEPT));
    const rows = await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, (q) => q.query("select * from disclaimer.acceptances"));
    expect(rows.rowCount).toBe(0);
  });

  it("another business sees none of these rows", async () => {
    ok(await Disclaimer.acceptDisclaimer(otherOwner, meta, ACCEPT));
    const rows = await withTenant({ tenantId: o, userId: otherOwner.userId, role: "owner" }, (q) => q.query<{ tenant_id: string }>("select tenant_id from disclaimer.acceptances"));
    expect(new Set(rows.rows.map((r) => r.tenant_id))).toEqual(new Set([o]));
  });

  it("nobody can accept on someone else's behalf, even with raw SQL", async () => {
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("insert into disclaimer.acceptances(tenant_id, user_id, version, text_sha256) values ($1, $2, 1, $3)", [t, mlead.userId, fingerprint()]))).rejects.toThrow(/row-level security/);
  });

  it("the record can't be changed or deleted by the app", async () => {
    ok(await Disclaimer.acceptDisclaimer(owner, meta, ACCEPT));
    const as = { tenantId: t, userId: owner.userId, role: "owner" as const };
    await expect(withTenant(as, (q) => q.query("update disclaimer.acceptances set version = 9"))).rejects.toThrow(/permission denied/);
    await expect(withTenant(as, (q) => q.query("delete from disclaimer.acceptances"))).rejects.toThrow(/permission denied/);
  });

  it("platform staff can read every business's acceptances for support", async () => {
    const rows = await db<{ tenant_id: string }>("select distinct tenant_id from disclaimer.acceptances where tenant_id = any($1)", [[t, o]]);
    expect(rows.map((r) => r.tenant_id).sort()).toEqual([t, o].sort());
  });
});
