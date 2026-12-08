/**
 * One-time setup of a Supabase project for ProveAndLaunch: creates proveandlaunch_owner (runs migrations) and
 * proveandlaunch_app (the app; no superuser, no RLS bypass, owns nothing) in the existing "postgres" database.
 * Reads SUPABASE_ADMIN_URL (the project's postgres user), OWNER_DB_PASSWORD and APP_DB_PASSWORD from the environment.
 * Prints no secrets. Usage: SUPABASE_ADMIN_URL=… OWNER_DB_PASSWORD=… APP_DB_PASSWORD=… tsx scripts/supabase-bootstrap.ts
 */
import { bootstrap } from "../shared/db/bootstrap";

async function main() {
  const admin = process.env.SUPABASE_ADMIN_URL;
  const ownerPassword = process.env.OWNER_DB_PASSWORD;
  const appPassword = process.env.APP_DB_PASSWORD;
  if (!admin || !ownerPassword || !appPassword) throw new Error("Set SUPABASE_ADMIN_URL, OWNER_DB_PASSWORD and APP_DB_PASSWORD");
  if (!new URL(admin).hostname.endsWith(".supabase.com") && !new URL(admin).hostname.endsWith(".supabase.co")) {
    throw new Error("SUPABASE_ADMIN_URL must point at a Supabase project");
  }
  await bootstrap({ superuserUrl: admin, database: "postgres", ownerPassword, appPassword, existingDatabase: true });
  console.log("Roles proveandlaunch_owner and proveandlaunch_app are ready. Next: run the migrations as the owner.");
}

main().catch((e) => {
  console.error((e as Error).message.replace(/postgres(ql)?:\/\/\S+/g, "<url>"));
  process.exit(1);
});
