import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { setMockProspectsDown } from "@/platform/integrations/adapters/mock-prospects";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../../tests/helpers/fixtures";

/**
 * Saved signal searches on the built-in demo data: save, scheduled refresh, notifications for new matches, one-click
 * add to a list. Private to the person who saved them, isolated per business, permission-checked on the server.
 */

const meta = { ip: "203.0.113.12", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const audits = (t: string, action: string) => db("select * from platform.audit_log where tenant_id = $1 and action = $2", [t, action]);
/** Makes the search due now, as if its scheduled time had come. */
const due = (id: string) => db("update sales.saved_searches set next_run_at = now() - interval '1 minute' where id = $1", [id]);
const search = (id: string) => db<{ paused: boolean; paused_reason: string | null; last_error: string | null; next_run_at: Date; runs: number; list_id: string | null }>(
  "select paused, paused_reason, last_error, next_run_at, runs, list_id from sales.saved_searches where id = $1", [id]).then((r) => r[0]);
/** Only this file's searches run: others are pushed into the future while a test refreshes. */
async function refreshOnly(ids: string[]) {
  await db("update sales.saved_searches set next_run_at = now() + interval '30 days' where id <> all($1::uuid[]) and next_run_at <= now()", [ids]);
  return S.refreshSignalSearches({ max: 50 });
}

let t: string, other: string, rep: Actor, rep2: Actor, owner: Actor, mkt: Actor, otherRep: Actor;
const BOOKKEEPERS = { industry: "Property management" as const, location: "TX", hiringFor: ["bookkeeper"] };

async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [id]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  return id;
}
/** Saves "hiring bookkeepers" with nothing on screen yet, so every company the refresh finds is new. */
async function saved(actor: Actor, name = `Bookkeepers ${randomUUID().slice(0, 4)}`, filters: object = BOOKKEEPERS, companyIds: string[] = []) {
  return ok(await S.saveSignalSearch(actor, meta, { name, filters, cadence: "daily", companyIds })).id;
}

beforeAll(async () => {
  await seedPriceBook();
  t = await business("Signal Searches");
  other = await business("Signal Elsewhere");
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  rep2 = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  mkt = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  otherRep = { userId: await makeUser(other, "sales"), tenantId: other, role: "sales" };
});
afterEach(() => setMockProspectsDown(false));
// Each test starts with no saved searches for the two main salespeople (the per-person limit would otherwise fill up).
beforeEach(async () => { await db("delete from sales.saved_searches where created_by = any($1::uuid[])", [[rep.userId, otherRep.userId]]); });

