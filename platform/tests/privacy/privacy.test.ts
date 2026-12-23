import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as P from "@/platform/privacy";
import "../../../app/console/privacy/erasers"; // plugs each module's part of a deletion into privacy, as the console does
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import { mockModel } from "@/platform/ai/adapters/mock";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withAnonymous, withPlatform, withTenant } from "@/shared/db/tenant";
import { hashSubject, maskEmail, maskPhone, normalizeEmail, normalizePhone } from "@/platform/privacy/subject";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.21", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: { ok: true; data?: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data as T; };
const credits = async (t: string) => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;
const KWAME = "kwame@ironbridge.example"; // a mock person no other test file reveals, so the shared list doesn't leak into them

let a: string, b: string, c: string;
let admin: Actor, ownerA: Actor, repA: Actor, mktA: Actor, ownerB: Actor, repB: Actor, repC: Actor;

async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [id]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  return id;
}
/** Finds Kwame Asante through search for this rep's business (each business caches its own copy). */
async function kwame(rep: Actor) {
  const co = ok(await S.searchCompanies(rep, { industry: "Freight & logistics", location: "Fort Worth, TX" })).find((x) => x.name === "Ironbridge Logistics")!;
  return ok(await S.companyDetail(rep, co.id))!.people.find((p) => p.name === "Kwame Asante")!.id;
}
/** A lead with history, a list entry, a do-not-contact entry and an AI draft, all about one person, in one business. */
async function personEverywhere(tenant: string, ownerId: string, email: string, phone: string | null) {
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Erase Co','Dental clinics') returning id", [tenant, "e-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, email, phone, verified) values ($1,$2,$3,'Pat Doe',$4,$5,true) returning id", [tenant, co, "p-" + tag, email, phone]))[0].id;
  const lead = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [tenant, ct, co, ownerId]))[0].id;
  await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, notes) values ($1,$2,$3,'call','Pat said call back')", [tenant, lead, ownerId]);
  const list = (await db<{ id: string }>("insert into sales.lists(tenant_id, name) values ($1,$2) returning id", [tenant, "List " + tag]))[0].id;
  await db("insert into sales.list_members(tenant_id, list_id, company_id, contact_id) values ($1,$2,$3,$4)", [tenant, list, co, ct]);
  await db("insert into sales.suppressions(tenant_id, value) values ($1,$2) on conflict do nothing", [tenant, email.toUpperCase()]);
  await db("insert into ai.suggestions(tenant_id, lead_id, user_id, kind, content, engine) values ($1,$2,$3,'brief','{}','demo')", [tenant, lead, ownerId]);
  return { co, ct, lead };
}

afterEach(() => AI.setModelForTests(null));
// The opt-out list is shared by design, so take this file's entries off it for the test files that run after.
afterAll(async () => { await asOwner("delete from privacy.opt_outs"); });

beforeAll(async () => {
  await seedPriceBook();
  for (const k of ["TheirStack", "Apollo"]) await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'contacts') on conflict do nothing", [k]);
  a = await business("Alpha Dental Sales");
  b = await business("Beta Growth");
  c = await business("Gamma Reach");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  ownerA = { userId: await makeUser(a, "owner"), tenantId: a, role: "owner" };
  repA = { userId: await makeUser(a, "sales"), tenantId: a, role: "sales" };
  mktA = { userId: await makeUser(a, "marketing_lead"), tenantId: a, role: "marketing_lead" };
  ownerB = { userId: await makeUser(b, "owner"), tenantId: b, role: "owner" };
  repB = { userId: await makeUser(b, "sales"), tenantId: b, role: "sales" };
  repC = { userId: await makeUser(c, "sales"), tenantId: c, role: "sales" };
});

