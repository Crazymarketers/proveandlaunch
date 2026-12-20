import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import * as M from "@/modules/messaging";
import { normaliseCidr } from "@/modules/messaging/cidr";
import { newApiKey, newSmppPassword, newSystemId, parseApiKey, webhookSecret, webhookUrlProblem } from "@/modules/messaging/secrets";
import { verifyPassword } from "@/modules/identity/passwords";
import { ForbiddenError } from "@/modules/identity/errors";
import type { Actor } from "@/modules/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../helpers/fixtures";
import { decryptSecret } from "@/shared/security/crypto";

/**
 * The SMS gateway's data (migration 0085, modules/messaging): permissions on the server, tenant isolation, secrets
 * shown once and never readable back, and the gateway role that can only call the messaging.gw_* functions, which
 * save and charge a batch all or nothing, in micro-credits carried into whole ledger credits.
 */

const meta = { ip: "203.0.113.7", userAgent: "vitest messaging" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const no = <T>(r: M.Result<T>) => { if (r.ok) throw new Error("expected a refusal"); return r; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

/** Runs SQL as the gateway's own database role. */
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

let a: string, b: string, admin: Actor, ownerA: Actor, ownerB: Actor, leadA: Actor, memberA: Actor, repA: Actor, noSms: Actor;
async function person(t: string, role: Actor["role"], products = SMS): Promise<Actor> {
  return { userId: await makeUser(t, role), tenantId: t, role, products };
}
async function credits(t: string, n: number) {
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, $2, 'test top-up', 'purchase', null)", [t, n]);
}
const item = (over: Record<string, unknown> = {}) => ({ ref: randomBytes(8).toString("hex"), msisdn: "2348031234567", country: "NG", network: "mtn", class: "transactional", sender: "TestCo",
  parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc", ...over });

beforeAll(async () => {
  a = await makeTenant(); b = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[a, b], JSON.stringify(SMS)]);
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  ownerA = await person(a, "owner"); ownerB = await person(b, "owner");
  leadA = await person(a, "marketing_lead"); memberA = await person(a, "marketing_member"); repA = await person(a, "sales");
  noSms = { ...(await person(a, "owner")), products: { prove: true, launch: true, run: false, sms: false } };
  // 2.5 credits a part in Nigeria; MTN marketing 3 credits; a cheaper price for business B only.
  for (const [net, cls, ucr, t] of [["*", "*", 2_500_000, null], ["mtn", "marketing", 3_000_000, null], ["*", "*", 1_000_000, b]] as const)
    await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', $2, $3, $4)", [t, net, cls, ucr]);
});

describe("credentials", () => {
  it("SMPP passwords fit SMPP 3.4 (8 characters) and system ids fit 15", () => {
    for (let i = 0; i < 50; i++) {
      expect(newSmppPassword()).toMatch(/^[a-km-zA-HJ-NP-Z2-9]{8}$/);
      expect(newSystemId()).toMatch(/^pl[a-z0-9]{8}$/);
    }
  });
  it("API keys parse back and store only a hash of the secret", () => {
    const k = newApiKey("live");
    const p = parseApiKey(k.key)!;
    expect(p.prefix).toBe(k.prefix);
    expect(k.secretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(k.key).not.toContain(k.secretHash);
    expect(parseApiKey("pl_live_short_x")).toBeNull();
  });
  it("refuses ranges wider than /8 (IPv4) or /16 (IPv6) and bad addresses", () => {
    expect(normaliseCidr("203.0.113.7")).toBe("203.0.113.7/32");
    expect(normaliseCidr("10.0.0.0/8")).toBe("10.0.0.0/8");
    expect(normaliseCidr("0.0.0.0/0")).toBeNull();
    expect(normaliseCidr("2001:db8::/32")).toBe("2001:db8::/32");
    expect(normaliseCidr("::/0")).toBeNull();
    expect(normaliseCidr("example.com")).toBeNull();
    expect(normaliseCidr("1.2.3.4/33")).toBeNull();
  });
});

describe("SMPP logins (super admin)", () => {
  it("only the super admin makes them, and the password is shown once and stored as an Argon2id hash", async () => {
    await expect(M.createSmppLogin(ownerA, meta, { tenantId: a, allowedCidrs: ["203.0.113.7"] })).rejects.toThrow(ForbiddenError);
    const { login, password } = ok(await M.createSmppLogin(admin, meta, { tenantId: a, allowedCidrs: ["203.0.113.7", "198.51.100.0/24"] }));
    expect(login.allowedCidrs).toEqual(["203.0.113.7/32", "198.51.100.0/24"]);
    const [row] = await asOwner<{ password_hash: string }>("select password_hash from messaging.smpp_logins where id = $1", [login.id]);
    expect(await verifyPassword(row.password_hash, password)).toBe(true);
    const [log] = await db<{ n: number }>("select count(*)::int n from platform.audit_log where action = 'sms.smpp_login_created' and target_id = $1", [login.id]);
    expect(log.n).toBe(1);
  });
  it("needs at least one allowed address and refuses the whole internet", async () => {
    expect(no(await M.createSmppLogin(admin, meta, { tenantId: a, allowedCidrs: [] })).field).toBe("allowedCidrs");
    expect(no(await M.createSmppLogin(admin, meta, { tenantId: a, allowedCidrs: ["0.0.0.0/0"] })).field).toBe("allowedCidrs");
  });
  it("the app can never read a password hash back", async () => {
    await expect(withPlatform(PLATFORM_ACTOR, (q) => q.query("select password_hash from messaging.smpp_logins"))).rejects.toThrow(/permission denied/);
  });
  it("a reset makes a new password and the old one stops working", async () => {
    const { login, password } = ok(await M.createSmppLogin(admin, meta, { tenantId: a, allowedCidrs: ["203.0.113.8"] }));
    const { password: next } = ok(await M.resetSmppPassword(admin, meta, { loginId: login.id }));
    const [row] = await asOwner<{ password_hash: string }>("select password_hash from messaging.smpp_logins where id = $1", [login.id]);
    expect(await verifyPassword(row.password_hash, next)).toBe(true);
    expect(await verifyPassword(row.password_hash, password)).toBe(false);
  });
  it("a business sees its own logins only, and a member can't see them", async () => {
    ok(await M.createSmppLogin(admin, meta, { tenantId: b, allowedCidrs: ["192.0.2.1"] }));
    expect((await M.listSmppLogins(ownerA)).every((l) => l.tenantId === a)).toBe(true);
    expect((await M.listSmppLogins(ownerB)).every((l) => l.tenantId === b)).toBe(true);
    await expect(M.listSmppLogins(memberA)).rejects.toThrow(ForbiddenError);
  });
});

describe("API keys (business)", () => {
  it("owners and marketing leads make keys; members, sales and businesses without SMS can't", async () => {
    ok(await M.createApiKey(leadA, meta, { label: "Shop" }));
    for (const who of [memberA, repA, noSms]) await expect(M.createApiKey(who, meta, { label: "x" })).rejects.toThrow(ForbiddenError);
  });
  it("shows the key once; another business can't see or revoke it", async () => {
    const { apiKey, key } = ok(await M.createApiKey(ownerA, meta, { label: "Billing app" }));
    expect(parseApiKey(key)?.prefix).toBe(apiKey.prefix);
    expect((await M.listApiKeys(ownerB)).some((k) => k.id === apiKey.id)).toBe(false);
    no(await M.revokeApiKey(ownerB, meta, { keyId: apiKey.id }));
    ok(await M.revokeApiKey(ownerA, meta, { keyId: apiKey.id }));
    expect((await M.listApiKeys(ownerA)).find((k) => k.id === apiKey.id)?.status).toBe("revoked");
  });
});

describe("a business can't do the super admin's jobs in the database (S-024)", () => {
  const ctx = () => ({ tenantId: a, userId: ownerA.userId, role: "owner" as const });
  it("can't make, widen, unlock or re-password an SMPP login", async () => {
    const { login } = ok(await M.createSmppLogin(admin, meta, { tenantId: a, allowedCidrs: ["203.0.113.20"] }));
    await expect(withTenant(ctx(), (q) => q.query("insert into messaging.smpp_logins(tenant_id, system_id, password_hash, allowed_cidrs) values ($1, 'plmine123', '$argon2id$x', '{0.0.0.0/0}')", [a]))).rejects.toThrow(/row-level security/);
    for (const set of ["allowed_cidrs = '{0.0.0.0/0}'", "status = 'active'", "tps = 1000", "password_hash = '$argon2id$x'"]) {
      const r = await withTenant(ctx(), (q) => q.query(`update messaging.smpp_logins set ${set} where id = $1`, [login.id]));
      expect(r.rowCount).toBe(0);
    }
  });
  it("can't approve its own sender name", async () => {
    await expect(withTenant(ctx(), (q) => q.query("insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'MTN', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [a]))).rejects.toThrow(/row-level security/);
    const { id } = ok(await M.requestSenderId(ownerA, meta, { sender: "AlphaTwo" }));
    const r = await withTenant(ctx(), (q) => q.query("update messaging.sender_ids set status = 'approved' where id = $1", [id]));
    expect(r.rowCount).toBe(0);
  });
  it("can't turn a revoked key back on or raise its speed", async () => {
    const { apiKey } = ok(await M.createApiKey(ownerA, meta, { label: "Old app" }));
    await expect(withTenant(ctx(), (q) => q.query("update messaging.api_keys set tps = 1000 where id = $1", [apiKey.id]))).rejects.toThrow(/speed/);
    ok(await M.revokeApiKey(ownerA, meta, { keyId: apiKey.id }));
    await expect(withTenant(ctx(), (q) => q.query("update messaging.api_keys set status = 'active', revoked_at = null where id = $1", [apiKey.id]))).rejects.toThrow(/stays revoked/);
  });
});

describe("sender names", () => {
  it("a business asks, the super admin decides, and a refusal needs a reason", async () => {
    const { id } = ok(await M.requestSenderId(ownerA, meta, { sender: "AlphaDent" }));
    no(await M.requestSenderId(ownerA, meta, { sender: "AlphaDent" }));
    await expect(M.decideSenderId(ownerA, meta, { senderId: id, approve: true })).rejects.toThrow(ForbiddenError);
    expect(no(await M.decideSenderId(admin, meta, { senderId: id, approve: false })).field).toBe("note");
    ok(await M.decideSenderId(admin, meta, { senderId: id, approve: true, transactional: true, documents: ["company_registration", "sender_authorisation"] }));
    await db("insert into messaging.transactional_businesses(tenant_id) select tenant_id from messaging.sender_ids where id = $1 on conflict do nothing", [id]);
    const [s] = await withTenant({ tenantId: a, userId: ownerA.userId, role: "owner" }, async (q) => (await q.query("select status from messaging.sender_ids where id = $1", [id])).rows);
    expect(s.status).toBe("approved");
  });
});

describe("prices", () => {
  it("the most specific price wins, a business's own price first, and a business can only ask about its own", async () => {
    expect(await M.priceFor(ownerA, { country: "NG", network: "mtn", class: "marketing" })).toBe(3_000_000);
    expect(await M.priceFor(ownerA, { country: "NG", network: "glo", class: "transactional" })).toBe(2_500_000);
    expect(await M.priceFor(ownerB, { country: "NG", network: "mtn", class: "marketing" })).toBe(1_000_000);
    expect(await M.priceFor(ownerA, { country: "GH", network: "mtn", class: "marketing" })).toBeNull();
    await expect(withTenant({ tenantId: a, userId: ownerA.userId, role: "owner" }, (q) =>
      q.query("select messaging.price_for($1, 'NG', 'mtn', 'marketing')", [b]))).rejects.toThrow(/permission denied/);
  });
  it("only the super admin publishes prices, in whole micro-credits", async () => {
    await expect(M.publishRate(ownerA, meta, { country: "NG", network: "*", class: "*", priceUcr: 1 })).rejects.toThrow(ForbiddenError);
    no(await M.publishRate(admin, meta, { country: "NG", network: "*", class: "*", priceUcr: 1.5 }));
  });
});

describe("the gateway's database role", () => {
  let login: string, t: string;
  beforeAll(async () => {
    t = await makeTenant();
    await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
    login = ok(await M.createSmppLogin(admin, meta, { tenantId: t, allowedCidrs: ["203.0.113.9"] })).login.id;
    await credits(t, 10);
    const tOwner = await person(t, "owner");
    const { id } = ok(await M.requestSenderId(tOwner, meta, { sender: "TestCo" }));
    ok(await M.decideSenderId(admin, meta, { senderId: id, approve: true, transactional: true, documents: ["company_registration", "sender_authorisation"] }));
    await db("insert into messaging.transactional_businesses(tenant_id) select tenant_id from messaging.sender_ids where id = $1 on conflict do nothing", [id]);
  });
  const accept = async (items: unknown[], door = "smpp", cred = login) =>
    (await asGateway<{ r: Record<string, unknown> }>("select messaging.gw_accept($1, $2, $3::jsonb) r", [door, cred, JSON.stringify(items)]))[0].r;
  const balance = async () => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;
  const carry = async () => Number((await asOwner<{ ucr: string }>("select ucr from messaging.charge_carry where tenant_id = $1", [t]))[0]?.ucr ?? 0);

  it("can't read or write any table", async () => {
    for (const table of ["messaging.messages", "messaging.smpp_logins", "billing.credit_ledger", "identity.users", "platform.audit_log"])
      await expect(asGateway(`select 1 from ${table} limit 1`)).rejects.toThrow(/permission denied/);
    await expect(asGateway("select messaging.grant_gateway()")).rejects.toThrow(/permission denied/);
  });
  it("finds a login by system id for the bind check, with whether the business may text", async () => {
    const [sys] = await db<{ system_id: string }>("select system_id from messaging.smpp_logins where id = $1", [login]);
    const [row] = await asGateway<{ login_id: string; tenant_id: string; password_hash: string; can_text: boolean }>("select * from messaging.gw_login($1)", [sys.system_id]);
    expect(row).toMatchObject({ login_id: login, tenant_id: t, can_text: true });
    expect(row.password_hash).toMatch(/^\$argon2id\$/);
    expect(await asGateway("select * from messaging.gw_login('nobody')")).toEqual([]);
  });
  it("saves and charges a batch together, carrying fractions of a credit", async () => {
    const before = await balance();
    const r = await accept([item(), item({ parts: 2, msisdn: "2348051234567", network: "glo" })]);
    expect(r).toMatchObject({ ok: true, prices: [2_500_000, 5_000_000] });
    expect((r.ids as number[]).length).toBe(2);
    // 7.5 credits: 7 written to the ledger, 0.5 carried.
    expect(await balance()).toBe(before - 7);
    expect(await carry()).toBe(500_000);
    const [l] = await db<{ op: string; units: number }>("select op, units from billing.credit_ledger where tenant_id = $1 and kind = 'usage' order by id desc limit 1", [t]);
    expect(l).toEqual({ op: "sms_gateway", units: 3 });
    const texts = await asOwner<{ n: number }>("select count(*)::int n from messaging.message_texts where message_id = any($1)", [r.ids]);
    expect(texts[0].n).toBe(2);
  });
  it("refuses a batch the balance can't cover, and saves and charges nothing", async () => {
    const [before, c] = [await balance(), await carry()];
    // Balance 3 credits minus 0.5 carried = 2.5 available; two parts cost 5.
    expect(await accept([item({ parts: 2 })])).toEqual({ ok: false, code: "no_credit" });
    expect(await balance()).toBe(before);
    expect(await carry()).toBe(c);
  });
  it("refuses a message with no price, a class the login may not send, and bad items, all or nothing", async () => {
    const n0 = (await asOwner<{ n: number }>("select count(*)::int n from messaging.messages where tenant_id = $1", [t]))[0].n;
    await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'TestCo', 'GH', 'approved', true, '{company_registration,sender_authorisation}') on conflict do nothing", [t]);
    expect(await accept([item(), item({ country: "GH" })])).toMatchObject({ ok: false, code: "no_price", index: 1 });
    expect(await accept([item({ class: "otp" })])).toMatchObject({ ok: false, code: "not_allowed" });
    expect(await accept([item({ msisdn: "not a number" })])).toMatchObject({ ok: false, code: "bad_item" });
    expect(await accept([item({ parts: 11 })])).toMatchObject({ ok: false, code: "bad_item" });
    expect(await accept([])).toMatchObject({ ok: false, code: "bad_item" });
    const n1 = (await asOwner<{ n: number }>("select count(*)::int n from messaging.messages where tenant_id = $1", [t]))[0].n;
    expect(n1).toBe(n0);
  });
  it("refuses a locked login and a business with SMS off", async () => {
    const { login: l2 } = ok(await M.createSmppLogin(admin, meta, { tenantId: t, allowedCidrs: ["203.0.113.10"] }));
    ok(await M.updateSmppLogin(admin, meta, { loginId: l2.id, status: "locked" }));
    expect(await accept([item()], "smpp", l2.id)).toEqual({ ok: false, code: "no_login" });
    const off = await makeTenant();
    const lOff = ok(await M.createSmppLogin(admin, meta, { tenantId: off, allowedCidrs: ["203.0.113.11"] })).login.id;
    await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'TestCo', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [off]);
    expect(await accept([item()], "smpp", lOff)).toEqual({ ok: false, code: "not_allowed" });
  });
  it("a test key runs every check but saves and charges nothing", async () => {
    const tOwner = await person(t, "owner");
    const { apiKey } = ok(await M.createApiKey(tOwner, meta, { label: "Sandbox", mode: "test" }));
    const before = await balance();
    expect(await accept([item()], "http", apiKey.id)).toMatchObject({ ok: true, test: true, ids: [] });
    expect(await balance()).toBe(before);
  });
  it("moves messages forward only, and matches partner reports by the partner's id", async () => {
    await credits(t, 10);
    const r = await accept([item()]);
    const id = (r.ids as number[])[0];
    await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ('00000000-0000-0000-0000-0000000000a1', 'Test partner', 'smpp', 'smsc.example.test', 2775, 'NGN', 'active') on conflict do nothing");
    const P = "00000000-0000-0000-0000-0000000000a1";
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: P, partner_ref: "abc123", cost_milli_minor: 2_100_000, cost_currency: "NGN" }])]);
    const [rep] = await asGateway<{ message_id: string; tenant_id: string; status: string }>("select * from messaging.gw_report($1, 'abc123', 'delivered', null)", [P]);
    expect(rep).toMatchObject({ message_id: String(id), status: "delivered" });
    expect(rep).toHaveProperty("ref");
    // Only what the gateway needs to pass the report on (S-051), and a repeat of the same report returns nothing.
    expect(rep).not.toHaveProperty("tenant_id");
    expect(rep).not.toHaveProperty("customer_ref");
    expect(await asGateway("select * from messaging.gw_report($1, 'abc123', 'failed', null)", [P])).toEqual([]);
    // A late "submitted" never overwrites the final answer.
    const [n] = await asGateway<{ n: number }>("select messaging.gw_mark($1::jsonb) n", [JSON.stringify([{ id, status: "submitted" }])]);
    expect(n.n).toBe(0);
    expect(await asGateway("select * from messaging.gw_report($1, 'unknown-ref', 'delivered', null)", [P])).toEqual([]);
    // The business sees the message but never the partner or the cost.
    const tOwner = { tenantId: t, userId: (await person(t, "owner")).userId, role: "owner" as const };
    const mine = await withTenant(tOwner, async (q) => (await q.query("select status from messaging.messages where id = $1", [id])).rows);
    expect(mine[0].status).toBe("delivered");
    const routes = await withTenant(tOwner, async (q) => (await q.query("select * from messaging.message_routes")).rows);
    expect(routes).toEqual([]);
  });
  it("refuses a ref used before, so a retried batch is never saved twice", async () => {
    await credits(t, 5);
    const ref = randomBytes(8).toString("hex");
    expect(await accept([item({ ref })])).toMatchObject({ ok: true });
    expect(await accept([item({ ref })])).toEqual({ ok: false, code: "duplicate" });
  });
  it("gives the gateway the approved sender names with the login, and today's prices", async () => {
    const [sys] = await db<{ system_id: string }>("select system_id from messaging.smpp_logins where id = $1", [login]);
    const [row] = await asGateway<{ senders: string[] }>("select senders from messaging.gw_login($1)", [sys.system_id]);
    expect(row.senders).toContain("TestCo");
    const prices = await asGateway<{ tenant_id: string | null; network: string; price_ucr: string }>("select * from messaging.gw_prices() where country = 'NG'");
    expect(prices.find((p) => p.tenant_id === null && p.network === "mtn")?.price_ucr).toBe("3000000");
  });
  it("refuses a sender name the business hasn't had approved, or someone else's protected name", async () => {
    expect(await accept([item({ sender: "OtherName" })])).toMatchObject({ ok: false, code: "bad_sender", index: 0 });
    await db("insert into messaging.protected_senders(sender_lower, owner_tenant_id) values ('testco2', $1) on conflict do nothing", [a]);
    await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'TestCo2', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [t]);
    expect(await accept([item({ sender: "TestCo2" })])).toMatchObject({ ok: false, code: "bad_sender" });
  });
  it("refuses messages that could only expire, or are set too far ahead (S-028)", async () => {
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    expect(await accept([item({ release_at: at(5), expires_at: at(4) })])).toMatchObject({ ok: false, code: "bad_item" });
    expect(await accept([item({ release_at: at(24 * 31), expires_at: at(24 * 31 + 1) })])).toMatchObject({ ok: false, code: "bad_item" });
    expect(await accept([item({ expires_at: at(100) })])).toMatchObject({ ok: false, code: "bad_item" });
  });
  it("refuses unknown statuses and partners in gw_mark, and freezes a partner's reference (S-030)", async () => {
    await credits(t, 5);
    const id = ((await accept([item()])).ids as number[])[0];
    const P = "00000000-0000-0000-0000-0000000000a1";
    await expect(asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "sent!" }])])).rejects.toThrow(/bad status/);
    await expect(asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: "00000000-0000-0000-0000-0000000000ff" }])])).rejects.toThrow(/partner/);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: P, partner_ref: "first" }])]);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "unknown", partner_id: P, partner_ref: "second" }])]);
    const [r] = await db<{ partner_ref: string }>("select partner_ref from messaging.message_routes where message_id = $1", [id]);
    expect(r.partner_ref).toBe("first");
  });
  it("a business can cancel a queued message, but can't change a status itself (S-023)", async () => {
    await credits(t, 5);
    const id = ((await accept([item()])).ids as number[])[0];
    const tOwner = await person(t, "owner");
    const ctx = { tenantId: t, userId: tOwner.userId, role: "owner" as const };
    await expect(withTenant(ctx, (q) => q.query("update messaging.messages set status = 'queued' where id = $1", [id]))).rejects.toThrow(/permission denied/);
    ok(await M.cancelMessage(tOwner, meta, { messageId: id }));
    no(await M.cancelMessage(tOwner, meta, { messageId: id }));
    const other = await person(b, "owner");
    no(await M.cancelMessage(other, meta, { messageId: id }));
  });

  it("hands back unfinished messages to rebuild the queue after a restart", async () => {
    const rows = await asGateway<{ id: string; status: string; text_enc: string }>("select * from messaging.gw_open(0, 100)");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((x) => ["scheduled", "queued", "submitting"].includes(x.status))).toBe(true);
    expect(rows[0].text_enc).toMatch(/^v1\./);
  });

  it("answers a lost save from the first result, only for the same login, never charging twice (S-031)", async () => {
    await credits(t, 5);
    const ref = randomBytes(8).toString("hex");
    const first = await accept([item({ ref })]);
    const before = await balance();
    expect(await accept([item({ ref })])).toEqual({ ok: false, code: "duplicate" });
    const [again] = await asGateway<{ r: Record<string, unknown> }>("select messaging.gw_accepted('smpp', $1, $2) r", [login, ref]);
    expect(again.r).toEqual({ ok: true, ids: first.ids, prices: first.prices, skipped: [null] }); // skipped: migration 0094 (null = sent)
    expect(await balance()).toBe(before);
    const otherLogin = ok(await M.createSmppLogin(admin, meta, { tenantId: t, allowedCidrs: ["203.0.113.12"] })).login.id;
    const [other] = await asGateway<{ r: Record<string, unknown> }>("select messaging.gw_accepted('smpp', $1, $2) r", [otherLogin, ref]);
    expect(other.r).toEqual({ ok: false, code: "not_found" });
  });
  it("claims a message for sending once only, and only one gateway holds the lease (S-032)", async () => {
    await credits(t, 5);
    const id = ((await accept([item()])).ids as number[])[0];
    const [c1] = await asGateway<{ c: string[] }>("select messaging.gw_claim($1::bigint[]) c", [[id]]);
    expect(c1.c.map(Number)).toEqual([id]);
    const [c2] = await asGateway<{ c: string[] }>("select messaging.gw_claim($1::bigint[]) c", [[id]]);
    expect(c2.c).toEqual([]);
    await expect(asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "queued" }])])).rejects.toThrow(/bad status/);
    const one = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
    await one.connect();
    try {
      expect((await one.query("select messaging.gw_lease() l")).rows[0].l).toBe(true);
      expect((await asGateway<{ l: boolean }>("select messaging.gw_lease() l"))[0].l).toBe(false);
    } finally { await one.end(); }
    // The lease ends with the session that held it.
    expect((await asGateway<{ l: boolean }>("select messaging.gw_lease() l"))[0].l).toBe(true);
  });
  it("keeps a held message out of the queue until the super admin releases it (S-033), and keeps the receipt choice", async () => {
    await credits(t, 5);
    const [held, quiet] = (await accept([item({ held: true }), item({ receipt: false })])).ids as number[];
    const open = await asGateway<{ id: string; wants_receipt: boolean }>("select id, wants_receipt from messaging.gw_open(0, 5000)");
    expect(open.find((r) => Number(r.id) === held)).toBeUndefined();
    expect(open.find((r) => Number(r.id) === quiet)?.wants_receipt).toBe(false);
    const tOwner = await person(t, "owner");
    await expect(M.decideHeldMessage(tOwner, meta, { messageId: held, release: true })).rejects.toThrow(ForbiddenError);
    await expect(withTenant({ tenantId: t, userId: tOwner.userId, role: "owner" }, (q) => q.query("select messaging.decide_held($1, true)", [held]))).rejects.toThrow(/super admin/);
    ok(await M.decideHeldMessage(admin, meta, { messageId: held, release: true }));
    no(await M.decideHeldMessage(admin, meta, { messageId: held, release: true }));
    const [row] = await asOwner<{ status: string }>("select status from messaging.messages where id = $1", [held]);
    expect(row.status).toBe("queued");
    const [log] = await db<{ action: string }>("select action from platform.audit_log where target_id = $1 order by id desc limit 1", [String(held)]);
    expect(log.action).toBe("sms.held_released");
  });
});