describe("permissions (checked on the server)", () => {
  it("refuses anyone without the sales workspace", async () => {
    await expect(S.saveSignalSearch(mkt, meta, { name: "x", filters: BOOKKEEPERS })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.signalSearches(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.unreadNotifications(mkt)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.addMatchesToList(mkt, meta, { searchId: randomUUID() })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(S.deleteSignalSearch(mkt, meta, { searchId: randomUUID() })).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("keeps a saved search private to the person who saved it, and inside its business", async () => {
    const id = await saved(rep);
    expect(ok(await S.signalSearches(rep)).map((s) => s.id)).toContain(id);
    expect(ok(await S.signalSearches(rep2)).map((s) => s.id)).not.toContain(id);
    expect(ok(await S.signalSearches(otherRep)).map((s) => s.id)).not.toContain(id);
    expect(ok(await S.searchMatches(rep2, id))).toBeNull();
    expect(ok(await S.searchMatches(otherRep, id))).toBeNull();
    expect(await S.addMatchesToList(otherRep, meta, { searchId: id })).toEqual({ ok: false, error: "That saved search no longer exists." });
    expect(await S.deleteSignalSearch(rep2, meta, { searchId: id })).toEqual({ ok: false, error: "That saved search no longer exists." });
    expect(await search(id)).toBeTruthy();
  });
  it("never uses another business's companies as a starting point", async () => {
    const theirs = ok(await S.searchCompanies(otherRep, BOOKKEEPERS)).map((c) => c.id);
    expect(theirs.length).toBeGreaterThan(0);
    const id = await saved(rep, undefined, BOOKKEEPERS, theirs);
    expect(ok(await S.searchMatches(rep, id))!.matches).toEqual([]);
  });
});

describe("saving a search", () => {
  it("checks the filters, the name and the per-person limit, and audits the save", async () => {
    expect(await S.saveSignalSearch(rep, meta, { name: "", filters: BOOKKEEPERS })).toMatchObject({ ok: false, field: "name" });
    expect(await S.saveSignalSearch(rep, meta, { name: "Bad", filters: { industry: "Casinos" } })).toMatchObject({ ok: false, field: "industry" });
    expect(await S.saveSignalSearch(rep, meta, { name: "Bad", filters: { ...BOOKKEEPERS, extra: 1 } })).toMatchObject({ ok: false });
    const name = `Dupe ${randomUUID().slice(0, 4)}`;
    await saved(rep, name);
    expect(await S.saveSignalSearch(rep, meta, { name: name.toUpperCase(), filters: BOOKKEEPERS })).toMatchObject({ ok: false, field: "name" });
    expect((await audits(t, "signal_search.saved")).length).toBeGreaterThan(0);
    const lone = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" as const };
    for (let i = 0; i < S.MAX_SEARCHES; i++) await saved(lone, `S${i}`);
    expect(await S.saveSignalSearch(lone, meta, { name: "One too many", filters: BOOKKEEPERS })).toMatchObject({ ok: false });
  });
  it("never keeps server-side exclusions from the page", async () => {
    const id = await saved(rep, undefined, { ...BOOKKEEPERS, excludeRefs: ["mk-c8"] });
    const f = (await db<{ filters: Record<string, unknown> }>("select filters from sales.saved_searches where id = $1", [id]))[0].filters;
    expect(f.excludeRefs).toBeUndefined();
  });
});

describe("the scheduled refresh", () => {
  it("records new matches once, notifies the person who saved it, and publishes an event", async () => {
    const id = await saved(rep);
    expect(ok(await S.searchMatches(rep, id))!.matches).toEqual([]);
    await due(id);
    const r = await refreshOnly([id]);
    expect(r.ran).toBe(1);
    expect(r.matches).toBeGreaterThan(0);
    const n = ok(await S.unreadNotifications(rep)).find((x) => x.searchId === id)!;
    expect(n.count).toBe(r.matches);
    expect(n.title).toMatch(/new compan(y matches|ies match)/);
    expect(ok(await S.unreadNotifications(rep2)).find((x) => x.searchId === id)).toBeUndefined();
    expect(ok(await S.signalSearches(rep)).find((s) => s.id === id)!.newMatches).toBe(r.matches);
    const ev = await db<{ payload: { searchId: string; matches: number } }>("select payload from platform.events_outbox where tenant_id = $1 and type = 'signal_search.matched'", [t]);
    expect(ev.some((e) => e.payload.searchId === id)).toBe(true);
    const s = await search(id);
    expect(s.runs).toBe(1);
    expect(+s.next_run_at).toBeGreaterThan(Date.now() + 23 * 3600_000);
    // Running again finds nothing new: no duplicate matches, no second notification.
    await due(id);
    expect((await refreshOnly([id])).matches).toBe(0);
    expect(ok(await S.unreadNotifications(rep)).filter((x) => x.searchId === id)).toHaveLength(1);
  });
  it("doesn't announce the companies that were on screen when it was saved", async () => {
    const shown = ok(await S.searchCompanies(rep, BOOKKEEPERS)).map((c) => c.id);
    const id = await saved(rep, undefined, BOOKKEEPERS, shown);
    await due(id);
    expect((await refreshOnly([id])).matches).toBe(0);
    expect(ok(await S.unreadNotifications(rep)).find((x) => x.searchId === id)).toBeUndefined();
  });
  it("opening the matches marks them seen and the notification read", async () => {
    const id = await saved(rep);
    await due(id);
    await refreshOnly([id]);
    const m = ok(await S.searchMatches(rep, id))!;
    expect(m.matches.length).toBeGreaterThan(0);
    expect(m.matches.every((x) => x.isNew)).toBe(true);
    expect(m.matches[0].why).toMatch(/bookkeeper/i);
    expect(JSON.stringify(m)).not.toMatch(/TheirStack|Apollo|Lusha|source/i);
    expect(ok(await S.unreadNotifications(rep)).find((x) => x.searchId === id)).toBeUndefined();
    expect(ok(await S.searchMatches(rep, id))!.matches.every((x) => !x.isNew)).toBe(true);
  });
  it("leaves out suppressed companies", async () => {
    const id = await saved(rep);
    await db("insert into sales.suppressions(tenant_id, value) values ($1, 'bayouresidential.example') on conflict do nothing", [t]);
    await due(id);
    await refreshOnly([id]);
    expect(ok(await S.searchMatches(rep, id))!.matches.map((x) => x.name)).not.toContain("Bayou Residential");
    await db("delete from sales.suppressions where tenant_id = $1 and value = 'bayouresidential.example'", [t]);
  });
  it("retries an hour later when the data source is down, without pausing", async () => {
    const id = await saved(rep);
    await due(id);
    setMockProspectsDown(true);
    expect((await refreshOnly([id])).failed).toBe(1);
    const s = await search(id);
    expect(s.paused).toBe(false);
    expect(s.last_error).toMatch(/didn’t answer/);
    expect(+s.next_run_at).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(ok(await S.signalSearches(rep)).find((x) => x.id === id)!.failing).toBe(true);
  });
  it("pauses searches whose owner no longer sells here, and ones nobody opens", async () => {
    const leaver = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" as const };
    const a = await saved(leaver);
    await db("update identity.users set status = 'disabled' where id = $1", [leaver.userId]);
    const b = await saved(rep);
    await db("update sales.saved_searches set last_opened_at = now() - interval '31 days' where id = $1", [b]);
    await due(a); await due(b);
    expect((await refreshOnly([a, b])).paused).toBe(2);
    expect((await search(a)).paused_reason).toMatch(/no longer sells/);
    expect((await search(b)).paused_reason).toMatch(/Not opened/);
    // Resuming is one click and runs it at the next pass.
    ok(await S.setSignalSearchPaused(rep, meta, { searchId: b, paused: false }));
    expect((await search(b)).paused).toBe(false);
    expect((await refreshOnly([b])).ran).toBe(1);
  });
  it("runs each business's search as its own request, as the person who saved it", async () => {
    const mineId = await saved(rep);
    const theirs = await saved(otherRep);
    await due(mineId); await due(theirs);
    expect((await refreshOnly([mineId, theirs])).ran).toBe(2);
    const rows = await db<{ tenant_id: string; user_id: string }>(`select m.tenant_id, s.created_by user_id from sales.saved_search_matches m
      join sales.saved_searches s on s.id = m.search_id where m.search_id = any($1::uuid[])`, [[mineId, theirs]]);
    for (const r of rows) expect(r.user_id).toBe(r.tenant_id === t ? rep.userId : otherRep.userId);
  });
});

describe("adding matches to a list in one click", () => {
  it("creates the search's own list the first time, then adds only what isn't there yet", async () => {
    const name = `Texas bookkeepers ${randomUUID().slice(0, 4)}`;
    const id = await saved(rep, name);
    await due(id);
    const found = (await refreshOnly([id])).matches;
    const first = ok(await S.addMatchesToList(rep, meta, { searchId: id }));
    expect(first.added).toBe(found);
    const list = ok(await S.listMembers(rep, first.listId))!;
    expect(list.list.name).toBe(name);
    expect(list.list.why).toMatch(/Hiring bookkeeper/);
    expect((await search(id)).list_id).toBe(first.listId);
    const again = ok(await S.addMatchesToList(rep, meta, { searchId: id }));
    expect(again).toEqual({ listId: first.listId, added: 0 });
    expect((await audits(t, "prospect_list.created")).some((a) => (a as { target_id: string }).target_id === first.listId)).toBe(true);
    expect(ok(await S.searchMatches(rep, id))!.matches.every((m) => m.inList)).toBe(true);
  });
  it("picks a free list name when one is taken", async () => {
    const name = `Taken ${randomUUID().slice(0, 4)}`;
    await db("insert into sales.lists(tenant_id, name, created_by) values ($1, $2, $3)", [t, name, owner.userId]);
    const id = await saved(rep, name);
    await due(id);
    await refreshOnly([id]);
    const r = ok(await S.addMatchesToList(rep, meta, { searchId: id }));
    expect(ok(await S.listMembers(rep, r.listId))!.list.name).toBe(`${name} (2)`);
  });
});

describe("pause and delete", () => {
  it("pauses, resumes and deletes with an audit entry each, keeping list members", async () => {
    const id = await saved(rep);
    ok(await S.setSignalSearchPaused(rep, meta, { searchId: id, paused: true }));
    expect((await search(id)).paused).toBe(true);
    await due(id);
    expect((await refreshOnly([id])).ran).toBe(0);
    ok(await S.setSignalSearchPaused(rep, meta, { searchId: id, paused: false }));
    await due(id);
    await refreshOnly([id]);
    const { listId } = ok(await S.addMatchesToList(rep, meta, { searchId: id }));
    ok(await S.deleteSignalSearch(rep, meta, { searchId: id }));
    expect(await search(id)).toBeUndefined();
    expect(ok(await S.listMembers(rep, listId))!.members.length).toBeGreaterThan(0);
    for (const a of ["signal_search.paused", "signal_search.resumed", "signal_search.deleted"]) expect((await audits(t, a)).length).toBeGreaterThan(0);
  });
});
