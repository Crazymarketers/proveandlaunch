/**
 * Makes (or gives a new password to) the SMS gateway's database role on Supabase, then applies its grants. Run once
 * after migration 0083, as the Supabase admin, and again to rotate the password. The role can only execute the
 * messaging.gw_* functions: no table rights, never exempt from row-level security. Prints no secrets.
 *
 * Usage: SUPABASE_ADMIN_URL=… OWNER_DATABASE_URL=… SMSGW_DB_PASSWORD=… tsx scripts/sms-gateway-role.ts
 */
import { Client } from "pg";

async function main() {
  const admin = process.env.SUPABASE_ADMIN_URL, owner = process.env.OWNER_DATABASE_URL, pw = process.env.SMSGW_DB_PASSWORD;
  if (!admin || !owner || !pw) throw new Error("Set SUPABASE_ADMIN_URL, OWNER_DATABASE_URL and SMSGW_DB_PASSWORD");
  if (pw.length < 24) throw new Error("Use a generated password of at least 24 characters");
  const lit = `'${pw.replace(/'/g, "''")}'`;
  const a = new Client({ connectionString: admin });
  await a.connect();
  try {
    const exists = (await a.query("select 1 from pg_roles where rolname = 'proveandlaunch_smsgw'")).rowCount;
    await a.query(`${exists ? "ALTER" : "CREATE"} ROLE proveandlaunch_smsgw LOGIN PASSWORD ${lit} NOBYPASSRLS${exists ? "" : " NOCREATEDB NOCREATEROLE"}`);
    const db = new URL(admin).pathname.slice(1) || "postgres";
    await a.query(`GRANT CONNECT ON DATABASE "${db.replace(/"/g, '""')}" TO proveandlaunch_smsgw`);
  } finally { await a.end(); }
  // Grants come from the owner, which owns the functions (migration 0083's messaging.grant_gateway()).
  const o = new Client({ connectionString: owner });
  await o.connect();
  try {
    const r = await o.query<{ ok: boolean }>("select messaging.grant_gateway() ok");
    console.log(r.rows[0].ok ? "Gateway role ready." : "Role not found; nothing granted.");
  } finally { await o.end(); }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
