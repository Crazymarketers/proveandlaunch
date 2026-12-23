import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { ussdPartner } from "@/platform/integrations";
import { parseUssdMenu, walkUssd, USSD_SCREEN_MAX } from "@/products/messaging/messaging/ussd-menu";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * BetaSMS spec phase 5d (migration 0104): USSD menus. The menu format and how a dial walks it; who may write menus and
 * hand out codes; isolation; a whole dial (price, code, live, answers, charge); and every reason a dial is refused
 * (no price, no credits, switched off, code taken back, another caller on the same session, dialling over and over).
 */

const meta = { ip: "203.0.113.98", userAgent: "vitest ussd" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const KEY = "ussd-test-key-0123456789";
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

const MENU = `[start]
Welcome to Acme
1. Prices -> prices
2. Call me -> name

[prices]
Rice N500. Beans N300.

[name]
Type your name
? -> thanks

[thanks]
Thank you. We will call you.`;

let t: string, other: string, owner: Actor, lead: Actor, member: Actor, otherOwner: Actor, admin: Actor, menu: string;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });
let session = 0;
const dial = (text: string, sid = "s" + session, phone = "08031234567", code = "*347*77#") => M.ussdRequest("demo", { sessionId: sid, code, phone, text });
const fresh = () => "s" + ++session;
const prevKey = process.env.USSD_WEBHOOK_KEY;

beforeAll(async () => {
  process.env.USSD_WEBHOOK_KEY = KEY;
  t = await makeTenant("USSD Ltd"); other = await makeTenant("Other USSD Ltd");
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); lead = await person(t, "marketing_lead"); member = await person(t, "marketing_member");
  otherOwner = await person(other, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await db("delete from messaging.ussd_codes where code like '*347*7%'");
  await db("update messaging.ussd_settings set price_ucr_per_session = null where id = 1");
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 10, 'test', 'purchase', null)", [t]);
});
afterAll(() => { process.env.USSD_WEBHOOK_KEY = prevKey; });

describe("the menu format", () => {
  it("reads screens, choices and questions, and walks them as a network sends presses", () => {
    const p = parseUssdMenu(MENU);
    if (!p.ok) throw new Error(p.error);
    expect(walkUssd(p.menu, "")).toMatchObject({ kind: "CON", screen: "start", text: "Welcome to Acme\n1. Prices\n2. Call me" });
    expect(walkUssd(p.menu, "1")).toMatchObject({ kind: "END", screen: "prices" });
    expect(walkUssd(p.menu, "2")).toMatchObject({ kind: "CON", screen: "name" });
    expect(walkUssd(p.menu, "2*Ade Bello")).toMatchObject({ kind: "END", screen: "thanks", answers: [{ screen: "name", answer: "Ade Bello" }] });
    expect(walkUssd(p.menu, "3")).toMatchObject({ kind: "END", text: expect.stringMatching(/isn’t on the menu/) });
    expect(walkUssd(p.menu, Array(30).fill("1").join("*"))).toMatchObject({ kind: "END", text: expect.stringMatching(/too long/) });
  });

  it("says plainly what is wrong, with the line", () => {
    expect(parseUssdMenu("Hello")).toMatchObject({ ok: false, line: 1 });
    expect(parseUssdMenu("[a]\nHi\n2. B -> a")).toMatchObject({ ok: false, error: expect.stringMatching(/1, 2, 3/) });
    expect(parseUssdMenu("[a]\nHi\n1. B -> nowhere")).toMatchObject({ ok: false, error: expect.stringMatching(/doesn’t exist/) });
    expect(parseUssdMenu("[a]\nHi\n[a]\nAgain")).toMatchObject({ ok: false, error: expect.stringMatching(/two screens/) });
    expect(parseUssdMenu("[a]\n" + "x".repeat(USSD_SCREEN_MAX + 1))).toMatchObject({ ok: false, error: expect.stringMatching(/too long/) });
    expect(parseUssdMenu("[a]\nHi\n? -> a\n1. B -> a")).toMatchObject({ ok: false });
  });

  it("treats names like constructor as plain names (S-328)", () => {
    expect(parseUssdMenu("[a]\nHi\n1. B -> constructor")).toMatchObject({ ok: false, error: expect.stringMatching(/doesn’t exist/) });
    expect(parseUssdMenu("[a]\nHi\n1. B -> __proto__")).toMatchObject({ ok: false });
    const p = parseUssdMenu("[a]\nHi\n1. B -> constructor\n\n[constructor]\nBye");
    if (!p.ok) throw new Error(p.error);
    expect(walkUssd(p.menu, "1")).toMatchObject({ kind: "END", text: "Bye" });
  });
});

