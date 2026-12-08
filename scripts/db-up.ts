/**
 * Starts the local Postgres in Docker and creates the dev database and its two roles.
 * Usage: npm run db:up. Reads MIGRATION_DATABASE_URL and DATABASE_URL (from .env.local) for the
 * database name and role passwords. Safe to run again: it reuses the container and keeps the data.
 */
import { execFileSync } from "node:child_process";
import { bootstrap } from "../shared/db/bootstrap";

const CONTAINER = "proveandlaunch-pg";
const VOLUME = "proveandlaunch-pg-data";
const PORT = process.env.LOCAL_PG_PORT ?? "54329";

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

function ensureContainer() {
  const state = docker("ps", "-a", "--filter", `name=^${CONTAINER}$`, "--format", "{{.State}}");
  if (state === "running") return;
  if (state) {
    docker("start", CONTAINER);
    return;
  }
  docker(
    "run", "-d", "--name", CONTAINER,
    "-p", `127.0.0.1:${PORT}:5432`,
    "-v", `${VOLUME}:/var/lib/postgresql/data`,
    // Local only, bound to 127.0.0.1. The superuser has no password so tests can create throwaway databases.
    "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
    "postgres:16-alpine",
  );
}

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      docker("exec", CONTAINER, "pg_isready", "-U", "postgres");
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error("Postgres did not become ready in 30 seconds");
}

async function main() {
  const owner = process.env.MIGRATION_DATABASE_URL;
  const app = process.env.DATABASE_URL;
  if (!owner || !app) throw new Error("Set MIGRATION_DATABASE_URL and DATABASE_URL (see .env.example)");
  const ownerUrl = new URL(owner);
  const appUrl = new URL(app);
  if (!["localhost", "127.0.0.1"].includes(ownerUrl.hostname)) {
    throw new Error("db:up only sets up a local database. MIGRATION_DATABASE_URL points somewhere else.");
  }
  ensureContainer();
  await waitReady();
  const database = ownerUrl.pathname.slice(1);
  await bootstrap({
    superuserUrl: `postgres://postgres@127.0.0.1:${ownerUrl.port || PORT}/postgres`,
    database,
    ownerPassword: decodeURIComponent(ownerUrl.password),
    appPassword: decodeURIComponent(appUrl.password),
  });
  console.log(`Postgres is up on 127.0.0.1:${ownerUrl.port || PORT}, database ${database}. Next: npm run db:migrate`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
