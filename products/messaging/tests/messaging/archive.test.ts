import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "pg";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abandonExport, expiredKeys, exportMonth, removeExport, verifyFile, waiting } from "@/scripts/sms-archive/archive";
import { SYSTEM_USER_ID, withPlatform, withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * The monthly SMS archive (scripts/sms-archive/archive.ts): a month that ended over 90 days ago is written out with
 * its routes in one snapshot, with exactly which messages it holds; once the uploaded copy is checked those messages
 * (unchanged ones only) leave the database in batches that can be resumed, and per-business totals keep the money
 * check adding up. Findings S-094 to S-101.
 */

const SMS = { prove: true, launch: true, run: false, sms: true };
let c: Client, dir: string, t: string, login: string, partner: string;

/** A message accepted [monthsAgo] months back (mid-month), priced [ucr]. */
async function oldMessage(monthsAgo: number, ucr: number, status = "delivered"): Promise<string> {
  const [m] = await asOwner<{ id: string }>(`insert into messaging.messages(tenant_id, ref, door, login_id, sender, msisdn, country, network, class, parts, encoding, price_ucr, status, accepted_at, release_at, expires_at, report_url)
    values ($1, $2, 'smpp', $3, 'ShopNG', 2348031234567, 'NG', 'mtn', 'transactional', 1, 'gsm7', $4, $5,
      date_trunc('month', now()) - make_interval(months => $6) + interval '14 days', now(), now() + interval '1 day', 'https://hooks.example.test/x?token=secret') returning id::text`,
    [t, randomBytes(8).toString("hex"), login, ucr, status, monthsAgo]);
  return m.id;
}

/** Archives everything due, so each test starts with nothing waiting and nothing due. */
async function drain(): Promise<void> {
  const w = await waiting(c);
  if (w) await removeExport(c, w.id, w.rows, w.sha256);
  for (let i = 0; i < 50; i++) {
    const e = await exportMonth(c, dir);
    if (!e) return;
    await removeExport(c, e.id, e.rows, e.sha256);
  }
}

beforeAll(async () => {
  c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await c.connect();
  dir = mkdtempSync(join(tmpdir(), "sms-archive-"));
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  login = (await asOwner<{ id: string }>("insert into messaging.smpp_logins(tenant_id, system_id, password_hash, allowed_cidrs, status) values ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$x$y', '{127.0.0.1/32}', 'disabled') returning id",
    [t, "ar" + randomBytes(4).toString("hex")]))[0].id;
  partner = (await asOwner<{ id: string }>("insert into messaging.partners(name, kind, host, port, currency) values ($1, 'smpp', 'smsc.example.test', 2775, 'NGN') returning id",
    ["Archive " + randomBytes(4).toString("hex")]))[0].id;
  await drain();
});
afterAll(async () => { await c.end(); rmSync(dir, { recursive: true, force: true }); });

const priced = async () => (await asOwner<{ d: string }>(`select ((select coalesce(sum(price_ucr),0) from messaging.messages where tenant_id = $1)
  + (select coalesce(sum(priced_ucr),0) from messaging.archived_totals where tenant_id = $1))::text d`, [t]))[0].d;

describe("the monthly SMS archive", () => {
  it("writes out a month past the 90 days with a unique name, then removes it, keeping the money check whole", async () => {
    const a = await oldMessage(5, 2_000_000);
    const b = await oldMessage(5, 3_000_000, "failed");
    await asOwner("insert into messaging.message_routes(message_id, partner_id, partner_ref, cost_milli_minor, cost_currency) values ($1, $2, 'p1', 1000, 'NGN')", [a, partner]);
    const open = await oldMessage(5, 1_000_000, "submitted");
    const recent = await oldMessage(1, 1_000_000);
    const before = await priced();

    const e = (await exportMonth(c, dir))!;
    expect(e.key).toBe(`sms-archive/${e.month.slice(0, 7)}-${e.id}-${e.sha256.slice(0, 12)}.ndjson.gz.gpg`);
    const text = readFileSync(e.file!, "utf8");
    const mine = text.trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.tenant_id === t);
    expect(mine.map((l) => String(l.id)).sort()).toEqual([a, b].sort());
    expect(mine.find((l) => String(l.id) === a).route).toMatchObject({ partner_ref: "p1", cost_milli_minor: 1000 });
    // No text and no report address (it may carry a customer's token).
    expect(text).not.toMatch(/text_enc|report_url|token=secret/);
    expect(await verifyFile(e.file!, e.rows, e.sha256)).toBe(true);

    // One export waits at a time, and is what the job resumes.
    await expect(exportMonth(c, dir)).rejects.toThrow(/waiting/);
    expect((await waiting(c))?.id).toBe(e.id);
    await expect(removeExport(c, e.id, e.rows + 1, e.sha256)).rejects.toThrow(/does not match/);

    expect(await removeExport(c, e.id, e.rows, e.sha256)).toBe(e.rows);
    const left = await asOwner<{ id: string }>("select id::text from messaging.messages where id = any($1)", [[a, b, open, recent]]);
    expect(left.map((x) => x.id).sort()).toEqual([open, recent].sort());
    expect(await waiting(c)).toBeNull();
    expect(await priced()).toBe(before);
    const check = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<{ priced_ucr: string }>(
      "select priced_ucr::text from messaging.sms_money_check() where tenant_id = $1", [t])).rows);
    expect(check[0]?.priced_ucr).toBe(before);
  });

  it("keeps a message that changed after its export, and archives it in a later export (S-095)", async () => {
    const x = await oldMessage(6, 1_000_000, "unknown");
    const y = await oldMessage(6, 1_000_000);
    const e = (await exportMonth(c, dir))!;
    await asOwner("update messaging.messages set status = 'delivered' where id = $1", [x]);
    await removeExport(c, e.id, e.rows, e.sha256);
    expect((await asOwner<{ id: string }>("select id::text from messaging.messages where id = any($1)", [[x, y]])).map((r) => r.id)).toEqual([x]);
    // The changed one is due again, in its own export with its own name.
    const again = (await exportMonth(c, dir))!;
    expect(again.month).toBe(e.month);
    // Same rows, same checksum, but a new name: a half-landed object under the old name is never taken for this one.
    expect(again.key).not.toBe(e.key);
    expect(again.key).not.toBe(e.key);
    expect(again.rows).toBe(1);
    await removeExport(c, again.id, again.rows, again.sha256);
    expect(await asOwner("select 1 from messaging.messages where id = $1", [x])).toEqual([]);
  });

  it("carries on after a removal that stopped part way, and never starts another export meanwhile (S-094, S-096)", async () => {
    const ids = [await oldMessage(7, 1), await oldMessage(7, 1), await oldMessage(7, 1)];
    const e = (await exportMonth(c, dir))!;
    // One batch of one, then the job "stops".
    expect((await c.query<{ n: number }>("select messaging.archive_remove($1, $2, $3, 1) n", [e.id, e.rows, e.sha256])).rows[0].n).toBe(1);
    expect((await waiting(c))).toMatchObject({ id: e.id, removed: 1 });
    await expect(abandonExport(c, e.id)).rejects.toThrow(/nothing removed/);
    await expect(exportMonth(c, dir)).rejects.toThrow(/waiting/);
    await removeExport(c, e.id, e.rows, e.sha256);
    expect(await asOwner("select 1 from messaging.messages where id = any($1)", [ids])).toEqual([]);
  });

  it("abandons an export whose upload never landed, and the month is exported afresh", async () => {
    const x = await oldMessage(8, 1);
    const e = (await exportMonth(c, dir))!;
    await abandonExport(c, e.id);
    expect(await asOwner("select 1 from messaging.messages where id = $1", [x])).toHaveLength(1);
    const again = (await exportMonth(c, dir))!;
    expect(again.month).toBe(e.month);
    // Same rows, same checksum, but a new name: a half-landed object under the old name is never taken for this one.
    expect(again.key).not.toBe(e.key);
    await removeExport(c, again.id, again.rows, again.sha256);
  });

  it("notices a file that was cut short or changed", async () => {
    const f = join(dir, "check.ndjson");
    writeFileSync(f, '{"id":1}\n{"id":2}\n');
    const sha = createHash("sha256").update('{"id":1}\n{"id":2}\n').digest("hex");
    expect(await verifyFile(f, 2, sha)).toBe(true);
    expect(await verifyFile(f, 3, sha)).toBe(false);
    writeFileSync(f, '{"id":1}\n');
    expect(await verifyFile(f, 2, sha)).toBe(false);
  });

  it("deletes only archives past 2 years, and only ones named as archives", () => {
    const names = ["2024-01-7-0123456789ab.ndjson.gz.gpg", "2025-06-9-0123456789ab.ndjson.gz.gpg", "2023-12.ndjson.gz.gpg", "notes.txt", "2024-01-0123456789ab.ndjson.gz.gpg", "2024-01-1-XYZ.ndjson.gz.gpg"];
    expect(expiredKeys(names, "2025-01")).toEqual(["2024-01-7-0123456789ab.ndjson.gz.gpg"]);
  });

  it("removes a message still here after 2 years as a backstop, keeping its price as a total (S-100)", async () => {
    const x = await oldMessage(25, 7, "submitted");
    const before = await priced();
    await asOwner("select messaging.purge_old_texts()");
    expect(await asOwner("select 1 from messaging.messages where id = $1", [x])).toEqual([]);
    expect(await priced()).toBe(before);
  });

  it("is for the monthly job only: the app, the gateway and a business can't run it or change the totals", async () => {
    const owner = await makeUser(t, "owner");
    const sys = (sql: string, args: unknown[] = []) => withPlatform({ userId: SYSTEM_USER_ID }, (q) => q.query(sql, args));
    for (const sql of ["select messaging.archive_due()", "select * from messaging.archive_waiting()", "select messaging.archive_begin('2020-01-01', 1)",
      "select messaging.archive_abandon(1)", "select messaging.archive_hold(1, '{1}', '{delivered}')", "select messaging.archive_exported(1, 0, repeat('0', 64))"])
      await expect(sys(sql)).rejects.toThrow(/permission/);
    await expect(sys("select messaging.archive_remove(1, 0, $1, 1)", ["0".repeat(64)])).rejects.toThrow(/permission/);
    await expect(sys("select * from messaging.archive_rows('2020-01-01', '-infinity', 0, 1)")).rejects.toThrow(/permission/);
    const gw = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
    await gw.connect();
    try { await expect(gw.query("select messaging.archive_due()")).rejects.toThrow(/permission/); } finally { await gw.end(); }
    await expect(withTenant({ tenantId: t, userId: owner, role: "owner" }, (q) => q.query("insert into messaging.archived_totals(tenant_id, month, messages, priced_ucr) values ($1, '2020-01-01', 1, 0)", [t]))).rejects.toThrow(/permission/);
    const seen = await withTenant({ tenantId: t, userId: owner, role: "owner" }, async (q) => (await q.query<{ tenant_id: string }>("select tenant_id from messaging.archived_totals")).rows);
    expect(seen.every((r) => r.tenant_id === t)).toBe(true);
  });
});
