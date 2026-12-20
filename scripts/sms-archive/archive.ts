/**
 * Monthly archive of old SMS messages to R2 (sms/design/data-model.md, "Retention and size"), run by
 * .github/workflows/sms-archive.yml. Keeps the database small (the owner's lean hosting) without losing anything:
 *
 *   waiting                       the export waiting to be checked and removed, if any (resumed before a new one)
 *   export <out-dir>              writes the oldest due month (ended over 90 days ago, so no texts are left) as
 *                                 <out-dir>/<yyyy-mm>.ndjson, one message with its route per line, records exactly
 *                                 which messages it holds, and prints {"id","month","rows","sha256","key","file"}
 *   verify <file> <rows> <sha>    checks the copy read back from R2: line count and SHA-256
 *   remove <id> <rows> <sha>      removes that export's messages (unchanged ones only) in batches, keeping
 *                                 per-business totals so the money check still adds up; a re-run carries on
 *   abandon <id>                  gives up a waiting export whose upload never landed (nothing removed yet)
 *   expired <yyyy-mm>             reads archive names on stdin, prints those from before that month (2-year rule)
 *
 * Needs SMS_ARCHIVE_DATABASE_URL (all but verify and expired); SMS_ARCHIVE_KEY_VERSION names the passphrase in use.
 *
 * The workflow encrypts the file (gpg, BACKUP_PASSPHRASE) before upload and verifies the downloaded copy before
 * remove runs, so rows leave the database only once a readable copy is in R2. The connection must be the owner
 * (the archive functions are not granted to anyone else). Nothing here prints a row or the connection string.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { once } from "node:events";
import { Client } from "pg";

/** Rows per database round trip: small enough to stay under a second each, large enough to finish a month quickly. */
const BATCH = 5_000;

/** What an export wrote, or the waiting one. */
export type Exported = { id: string; month: string; rows: number; sha256: string; key: string; file?: string };

/** The export waiting to be checked and removed, if any. */
export async function waiting(c: Client): Promise<(Exported & { removed: number }) | null> {
  const r = (await c.query<{ id: string; month: string; rows: string; sha256: string; r2_key: string; removed: string }>(
    "select id::text, month::text, rows::text, sha256, r2_key, removed::text from messaging.archive_waiting()")).rows[0];
  return r ? { id: r.id, month: r.month, rows: Number(r.rows), sha256: r.sha256, key: r.r2_key, removed: Number(r.removed) } : null;
}

/**
 * Writes the oldest due month to <dir>/<month>.ndjson and records it with exactly the messages it holds. The whole
 * month is read in one repeatable-read transaction, so the file is one snapshot (finding S-095), paged in order
 * without re-reading it (S-097). Null when nothing is due; refused while another export waits.
 */
export async function exportMonth(c: Client, dir: string, keyVersion = 1): Promise<Exported | null> {
  await c.query("begin isolation level repeatable read");
  try {
    const due = (await c.query<{ m: string | null }>("select messaging.archive_due()::text m")).rows[0].m;
    if (!due) { await c.query("rollback"); return null; }
    const id = (await c.query<{ id: string }>("select messaging.archive_begin($1::date, $2)::text id", [due, keyVersion])).rows[0].id;
    const file = join(dir, `${due.slice(0, 7)}.ndjson`);
    const out = createWriteStream(file, { mode: 0o600 });
    const hash = createHash("sha256");
    let rows = 0, afterAt = "-infinity", afterId = "0";
    for (;;) {
      const r = await c.query<{ id: string; at: string; status: string; line: unknown }>(
        "select id::text, accepted_at::text at, status, line from messaging.archive_rows($1::date, $2::timestamptz, $3::bigint, $4)", [due, afterAt, afterId, BATCH]);
      for (const x of r.rows) {
        const line = JSON.stringify(x.line) + "\n";
        hash.update(line);
        if (!out.write(line)) await once(out, "drain");
      }
      if (r.rows.length) await c.query("select messaging.archive_hold($1, $2::bigint[], $3::text[])", [id, r.rows.map((x) => x.id), r.rows.map((x) => x.status)]);
      rows += r.rows.length;
      if (r.rows.length < BATCH) break;
      afterAt = r.rows[r.rows.length - 1].at; afterId = r.rows[r.rows.length - 1].id;
    }
    out.end();
    await once(out, "finish");
    const sha256 = hash.digest("hex");
    const key = (await c.query<{ k: string }>("select messaging.archive_exported($1, $2, $3) k", [id, rows, sha256])).rows[0].k;
    await c.query("commit");
    return { id, month: due, rows, sha256, key, file };
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  }
}

