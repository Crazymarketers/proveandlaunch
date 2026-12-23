import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { backup, APP_SCHEMAS, type Manifest } from "@/scripts/backup/backup";
import { verifyRestore } from "@/scripts/backup/verify-restore";
import { asOwner, makeTenant } from "../../../tests/helpers/fixtures";

/**
 * The daily backup and its restore check (.github/workflows/backup.yml) against the test database:
 * dump in one snapshot, restore into a scratch database on the same server, and prove rows, migrations and RLS match.
 */
const SU = process.env.TEST_SUPERUSER_URL ?? "postgres://postgres@localhost:54329/postgres";
const host = new URL(SU).host;
const OWNER_URL = `postgres://proveandlaunch_owner:owner-test-pw@${host}/proveandlaunch_test`;

// pg_dump output only restores into a server of at least its own major version (v17 writes SET transaction_timeout,
// which v16 rejects), so use client tools matching the test server's major version, or skip and say so.
function clientOk(): boolean {
  try {
    const server = Math.floor(Number(execFileSync("psql", [SU, "-tAc", "show server_version_num"]).toString().trim()) / 10000);
    const dir = `/usr/lib/postgresql/${server}/bin`;
    const dump = existsSync(`${dir}/pg_dump`) ? `${dir}/pg_dump` : "pg_dump";
    const restore = existsSync(`${dir}/pg_restore`) ? `${dir}/pg_restore` : "pg_restore";
    const v = Number(/(\d+)/.exec(execFileSync(dump, ["--version"]).toString())?.[1]);
    if (v !== server) return false;
    process.env.PG_DUMP = dump;
    process.env.PG_RESTORE = restore;
    return true;
  } catch { return false; }
}
const ok = clientOk();
if (!ok) console.warn("backup tests skipped: no pg_dump/pg_restore matching the test server's major version");

describe.skipIf(!ok)("daily backup and restore check", () => {
  let dir: string;
  let manifest: Manifest;
  beforeAll(async () => {
    await makeTenant("Backup Test Co"); // at least one business row to protect
    dir = mkdtempSync(path.join(tmpdir(), "backup-"));
    manifest = await backup(OWNER_URL, dir);
  }, 120_000);

  it("captures every migration and every app table with its row count and RLS flags", () => {
    expect(manifest.migrations.length).toBeGreaterThanOrEqual(17);
    expect(manifest.tables["identity.tenants"].rows).toBeGreaterThan(0);
    expect(manifest.tables["identity.tenants"]).toMatchObject({ rls: true, force: true });
    expect(Object.keys(manifest.tables).some((t) => t.startsWith("sales."))).toBe(true);
  });

  it("includes every schema that holds app tables, so no area is left out of the backup", async () => {
    // Every schema with a table owned by the app's owner role must be backed up. This failed before 2026-12-11:
    // ads, agents, disclaimer, hiring, learning, marketing, ops, payments and research were missing.
    const owned = (await asOwner<{ s: string }>(
      `select distinct n.nspname s from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r','p') and c.relowner = 'proveandlaunch_owner'::regrole order by 1`)).map((r) => r.s);
    expect(owned.filter((s) => !APP_SCHEMAS.includes(s))).toEqual([]);
    for (const s of ["ads", "agents", "disclaimer", "hiring", "learning", "marketing", "ops", "payments", "research"]) {
      expect(manifest.schemas).toContain(s);
      expect(Object.keys(manifest.tables).some((t) => t.startsWith(`${s}.`))).toBe(true);
    }
    expect(manifest.extensions).toHaveProperty("vector");
  });

  it("restores into a scratch database with identical rows, migrations and working RLS", async () => {
    const r = await verifyRestore(SU, dir);
    expect(r.problems).toEqual([]);
    expect(r.tables).toBe(Object.keys(manifest.tables).length);
    expect(r.migrations).toBe(manifest.migrations.length);
  }, 120_000);

  it("fails the check when the backup doesn't match what was there", async () => {
    const bad = mkdtempSync(path.join(tmpdir(), "backup-bad-"));
    execFileSync("cp", [path.join(dir, "db.dump"), bad]);
    const m = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) as Manifest;
    m.tables["identity.tenants"].rows += 1;
    m.migrations.push("9999_missing.sql");
    m.tables["identity.users"] = { ...m.tables["identity.users"], force: !m.tables["identity.users"].force };
    writeFileSync(path.join(bad, "manifest.json"), JSON.stringify(m));
    const r = await verifyRestore(SU, bad);
    expect(r.problems.join("\n")).toMatch(/identity\.tenants: \d+ rows, backup had \d+/);
    expect(r.problems.join("\n")).toMatch(/migrations differ/);
    expect(r.problems.join("\n")).toMatch(/identity\.users: row-level security changed/);
  }, 120_000);

  it("refuses to restore into the live database", async () => {
    await expect(verifyRestore("postgres://postgres:x@aws-1-us-west-2.pooler.supabase.com:5432/postgres", dir)).rejects.toThrow(/live database/);
  });
});
