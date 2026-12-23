/**
 * Daily database backup (run by .github/workflows/backup.yml, or by hand before a migration).
 *
 *   BACKUP_DATABASE_URL=postgres://… tsx scripts/backup/backup.ts <out-dir>
 *
 * Writes <out-dir>/db.dump (pg_dump custom format, the app's schemas only, not Supabase's own) and
 * <out-dir>/manifest.json (migrations applied, and for every table its row count and RLS flags). Both come from
 * one database snapshot, so the restore check (verify-restore.ts) can demand exact equality.
 *
 * The connection must be able to read every row: use proveandlaunch_owner (BYPASSRLS), or a login that can
 * SET ROLE to it (Supabase's postgres user). Nothing here prints data or the connection string.
 */
import { Client } from "pg";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * The schemas the backup dumps (the app's own, not Supabase's). Every module's schema must be here: until 2026-12-11
 * ads, agents, disclaimer, hiring, learning, marketing, ops, payments and research were missing, so those areas were
 * not backed up. `missingSchemas()` now stops a backup that would leave one out, and platform/tests/ops/backup.test.ts fails
 * when a migration adds a schema that isn't listed.
 */
export const APP_SCHEMAS = [
  "app", "identity", "platform", "admin", "billing", "integrations", "business", "sales", "ai", "privacy", "public",
  "ads", "agents", "disclaimer", "hiring", "learning", "marketing", "messaging", "ops", "payments", "research", "voice",
];
/** Extensions whose types the app's columns use; a restore creates them first so those columns resolve. */
const EXTENSIONS = ["citext", "pgcrypto", "vector"];
const OWNER = "proveandlaunch_owner";

/**
 * What a backup records next to the dump: migrations applied, extensions and every table's row count and RLS flags,
 * so a restore can be checked exactly.
 */
export type Manifest = {
  version: 1;
  createdAt: string;
  serverVersion: string;
  schemas: string[];
  migrations: string[];
  extensions: Record<string, string>; // extension → schema it lives in
  tables: Record<string, { rows: number; rls: boolean; force: boolean }>;
};

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, stdio: ["ignore", "inherit", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += String(d); });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${err.replace(/postgres(ql)?:\/\/\S+/g, "[url]").slice(0, 2000)}`))));
  });
}

/**
 * Schemas that hold tables owned by the app's owner role but are not in APP_SCHEMAS. Supabase's own schemas are owned
 * by other roles, so they never show up here.
 */
export async function missingSchemas(c: Pick<Client, "query">): Promise<string[]> {
  const r = await c.query<{ s: string }>(
    `select distinct n.nspname s from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r','p') and pg_get_userbyid(c.relowner) = $1 and not (n.nspname = any($2)) order by 1`, [OWNER, APP_SCHEMAS]);
  return r.rows.map((x) => x.s);
}

/** Takes one backup: the dump and its manifest from the same snapshot, after checking no app schema is left out. */
export async function backup(url: string, outDir: string): Promise<Manifest> {
  mkdirSync(outDir, { recursive: true });
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const me = (await c.query<{ u: string }>("select current_user u")).rows[0].u;
    const role = me === OWNER ? null : OWNER;
    if (role) await c.query(`set role ${OWNER}`);
    await c.query("begin isolation level repeatable read read only");
    const snapshot = (await c.query<{ s: string }>("select pg_export_snapshot() s")).rows[0].s;
    // A backup that silently leaves an area out is worse than a failed one: the failure alerts, the gap doesn't.
    const missing = await missingSchemas(c);
    if (missing.length) throw new Error(`These schemas hold app tables but are not in APP_SCHEMAS, so they would not be backed up: ${missing.join(", ")}`);

    const serverVersion = (await c.query<{ v: string }>("select current_setting('server_version') v")).rows[0].v;
    const migrations = (await c.query<{ name: string }>("select name from public.schema_migrations order by name")).rows.map((r) => r.name);
    const extensions = Object.fromEntries((await c.query<{ e: string; n: string }>(
      "select e.extname e, n.nspname n from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = any($1)", [EXTENSIONS])).rows.map((r) => [r.e, r.n]));
    const rels = (await c.query<{ s: string; t: string; rls: boolean; force: boolean }>(
      `select n.nspname s, c.relname t, c.relrowsecurity rls, c.relforcerowsecurity force
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r','p') and n.nspname = any($1) and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
       order by 1, 2`, [APP_SCHEMAS])).rows;
    const tables: Manifest["tables"] = {};
    for (const r of rels) {
      const n = (await c.query<{ n: string }>(`select count(*) n from ${JSON.stringify(r.s)}.${JSON.stringify(r.t)}`)).rows[0].n;
      tables[`${r.s}.${r.t}`] = { rows: Number(n), rls: r.rls, force: r.force };
    }

    // pg_dump reads the very same snapshot while this transaction stays open.
    const args = ["--format=custom", "--compress=9", `--snapshot=${snapshot}`, "--file", path.join(outDir, "db.dump"),
      ...APP_SCHEMAS.flatMap((s) => ["--schema", s]), ...(role ? [`--role=${role}`] : []), "--dbname", url];
    await run(process.env.PG_DUMP ?? "pg_dump", args, process.env);
    await c.query("commit");

    const manifest: Manifest = { version: 1, createdAt: new Date().toISOString(), serverVersion, schemas: APP_SCHEMAS, migrations, extensions, tables };
    writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
    return manifest;
  } finally {
    await c.end().catch(() => {});
  }
}

if (require.main === module) {
  const url = process.env.BACKUP_DATABASE_URL;
  const out = process.argv[2];
  if (!url || !out) { console.error("Usage: BACKUP_DATABASE_URL=… tsx scripts/backup/backup.ts <out-dir>"); process.exit(2); }
  backup(url, out)
    .then((m) => {
      const rows = Object.values(m.tables).reduce((a, t) => a + t.rows, 0);
      console.log(`Backed up ${Object.keys(m.tables).length} tables (${rows} rows), ${m.migrations.length} migrations, Postgres ${m.serverVersion}`);
    })
    .catch((e) => { console.error(`Backup failed: ${(e as Error).message}`); process.exit(1); });
}