describe("the HTTP API's database functions", () => {
  let t: string, key: string, otherKey: string, testKey: string;
  beforeAll(async () => {
    t = await makeTenant();
    await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
    await credits(t, 10);
    const tOwner = await person(t, "owner");
    const { id } = ok(await M.requestSenderId(tOwner, meta, { sender: "ApiCo" }));
    ok(await M.decideSenderId(admin, meta, { senderId: id, approve: true, transactional: true, documents: ["company_registration", "sender_authorisation"] }));
    await db("insert into messaging.transactional_businesses(tenant_id) select tenant_id from messaging.sender_ids where id = $1 on conflict do nothing", [id]);
    key = ok(await M.createApiKey(tOwner, meta, { label: "Shop" })).apiKey.id;
    testKey = ok(await M.createApiKey(tOwner, meta, { label: "Shop test", mode: "test" })).apiKey.id;
    otherKey = ok(await M.createApiKey(ownerB, meta, { label: "Other" })).apiKey.id;
  });
  const accept = async (items: unknown[], cred = key) =>
    (await asGateway<{ r: Record<string, unknown> }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [cred, JSON.stringify(items)]))[0].r;

  it("finds a key by prefix with the business's approved sender names, never anyone else's", async () => {
    const [{ prefix }] = await db<{ prefix: string }>("select prefix from messaging.api_keys where id = $1", [key]);
    const [row] = await asGateway<{ key_id: string; senders: string[]; secret_hash: string }>("select * from messaging.gw_api_key($1)", [prefix]);
    expect(row.key_id).toBe(key);
    expect(row.senders).toEqual(["ApiCo"]);
    expect(row.secret_hash).toMatch(/^[0-9a-f]{64}$/);
  });
  it("a key sends only the kinds of message the platform allowed it, and a business can't widen them (S-052)", async () => {
    const [{ prefix }] = await db<{ prefix: string }>("select prefix from messaging.api_keys where id = $1", [key]);
    const [row] = await asGateway<{ classes: string[] }>("select classes from messaging.gw_api_key($1)", [prefix]);
    expect(row.classes).toEqual(["transactional", "marketing"]);
    expect(await accept([item({ sender: "ApiCo", class: "otp" })])).toMatchObject({ ok: false, code: "not_allowed" });
    await expect(withTenant({ tenantId: t, userId: (await person(t, "owner")).userId, role: "owner" }, (q) =>
      q.query("update messaging.api_keys set classes = '{otp,transactional,marketing}' where id = $1", [key]))).rejects.toThrow();
  });
  it("shows a message's status only to its own business, and lists newest first a page at a time", async () => {
    const r1 = await accept([item({ sender: "ApiCo", customer_ref: "order-1" })]);
    const r2 = await accept([item({ sender: "ApiCo" })]);
    expect(r1.ok && r2.ok).toBe(true);
    const refs = await db<{ ref: string }>("select ref from messaging.messages where tenant_id = $1 order by id", [t]);
    const [m] = await asGateway<{ ref: string; status: string; customer_ref: string }>("select * from messaging.gw_message($1, $2)", [key, refs[0].ref]);
    expect(m).toMatchObject({ ref: refs[0].ref, status: "queued", customer_ref: "order-1" });
    expect(m).not.toHaveProperty("text_enc");
    // Another business's key gets nothing, as if the id didn't exist.
    expect(await asGateway("select * from messaging.gw_message($1, $2)", [otherKey, refs[0].ref])).toEqual([]);
    const page1 = await asGateway<{ ref: string }>("select * from messaging.gw_messages($1, null, null, null, 1)", [key]);
    expect(page1.map((x) => x.ref)).toEqual([refs[1].ref]);
    const page2 = await asGateway<{ ref: string }>("select * from messaging.gw_messages($1, null, null, $2, 1)", [key, page1[0].ref]);
    expect(page2.map((x) => x.ref)).toEqual([refs[0].ref]);
    expect(await asGateway("select * from messaging.gw_messages($1, null, null, null, 10)", [otherKey])).not.toContainEqual(expect.objectContaining({ ref: refs[0].ref }));
  });
  it("gives the balance in micro-credits, less the carried fraction", async () => {
    const [{ b }] = await asGateway<{ b: string }>("select messaging.gw_balance($1) b", [key]);
    // 10 credits less two messages at 2.5: 5 credits.
    expect(Number(b)).toBe(5_000_000);
  });
  it("a test key runs the checks and saves nothing", async () => {
    expect(await accept([item({ sender: "ApiCo" })], testKey)).toMatchObject({ ok: true, test: true, ids: [] });
    expect(await accept([item({ sender: "NotOurs" })], testKey)).toMatchObject({ ok: false, code: "bad_sender" });
    // A test key reads none of the business's real messages (S-055), but may check the balance.
    const [{ ref }] = await db<{ ref: string }>("select ref from messaging.messages where tenant_id = $1 limit 1", [t]);
    expect(await asGateway("select * from messaging.gw_message($1, $2)", [testKey, ref])).toEqual([]);
    expect(await asGateway("select * from messaging.gw_messages($1, null, null, null, 10)", [testKey])).toEqual([]);
    expect(Number((await asGateway<{ b: string }>("select messaging.gw_balance($1) b", [testKey]))[0].b)).toBeGreaterThan(0);
  });
  it("answers a repeated Idempotency-Key with the first answer, and refuses it for a different request", async () => {
    const h1 = "a".repeat(64), h2 = "b".repeat(64);
    const begin = async (hash: string, cred = key) => (await asGateway<{ state: string; status_code: number | null; response: string | null }>(
      "select * from messaging.gw_idem_begin($1, 'req-1', $2)", [cred, hash]))[0];
    expect((await begin(h1)).state).toBe("new");
    expect((await begin(h1)).state).toBe("pending");
    // Never handed out again, however old (S-053): the first run may have accepted numbers.
    const owner = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await owner.connect();
    try {
      await owner.query("update messaging.http_idempotency set created_at = now() - interval '11 minutes' where api_key_id = $1 and idem_key = 'req-1'", [key]);
    } finally { await owner.end(); }
    expect((await begin(h1)).state).toBe("pending");
    await asGateway("select messaging.gw_idem_finish($1, 'req-1', 202, '{\"ok\":true}')", [key]);
    expect(await begin(h1)).toEqual({ state: "done", status_code: 202, response: '{"ok":true}' });
    expect((await begin(h2)).state).toBe("clash");
    // Keys are per API key: another key may use the same Idempotency-Key.
    expect((await begin(h2, otherKey)).state).toBe("new");
    await expect(db("select * from messaging.http_idempotency")).resolves.toBeDefined();
    await expect(withTenant({ tenantId: t, userId: (await person(t, "owner")).userId, role: "owner" }, async (q) =>
      (await q.query("select * from messaging.http_idempotency")).rows)).resolves.toEqual([]);
  });
});

