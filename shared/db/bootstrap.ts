/**
 * Database bootstrap: creates the ProveAndLaunch database and its two roles. `proveandlaunch_owner` owns the tables
 * and runs migrations; `proveandlaunch_app` is what the app connects as. It is not a superuser, owns nothing and
 * cannot bypass row-level security. Used by `npm run db:up` and test setup only.
 */

import { Client } from "pg";

/**
 * Creates the database and the two roles. Run once per environment as a superuser (local dev, CI).
 * On Supabase (`existingDatabase: true`) the "postgres" database already exists and the admin role isn't a real
 * superuser: the database is reused and the owner role is granted CREATE on it so migrations can add schemas.
 */
export async function bootstrap(opts: {
  superuserUrl: string;
  database: string;
  ownerPassword: string;
  appPassword: string;
  dropExisting?: boolean;
  existingDatabase?: boolean;
}) {
  const su = new Client({ connectionString: opts.superuserUrl });
  await su.connect();
  try {
    const q = (s: string) => su.query(s);
    const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
    for (const [role, pw, extra] of [
      // The owner runs migrations and owns security-definer functions, so it bypasses RLS.
      // It is never used by the running app.
      ["proveandlaunch_owner", opts.ownerPassword, " BYPASSRLS"],
      ["proveandlaunch_app", opts.appPassword, " NOCREATEDB NOCREATEROLE"],
    ] as const) {
      const exists = await su.query("select 1 from pg_roles where rolname = $1", [role]);
      if (exists.rowCount === 0) {
        await q(`CREATE ROLE ${role} LOGIN NOSUPERUSER${extra.includes("BYPASSRLS") ? "" : " NOBYPASSRLS"}${extra} PASSWORD ${lit(pw)}`);
      } else {
        // Supabase's admin isn't a superuser, and Postgres 16+ refuses even a no-op SUPERUSER clause from it.
        const superClause = opts.existingDatabase ? "" : " NOSUPERUSER";
        await q(`ALTER ROLE ${role} LOGIN${superClause}${extra.includes("BYPASSRLS") ? " BYPASSRLS" : " NOBYPASSRLS"} PASSWORD ${lit(pw)}`);
      }
    }
    if (opts.existingDatabase) {
      await q(`GRANT CONNECT, CREATE ON DATABASE ${ident(opts.database)} TO proveandlaunch_owner`);
      await q(`GRANT CONNECT ON DATABASE ${ident(opts.database)} TO proveandlaunch_app`);
    } else {
      if (opts.dropExisting) {
        await q(`DROP DATABASE IF EXISTS ${ident(opts.database)} WITH (FORCE)`);
      }
      const db = await su.query("select 1 from pg_database where datname = $1", [opts.database]);
      if (db.rowCount === 0) {
        await q(`CREATE DATABASE ${ident(opts.database)} OWNER proveandlaunch_owner`);
      }
    }
  } finally {
    await su.end();
  }
  // Lock down the public schema in the new database.
  const url = new URL(opts.superuserUrl);
  url.pathname = `/${opts.database}`;
  const c = new Client({ connectionString: url.toString() });
  await c.connect();
  try {
    await c.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
    await c.query("GRANT USAGE ON SCHEMA public TO proveandlaunch_owner, proveandlaunch_app");
    await c.query("GRANT CREATE ON SCHEMA public TO proveandlaunch_owner");
    if (opts.existingDatabase) {
      // Supabase keeps extensions in their own schema.
      await c.query("CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA extensions");
      await c.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions");
      // pgvector for agent memory (migration 0069). On Supabase it can also be switched on under Database → Extensions.
      await c.query("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions");
      await c.query("GRANT USAGE ON SCHEMA extensions TO proveandlaunch_owner, proveandlaunch_app");
    } else {
      await c.query('CREATE EXTENSION IF NOT EXISTS citext');
      await c.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
      // pgvector for agent memory (migration 0069).
      await c.query('CREATE EXTENSION IF NOT EXISTS vector');
    }
    // Same as Supabase, where citext and pgcrypto live in the "extensions" schema.
    await c.query("ALTER ROLE proveandlaunch_owner SET search_path = public, extensions");
    await c.query("ALTER ROLE proveandlaunch_app SET search_path = public, extensions");
  } finally {
    await c.end();
  }
}
