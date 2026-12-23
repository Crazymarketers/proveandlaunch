import { describe, it, expect, beforeAll } from "vitest";
import { randomInt, randomUUID } from "node:crypto";
import * as Sales from "@/products/launch/sales";
import { hashSubject } from "@/platform/privacy";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * Bring your own leads: pasted rows become leads owned by the importer. Isolation and permissions first, then opt-outs,
 * duplicates, ad attribution and the parsing rules.
 */
const meta = { ip: "203.0.113.61", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = (r: { ok: boolean; error?: string }): string => { if (r.ok) throw new Error("expected a refusal"); return r.error!; };
const tag = () => randomUUID().slice(0, 6);

let t: string, o: string, owner: Actor, rep: Actor, lead: Actor, otherOwner: Actor;

beforeAll(async () => {
  t = await makeTenant("Import Co " + tag());
  o = await makeTenant("Other Import Co " + tag());
  for (const id of [t, o]) await db("insert into billing.accounts(tenant_id) values ($1) on conflict do nothing", [id]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  lead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  otherOwner = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
});

describe("isolation and permissions", () => {
  it("imported leads belong to the importer's business only", async () => {
    const x = tag();
    const r = ok(await Sales.importLeads(rep, meta, { text: `Name,Email,Company\nAda ${x},ada.${x}@clinic.test,Smile Clinic` }));
    expect(r.created).toBe(1);
    const mine = await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, async (q) => (await q.query("select owner_id from sales.leads where id = $1", [r.leadIds[0]])).rows);
    expect(mine).toEqual([{ owner_id: rep.userId }]);
    const theirs = await withTenant({ tenantId: o, userId: otherOwner.userId, role: "owner" }, async (q) => (await q.query("select 1 from sales.leads where id = $1", [r.leadIds[0]])).rows);
    expect(theirs).toEqual([]);
  });

  it("the marketing department can't import leads (sales work is not theirs)", async () => {
    await expect(Sales.importLeads(lead, meta, { text: "Name,Email\nA,a@b.test" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("only the owner can tie leads to an ad", async () => {
    expect(err(await Sales.importLeads(rep, meta, { text: "Name,Email\nA,a@b.test", source: "ads", experimentId: randomUUID() }))).toMatch(/owner/);
    expect(err(await Sales.importLeads(owner, meta, { text: "Name,Email\nA,a@b.test", source: "ads" }))).toMatch(/Choose the ad/);
  });

  it("is audited with counts only, never names or contact details", async () => {
    const x = tag();
    ok(await Sales.importLeads(owner, meta, { text: `Name,Email\nGrace ${x},grace.${x}@harbor.test` }));
    const rows = await db<{ metadata: unknown }>("select metadata from platform.audit_log where tenant_id = $1 and action = 'leads.imported' order by id desc limit 1", [t]);
    expect(JSON.stringify(rows)).not.toContain(x);
    expect(rows[0].metadata).toMatchObject({ created: 1 });
  });
});

describe("who gets skipped", () => {
  it("skips people on the shared opt-out list and the business's do-not-contact list, without storing them", async () => {
    const x = tag();
    await db("insert into privacy.opt_outs(kind, hash, masked, source) values ('email', $1, 'o•••@out.test', 'console')", [hashSubject("email", `opted.${x}@out.test`)]);
    await db("insert into sales.suppressions(tenant_id, value) values ($1, $2)", [t, `blocked-${x}.test`]);
    const r = ok(await Sales.importLeads(owner, meta, { text: `Name,Email\nOpted ${x},opted.${x}@out.test\nBlocked ${x},someone@blocked-${x}.test\nFine ${x},fine.${x}@ok.test` }));
    expect(r).toMatchObject({ created: 1, skipped: { optedOut: 2 } });
    expect(await db("select 1 from sales.contacts where tenant_id = $1 and (email = $2 or email like $3)", [t, `opted.${x}@out.test`, `%blocked-${x}%`])).toEqual([]);
  });

  it("skips duplicates in the paste and people who are already leads", async () => {
    const x = tag();
    const text = `Name,Email,Phone\nSam ${x},sam.${x}@dup.test,\nSam again,SAM.${x}@dup.test,\nPat ${x},,+1 512 555 ${x.replace(/\D/g, "").padEnd(4, "1").slice(0, 4)}`;
    expect(ok(await Sales.importLeads(owner, meta, { text }))).toMatchObject({ created: 2, skipped: { duplicate: 1 } });
    expect(ok(await Sales.importLeads(owner, meta, { text }))).toMatchObject({ created: 0, skipped: { alreadyLead: 2, duplicate: 1 } });
  });
});

describe("imported people stay the business's own", () => {
  it("revealing an imported person's email costs nothing and never asks a data provider", async () => {
    const x = tag();
    const r = ok(await Sales.importLeads(owner, meta, { text: `Name,Email\nMo ${x},mo.${x}@own.test` }));
    const [c] = await db<{ contact_id: string }>("select contact_id from sales.leads where id = $1", [r.leadIds[0]]);
    const before = await db<{ n: number }>("select count(*)::int n from integrations.provider_calls where tenant_id = $1", [t]);
    const v = ok(await Sales.revealContact(owner, meta, { contactId: c.contact_id }));
    expect(v).toMatchObject({ email: `mo.${x}@own.test`, charged: 0 });
    expect(await db<{ n: number }>("select count(*)::int n from integrations.provider_calls where tenant_id = $1", [t])).toEqual(before);
  });
});

describe("leads from an ad", () => {
  it("carry the ad's experiment, so their outcomes reach Learning", async () => {
    const x = tag(), experimentId = randomUUID();
    const r = ok(await Sales.importLeads(owner, meta, { text: `Name,Email\nLee ${x},lee.${x}@adlead.test`, source: "ads", experimentId }));
    expect(await db("select source, experiment_id from sales.leads where id = $1", [r.leadIds[0]])).toEqual([{ source: "ads", experiment_id: experimentId }]);
  });
});

describe("reading the paste", () => {
  it("maps columns by their names, in any order, with first and last name", () => {
    const p = Sales.parsePeople("Company;x,Email Address,First Name,Last Name,Job Title\n\"Acme, Inc\",JO@ACME.TEST,Jo,Bloggs,Owner".replace("Company;x", "Company"));
    expect(p).toEqual([{ name: "Jo Bloggs", email: "jo@acme.test", phone: null, company: "Acme, Inc", title: "Owner", website: null }]);
  });

  it("strips spreadsheet formulas and uses the email's domain when there's no company", () => {
    const [p] = Sales.parsePeople("Name\tEmail\n=HYPERLINK(\"x\")\tpat@corner.test");
    expect(p.name.startsWith("=")).toBe(false);
    expect(p.company).toBe("corner.test");
  });

  it("strips a formula hidden behind a control character (security review 2026-12-07)", () => {
    const [p] = Sales.parsePeople("Name,Email,Company\n\u0001=HYPERLINK(\"x\"),pat@corner.test,\u0007+cmd");
    expect(p.name.startsWith("=")).toBe(false);
    expect(p.company.startsWith("+")).toBe(false);
  });

  it("refuses rows it can't use, naming the row", () => {
    expect(() => Sales.parsePeople("Email\na@b.test")).toThrow(/Name column/);
    expect(() => Sales.parsePeople("Name,Company\nA,B")).toThrow(/Email or Phone/);
    expect(() => Sales.parsePeople("Name,Email\nA,not-an-email")).toThrow(/Row 2/);
    expect(() => Sales.parsePeople("Name,Email\n,a@b.test")).toThrow(/Row 2 has no name/);
    expect(() => Sales.parsePeople("Name,Email,Phone\nA,,12")).toThrow(/7 to 15 digits/);
    expect(() => Sales.parsePeople("Name,Email\n" + Array.from({ length: Sales.MAX_IMPORT_ROWS + 1 }, (_, i) => `P${i},p${i}@x.test`).join("\n"))).toThrow(/up to 500/);
  });
});

describe("speed (speed sweep 2026-12-07)", () => {
  it("imports 500 people in a handful of queries, not several per person", async () => {
    const { Client } = await import("pg");
    const real = Client.prototype.query;
    let n = 0;
    Client.prototype.query = function (this: unknown, ...a: unknown[]) { n++; return (real as (...x: unknown[]) => unknown).apply(this, a); } as typeof real;
    try {
      const x = tag();
      const rows = Array.from({ length: 500 }, (_, i) => `Person ${i} ${x},p${i}.${x}@bulk${i % 20}.test,+1555${String(i).padStart(7, "0")},Bulk ${i % 20}`);
      const r = ok(await Sales.importLeads(owner, meta, { text: `Name,Email,Phone,Company\n${rows.join("\n")}` }));
      expect(r.created).toBe(500);
      expect(new Set(r.leadIds).size).toBe(500);
      expect(n).toBeLessThan(40);
    } finally { Client.prototype.query = real; }
  });

  it("still finds an existing contact by phone and makes one lead for two rows that match it", async () => {
    const x = tag();
    // A random number with exchange 200–999. The old one was built from the tag's hex digits, so whenever those were all
    // letters it became +1 555 000 0000, the same last ten digits as the bulk test's first row (+1555 0000000), and the
    // first import found an "existing" contact and made no lead (about 1 run in 20).
    const exch = String(randomInt(200, 1000)), line = String(randomInt(0, 10_000)).padStart(4, "0");
    const first = ok(await Sales.importLeads(owner, meta, { text: `Name,Phone\nPhone Only ${x},+1 555 ${exch} ${line}` }));
    expect(first.created).toBe(1);
    const again = ok(await Sales.importLeads(owner, meta, { text: `Name,Phone\nPhone Again ${x},555${exch}${line}` }));
    expect(again.created).toBe(0);
    expect(again.skipped.alreadyLead).toBe(1);
  });
});