describe("delivery reports to the business's webhook (step 6b)", () => {
  const wkey = Buffer.alloc(32, 7);
  let t: string, owner: Actor, key: string;
  beforeAll(async () => {
    process.env.SMS_WEBHOOK_KEY = wkey.toString("base64");
    t = await makeTenant();
    await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
    await credits(t, 100);
    owner = await person(t, "owner");
    const { id } = ok(await M.requestSenderId(owner, meta, { sender: "HookCo" }));
    ok(await M.decideSenderId(admin, meta, { senderId: id, approve: true, transactional: true, documents: ["company_registration", "sender_authorisation"] }));
    await db("insert into messaging.transactional_businesses(tenant_id) select tenant_id from messaging.sender_ids where id = $1 on conflict do nothing", [id]);
    key = ok(await M.createApiKey(owner, meta, { label: "Hooks" })).apiKey.id;
  });
  const send = async (over: Record<string, unknown> = {}) => {
    const [{ r }] = await asGateway<{ r: { ok: boolean; ids: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r",
      [key, JSON.stringify([item({ sender: "HookCo", customer_ref: "o-1", ...over })])]);
    expect(r.ok).toBe(true);
    return Number(r.ids[0]);
  };

  it("takes only public https addresses", () => {
    for (const bad of ["http://hooks.example.com/x", "https://localhost/x", "https://10.0.0.5/x", "https://169.254.169.254/latest",
      "https://user:pw@hooks.example.com/", "https://hooks.example.com:25/", "https://[fd00::1]/x", "https://intranet/x", "https://203.0.113.9/x", "https://localhost./x", "https://[2001:0db8::1]/x", "https://[3fff::1]/x", "nonsense"])
      expect(webhookUrlProblem(bad), bad).not.toBeNull();
    for (const good of ["https://hooks.example.com/sms", "https://hooks.example.com:8443/sms?t=1", "https://8.8.8.8/x"])
      expect(webhookUrlProblem(good), good).toBeNull();
  });
  it("only an SMS manager sets it; the secret is shown once and changes when rotated", async () => {
    await expect(M.setWebhook(await person(t, "marketing_member"), meta, { url: "https://hooks.example.com/sms" })).rejects.toThrow(ForbiddenError);
    no(await M.setWebhook(owner, meta, { url: "http://hooks.example.com/sms" }));
    const first = ok(await M.setWebhook(owner, meta, { url: "https://hooks.example.com/sms" }));
    expect(first.secret).toBe(webhookSecret(wkey, t, 1));
    // Same host, new path: same secret, not shown again.
    expect(ok(await M.setWebhook(owner, meta, { url: "https://hooks.example.com/sms2" })).secret).toBeNull();
    const rotated = ok(await M.rotateWebhookSecret(owner, meta)).secret;
    expect(rotated).toBe(webhookSecret(wkey, t, 2));
    expect(rotated).not.toBe(first.secret);
    expect(await M.getWebhook(owner)).toMatchObject({ url: "https://hooks.example.com/sms2", secretVersion: 2 });
    const [log] = await db<{ metadata: Record<string, unknown> }>(
      "select metadata from platform.audit_log where action = 'sms.webhook_set' and target_id = $1 order by id desc limit 1", [t]);
    expect(log.metadata).toEqual({ host: "hooks.example.com", secretRotated: false });
    // The business can't pick a version, or go back to an old (perhaps leaked) secret (S-061).
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("update messaging.webhook_settings set secret_version = 1"))).rejects.toThrow(/next version/);
  });
  it("queues one report when an HTTP message ends, without its text, and the gateway posts it with retries", async () => {
    const id = await send();
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted" }])]);
    expect(await asOwner("select 1 from messaging.webhook_deliveries where message_id = $1", [id])).toEqual([]);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "delivered" }])]);
    const due = await asGateway<{ id: string; url: string; body: string; secret_version: number }>("select * from messaging.gw_webhooks_due(50, null)");
    const mine = due.find((d) => JSON.parse(d.body).reference === "o-1")!;
    expect(mine.url).toBe("https://hooks.example.com/sms2");
    expect(mine.secret_version).toBe(2);
    expect(Object.keys(JSON.parse(mine.body)).sort()).toEqual(["done_at", "error_code", "error_meaning", "event", "event_id", "id", "parts", "reference", "status", "to"]);
    // Leased: not handed out twice.
    expect((await asGateway<{ id: string }>("select * from messaging.gw_webhooks_due(50, null)")).map((d) => d.id)).not.toContain(mine.id);
    await asGateway("select messaging.gw_webhook_done($1, false, 'HTTP 500')", [mine.id]);
    const [p] = await asOwner<{ status: string; attempts: number; later: boolean }>(
      "select status, attempts, next_at > now() + interval '20 seconds' later from messaging.webhook_deliveries where id = $1", [mine.id]);
    expect(p).toEqual({ status: "pending", attempts: 1, later: true });
    await asOwner("update messaging.webhook_deliveries set next_at = now() where id = $1", [mine.id]);
    expect((await asGateway<{ id: string }>("select * from messaging.gw_webhooks_due(50, null)")).map((d) => d.id)).toContain(mine.id);
    await asGateway("select messaging.gw_webhook_done($1, true, null)", [mine.id]);
    expect((await asOwner<{ status: string }>("select status from messaging.webhook_deliveries where id = $1", [mine.id]))[0].status).toBe("done");
  });
  it("hands out at most 2 reports per business at a time, and none for a business already busy (S-059)", async () => {
    for (let i = 0; i < 3; i++) {
      const id = await send();
      await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "rejected" }])]);
    }
    expect(await asGateway("select * from messaging.gw_webhooks_due(50, $1::uuid[])", [[t]])).not.toContainEqual(expect.objectContaining({ tenant_id: t }));
    const mine = (await asGateway<{ id: string; tenant_id: string }>("select * from messaging.gw_webhooks_due(50, null)")).filter((d) => d.tenant_id === t);
    expect(mine.length).toBe(2);
    for (const d of mine) await asGateway("select messaging.gw_webhook_done($1, true, null)", [d.id]);
    const rest = (await asGateway<{ id: string; tenant_id: string }>("select * from messaging.gw_webhooks_due(50, null)")).filter((d) => d.tenant_id === t);
    expect(rest.length).toBe(1);
    await asGateway("select messaging.gw_webhook_done($1, true, null)", [rest[0].id]);
  });
  it("a new host gets a new secret, and waiting reports follow the address or are given up when it is removed (S-060)", async () => {
    const id = await send();
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "expired" }])]);
    const moved = ok(await M.setWebhook(owner, meta, { url: "https://new.example.org/sms" }));
    expect(moved.secret).toBe(webhookSecret(wkey, t, 3));
    const [d] = await asOwner<{ url: string; body: string }>("select url, body from messaging.webhook_deliveries where message_id = $1", [id]);
    expect(d.url).toBe("https://new.example.org/sms");
    expect(JSON.parse(d.body).event_id).toMatch(/^[0-9a-f]{16}\.expired$/);
    ok(await M.setWebhook(owner, meta, { url: null }));
    const [g] = await asOwner<{ status: string }>("select status from messaging.webhook_deliveries where message_id = $1", [id]);
    expect(g.status).toBe("dead");
    ok(await M.setWebhook(owner, meta, { url: "https://new.example.org/sms" }));
  });
  it("sends to a message's own report_url instead, and the business reads only its own reports", async () => {
    const id = await send({ report_url: "https://other.example.com/r" });
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "failed", error_code: "0x0B" }])]);
    const [d] = await asOwner<{ url: string }>("select url from messaging.webhook_deliveries where message_id = $1", [id]);
    expect(d.url).toBe("https://other.example.com/r");
    const mine = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, async (q) => (await q.query("select tenant_id from messaging.webhook_deliveries")).rows);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((r) => r.tenant_id === t)).toBe(true);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("delete from messaging.webhook_deliveries"))).rejects.toThrow();
  });
});

