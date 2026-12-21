/**
 * Loads (or removes) the fictional sales demo for one business. Runs as the migration owner, like the seed.
 * Usage: npm run demo:sales -- "<business name>" [--reset | --remove]
 * The demo companies and lists are marked "(demo)" and send nothing. Autopilot drafts for them appear at the next scheduled run.
 */
import { Client } from "pg";
import { loadSalesDemo, removeSalesDemo } from "./demo-sales";

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL;
  const name = process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (!url) throw new Error("Set MIGRATION_DATABASE_URL (the migration owner's connection)");
  if (!name) throw new Error('Name the business: npm run demo:sales -- "Business name"');
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    const t = (await db.query<{ id: string }>("select id from identity.tenants where name = $1", [name])).rows;
    if (t.length !== 1) throw new Error(t.length ? `More than one business is called “${name}”.` : `No business is called “${name}”.`);
    await db.query("begin");
    if (process.argv.includes("--remove")) {
      await removeSalesDemo(db, t[0].id);
      console.log(`Removed the demo leads from ${name}.`);
    } else {
      const r = await loadSalesDemo(db, t[0].id, { reset: process.argv.includes("--reset") });
      console.log(r.skipped ?? `Added ${r.leads} demo leads, ${r.meetings} meetings and ${r.lists} prospect lists to ${name}. Autopilot drafts appear at the next scheduled run.`);
    }
    await db.query("commit");
  } catch (e) {
    await db.query("rollback").catch(() => {});
    throw e;
  } finally {
    await db.end();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
