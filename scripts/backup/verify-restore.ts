/**
 * Restores a backup into a throwaway Postgres and proves it is complete and still locked down.
 *
 *   RESTORE_SUPERUSER_URL=postgres://postgres@localhost:5432/postgres tsx scripts/backup/verify-restore.ts <dir-with-db.dump-and-manifest.json>
 *
 * Checks, against the manifest written in the same snapshot as the dump:
 *  1. every migration is there, in order;
 *  2. every table is there with exactly the same number of rows;
 *  3. row-level security is still enabled and forced on the same tables;
 *  4. the app role (proveandlaunch_app) sees no business rows without a signed context, i.e. RLS works after restore.
 * Never point this at a real database: it drops and recreates the database it restores into.
 */
import { Client } from "pg";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Manifest } from "./backup";

const SCRATCH_DB = "proveandlaunch_restore_check";
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += String(d); });
    p.stderr.on("data", (d) => { err += String(d); });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}: ${err.replace(/postgres(ql)?:\/\/\S+/g, "[url]").slice(0, 3000)}`))));
  });
}

/** What the restore check found: tables, rows, migrations and any differences from the manifest. */
export type RestoreReport = { tables: number; rows: number; migrations: number; problems: string[] };

/**
 * Restores a backup into a throwaway database and checks it matches its manifest exactly. A backup that can't be
 * restored isn't a backup.
 */
export async function verifyRestore(superuserUrl: string, dir: string): Promise<RestoreReport> {
  const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) as Manifest;
  const dump = path.join(dir, "db.dump");
  if (/supabase\.(co|com)|pooler\.supabase/.test(superuserUrl)) throw new Error("Refusing to restore into what looks like the live database");

  // Every role the dump grants to or assigns ownership to must exist (Supabase adds grants to its own roles).
  const script = await run(process.env.PG_RESTORE ?? "pg_restore", ["--file=-", dump]);
  const roles = new Set<string>(["proveandlaunch_owner", "proveandlaunch_app"]);
  for (const m of script.matchAll(/\b(?:OWNER TO|TO|FROM)\s+("?)([a-z_][a-z0-9_]*)\1\s*;/gi)) roles.add(m[2]);
  for (const m of script.matchAll(/\bGRANT [^;]+? TO ("?)([a-z_][a-z0-9_]*)\1/gi)) roles.add(m[2]);
  roles.delete("public"); roles.delete("PUBLIC");

  const su = new Client({ connectionString: superuserUrl });
  await su.connect();
  try {
    for (const r of roles) {
      if (!(await su.query("select 1 from pg_roles where rolname = $1", [r])).rowCount) {
        const attrs = r === "proveandlaunch_owner" ? "NOLOGIN BYPASSRLS" : "NOLOGIN NOBYPASSRLS";
        await su.query(`create role ${ident(r)} ${attrs}`);
      }
    }
    await su.query(`drop database if exists ${ident(SCRATCH_DB)} with (force)`);
    await su.query(`create database ${ident(SCRATCH_DB)} owner proveandlaunch_owner`);
  } finally {
    await su.end();
  }

  const url = new URL(superuserUrl);
  url.pathname = `/${SCRATCH_DB}`;
  const db = new Client({ connectionString: url.toString() });
  await db.connect();
  try {
    // Extensions where the source had them (Supabase keeps them in "extensions"), so column types resolve.
    for (const [ext, schema] of Object.entries(manifest.extensions)) {
      await db.query(`create schema if not exists ${ident(schema)}`);
      await db.query(`create extension if not exists ${ident(ext)} with schema ${ident(schema)}`);
    }
    await db.query(`alter database ${ident(SCRATCH_DB)} set search_path = public, extensions`);
  } finally {
    await db.end();
  }

  // A new database already has the public schema; skip creating it (its grants are still restored).
  const list = (await run(process.env.PG_RESTORE ?? "pg_restore", ["--list", dump])).split("\n")
    .filter((l) => !/^\d+; \d+ \d+ (SCHEMA|COMMENT) - (SCHEMA )?public /.test(l)).join("\n");
  const listFile = path.join(mkdtempSync(path.join(tmpdir(), "restore-")), "list.txt");
  writeFileSync(listFile, list);
  await run(process.env.PG_RESTORE ?? "pg_restore", ["--exit-on-error", "--single-transaction", "--use-list", listFile, "--dbname", url.toString(), dump]);

  const problems: string[] = [];
  const c = new Client({ connectionString: url.toString() });
  await c.connect();
  try {
    const migrations = (await c.query<{ name: string }>("select name from public.schema_migrations order by name")).rows.map((r) => r.name);
    if (JSON.stringify(migrations) !== JSON.stringify(manifest.migrations)) problems.push(`migrations differ: backup has ${manifest.migrations.length}, restore has ${migrations.length}`);

    const rels = (await c.query<{ s: string; t: string; rls: boolean; force: boolean }>(
      `select n.nspname s, c.relname t, c.relrowsecurity rls, c.relforcerowsecurity force
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r','p') and n.nspname = any($1) and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')`, [manifest.schemas])).rows;
    const restored = new Map(rels.map((r) => [`${r.s}.${r.t}`, r]));
    let rows = 0;
    for (const [name, want] of Object.entries(manifest.tables)) {
      const got = restored.get(name);
      if (!got) { problems.push(`missing table ${name}`); continue; }
      const [s, t] = name.split(".");
      const n = Number((await c.query<{ n: string }>(`select count(*) n from ${ident(s)}.${ident(t)}`)).rows[0].n);
      rows += n;
      if (n !== want.rows) problems.push(`${name}: ${n} rows, backup had ${want.rows}`);
      if (got.rls !== want.rls || got.force !== want.force) problems.push(`${name}: row-level security changed in the restore`);
    }
    for (const name of restored.keys()) if (!(name in manifest.tables)) problems.push(`unexpected table ${name}`);

    // RLS still holds: the app role, with no signed context, sees none of the business rows.
    const tenantTables = (await c.query<{ s: string; t: string }>(
      `select table_schema s, table_name t from information_schema.columns where column_name = 'tenant_id' and table_schema = any($1)
       and (table_schema, table_name) in (select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and c.relrowsecurity)`,
      [manifest.schemas])).rows;
    await c.query("begin");
    await c.query("set local role proveandlaunch_app");
    for (const { s, t } of tenantTables) {
      if (!manifest.tables[`${s}.${t}`]?.rows) continue;
      await c.query("savepoint s");
      try {
        const n = Number((await c.query<{ n: string }>(`select count(*) n from ${ident(s)}.${ident(t)} where tenant_id is not null`)).rows[0].n);
        if (n > 0) problems.push(`${s}.${t}: the app role sees ${n} business rows without a context`);
        await c.query("release savepoint s");
      } catch {
        await c.query("rollback to savepoint s"); // no grant at all is also "can't see it"
      }
    }
    await c.query("rollback");
    if (tenantTables.length === 0) problems.push("no tables with row-level security found");
    return { tables: restored.size, rows, migrations: migrations.length, problems };
  } finally {
    await c.end();
  }
}

if (require.main === module) {
  const url = process.env.RESTORE_SUPERUSER_URL;
  const dir = process.argv[2];
  if (!url || !dir) { console.error("Usage: RESTORE_SUPERUSER_URL=… tsx scripts/backup/verify-restore.ts <dir>"); process.exit(2); }
  verifyRestore(url, dir)
    .then((r) => {
      if (r.problems.length) { console.error(`Restore check FAILED:\n- ${r.problems.join("\n- ")}`); process.exit(1); }
      console.log(`Restore check passed: ${r.tables} tables, ${r.rows} rows, ${r.migrations} migrations, row-level security intact`);
    })
    .catch((e) => { console.error(`Restore check failed: ${(e as Error).message}`); process.exit(1); });
}
