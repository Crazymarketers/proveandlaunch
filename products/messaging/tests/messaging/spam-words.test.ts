import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Spam words (owner, 20 Dec 2026: "give super admin the right to input spam words. If these users should send that
 * SMS, we will take their credit but never submit to the provider"; migration 0093). Permission first: only the super
 * admin keeps the list, and no business role can read or change it. Then the database's half of the rule: a message
 * the gateway flags as spam is saved and charged like any other, finished at once as undelivered (code 1026), and
 * nothing that sends messages can ever pick it up. The gateway's half (spotting the word, the delivery report) is
 * tested in sms/gateway (AcceptPipelineTest, SmppServerTest).
 */

const meta = { ip: "203.0.113.93", userAgent: "vitest spam words" };
const SMS = { prove: true, launch: true, run: false, sms: true };
let t: string, owner: Actor, lead: Actor, admin: Actor, key: string;
const made: string[] = [];

async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}
const item = (extra: Record<string, unknown> = {}) => ({ ref: randomBytes(8).toString("hex"), msisdn: "2348031234567", country: "NG", network: "mtn",
  class: "marketing", sender: "ShopSW", parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc", ...extra });

beforeAll(async () => {
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  lead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await asOwner("insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, 'ShopSW', 'NG', 'approved')", [t]);
  await asOwner("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 2000000)", [t]);
  await asOwner("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 100, 'test top-up', 'purchase', null)", [t]);
  key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id::text",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
});
afterAll(async () => { if (made.length) await asOwner("delete from messaging.content_rules where id = any($1::uuid[])", [made]); });

describe("spam words: who may keep the list", () => {
  it("refuses every business role, owners included: businesses have no word list", async () => {
    for (const who of [owner, lead]) {
      await expect(M.listWordRules(who)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(M.addWordRule(who, meta, { pattern: "free bet", action: "spam", appliesTo: "text" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(M.removeWordRule(who, meta, { id: randomUUID() })).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  it("hides the list from a business even straight from the table, and the stopped counts return nothing", async () => {
    const r = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, async (q) => ({
      rules: (await q.query("select * from messaging.content_rules")).rows,
      stopped: (await q.query("select * from messaging.platform_spam_stopped()")).rows[0],
    }));
    expect(r.rules).toEqual([]);
    expect(r.stopped).toMatchObject({ last_30_days: "0" });
  });
});

describe("spam words: the super admin's list", () => {
  it("adds a spam word with the audit entry, refuses the same word twice and punctuation alone", async () => {
    const word = `spamword${randomBytes(3).toString("hex")}`;
    const r = await M.addWordRule(admin, meta, { pattern: ` ${word} `, action: "spam", appliesTo: "text" });
    expect(r.ok).toBe(true);
    const id = (r as { data: { id: string } }).data.id;
    made.push(id);
    const [row] = await asOwner<{ pattern: string; action: string; reason: string; country: string | null }>(
      "select pattern, action, reason, country from messaging.content_rules where id = $1", [id]);
    expect(row).toEqual({ pattern: word, action: "spam", reason: "Spam word", country: null });
    const [a] = await asOwner<{ action: string; metadata: { pattern: string } }>(
      "select action, metadata from platform.audit_log where target_id = $1 order by id desc limit 1", [id]);
    expect(a).toMatchObject({ action: "sms.word_rule_added", metadata: { pattern: word } });
    // The same word in other letters is the same rule.
    const again = await M.addWordRule(admin, meta, { pattern: word.toUpperCase(), action: "block", appliesTo: "text" });
    expect(again).toMatchObject({ ok: false, field: "pattern" });
    expect(await M.addWordRule(admin, meta, { pattern: "!!", action: "spam", appliesTo: "text" })).toMatchObject({ ok: false, field: "pattern" });
    // Warn is offered since 21 Dec 2026 (shown in red to businesses before Send); an unknown action is still refused.
    expect((await M.addWordRule(admin, meta, { pattern: "warnme", action: "warn", appliesTo: "text" })).ok).toBe(true);
    expect((await M.addWordRule(admin, meta, { pattern: "nopeword", action: "shout", appliesTo: "text" })).ok).toBe(false);
    const list = await M.listWordRules(admin);
    expect(list.rules.find((x) => x.id === id)).toMatchObject({ pattern: word, action: "spam", appliesTo: "text" });
  });

  it("reaches the gateway's rule list, and removing it is audited", async () => {
    const word = `gone${randomBytes(3).toString("hex")}`;
    const id = ((await M.addWordRule(admin, meta, { pattern: word, action: "spam", appliesTo: "sender" })) as { data: { id: string } }).data.id;
    const [cfg] = await asGateway<{ rules: { pattern: string; action: string; applies_to: string }[] }>("select messaging.gw_config()->'content_rules' rules");
    expect(cfg.rules).toContainEqual(expect.objectContaining({ pattern: word, action: "spam", applies_to: "sender" }));
    expect((await M.removeWordRule(admin, meta, { id })).ok).toBe(true);
    expect(await asOwner("select 1 from messaging.content_rules where id = $1", [id])).toEqual([]);
    const [a] = await asOwner<{ action: string }>("select action from platform.audit_log where target_id = $1 order by id desc limit 1", [id]);
    expect(a.action).toBe("sms.word_rule_removed");
    expect((await M.removeWordRule(admin, meta, { id })).ok).toBe(false);
  });
});

describe("spam words: charged, never sent", () => {
  it("saves and charges a spam message, finishes it as undelivered at once, and leaves the rest of the batch to go", async () => {
    const before = (await asOwner<{ n: string }>("select coalesce(sum(delta), 0)::text n from billing.credit_ledger where tenant_id = $1", [t]))[0].n;
    const [{ r }] = await asGateway<{ r: { ok: boolean; ids: string[]; stopped: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r",
      [key, JSON.stringify([item({ spam: true }), item()])]);
    expect(r.ok).toBe(true);
    const [spam, good] = r.ids.map(Number);
    expect(r.stopped.map(Number)).toEqual([spam]);
    const rows = await asOwner<{ id: string; status: string; error_code: string | null; done: boolean; price_ucr: string }>(
      "select id::text, status, error_code, done_at is not null done, price_ucr::text from messaging.messages where id = any($1::bigint[]) order by id", [[spam, good]]);
    expect(rows).toEqual([
      { id: String(spam), status: "failed", error_code: "1026", done: true, price_ucr: "2000000" },
      { id: String(good), status: "queued", error_code: null, done: false, price_ucr: "2000000" },
    ]);
    // Both were charged: 2 credits each.
    const after = (await asOwner<{ n: string }>("select coalesce(sum(delta), 0)::text n from billing.credit_ledger where tenant_id = $1", [t]))[0].n;
    expect(Number(before) - Number(after)).toBe(4);
    // The business is told why, in its own words.
    const [m] = await asOwner<{ meaning: string }>("select messaging.gw_error_meaning('1026', 'failed') meaning");
    expect(m.meaning).toMatch(/blocked word/);
    // Nothing that sends can take it: the claim, the restart scan and the re-send all pass it by.
    expect((await asGateway<{ ids: string[] }>("select messaging.gw_claim($1::bigint[]) ids", [[spam]]))[0].ids).toEqual([]);
    const open = await asGateway<{ id: string }>("select id::text from messaging.gw_open($1, 5000)", [spam - 1]);
    expect(open.map((x) => Number(x.id))).not.toContain(spam);
    expect(open.map((x) => Number(x.id))).toContain(good);
    // And a late status from the gateway can't bring it back.
    expect((await asGateway<{ n: number }>("select messaging.gw_mark($1::jsonb) n", [JSON.stringify([{ id: spam, status: "submitting" }])]))[0].n).toBe(0);
    // The super admin's count sees it; it never names the business or the number.
    const { stopped } = await M.listWordRules(admin);
    expect(stopped.last30Days).toBeGreaterThanOrEqual(1);
  });

  it("queues the HTTP API's webhook report for a stopped message, like any other final status", async () => {
    await asOwner("insert into messaging.webhook_settings(tenant_id, url) values ($1, 'https://hooks.example.com/sms') on conflict (tenant_id) do nothing", [t]);
    const [{ r }] = await asGateway<{ r: { ids: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify([item({ spam: true })])]);
    const [w] = await asOwner<{ body: string }>("select body from messaging.webhook_deliveries where message_id = $1", [Number(r.ids[0])]);
    expect(JSON.parse(w.body)).toMatchObject({ status: "failed", error_code: "1026" });
  });

  it("refuses a retry of a stopped message: sending it again would only be charged and stopped again", async () => {
    const it = item({ spam: true });
    await asGateway("select messaging.gw_accept('http', $1, $2::jsonb)", [key, JSON.stringify([it])]);
    const res = await M.retryFailedMessages(owner, meta, { ids: [it.ref] });
    expect(res.ok).toBe(false);
  });
});