describe("who someone is, without keeping who they are", () => {
  it("matches the same person however they type it, and never shows the whole value", () => {
    const MARIA = "maria.lopez@brightsmile.example";
    expect(normalizeEmail("  Maria.Lopez@BrightSmile.Example ")).toBe(MARIA);
    expect(normalizePhone("+1 (512) 555-0100")).toBe("5125550100");
    expect(normalizePhone("512.555.0100")).toBe("5125550100");
    expect(hashSubject("email", " MARIA.lopez@brightsmile.example")).toBe(hashSubject("email", MARIA));
    expect(hashSubject("email", KWAME)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSubject("phone", "+1 512 555 0100")).not.toBe(hashSubject("email", "+1 512 555 0100"));
    expect(maskEmail(MARIA)).toBe("ma•••@brightsmile.example");
    expect(maskEmail(MARIA)).not.toContain("lopez");
    expect(maskPhone("+1 512 555 0100")).toBe("••• 0100");
  });
});

describe("permissions (server side)", () => {
  it("keeps the shared list and deletion work to the super admin", async () => {
    for (const who of [ownerA, repA, mktA]) {
      await expect(P.optOutList(who)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(P.deletionRequests(who)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(P.addOptOut(who, meta, { value: "x@y.example", note: "" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(P.removeOptOut(who, meta, { id: randomUUID(), reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(P.logDeletionRequest(who, meta, { email: "x@y.example", channel: "email", note: "" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(P.completeDeletion(who, meta, { id: randomUUID(), typed: "x@y.example" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(P.cancelDeletion(who, meta, { id: randomUUID(), reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  it("lets only the owner pass on a deletion request, and only salespeople and the owner mark an opt-out", async () => {
    await expect(P.requestDeletion(repA, meta, { email: "x@y.example", note: "" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(P.requestDeletion(mktA, meta, { email: "x@y.example", note: "" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(P.myDeletionRequests(repA)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.markOptedOut(mktA, meta, { leadId: randomUUID() })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(P.addOptOut(admin, meta, { value: "x@y.example", note: "" })).resolves.toMatchObject({ ok: true });
  });
});

describe("tenant isolation", () => {
  it("a business can't read the shared list, or add to it except through the opt-out function", async () => {
    await P.addOptOut(admin, meta, { value: "isolation@one.example", note: "" });
    const asA = { tenantId: a, userId: ownerA.userId, role: "owner" as const };
    expect((await withTenant(asA, (q) => q.query("select * from privacy.opt_outs"))).rowCount).toBe(0);
    expect((await withAnonymous((q) => q.query("select * from privacy.opt_outs"))).rowCount).toBe(0);
    await expect(withTenant(asA, (q) => q.query("insert into privacy.opt_outs(kind, hash, masked, source) values ('email', repeat('a', 64), 'x', 'business')"))).rejects.toThrow(/row-level security/);
    expect((await withTenant(asA, (q) => q.query("delete from privacy.opt_outs"))).rowCount).toBe(0);
  });

  it("an owner sees only their own business's deletion requests and can't close them", async () => {
    ok(await P.requestDeletion(ownerA, meta, { email: "own.request@client.example", note: "Asked on the phone" }));
    ok(await P.requestDeletion(ownerB, meta, { email: "b.request@client.example", note: "" }));
    const mine = ok(await P.myDeletionRequests(ownerA));
    expect(mine.map((r) => r.masked)).toContain("ow•••@client.example");
    expect(mine.map((r) => r.masked)).not.toContain("b.•••@client.example");
    expect(JSON.stringify(mine)).not.toContain("own.request@client.example");
    const asA = { tenantId: a, userId: ownerA.userId, role: "owner" as const };
    const rows = await withTenant(asA, (q) => q.query("select tenant_id from privacy.deletion_requests"));
    expect(new Set(rows.rows.map((r) => r.tenant_id))).toEqual(new Set([a]));
    expect((await withTenant(asA, (q) => q.query("update privacy.deletion_requests set status = 'done'"))).rowCount).toBe(0);
    await expect(withTenant(asA, (q) => q.query("insert into privacy.deletion_requests(tenant_id, hashes, masked, channel) values ($1, array[repeat('b',64)], 'x', 'business')", [b]))).rejects.toThrow(/row-level security/);
    expect((await withAnonymous((q) => q.query("select * from privacy.deletion_requests"))).rowCount).toBe(0);
  });
});

describe("one opt-out list for every business", () => {
  let leadA: string;
  it("a rep marks a lead as opted out, and the lead says so", async () => {
    const id = await kwame(repA);
    ok(await S.revealContact(repA, meta, { contactId: id }));
    leadA = ok(await S.createLead(repA, meta, { contactId: id })).leadId;
    expect(ok(await S.markOptedOut(repA, meta, { leadId: leadA }))).toBeUndefined();
    const d = ok(await S.leadDetail(repA, leadA))!;
    expect(d.optedOut).toBe(true);
    const audit = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where tenant_id = $1 and action = 'lead.opted_out'", [a]);
    expect(audit.length).toBe(1);
    expect(JSON.stringify(audit)).not.toContain(KWAME);
    expect((await db("select * from privacy.opt_outs where hash = $1", [hashSubject("email", KWAME)])).length).toBe(1);
    expect(await S.markOptedOut(repA, meta, { leadId: leadA })).toMatchObject({ ok: true, message: expect.stringContaining("already") });
  });

  it("another rep in the business can't mark someone else's lead", async () => {
    const rep2 = { userId: await makeUser(a, "sales"), tenantId: a, role: "sales" as const };
    expect(await S.markOptedOut(rep2, meta, { leadId: leadA })).toEqual({ ok: false, error: "That lead no longer exists." });
  });

  it("a different business can't get their details or charge for them", async () => {
    const id = await kwame(repB);
    const before = await credits(b);
    const r = ok(await S.revealContact(repB, meta, { contactId: id }));
    expect(r).toMatchObject({ email: null, phone: null, verified: false, charged: 0 });
    expect(await credits(b)).toBe(before);
    const stored = await db<{ email: string | null; phone: string | null }>("select email, phone from sales.contacts where id = $1", [id]);
    expect(stored[0]).toEqual({ email: null, phone: null });
  });

  it("the assistant won't draft or approve emails to someone who opted out", async () => {
    AI.setModelForTests(mockModel);
    const r = await AI.draftFollowUp(repA, meta, { leadId: leadA });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("opted out") });
  });

  it("the person can opt out themselves from the public page, without signing in", async () => {
    const r = await P.publicOptOut({ email: "Someone.Public@Example.org", deleteToo: false }, meta);
    expect(r).toEqual({ ok: true });
    expect((await db("select source, tenant_id from privacy.opt_outs where hash = $1", [hashSubject("email", "someone.public@example.org")]))[0]).toEqual({ source: "person", tenant_id: null });
    expect(await P.publicOptOut({ email: "not an email", deleteToo: false }, meta)).toEqual({ ok: false, error: "Enter your email, like name@company.com." });
  });

  it("a public deletion request is due in 30 days and lands in the console", async () => {
    ok(await P.publicOptOut({ email: "delete.me@example.org", deleteToo: true }, { ...meta, ip: "198.51.100.4" }));
    const list = ok(await P.deletionRequests(admin));
    const r = list.find((x) => x.masked === "de•••@example.org")!;
    expect(r).toMatchObject({ channel: "web", status: "open", contact: "delete.me@example.org" });
    expect(Math.round((r.dueAt.getTime() - r.receivedAt.getTime()) / 86400000)).toBe(30);
    // asking twice doesn't open a second request
    ok(await P.publicOptOut({ email: "delete.me@example.org", deleteToo: true }, { ...meta, ip: "198.51.100.4" }));
    expect(ok(await P.deletionRequests(admin)).filter((x) => x.masked === "de•••@example.org").length).toBe(1);
  });

  it("limits how often one network address can use the public page", async () => {
    const ip = "192.0.2.77";
    for (let i = 0; i < 10; i++) ok(await P.publicOptOut({ email: `flood${i}@example.org`, deleteToo: false }, { ...meta, ip }));
    expect(await P.publicOptOut({ email: "flood-more@example.org", deleteToo: false }, { ...meta, ip })).toEqual({ ok: false, error: "Too many requests from this network. Try again in an hour." });
  });

  it("an owner's do-not-contact entry for someone who opted out goes on the shared list too (domains stay their own)", async () => {
    ok(await S.addSuppression(ownerA, meta, { value: "Stop.Please@Client.example", reason: "Replied stop", optedOut: true }));
    ok(await S.addSuppression(ownerA, meta, { value: "competitor.example", reason: "Competitor", optedOut: true }));
    ok(await S.addSuppression(ownerA, meta, { value: "just.ours@client.example", reason: "Existing customer", optedOut: false }));
    const rows = await db<{ source: string; tenant_id: string }>("select source, tenant_id from privacy.opt_outs where hash = any($1)",
      [[hashSubject("email", "stop.please@client.example"), hashSubject("email", "just.ours@client.example")]]);
    expect(rows).toEqual([{ source: "business", tenant_id: a }]);
  });

  it("the super admin can lift an opt-out with a reason, and it's audited", async () => {
    ok(await P.addOptOut(admin, meta, { value: "+1 512 555 0199", note: "Asked by phone" }));
    const row = ok(await P.optOutList(admin)).find((x) => x.masked === "••• 0199")!;
    expect(row).toMatchObject({ kind: "phone", source: "console" });
    expect(await P.removeOptOut(admin, meta, { id: row.id, reason: "" })).toMatchObject({ ok: false });
    ok(await P.removeOptOut(admin, meta, { id: row.id, reason: "They asked to hear from us again, in writing" }));
    expect(ok(await P.optOutList(admin)).find((x) => x.id === row.id)).toBeUndefined();
    expect((await db("select * from platform.audit_log where action = 'privacy.opt_out_removed' and target_id = $1", [row.id])).length).toBe(1);
  });
});

describe("deleting someone's data on request", () => {
  const PAT = "pat.doe@erase.example";
  let inA: Awaited<ReturnType<typeof personEverywhere>>, inB: Awaited<ReturnType<typeof personEverywhere>>, keep: Awaited<ReturnType<typeof personEverywhere>>;
  let reqId: string;

  beforeAll(async () => {
    inA = await personEverywhere(a, ownerA.userId, PAT, null);
    inB = await personEverywhere(b, ownerB.userId, "someone@else.example", "+1 (415) 555-0123"); // matched by phone
    keep = await personEverywhere(c, repC.userId, "keep.me@erase.example", null);
  });

  it("logs a request with a 30-day deadline", async () => {
    expect(await P.logDeletionRequest(admin, meta, { email: "", phone: "", channel: "email", note: "" })).toMatchObject({ ok: false });
    reqId = ok(await P.logDeletionRequest(admin, meta, { email: PAT, phone: "415-555-0123", channel: "email", note: "Emailed privacy@" })).id;
    const r = ok(await P.deletionRequests(admin)).find((x) => x.id === reqId)!;
    expect(r.masked).toBe("pa•••@erase.example · ••• 0123");
    expect(r.matches).toEqual({ businesses: 2, people: 2 });
  });

  it("deletes the person's stored provider records too", async () => {
    await db(`insert into integrations.records(tenant_id, kind, source, external_id, data, email_hash) values ($1, 'contact', 'apollo', 'erase-1', '{}', $2)`, [a, hashSubject("email", PAT)]);
    await db(`insert into integrations.records(tenant_id, kind, source, external_id, data, email_hash) values ($1, 'contact', 'apollo', 'keep-1', '{}', $2)`, [c, hashSubject("email", "keep.me@erase.example")]);
  });

  it("won't delete until the email is typed exactly", async () => {
    expect(await P.completeDeletion(admin, meta, { id: reqId, typed: "pat@erase.example" })).toMatchObject({ ok: false, error: expect.stringContaining("Type") });
    expect((await db("select 1 from sales.contacts where id = $1", [inA.ct])).length).toBe(1);
  });

  it("deletes the person from every business, keeps everyone else, and blocks them from coming back", async () => {
    const r = ok(await P.completeDeletion(admin, meta, { id: reqId, typed: ` ${PAT.toUpperCase()} ` }));
    expect(r).toEqual({ businesses: 2, people: 2, leads: 2 });
    for (const x of [inA, inB]) {
      expect(await db("select 1 from sales.contacts where id = $1", [x.ct])).toEqual([]);
      expect(await db("select 1 from sales.leads where id = $1", [x.lead])).toEqual([]);
      expect(await db("select 1 from sales.activities where lead_id = $1", [x.lead])).toEqual([]);
      expect(await db("select 1 from sales.list_members where contact_id = $1", [x.ct])).toEqual([]);
      expect(await db("select 1 from ai.suggestions where lead_id = $1", [x.lead])).toEqual([]);
    }
    expect(await db("select 1 from sales.suppressions where tenant_id = $1 and lower(value::text) = $2", [a, PAT])).toEqual([]);
    expect((await db("select 1 from sales.contacts where id = $1", [keep.ct])).length).toBe(1);
    expect((await db("select 1 from sales.leads where id = $1", [keep.lead])).length).toBe(1);
    expect(await db("select 1 from integrations.records where external_id = 'erase-1'")).toEqual([]);
    expect((await db("select 1 from integrations.records where external_id = 'keep-1'")).length).toBe(1);
    const blocked = await db<{ source: string }>("select source from privacy.opt_outs where hash = any($1)", [[hashSubject("email", PAT), hashSubject("phone", "415-555-0123")]]);
    expect(blocked.map((x) => x.source).sort()).toEqual(["deletion", "deletion"]);
  });

  it("closes the request, forgets the plain email, and audits it in each business without personal data", async () => {
    const row = (await db<{ status: string; email: string | null; phone: string | null; result: Record<string, number> }>("select status, email, phone, result from privacy.deletion_requests where id = $1", [reqId]))[0];
    expect(row).toMatchObject({ status: "done", email: null, phone: null, result: { businesses: 2, people: 2, leads: 2 } });
    const logs = await db<{ tenant_id: string | null; metadata: unknown }>("select tenant_id, metadata from platform.audit_log where action = 'privacy.deletion_completed' and target_id = $1", [reqId]);
    expect(new Set(logs.map((l) => l.tenant_id))).toEqual(new Set([null, a, b]));
    expect(JSON.stringify(logs)).not.toMatch(/pat\.doe|5550123/);
    expect(await P.completeDeletion(admin, meta, { id: reqId, typed: PAT })).toMatchObject({ ok: false, error: "That request is already closed." });
  });

  it("can cancel a request with a reason, which also forgets the plain email", async () => {
    const id = ok(await P.logDeletionRequest(admin, meta, { email: "wrong.person@x.example", channel: "phone", note: "" })).id;
    expect(await P.cancelDeletion(admin, meta, { id, reason: "" })).toMatchObject({ ok: false });
    ok(await P.cancelDeletion(admin, meta, { id, reason: "Couldn't verify who asked" }));
    expect((await db("select status, email from privacy.deletion_requests where id = $1", [id]))[0]).toEqual({ status: "cancelled", email: null });
  });
});

describe("the 30-day deadline", () => {
  it("raises one alert when a request is close to due, and a high one when it's late", async () => {
    const soon = ok(await P.logDeletionRequest(admin, meta, { email: "soon@deadline.example", channel: "email", note: "" })).id;
    const late = ok(await P.logDeletionRequest(admin, meta, { email: "late@deadline.example", channel: "email", note: "" })).id;
    await asOwner("update privacy.deletion_requests set due_at = now() + interval '3 days' where id = $1", [soon]);
    await asOwner("update privacy.deletion_requests set due_at = now() - interval '1 day' where id = $1", [late]);
    await P.checkDeadlines();
    await P.checkDeadlines();
    const alerts = await db<{ severity: string; detail: { ref: string } }>("select severity, detail from admin.security_alerts where kind = 'privacy_deadline' and detail->>'ref' in ($1, $2)", [`${soon}:soon`, `${late}:late`]);
    expect(alerts.map((x) => x.severity).sort()).toEqual(["high", "medium"]);
    expect(JSON.stringify(alerts)).not.toContain("deadline.example");
  });
});
