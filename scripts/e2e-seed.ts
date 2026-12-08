/**
 * Playwright accounts: one business ("E2E Practice") with one person per business role, plus a super admin
 * and a specialist. Every account has MFA on with its own secret, so sign-in runs the real code step.
 * Writes the throwaway credentials to e2e/.auth/users.json (git-ignored). Local databases only.
 * Usage: npm run db:seed:e2e (runs again safely; it replaces the E2E accounts).
 */
import { Client } from "pg";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { hashPassword } from "../modules/identity/passwords";
import { encryptSecret } from "../shared/security/crypto";
import { newTotpSecret } from "../modules/identity/totp";
import { PLATFORM_ROLES, TENANT_ROLES, type Role } from "../modules/identity/permissions";

const SLUG = "e2e-practice";
const OUT = path.join(__dirname, "..", "e2e", ".auth", "users.json");

export type E2EUser = { role: Role; email: string; password: string; totpSecret: string; staff: boolean };

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error("Set MIGRATION_DATABASE_URL");
  if (!["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw new Error("The E2E seed only runs against a local database.");
  const password = `e2e ${randomBytes(9).toString("base64url")} long enough`;
  const hash = await hashPassword(password);
  const db = new Client({ connectionString: url });
  await db.connect();
  const q = (sql: string, p: unknown[] = []) => db.query(sql, p);
  const users: E2EUser[] = [];
  try {
    await q("begin");
    // Earlier E2E staff accounts are retired (renamed and disabled), never deleted: sessions and audit rows point at them.
    await q(`update identity.users set email = id::text || '@retired.e2e.example', status = 'disabled'
      where tenant_id is null and (email::text like 'e2e-%@platform.example' or email::text like '%@e2e.example')`);
    const old = (await q("select id from identity.tenants where slug = $1", [SLUG])).rows[0]?.id;
    if (old) {
      // Audit rows are append-only, so the old business is renamed out of the way rather than deleted.
      await q("update identity.users set email = id::text || '@retired.e2e.example', status = 'disabled' where tenant_id = $1", [old]);
      await q("update identity.tenants set slug = $2, name = $3, status = 'suspended' where id = $1", [old, `${SLUG}-${Date.now()}`, `E2E retired ${Date.now()}`]);
    }
    const plan = (await q("select id, key, seats_included from admin.plans where key = 'growth'")).rows[0];
    const t = (await q(`insert into identity.tenants(name, slug, city, country, status, plan_id, plan_key, seats, products)
      values ('E2E Practice', $1, 'Austin, TX', 'United States', 'active', $2, $3, 30, '{"ideas": true, "sales": true}') returning id`,
      [SLUG, plan?.id ?? null, plan?.key ?? "growth"])).rows[0].id;
    await q("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 5000, 'E2E opening balance', 'opening')", [t]);
    await q("insert into billing.accounts(tenant_id) values ($1) on conflict do nothing", [t]);
    for (const role of [...PLATFORM_ROLES, ...TENANT_ROLES]) {
      const staff = (PLATFORM_ROLES as readonly string[]).includes(role);
      // The staff sign-in only accepts platform emails.
      const email = staff ? `e2e-${role.replace(/_/g, "-")}@platform.example` : `${role.replace(/_/g, "-")}@e2e.example`;
      const secret = newTotpSecret();
      await q(`insert into identity.users(tenant_id, email, name, role, password_hash, status, mfa_enabled, mfa_secret_enc)
        values ($1, $2, $3, $4, $5, 'active', true, $6)`,
        [staff ? null : t, email, `E2E ${role.replace(/_/g, " ")}`, role, hash, encryptSecret(secret)]);
      users.push({ role, email, password, totpSecret: secret, staff });
    }
    await q("commit");
  } catch (e) {
    await q("rollback");
    throw e;
  } finally {
    await db.end();
  }
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(users, null, 2), { mode: 0o600 });
  console.log(`E2E accounts ready for ${users.length} roles`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
