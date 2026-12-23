import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import type { Actor } from "@/platform/identity/permissions";
import { genericSenderProblem, senderKey } from "@/products/messaging/messaging/country-rules";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Any sender name, no request or approval (owner, 22 Dec 2026; migration 0124). Isolation first: the protected list
 * stays hidden (a business learns only yes or no for its own name) and another business's name or look-alike is still
 * refused. Then: the database's look-alike key and generic-name rule give the same answers as the app's, and a draft
 * can be made under a name nobody approved.
 */

const meta = { ip: "203.0.113.125", userAgent: "vitest open senders" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, other: string, owner: Actor;
const problem = async (sender: string, tenant = t, userId = owner.userId) =>
  (await withTenant({ tenantId: tenant, userId, role: "owner" }, (q) => q.query<{ p: string | null }>("select messaging.my_sender_problem($1) p", [sender]))).rows[0].p;

const NAMES = ["Info", "InfoAlert", "Bank-Alert", "B4nk", "GTBank", "GlobalBank", "Glo", "Glo NG", "MTN Promo", "MTNs", "Police",
  "SecureMart", "0fcom", "Ofcom NG", "rnart", "Acme", "ACME Ltd", "9mobile", "Cl0thing", "NCC", "Ncc Shop", "08031234567", "Help Desk", "Verify", "BarcIays", "BARC1AYS", "Ama2on", "6oogle", "Clarks"];

beforeAll(async () => {
  t = await makeTenant("Open Senders Ltd"); other = await makeTenant("Brand Owner Ltd");
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  await db("insert into messaging.protected_senders(sender_lower, owner_tenant_id) values ('zenithco', $1), ('barclays', $1), ('amazon', $1) on conflict do nothing", [other]);
  // A number another business answers on, and a shared platform number nobody was given.
  await db("insert into messaging.reply_numbers(number, country, tenant_id, partner_ids) values ('447700900124', 'GB', $1, array[gen_random_uuid()]), ('447700900125', 'GB', null, array[gen_random_uuid()]) on conflict do nothing", [other]);
});

describe("open sender names: isolation first", () => {
  it("still refuses another business's protected name and its look-alikes, but not the owner's own", async () => {
    expect(await problem("ZenithCo")).toBe("protected");
    expect(await problem("Zen1thC0")).toBe("protected");
    expect(await problem("ZenithCo NG")).toBe("protected");
    const otherOwner = await makeUser(other, "owner");
    expect(await problem("ZenithCo", other, otherOwner)).toBeNull();
  });
  it("sees through the capital-I, digit-1 and other digit tricks (S-415)", async () => {
    for (const n of ["Barclays", "BarcIays", "BARC1AYS", "Barciays", "Ama2on", "AMAZ0N UK"]) expect({ n, p: await problem(n) }).toEqual({ n, p: "protected" });
  });
  it("takes a phone number only when it is the business's own (S-416, S-418, S-419)", async () => {
    for (const n of ["447700900124", "07700900124", "00447700900124", "447700900125", "447700900199"]) expect({ n, p: await problem(n) }).toEqual({ n, p: "number" });
    await db("insert into messaging.reply_numbers(number, country, tenant_id, partner_ids) values ('447700900126', 'GB', $1, array[gen_random_uuid()]) on conflict do nothing", [t]);
    expect(await problem("447700900126")).toBeNull();
    const [s] = await db<{ id: string }>("insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, '447700900127', 'GB', 'approved') returning id", [t]);
    expect(s.id).toBeTruthy();
    expect(await problem("447700900127")).toBeNull();
    // A shared number given to this business under Sender IDs is its own too.
    await db("insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, '447700900125', 'GB', 'approved')", [t]);
    expect(await problem("447700900125")).toBeNull();
  });
  it("lets the app ask only about its own business, never on another's behalf (S-420)", async () => {
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select messaging.sender_protected($1, 'ZenithCo')", [other])))
      .rejects.toThrow(/permission denied/);
  });
  it("never lets a business read the protected list itself", async () => {
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.protected_senders"))).resolves.toMatchObject({ rowCount: 0 });
  });
});

describe("open sender names: behaviour", () => {
  it("makes a draft under a name nobody approved, and says what to change for a bad one", async () => {
    process.env.SMS_TEXT_KEY ??= Buffer.alloc(32, 7).toString("base64");
    const r = await M.createCampaign(owner, meta, { name: "Launch", sender: "FreshBrand", class: "marketing", text: "Hello" });
    expect(r.ok).toBe(true);
    const bad = await M.createCampaign(owner, meta, { name: "Launch", sender: "Info", class: "marketing", text: "Hello" });
    expect(bad).toMatchObject({ ok: false, field: "sender", error: M.SENDER_PROBLEMS.generic });
    expect(await problem("Twelve-Lettr")).toBe("format");
    expect(await problem("12")).toBe("format");
    // Numbers only when they are the business's own (owner, 22 Dec 2026, S-416).
    expect(await problem("123")).toBe("number");
  });
  it("gives the same look-alike key and generic answer as the app", async () => {
    const rows = await db<{ name: string; key: string; generic: boolean }>(
      "select n name, messaging.sender_key(n) key, messaging.sender_generic(n) generic from unnest($1::text[]) n", [NAMES]);
    for (const r of rows) {
      expect({ name: r.name, key: r.key }).toEqual({ name: r.name, key: senderKey(r.name) });
      expect({ name: r.name, generic: r.generic }).toEqual({ name: r.name, generic: genericSenderProblem(r.name) !== null });
    }
  });
});
