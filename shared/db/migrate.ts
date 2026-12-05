/**
 * Migration runner for `npm run db:migrate`: applies shared/db/migrations/*.sql in filename order, each once,
 * recording what ran in `schema_migrations`. Runs as the owner role; the app role never runs DDL.
 */

import { Client } from "pg";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const DIR = path.join(__dirname, "migrations");

/** Applies shared/db/migrations/*.sql in order, once each, as the owner role. */
export async function migrate(ownerUrl: string): Promise<string[]> {
  const c = new Client({ connectionString: ownerUrl });
  await c.connect();
  const applied: string[] = [];
  try {
    await c.query(
      "create table if not exists public.schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const done = new Set(
      (await c.query("select name from public.schema_migrations")).rows.map((r) => r.name as string),
    );
    for (const file of readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(file)) continue;
      const sql = readFileSync(path.join(DIR, file), "utf8");
      await c.query("begin");
      try {
        await c.query(sql);
        await c.query("insert into public.schema_migrations(name) values ($1)", [file]);
        await c.query("commit");
        applied.push(file);
      } catch (e) {
        await c.query("rollback");
        throw new Error(`Migration ${file} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await c.end();
  }
  return applied;
}

if (require.main === module) {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error("MIGRATION_DATABASE_URL is not set");
  migrate(url)
    .then(async (a) => {
      console.log(a.length ? `Applied: ${a.join(", ")}` : "Up to date");
      // The database verifies the signed request context with this key (see 0001). Keep it in sync with the app's.
      if (process.env.CONTEXT_SIGNING_KEY) {
        const { installContextKey } = await import("./context-key");
        await installContextKey(url, process.env.CONTEXT_SIGNING_KEY);
        console.log("Context signing key installed");
      }
    })
    .catch((e) => { console.error(e.message); process.exit(1); });
}
