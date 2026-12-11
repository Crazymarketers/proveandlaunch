/**
 * Writes the sales demo for one live business as a single SQL script, for when there is no direct database connection
 * (production is only reachable through the Supabase SQL editor).
 *
 * Why this way: the demo loader (demo-sales.ts) is the one source of truth for what the demo contains. Rather than keep a
 * second, hand-written SQL copy in step with it, this runs the loader against a LOCAL migrated database inside a
 * transaction, using the live business's real tenant and user ids, reads back exactly the rows it made, writes them out as
 * INSERT statements, and rolls the local transaction back. The local database is never changed.
 *
 * Usage (MIGRATION_DATABASE_URL must point at a local database with every migration applied):
 *   npm run demo:sales:sql -- --tenant <id> --name "<business name>" --owner <user id> [--rep <user id> ...] > demo.sql
 *   npm run demo:sales:sql -- --tenant <id> --name "<business name>" --remove > remove-demo.sql
 *
 * The script it writes refuses to run unless the business with that id and name exists, the owner and salespeople belong
 * to it, and no demo is loaded yet. It writes one audit row (sales.demo_loaded / sales.demo_removed) in the same transaction.
 */
import { Client } from "pg";
import { loadSalesDemo, removeSalesDemoSql } from "./demo-sales";

/** Tables the loader writes, in an order that satisfies their foreign keys. */
const TABLES = [
  "sales.companies", "sales.contacts", "sales.leads", "sales.activities", "sales.meetings", "sales.lists", "sales.list_members",
  "integrations.outreach_enrolments", "integrations.calls", "integrations.phone_numbers",
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

function args() {
  const a = process.argv.slice(2);
  const one = (k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const many = (k: string) => a.flatMap((v, i) => (a[i - 1] === k ? [v] : []));
  const tenant = one("--tenant"), name = one("--name"), owner = one("--owner"), reps = many("--rep");
  if (!tenant || !UUID.test(tenant) || !name) throw new Error('Give --tenant <uuid> and --name "<business name>"');
  if (!a.includes("--remove") && (!owner || !UUID.test(owner))) throw new Error("Give --owner <user uuid>");
  if (reps.some((r) => !UUID.test(r))) throw new Error("Each --rep must be a user uuid");
  return { tenant, name, owner: owner ?? "", reps, remove: a.includes("--remove") };
}

/** The guard every generated script starts with: right business, right people, demo state as expected. */
function guard(o: ReturnType<typeof args>, wantDemo: boolean) {
  const people = [o.owner && `  if not exists (select 1 from identity.users where id = ${lit(o.owner)} and tenant_id = ${lit(o.tenant)} and role = 'owner' and status = 'active') then raise exception 'Owner not found in this business'; end if;`,
    ...o.reps.map((r) => `  if not exists (select 1 from identity.users where id = ${lit(r)} and tenant_id = ${lit(o.tenant)} and role = 'sales' and status = 'active') then raise exception 'Salesperson ${r} not found in this business'; end if;`)].filter(Boolean);
  return `do $guard$ begin
  if not exists (select 1 from identity.tenants where id = ${lit(o.tenant)} and name = ${lit(o.name)}) then raise exception 'Business not found'; end if;
${people.join("\n")}
  if ${wantDemo ? "not " : ""}exists (select 1 from sales.companies where tenant_id = ${lit(o.tenant)} and ref like 'demo:%') then raise exception '${wantDemo ? "No demo is loaded" : "The demo is already loaded"}'; end if;
end $guard$;`;
}

async function main() {
  const o = args();
  const header = `-- Sales demo for "${o.name}" (${o.tenant}), generated ${new Date().toISOString()} by shared/db/demo-sql.ts.
-- Fictional data only: companies and lists end in "(demo)", refs start with "demo:", emails are .example, phones +1 555.
-- Runs as the migration owner, all or nothing.
begin;
set local role proveandlaunch_owner;
`;
  if (o.remove) {
    process.stdout.write(`${header}${guard(o, true)}\n${removeSalesDemoSql(o.tenant)}
insert into platform.audit_log(tenant_id, actor_role, action, reason) values (${lit(o.tenant)}, 'platform', 'sales.demo_removed', 'Fictional sales demo removed');
commit;\n`);
    return;
  }
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error("Set MIGRATION_DATABASE_URL to a LOCAL migrated database");
  if (!/@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url)) throw new Error("MIGRATION_DATABASE_URL must be a local database; this script loads and then rolls back");
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    await db.query("begin");
    // Stand-ins with the live ids, so every foreign key in the output points at the real business and people.
    await db.query("insert into identity.tenants(id, name, slug) values ($1, $2, $3)", [o.tenant, o.name, `demo-export-${o.tenant.slice(0, 8)}`]);
    await db.query("insert into identity.users(id, tenant_id, email, name, role, password_hash, status, created_at) values ($1,$2,$3,'Owner','owner','x','active', now() - interval '1 day')",
      [o.owner, o.tenant, `owner-${o.owner.slice(0, 8)}@export.example`]);
    for (const [i, r] of o.reps.entries()) {
      await db.query("insert into identity.users(id, tenant_id, email, name, role, password_hash, status) values ($1,$2,$3,$4,'sales','x','active')",
        [r, o.tenant, `rep-${r.slice(0, 8)}@export.example`, `Rep ${i}`]);
    }
    const r = await loadSalesDemo(db, o.tenant);
    if (r.skipped) throw new Error(r.skipped);
    const out: string[] = [header, guard(o, false)];
    for (const table of TABLES) {
      const [schema, name] = table.split(".");
      // Serial ids are left to the live sequences so they can't collide with rows already there.
      const cols = (await db.query<{ c: string }>(`select column_name c from information_schema.columns
        where table_schema = $1 and table_name = $2 and coalesce(column_default, '') not like 'nextval(%' and is_generated = 'NEVER' order by ordinal_position`, [schema, name])).rows.map((x) => x.c);
      const list = cols.map((c) => `"${c}"`).join(", ");
      const rows = (await db.query<{ j: string }>(`select row_to_json(t)::text j from ${table} t where tenant_id = $1`, [o.tenant])).rows;
      for (const row of rows) {
        const insert = `insert into ${table}(${list}) select ${list} from json_populate_record(null::${table}, ${lit(row.j)})`;
        if (table !== "integrations.phone_numbers") { out.push(insert + ";"); continue; }
        // Same rule as the loader: bring back the demo number from an earlier load, or add one, and only when the business
        // has no real active number.
        const t = lit(o.tenant);
        out.push(`update integrations.phone_numbers set status = 'active', released_at = null where tenant_id = ${t} and external_id = 'demo:number' and status = 'released' and not exists (select 1 from integrations.phone_numbers where tenant_id = ${t} and status = 'active');`);
        out.push(`${insert} where not exists (select 1 from integrations.phone_numbers where tenant_id = ${t} and (status = 'active' or external_id = 'demo:number'));`);
      }
    }
    out.push(`insert into platform.audit_log(tenant_id, actor_role, action, reason, metadata) values (${lit(o.tenant)}, 'platform', 'sales.demo_loaded', 'Fictional sales demo loaded for testing', ${lit(JSON.stringify(r))}::jsonb);`);
    out.push("commit;");
    process.stdout.write(out.join("\n") + "\n");
    console.error(`Wrote ${r.leads} leads, ${r.meetings} meetings and ${r.lists} lists.`);
  } finally {
    await db.query("rollback").catch(() => {});
    await db.end();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
