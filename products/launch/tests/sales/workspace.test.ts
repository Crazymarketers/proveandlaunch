import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { setMockProspectsDown } from "@/platform/integrations/adapters/mock-prospects";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const events = async (t: string, type: string) => db<{ payload: Record<string, unknown> }>("select payload from platform.events_outbox where tenant_id = $1 and type = $2 order by id", [t, type]);
const audits = async (t: string, action: string) => db("select * from platform.audit_log where tenant_id = $1 and action = $2", [t, action]);
const credits = async (t: string) => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;

let t: string, owner: Actor, rep: Actor, rep2: Actor, mkt: Actor, outsider: Actor;

async function business(label: string, opening = 100) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, $2, 'seed', 'opening')", [id, opening]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  return id;
}
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

beforeAll(async () => {
  await seedPriceBook();
  for (const k of ["TheirStack", "Apollo"]) await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'contacts') on conflict do nothing", [k]);
  t = await business("Sunrise Sales");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  const o = await business("Elsewhere");
  outsider = { userId: await makeUser(o, "sales"), tenantId: o, role: "sales" };
});
afterEach(() => setMockProspectsDown(false));

describe("sales workspace permissions", () => {
  it("refuses anyone without the sales workspace, on the server", async () => {
    await expect(S.searchCompanies(mkt, { industry: "Dental clinics" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.dashboard(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.pipeline(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.saveSetup(rep, meta, { section: "outcomes", data: {} })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("prospect search and company detail", () => {
  it("caches what it finds and leaves out suppressed domains", async () => {
    await db("insert into sales.suppressions(tenant_id, value) values ($1, 'lakesidedental.example')", [t]);
    const rows = ok(await S.searchCompanies(rep, { industry: "Dental clinics", location: "TX" }));
    expect(rows.map((r) => r.name)).toContain("Bright Smile Dental");
    expect(rows.map((r) => r.name)).not.toContain("Lakeside Family Dental");
    expect(rows[0].id).toMatch(/^[0-9a-f-]{36}$/);
    const again = ok(await S.searchCompanies(rep, { industry: "Dental clinics", location: "TX" }));
    expect(again.map((r) => r.id)).toEqual(rows.map((r) => r.id));
    expect(JSON.stringify(rows)).not.toMatch(/TheirStack|Apollo|Lusha/);
  });

  it("costs the same few database calls however many companies come back", async () => {
    const count = async (f: Parameters<typeof S.searchCompanies>[1]) => {
      const spy = vi.spyOn(pg.Client.prototype, "query");
      try { const rows = ok(await S.searchCompanies(rep, f)); return { rows: rows.length, calls: spy.mock.calls.length }; } finally { spy.mockRestore(); }
    };
    const few = await count({ industry: "Dental clinics", location: "Austin, TX" });
    const many = await count({ industry: "Dental clinics" });
    expect(many.rows).toBeGreaterThan(few.rows);
    expect(many.calls).toBe(few.calls);
    expect(many.calls).toBeLessThanOrEqual(12);
  });

  it("says try again when the data source is down", async () => {
    setMockProspectsDown(true);
    expect(await S.searchCompanies(rep, { industry: "Software" })).toEqual({ ok: false, error: "We couldn’t reach the company data just now. Nothing was charged. Try again." });
  });

  it("refuses bad filters with a plain message", async () => {
    expect(await S.searchCompanies(rep, { industry: "Banks" } as never)).toEqual({ ok: false, error: "Pick an industry from the list.", field: "industry" });
  });

  it("loads people once, masked, then reuses the cache", async () => {
    const co = ok(await S.searchCompanies(rep, { industry: "Dental clinics", location: "Austin, TX" })).find((c) => c.name === "Bright Smile Dental")!;
    const d = ok(await S.companyDetail(rep, co.id));
    expect(d!.people.map((p) => p.name)).toEqual(["Dr. Maria Lopez", "Jenna Ruiz", "Dr. Paul Nguyen", "Laura Chen"]);
    expect(d!.people.every((p) => p.email === null && p.emailMasked!.includes("•••"))).toBe(true);
    const calls = async () => (await db<{ n: number }>("select count(*)::int n from integrations.provider_calls where tenant_id = $1 and operation = 'people'", [t]))[0].n;
    const before = await calls();
    await S.companyDetail(rep, co.id);
    expect(await calls()).toBe(before);
    expect(ok(await S.companyDetail(outsider, co.id))).toBeNull();
  });
});

describe("revealing contact details", () => {
  let maria: string, laura: string, coId: string;
  beforeAll(async () => {
    coId = ok(await S.searchCompanies(rep, { industry: "Dental clinics", location: "Austin, TX" })).find((c) => c.name === "Bright Smile Dental")!.id;
    const d = ok(await S.companyDetail(rep, coId))!;
    maria = d.people.find((p) => p.name === "Dr. Maria Lopez")!.id;
    laura = d.people.find((p) => p.name === "Laura Chen")!.id;
  });

  it("charges one lookup, audits it, and only once", async () => {
    const before = await credits(t);
    const r = ok(await S.revealContact(rep, meta, { contactId: maria }));
    expect(r).toMatchObject({ email: "maria.lopez@brightsmile.example", verified: true, charged: 2 });
    expect(await credits(t)).toBe(before - 2);
    expect((await audits(t, "prospect.revealed")).length).toBe(1);
    expect(ok(await S.revealContact(rep, meta, { contactId: maria }))).toMatchObject({ charged: 0 });
    expect(await credits(t)).toBe(before - 2);
  });

  it("charges nothing when nothing verified comes back", async () => {
    const before = await credits(t);
    expect(ok(await S.revealContact(rep, meta, { contactId: laura }))).toMatchObject({ email: null, verified: false, charged: 0 });
    expect(await credits(t)).toBe(before);
  });

  it("records in the lookup ledger only what the business was actually charged", async () => {
    const shop = await business("Ledger Check");
    const r: Actor = { userId: await makeUser(shop, "sales"), tenantId: shop, role: "sales" };
    await db("insert into sales.suppressions(tenant_id, value) values ($1, 'maria.lopez@brightsmile.example')", [shop]);
    const co = ok(await S.searchCompanies(r, { industry: "Dental clinics", location: "Austin, TX" })).find((c) => c.name === "Bright Smile Dental")!;
    const p = ok(await S.companyDetail(r, co.id))!.people.find((x) => x.name === "Dr. Maria Lopez")!;
    expect(ok(await S.revealContact(r, meta, { contactId: p.id }))).toMatchObject({ charged: 0 });
    expect((await db<{ c: number }>("select coalesce(sum(credits_charged),0)::int c from integrations.lookup_ledger where tenant_id = $1", [shop]))[0].c).toBe(0);
  });

  it("can't reveal another business's contact", async () => {
    expect(await S.revealContact(outsider, meta, { contactId: maria })).toEqual({ ok: false, error: "That person isn’t in your prospects." });
  });

  it("tells the salesperson what a reveal costs before they click, without showing the balance", async () => {
    const cost = ok(await S.revealCost(rep));
    expect(cost).toEqual({ credits: 2, phoneCredits: 15, blocked: null, phoneBlocked: null });
    expect(JSON.stringify(cost)).not.toMatch(/balance|TheirStack|Apollo|Lusha/i);
    await expect(S.revealCost(mkt)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("says up front when reveals are paused", async () => {
    const poor = await business("Empty Wallet", 1);
    const r: Actor = { userId: await makeUser(poor, "sales"), tenantId: poor, role: "sales" };
    const out = "Your business is out of credits. Ask your owner to top up.";
    expect(ok(await S.revealCost(r))).toEqual({ credits: 2, phoneCredits: 15, blocked: out, phoneBlocked: out });
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 50, 'seed', 'opening')", [poor]);
    expect(ok(await S.revealCost(r))).toMatchObject({ blocked: null, phoneBlocked: null });
    await db("update billing.accounts set payment_failed_at = now() - interval '8 days' where tenant_id = $1", [poor]);
    expect(ok(await S.revealCost(r)).blocked).toBe("Your business’s account is read-only because a payment is overdue. Ask your owner to update the card. Your work is safe.");
  });

  it("stops when the business is out of credits or a payment is overdue", async () => {
    const poor = await business("Tight Budget", 1);
    const r: Actor = { userId: await makeUser(poor, "sales"), tenantId: poor, role: "sales" };
    const c = ok(await S.searchCompanies(r, { industry: "Software", location: "Dallas, TX" }))[0];
    const p = ok(await S.companyDetail(r, c.id))!.people[0];
    expect(await S.revealContact(r, meta, { contactId: p.id })).toEqual({ ok: false, error: "Your business is out of credits. Ask your owner to top up." });
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 50, 'seed', 'opening')", [poor]);
    await db("update billing.accounts set payment_failed_at = now() - interval '8 days' where tenant_id = $1", [poor]);
    expect(await S.revealContact(r, meta, { contactId: p.id })).toEqual({ ok: false, error: "Your business’s account is read-only because a payment is overdue. Ask your owner to update the card. Your work is safe." });
    await db("update billing.accounts set payment_failed_at = now() - interval '2 days' where tenant_id = $1", [poor]);
    expect((await S.revealContact(r, meta, { contactId: p.id })).ok).toBe(true);
  });
});

describe("lists, leads and activity", () => {
  let coId: string, contacts: string[], leadId: string;
  beforeAll(async () => {
    coId = ok(await S.searchCompanies(rep, { industry: "Dental clinics", location: "San Antonio, TX" }))[0].id;
    contacts = ok(await S.companyDetail(rep, coId))!.people.map((p) => p.id);
  });

  it("adds people to a new list once, with an event and an audit row", async () => {
    const r = ok(await S.addToList(rep, meta, { newList: "San Antonio dentists", contactIds: contacts }));
    ok(await S.addToList(rep, meta, { listId: r.listId, contactIds: contacts }));
    const lists = ok(await S.lists(rep));
    const l = lists.find((x) => x.id === r.listId)!;
    expect(l).toMatchObject({ name: "San Antonio dentists", people: 2 });
    expect((await events(t, "prospect_list.created")).at(-1)!.payload).toEqual({ listId: r.listId, size: 2 });
    expect((await audits(t, "prospect_list.created")).length).toBeGreaterThan(0);
    expect(await S.addToList(rep, meta, { newList: "san antonio DENTISTS", contactIds: contacts })).toEqual({ ok: false, error: "You already have a list with that name.", field: "newList" });
    expect(ok(await S.listMembers(outsider, r.listId))).toBeNull();
  });

  it("turns a person into my lead, once", async () => {
    leadId = ok(await S.createLead(rep, meta, { contactId: contacts[0] })).leadId;
    expect(await S.createLead(rep2, meta, { contactId: contacts[0] })).toEqual({ ok: false, error: "This person is already a lead." });
    expect((await events(t, "lead.created")).at(-1)!.payload).toEqual({ leadId, source: "search" });
  });

  it("only hands a lead to an active owner or salesperson (security review 2026-12-06)", async () => {
    const gone = await makeUser(t, "sales");
    await db("update identity.users set status = 'disabled' where id = $1", [gone]);
    for (const to of [mkt.userId, gone]) expect(await S.reassignLead(owner, meta, { leadId, to })).toMatchObject({ ok: false, error: "Pick someone on your team." });
    await expect(S.reassignLead(rep, meta, { leadId, to: rep2.userId })).rejects.toBeInstanceOf(ForbiddenError);
    ok(await S.reassignLead(owner, meta, { leadId, to: rep2.userId }));
    ok(await S.reassignLead(owner, meta, { leadId, to: rep.userId }));
  });

  it("keeps each salesperson to their own leads; the owner sees everyone's", async () => {
    expect(ok(await S.pipeline(rep)).leads.map((l) => l.id)).toContain(leadId);
    expect(ok(await S.pipeline(rep2)).leads.map((l) => l.id)).not.toContain(leadId);
    expect(ok(await S.pipeline(owner)).leads.map((l) => l.id)).toContain(leadId);
    expect(ok(await S.leadDetail(rep2, leadId))).toBeNull();
    expect(await S.logActivity(rep2, meta, { leadId, kind: "call", outcome: "interested", notes: "" })).toEqual({ ok: false, error: "That lead no longer exists." });
    expect(ok(await S.leadDetail(outsider, leadId))).toBeNull();
  });

  it("logs a call with an outcome tag and publishes it", async () => {
    ok(await S.logActivity(rep, meta, { leadId, kind: "call", outcome: "too_expensive", notes: "Asked for a smaller plan", nextStep: "Send the Starter price", nextAt: new Date(Date.now() + 86400000).toISOString() }));
    const d = ok(await S.leadDetail(rep, leadId))!;
    expect(d.lead).toMatchObject({ lastOutcome: "too_expensive", stage: "contacted", nextStep: "Send the Starter price" });
    expect(d.activity[0]).toMatchObject({ kind: "call", outcome: "too_expensive", notes: "Asked for a smaller plan" });
    expect((await events(t, "outcome.tagged")).at(-1)!.payload).toEqual({ leadId, tag: "too_expensive" });
    expect((await events(t, "call.logged")).at(-1)!.payload).toEqual({ leadId, outcome: "too_expensive" });
  });

  it("refuses outcome tags that aren't on the list and notes that are too long", async () => {
    expect((await S.logActivity(rep, meta, { leadId, kind: "call", outcome: "maybe" as never, notes: "" })).ok).toBe(false);
    expect(await S.logActivity(rep, meta, { leadId, kind: "note", notes: "x".repeat(2001) })).toEqual({ ok: false, error: "Keep notes under 2,000 characters.", field: "notes" });
    const activity = (await db<{ n: number }>("select count(*)::int n from sales.activities where lead_id = $1", [leadId]))[0].n;
    expect(activity).toBe(1);
  });

  it("books a meeting and moves stages, publishing wins and losses", async () => {
    ok(await S.logActivity(rep, meta, { leadId, kind: "meeting", notes: "Demo", nextAt: new Date(Date.now() + 2 * 86400000).toISOString() }));
    expect((await events(t, "meeting.booked")).at(-1)!.payload).toMatchObject({ leadId });
    expect(ok(await S.leadDetail(rep, leadId))!.lead.stage).toBe("meeting");
    expect(await S.moveStage(rep, meta, { leadId, stage: "lost" })).toEqual({ ok: false, error: "Say why it was lost.", field: "lostReason" });
    ok(await S.moveStage(rep, meta, { leadId, stage: "won", value: 4800 }));
    expect((await events(t, "deal.won")).at(-1)!.payload).toEqual({ dealId: leadId, value: 4800 });
    expect((await audits(t, "lead.stage_changed")).length).toBe(1);
  });

  it("shows my dashboard numbers", async () => {
    const d = ok(await S.dashboard(rep));
    expect(d.won.count).toBeGreaterThanOrEqual(1);
    expect(d.won.valueCents).toBeGreaterThanOrEqual(480000);
    expect(d.outcomes.too_expensive).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(d.dueToday)).toBe(true);
  });
});

describe("the owner's sales setup", () => {
  it("saves a section, audits it, and refuses unknown sections", async () => {
    ok(await S.saveSetup(owner, meta, { section: "outcomes", data: { goal: 40, period: "month", metric: "meetings" } }));
    expect(ok(await S.getSetup(owner)).outcomes).toMatchObject({ goal: 40 });
    expect((await audits(t, "sales_setup.saved")).length).toBe(1);
    expect((await S.saveSetup(owner, meta, { section: "__proto__" as never, data: {} })).ok).toBe(false);
  });

  it("keeps opt-outs out of search and lets the owner add them", async () => {
    ok(await S.addSuppression(owner, meta, { value: "riverbendsmiles.example", reason: "Asked not to be contacted" }));
    const rows = ok(await S.searchCompanies(rep, { industry: "Dental clinics", location: "TX" }));
    expect(rows.map((r) => r.name)).not.toContain("Riverbend Smiles");
    await expect(S.addSuppression(rep, meta, { value: "x@y.example", reason: "" })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("rep continuity", () => {
  it("moves a removed salesperson's open leads to the person the owner picks", async () => {
    const { removeMember } = await import("@/platform/business/commands");
    const leaver: Actor = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
    const co = ok(await S.searchCompanies(leaver, { industry: "Freight & logistics" }))[0];
    const person = ok(await S.companyDetail(leaver, co.id))!.people[0];
    const { leadId } = ok(await S.createLead(leaver, meta, { contactId: person.id }));
    const r = await removeMember(owner, meta, { id: leaver.userId, moveTo: rep2.userId });
    expect(r.ok).toBe(true);
    expect(ok(await S.leadDetail(rep2, leadId))!.lead.ownerId).toBe(rep2.userId);
  });
});

describe("rep continuity handovers", () => {
  it("hands every open lead to the person picked, audited, and undoes it once", async () => {
    const leaver: Actor = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
    const cos = ok(await S.searchCompanies(leaver, { industry: "Med spas" }));
    const people = [ok(await S.companyDetail(leaver, cos[0].id))!.people[0], ok(await S.companyDetail(leaver, cos[1].id))!.people[0]];
    const a = ok(await S.createLead(leaver, meta, { contactId: people[0].id })).leadId;
    const b = ok(await S.createLead(leaver, meta, { contactId: people[1].id })).leadId;
    ok(await S.moveStage(leaver, meta, { leadId: b, stage: "won", value: 100 }));

    await expect(S.transferBook(rep, meta, { from: leaver.userId, to: rep.userId, reason: "resigned" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await S.transferBook(owner, meta, { from: leaver.userId, to: leaver.userId, reason: "resigned" })).toEqual({ ok: false, error: "Pick someone else to take over.", field: "to" });
    expect((await S.transferBook(owner, meta, { from: leaver.userId, to: rep2.userId, reason: "bored" })).ok).toBe(false);
    expect(await S.transferBook(owner, meta, { from: leaver.userId, to: outsider.userId, reason: "resigned" })).toEqual({ ok: false, error: "Pick someone on your team.", field: "to" });

    const r = ok(await S.transferBook(owner, meta, { from: leaver.userId, to: rep2.userId, reason: "resigned", lastDay: "2026-12-31" }));
    expect(r.count).toBe(1);
    expect(ok(await S.leadDetail(rep2, a))!.lead.ownerId).toBe(rep2.userId);
    expect(ok(await S.leadDetail(owner, b))!.lead.ownerId).toBe(leaver.userId);
    expect((await audits(t, "leads.transferred")).length).toBe(1);
    expect((await events(t, "leads.transferred")).at(-1)!.payload).toEqual({ transferId: r.transferId, from: leaver.userId, to: rep2.userId, count: 1 });
    const c = ok(await S.continuity(owner));
    expect(c.history[0]).toMatchObject({ id: r.transferId, count: 1, canUndo: true, lastDay: "2026-12-31" });
    expect(await S.transferBook(owner, meta, { from: leaver.userId, to: rep2.userId, reason: "resigned" })).toMatchObject({ ok: false, field: "from" });

    expect(ok(await S.undoTransfer(owner, meta, { id: r.transferId })).count).toBe(1);
    expect(ok(await S.leadDetail(leaver, a))!.lead.ownerId).toBe(leaver.userId);
    expect(await S.undoTransfer(owner, meta, { id: r.transferId })).toEqual({ ok: false, error: "That handover was already undone." });
    expect((await audits(t, "leads.transfer_undone")).length).toBe(1);
  });

  it("can't see or undo another business's handovers", async () => {
    const [x] = await db<{ id: string }>("select id from sales.transfers where tenant_id = $1 limit 1", [t]);
    const otherOwner: Actor = { userId: await makeUser(outsider.tenantId!, "owner"), tenantId: outsider.tenantId, role: "owner" };
    expect(await S.undoTransfer(otherOwner, meta, { id: x.id })).toEqual({ ok: false, error: "That handover no longer exists." });
    expect(ok(await S.continuity(otherOwner)).history).toEqual([]);
  });
});

describe("the owner's setup insights", () => {
  it("shows data quality, the review queue and per-person activity, to the owner only", async () => {
    const d = ok(await S.setupInsights(owner));
    expect(d.verification.verified + d.verification.unverified + d.verification.hidden).toBeGreaterThan(0);
    expect(d.review.every((x) => typeof x.company === "string")).toBe(true);
    expect(d.activity.find((x) => x.userId === rep.userId)!.calls).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(d)).not.toMatch(/TheirStack|Apollo|Lusha/);
    await expect(S.setupInsights(rep)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

