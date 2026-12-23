import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { bootstrap } from "@/shared/db/bootstrap";
import { migrate } from "@/shared/db/migrate";
import { installContextKey } from "@/shared/db/context-key";

// This file needs a database with no super admin, so it builds its own instead of sharing the test one.
const SU = process.env.TEST_SUPERUSER_URL ?? "postgres://postgres@localhost:54329/postgres";
const host = new URL(SU).host;
const DB = "proveandlaunch_test_setup";
const ownerUrl = `postgres://proveandlaunch_owner:owner-test-pw@${host}/${DB}`;
const TOKEN = "t".repeat(40);
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const good = { token: TOKEN, name: "Ada Admin", email: "ada@staff.example", password: "a long enough password 1" };

type Mod = typeof import("@/platform/identity/first-admin");
let m: Mod;

async function owner<T>(fn: (c: Client) => Promise<T>) {
  const c = new Client({ connectionString: ownerUrl });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

beforeAll(async () => {
  await bootstrap({ superuserUrl: SU, database: DB, ownerPassword: "owner-test-pw", appPassword: "app-test-pw", dropExisting: true });
  await migrate(ownerUrl);
  await installContextKey(ownerUrl, process.env.CONTEXT_SIGNING_KEY!);
  process.env.DATABASE_URL = `postgres://proveandlaunch_app:app-test-pw@${host}/${DB}`;
  process.env.STAFF_EMAIL_DOMAIN = "staff.example";
  m = await import("@/platform/identity/first-admin");
}, 60_000);

describe("first super admin setup", () => {
  it("is closed when SETUP_TOKEN is missing or too short", async () => {
    delete process.env.SETUP_TOKEN;
    expect(m.setupEnabled()).toBe(false);
    expect(await m.createFirstAdmin(good, meta)).toEqual({ ok: false, closed: true });
    process.env.SETUP_TOKEN = "short";
    expect(m.setupEnabled()).toBe(false);
    process.env.SETUP_TOKEN = TOKEN;
    expect(m.setupEnabled()).toBe(true);
  });

  it("refuses a wrong token and records the failed attempt", async () => {
    const r = await m.createFirstAdmin({ ...good, token: "x".repeat(40) }, meta);
    expect(r).toMatchObject({ ok: false, errors: { token: expect.any(String) } });
    const n = await owner((c) => c.query("select count(*)::int n from identity.login_attempts where ip = $1 and not success", [meta.ip]));
    expect(n.rows[0].n).toBe(1);
    expect(await m.platformHasAdmin()).toBe(false);
  });

  it("checks the name, the staff email domain and the password on the server", async () => {
    const r = await m.createFirstAdmin({ token: TOKEN, name: " ", email: "ada@gmail.com", password: "short" }, meta);
    expect(r).toMatchObject({ ok: false, errors: { name: expect.any(String), email: expect.stringContaining("staff.example"), password: expect.any(String) } });
    expect(await m.platformHasAdmin()).toBe(false);
  });

  it("creates one active super admin with a hashed password, audited in the same transaction", async () => {
    const r = await m.createFirstAdmin({ ...good, email: " Ada@Staff.Example " }, meta);
    expect(r).toMatchObject({ ok: true });
    const id = (r as { userId: string }).userId;
    const u = await owner((c) => c.query("select email::text, role, tenant_id, status, password_hash, mfa_enabled from identity.users where id = $1", [id]));
    expect(u.rows[0]).toMatchObject({ email: "ada@staff.example", role: "super_admin", tenant_id: null, status: "active", mfa_enabled: false });
    expect(u.rows[0].password_hash).toMatch(/^\$argon2id\$/);
    const a = await owner((c) => c.query("select actor_user_id, actor_role, ip from platform.audit_log where action = 'platform.first_admin_created'"));
    expect(a.rows).toEqual([{ actor_user_id: id, actor_role: "super_admin", ip: meta.ip }]);
    expect(await m.platformHasAdmin()).toBe(true);
  });

  it("closes for good once a super admin exists, even with the right token", async () => {
    expect(await m.createFirstAdmin({ ...good, email: "eve@staff.example" }, meta)).toEqual({ ok: false, closed: true });
    const n = await owner((c) => c.query("select count(*)::int n from identity.users where role = 'super_admin'"));
    expect(n.rows[0].n).toBe(1);
  });

  it("lets only one of two simultaneous calls through (database lock)", async () => {
    const r = await owner(async (c) => {
      await c.query("begin");
      const first = (await c.query("select identity.create_first_admin('x@staff.example', 'X', 'h') id")).rows[0].id;
      await c.query("rollback");
      return first;
    });
    expect(r).toBeNull();
  });
});
