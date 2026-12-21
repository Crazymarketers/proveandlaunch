/**
 * Local development only: creates the database and the two roles on a Postgres you already run
 * (Docker, Homebrew or a package), using the names and passwords in MIGRATION_DATABASE_URL and DATABASE_URL.
 * Then run `npm run db:migrate && npm run db:seed`. Refuses any host that isn't this machine.
 */
import { bootstrap } from "./bootstrap";

const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function parts(name: string) {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is not set. Copy .env.example to .env.local and fill it in.`);
  const u = new URL(raw);
  if (!LOCAL.has(u.hostname)) throw new Error(`${name} points at ${u.hostname}. db:up only sets up a database on this machine.`);
  return u;
}

if (require.main === module) {
  const owner = parts("MIGRATION_DATABASE_URL");
  const app = parts("DATABASE_URL");
  const su = new URL(process.env.LOCAL_SUPERUSER_URL ?? `postgres://postgres@${owner.host}/postgres`);
  if (!LOCAL.has(su.hostname)) throw new Error("LOCAL_SUPERUSER_URL must point at this machine.");
  const database = owner.pathname.replace(/^\//, "");
  bootstrap({
    superuserUrl: su.toString(), database,
    ownerPassword: decodeURIComponent(owner.password), appPassword: decodeURIComponent(app.password),
  })
    .then(() => console.log(`Database "${database}" and roles are ready. Next: npm run db:migrate && npm run db:seed`))
    .catch((e) => { console.error(`Couldn’t set up the local database: ${(e as Error).message}. Is Postgres running at ${su.host}?`); process.exit(1); });
}