describe("who may", () => {
  it("lets SMS managers write menus, and nobody else", async () => {
    await expect(M.myUssd(member)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.saveUssdMenu(member, meta, { name: "x", source: MENU })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await M.saveUssdMenu(owner, meta, { name: "Broken", source: "Hello" })).ok).toBe(false);
    menu = ok(await M.saveUssdMenu(lead, meta, { name: "Acme menu", source: MENU })).id;
    expect((await M.myUssd(owner)).menus.map((m) => m.id)).toContain(menu);
    // A member can't read menus or dials straight from the tables either.
    const rows = await withTenant({ tenantId: t, userId: member.userId, role: "marketing_member" }, (q) => q.query("select id from messaging.ussd_menus"));
    expect(rows.rowCount).toBe(0);
  });

  it("keeps menus to their own business", async () => {
    expect((await M.myUssd(otherOwner)).menus.map((m) => m.id)).not.toContain(menu);
    expect((await M.saveUssdMenu(otherOwner, meta, { id: menu, name: "Mine now", source: MENU })).ok).toBe(false);
    expect((await M.setUssdMenuState(otherOwner, meta, { id: menu, to: "request" })).ok).toBe(false);
  });

  it("lets only the super admin set the price and hand out codes", async () => {
    await expect(M.setUssdPrice(owner, meta, { credits: 1 })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.addUssdCode(owner, meta, { code: "*347*70#" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.assignUssdCode(owner, meta, { code: "*347*70#", menuId: menu, tenantId: t })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.ussdConsole(owner)).rejects.toBeInstanceOf(ForbiddenError);
    // Not straight to the table: a code is the platform's to give.
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("insert into messaging.ussd_codes(code) values ('*347*79#')"))).rejects.toThrow();
    expect((await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update messaging.ussd_codes set tenant_id = $1", [t]))).rowCount).toBe(0);
  });

  it("lets only the dial route open sessions and only the job charge them", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.ussd_open('demo', 'x', '*347*77#', 2348031234567)"))).rejects.toThrow(/dial route/);
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select messaging.purge_ussd_sessions()"))).rejects.toThrow(/scheduled job/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.ussd_open('demo', 'x', '*347*77#', 2348031234567)"))).rejects.toThrow(/dial route/);
  });
});