describe("partners and routes (super admin)", () => {
  const key = Buffer.alloc(32, 5);
  beforeAll(() => { process.env.SMS_PARTNER_KEY = key.toString("base64"); });
  const partner = (over: Record<string, unknown> = {}) => ({ name: "Route " + randomBytes(3).toString("hex"), kind: "smpp", host: "smsc.example.test",
    port: 2775, tls: true, systemId: "plgw", binds: 2, tps: 50, windowSize: 20, currency: "NGN", status: "active", ...over });

  it("only the super admin adds partners; a new one starts paused until its password is set", async () => {
    await expect(M.savePartner(ownerA, meta, partner())).rejects.toThrow(ForbiddenError);
    const { id } = ok(await M.savePartner(admin, meta, partner()));
    const [row] = await db<{ status: string }>("select status from messaging.partners where id = $1", [id]);
    expect(row.status).toBe("paused");
    no(await M.savePartner(admin, meta, partner({ host: "smsc.example.test:2775" })));
  });
  it("stores the password encrypted for the gateway only, readable with the partner key and this partner's id", async () => {
    const { id } = ok(await M.savePartner(admin, meta, partner()));
    // SMPP 3.4 allows 8 characters; a longer one would fail every bind, so it is refused when saved.
    no(await M.setPartnerPassword(admin, meta, { partnerId: id, password: "ninechars" }));
    ok(await M.setPartnerPassword(admin, meta, { partnerId: id, password: "s3cret!" }));
    await expect(db("select credentials_enc from messaging.partners where id = $1", [id])).rejects.toThrow(/permission denied/);
    const [s] = await asGateway<{ s: string }>("select messaging.gw_partner_secret($1) s", [id]);
    expect(decryptSecret(s.s, key, `sms-partner:${id}`)).toBe("s3cret!");
    expect(() => decryptSecret(s.s, key, "sms-partner:00000000-0000-0000-0000-000000000000")).toThrow();
    ok(await M.savePartner(admin, meta, { ...partner(), partnerId: id, status: "active" }));
    const [row] = await db<{ status: string }>("select status from messaging.partners where id = $1", [id]);
    expect(row.status).toBe("active");
    // A new address must not take the stored password with it (S-049): cleared and paused until entered again.
    ok(await M.savePartner(admin, meta, { ...partner(), partnerId: id, status: "active", host: "other.example.test" }));
    const [moved] = await db<{ status: string; has_credentials: boolean }>("select status, has_credentials from messaging.partners where id = $1", [id]);
    expect(moved).toEqual({ status: "paused", has_credentials: false });
    // Ports below 1024 belong to other services (S-045).
    no(await M.savePartner(admin, meta, partner({ port: 25 })));
  });
  it("saves ordered routes and partner costs, and the gateway sees them", async () => {
    const p1 = ok(await M.savePartner(admin, meta, partner())).id;
    const p2 = ok(await M.savePartner(admin, meta, partner())).id;
    no(await M.saveRoute(admin, meta, { country: "KE", network: "*", class: "*", partnerIds: [p1, p1] }));
    no(await M.saveRoute(admin, meta, { country: "KE", network: "*", class: "*", partnerIds: [p1], weights: [1, 2] }));
    ok(await M.saveRoute(admin, meta, { country: "KE", network: "*", class: "*", partnerIds: [p2, p1] }));
    ok(await M.saveRoute(admin, meta, { country: "KE", network: "*", class: "*", partnerIds: [p1, p2] }));
    ok(await M.publishPartnerPrice(admin, meta, { partnerId: p1, country: "KE", network: "*", class: "*", costMilliMinor: 900_000 }));
    await expect(M.saveRoute(ownerA, meta, { country: "KE", network: "*", class: "*", partnerIds: [p1] })).rejects.toThrow(ForbiddenError);
    const [cfg] = await asGateway<{ c: { routes: { country: string; partners: string[] }[]; partner_prices: { partner: string; cost: number }[] } }>("select messaging.gw_config() c");
    expect(cfg.c.routes.find((r) => r.country === "KE")?.partners).toEqual([p1, p2]);
    expect(cfg.c.partner_prices.find((x) => x.partner === p1)?.cost).toBe(900_000);
  });
});