/** Whether a file holds exactly [rows] lines with this SHA-256 (the copy read back from R2). */
export async function verifyFile(file: string, rows: number, sha256: string): Promise<boolean> {
  const hash = createHash("sha256");
  let n = 0;
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const l of lines) { hash.update(l + "\n"); n++; }
  return n === rows && hash.digest("hex") === sha256;
}

/**
 * Removes an export's messages in batches (each its own transaction), carrying on after a stop: a re-run continues
 * where the last one ended. Returns how many messages left the database in this call.
 */
export async function removeExport(c: Client, id: string, rows: number, sha256: string): Promise<number> {
  let removed = 0;
  for (;;) {
    const n = (await c.query<{ n: number }>("select messaging.archive_remove($1, $2, $3, $4) n", [id, rows, sha256, BATCH])).rows[0].n;
    if (n === 0) return removed;
    if (n > 0) removed += n;
  }
}

/** Gives up a waiting export whose upload never landed (only if nothing was removed yet). */
export async function abandonExport(c: Client, id: string): Promise<void> {
  await c.query("select messaging.archive_abandon($1)", [id]);
}

/**
 * Which archive names are past the 2-year rule: sms-archive/<yyyy-mm>-<export id>-<12 hex>.ndjson.gz.gpg with a month before
 * [cutoff] (yyyy-mm). Anything not named that way is left alone.
 */
export function expiredKeys(names: string[], cutoff: string): string[] {
  return names.filter((n) => { const m = /^(\d{4}-\d{2})-\d{1,18}-[0-9a-f]{12}\.ndjson\.gz\.gpg$/.exec(n); return !!m && m[1] < cutoff; });
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "verify") {
    const ok = await verifyFile(args[0], Number(args[1]), args[2]);
    console.log(JSON.stringify({ ok }));
    if (!ok) process.exit(1);
    return;
  }
  if (cmd === "expired") {
    // Names on standard input (one per line), the cutoff month as the argument; prints the ones to delete.
    const names = (await new Promise<string>((res) => { let d = ""; process.stdin.on("data", (x) => { d += String(x); }); process.stdin.on("end", () => res(d)); })).split("\n").map((x) => x.trim()).filter(Boolean);
    for (const n of expiredKeys(names, args[0])) console.log(n);
    return;
  }
  const url = process.env.SMS_ARCHIVE_DATABASE_URL;
  if (!url) throw new Error("SMS_ARCHIVE_DATABASE_URL is not set");
  const c = new Client({ connectionString: url, statement_timeout: 120_000 });
  await c.connect();
  try {
    // Supabase's postgres login can't run the archive functions itself, but may act as the owner (as backup.ts does).
    if ((await c.query<{ u: string }>("select current_user u")).rows[0].u !== "proveandlaunch_owner") await c.query("set role proveandlaunch_owner");
    const ver = Number(process.env.SMS_ARCHIVE_KEY_VERSION ?? "1");
    if (cmd === "waiting") console.log(JSON.stringify((await waiting(c)) ?? {}));
    else if (cmd === "export") console.log(JSON.stringify((await exportMonth(c, args[0], ver)) ?? {}));
    else if (cmd === "abandon") { await abandonExport(c, args[0]); console.log(JSON.stringify({ abandoned: args[0] })); }
    else if (cmd === "remove") {
      if (!/^\d+$/.test(args[0] ?? "") || !/^\d+$/.test(args[1] ?? "") || !/^[0-9a-f]{64}$/.test(args[2] ?? "")) throw new Error("usage: remove <export id> <rows> <sha256>");
      console.log(JSON.stringify({ removed: await removeExport(c, args[0], Number(args[1]), args[2]) }));
    } else throw new Error("usage: archive.ts waiting | export <dir> | verify <file> <rows> <sha256> | remove <id> <rows> <sha256> | abandon <id> | expired <yyyy-mm>");
  } finally { await c.end(); }
}

if (process.argv[1]?.endsWith("archive.ts")) main().catch((e: Error) => { console.error(e.message.replace(/postgres(ql)?:\/\/\S+/g, "[url]")); process.exit(1); });