describe("a dial", () => {
  it("needs a code before going live", async () => {
    const r = await M.setUssdMenuState(owner, meta, { id: menu, to: "live" });
    expect(r.ok ? "" : r.error).toMatch(/no code/);
    // Nor straight in the table (the trigger).
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update messaging.ussd_menus set status = 'live' where id = $1", [menu]))).rejects.toThrow(/needs a code/);
    ok(await M.setUssdMenuState(owner, meta, { id: menu, to: "request" }));
    expect((await M.ussdConsole(admin)).requests.map((x) => x.menuId)).toContain(menu);
  });

  it("is answered once the code is given, the menu live and a price set", async () => {
    ok(await M.addUssdCode(admin, meta, { code: "*347*77#", note: "test" }));
    expect((await M.addUssdCode(admin, meta, { code: "*347*77#" })).ok).toBe(false);
    expect((await M.addUssdCode(admin, meta, { code: "347" })).ok).toBe(false);
    // The menu must belong to the business named.
    expect((await M.assignUssdCode(admin, meta, { code: "*347*77#", menuId: menu, tenantId: other })).ok).toBe(false);
    ok(await M.assignUssdCode(admin, meta, { code: "*347*77#", menuId: menu, tenantId: t }));
    expect((await M.myUssd(owner)).menus.find((m) => m.id === menu)?.code).toBe("*347*77#");
    ok(await M.setUssdMenuState(owner, meta, { id: menu, to: "live" }));
    // No price yet: nobody is answered.
    fresh();
    expect(await dial("")).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
    ok(await M.setUssdPrice(admin, meta, { credits: 2 }));
    const sid = fresh();
    expect(await dial("")).toMatchObject({ kind: "CON", text: expect.stringMatching(/^Welcome to Acme/) });
    expect(await dial("2")).toMatchObject({ kind: "CON", text: "Type your name" });
    expect(await dial("2*Ade Bello")).toMatchObject({ kind: "END", text: "Thank you. We will call you." });
    const s = (await M.ussdSessions(owner, menu)).find((x) => x.steps === 3);
    expect(s).toMatchObject({ phone: "+2348031234567", lastScreen: "thanks", answers: [{ screen: "name", answer: "Ade Bello" }] });
    const row = (await asOwner<{ n: number; price_ucr: string }>("select count(*)::int n, max(price_ucr)::text price_ucr from messaging.ussd_sessions where provider_session = $1", [sid]))[0];
    expect(row).toEqual({ n: 1, price_ucr: "2000000" });
    // Paid as it started, once, whatever the number of steps (S-325).
    const lines = await db<{ delta: number; units: number }>("select delta, units from billing.credit_ledger where tenant_id = $1 and op = 'sms_ussd' order by id", [t]);
    expect(lines.at(-1)).toEqual({ delta: -2, units: 1 });
    // Another business sees none of it.
    expect(await M.ussdSessions(otherOwner, menu)).toEqual([]);
  });

  it("can't be taken over by another caller on the same session", async () => {
    const sid = fresh();
    expect((await dial("", sid, "08031234567")).kind).toBe("CON");
    expect(await dial("2", sid, "08039999999")).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
  });

  it("carries parts of a credit to the next session instead of rounding each one up (S-326)", async () => {
    ok(await M.setUssdPrice(admin, meta, { credits: 0.4 }));
    const lines = async () => (await db<{ n: number; d: string }>("select count(*)::int n, coalesce(sum(delta),0)::text d from billing.credit_ledger where tenant_id = $1 and op = 'sms_ussd'", [t]))[0];
    const before = await lines();
    for (let i = 0; i < 5; i++) { fresh(); expect((await dial("")).kind).toBe("CON"); }
    const after = await lines();
    // 5 × 0.4 = 2 credits, not 5.
    expect(Number(after.d) - Number(before.d)).toBe(-2);
    expect(after.n - before.n).toBe(2);
    ok(await M.setUssdPrice(admin, meta, { credits: 2 }));
  });

  it("never carries a dial across to another business or back after it ended (S-324)", async () => {
    const sid = fresh();
    expect((await dial("", sid)).kind).toBe("CON");
    // The code moves to another business's menu mid-dial: the next step is refused, not answered with their menu.
    const theirs = ok(await M.saveUssdMenu(otherOwner, meta, { name: "Theirs", source: "[start]\nTheirs\n1. A -> start" })).id;
    ok(await M.assignUssdCode(admin, meta, { code: "*347*77#", menuId: null, tenantId: null }));
    ok(await M.assignUssdCode(admin, meta, { code: "*347*77#", menuId: theirs, tenantId: other }));
    ok(await M.setUssdMenuState(otherOwner, meta, { id: theirs, to: "live" }));
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 10, 'test', 'purchase', null)", [other]);
    expect(await dial("1", sid)).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
    expect((await M.ussdSessions(otherOwner, theirs)).length).toBe(0);
    ok(await M.assignUssdCode(admin, meta, { code: "*347*77#", menuId: null, tenantId: null }));
    ok(await M.assignUssdCode(admin, meta, { code: "*347*77#", menuId: menu, tenantId: t }));
    // A session id reused after the dial ended doesn't run again for free.
    const old = fresh();
    expect((await dial("", old)).kind).toBe("CON");
    await asOwner("update messaging.ussd_sessions set last_at = now() - interval '10 minutes' where provider_session = $1", [old]);
    expect(await dial("2", old)).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
  });

  it("stops when the balance can't cover one more session", async () => {
    const left = Number((await db<{ b: string }>("select coalesce(sum(delta),0)::text b from billing.credit_ledger where tenant_id = $1", [t]))[0].b);
    // Spend down to one credit: below the 2-credit price. The balance never goes below zero (S-325).
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, $2, 'test spend', 'usage', null)", [t, -(left - 1)]);
    fresh();
    expect(await dial("")).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 100, 'test top-up', 'purchase', null)", [t]);
    fresh();
    expect((await dial("")).kind).toBe("CON");
  });

  it("stops one caller dialling over and over (30 an hour)", async () => {
    await asOwner(`insert into messaging.ussd_sessions(tenant_id, menu_id, code, provider, provider_session, msisdn, price_ucr)
      select $1, $2, '*347*77#', 'demo', 'flood-' || g, 2348035550000, 1 from generate_series(1, 30) g`, [t, menu]);
    expect(await dial("", fresh(), "08035550000")).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
    expect((await dial("", fresh(), "08035550001")).kind).toBe("CON");
  });

  it("stops at once when switched off, by the business or by us, or when the code is taken back", async () => {
    ok(await M.setUssdMenuState(owner, meta, { id: menu, to: "off" }));
    expect(await dial("", fresh())).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
    ok(await M.setUssdMenuState(owner, meta, { id: menu, to: "live" }));
    await db("insert into messaging.business_features(tenant_id, off, updated_by) values ($1, array['ussd'], $2) on conflict (tenant_id) do update set off = array['ussd']", [t, admin.userId]);
    expect(await dial("", fresh())).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
    expect((await M.saveUssdMenu(owner, meta, { id: menu, name: "Acme", source: MENU })).ok).toBe(false);
    await db("update messaging.business_features set off = '{}' where tenant_id = $1", [t]);
    expect((await dial("", fresh())).kind).toBe("CON");
    expect((await M.removeUssdCode(admin, meta, { code: "*347*77#" })).ok).toBe(false);
    ok(await M.assignUssdCode(admin, meta, { code: "*347*77#", menuId: null, tenantId: null }));
    expect(await dial("", fresh())).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
    ok(await M.removeUssdCode(admin, meta, { code: "*347*77#" }));
  });

  it("answers nothing for unknown codes and bad numbers", async () => {
    expect(await dial("", fresh(), "08031234567", "*347*78#")).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
    expect(await dial("", fresh(), "not a number")).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
    expect(await dial("", fresh(), "08031234567", "*347*77")).toEqual({ kind: "END", text: M.USSD_UNAVAILABLE });
  });

  it("removes dials and answers after 90 days (S-329)", async () => {
    await asOwner("update messaging.ussd_sessions set started_at = now() - interval '91 days' where tenant_id = $1 and provider_session like 'flood-%'", [t]);
    expect((await M.purgeUssdSessions()).removed).toBeGreaterThanOrEqual(30);
    expect((await asOwner<{ n: number }>("select count(*)::int n from messaging.ussd_sessions where provider_session like 'flood-%' and tenant_id = $1", [t]))[0].n).toBe(0);
  });
});

describe("the partner", () => {
  const body = new URLSearchParams({ sessionId: "abc", serviceCode: "*347*77#", phoneNumber: "+2348031234567", text: "1*2" }).toString();
  it("takes only requests that carry the key, and answers in its format", () => {
    const p = ussdPartner("demo")!;
    expect(p).not.toBeNull();
    expect(p.adapter.parseRequest(body, new Headers())).toBeNull();
    expect(p.adapter.parseRequest(body, new Headers({ "x-ussd-key": "wrong-key-0123456789x" }))).toBeNull();
    expect(p.adapter.parseRequest(body, new Headers({ "x-ussd-key": KEY }))).toEqual({ sessionId: "abc", code: "*347*77#", phone: "+2348031234567", text: "1*2" });
    expect(p.adapter.formatReply("CON", "Hi")).toEqual({ body: "CON Hi", contentType: "text/plain; charset=utf-8" });
  });

  it("refuses everything when no key is set, and knows no other partner", () => {
    const p = ussdPartner("demo")!;
    process.env.USSD_WEBHOOK_KEY = "";
    expect(p.adapter.parseRequest(body, new Headers({ "x-ussd-key": "" }))).toBeNull();
    process.env.USSD_WEBHOOK_KEY = KEY;
    expect(ussdPartner("someone-else")).toBeNull();
  });
});
