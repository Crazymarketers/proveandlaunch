/**
 * Saved signal searches. A salesperson saves a prospect search ("companies in Texas hiring bookkeepers"); a background
 * job runs it again on its schedule and records only companies it hasn't found before. New matches raise a notification
 * for the person who saved it and can be added to a list in one click. Searches are private to the person who saved
 * them and stay inside the business. Each refresh is a request of its own for this business: results are never shared
 * between businesses. What the refresh costs the platform is recorded in the lookup ledger by the integrations module.
 */
import "server-only";
import { z } from "zod";
import { sells, sellsHere, type Actor } from "@/platform/identity";
import { getTenant, getUser, partOn, tenantsWithoutPart } from "@/platform/identity";
import * as Data from "@/platform/integrations/prospects";
import type { CompanyFilters } from "@/platform/integrations/prospects";
import { publish } from "@/shared/events/outbox";
import { SYSTEM_USER_ID, withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { Id, log, ok, read, refuse, run, type Ctx, type Meta, type Result } from "./common";
import * as R from "./repo";
import { chargeSignalHits, markSignalsCharged } from "./signal-billing";

/** Per person, so a forgotten pile of searches can't run up provider costs. */
export const MAX_SEARCHES = 10;
/** A search nobody has opened for this long is paused (it can be resumed in one click). */
export const PAUSE_UNOPENED_DAYS = 30;
const CADENCE_DAYS = { daily: 1, weekly: 7 } as const;
/** How often a saved signal search runs. */
export type Cadence = keyof typeof CADENCE_DAYS;
/** Wait before trying again after the data source failed. */
const RETRY_MINUTES = 60;

const Name = z.string().trim().min(1, "Name the search.").max(120, "Keep the name under 120 characters.");
const SaveInput = z.object({
  name: Name,
  filters: z.unknown(),
  cadence: z.enum(["daily", "weekly"]).default("daily"),
  /** The companies on screen when it was saved: they are the starting point, never announced as new. */
  companyIds: z.array(z.string().uuid()).max(200).default([]),
});

/** What a business may save: the search form's filters, never the server-side exclusions. */
function cleanFilters(raw: unknown): CompanyFilters {
  const f = Data.Filters.parse(raw);
  delete f.excludeRefs;
  return f;
}

/** "Hiring bookkeeper · Uses QuickBooks · Dental clinics · TX" — the reason each match fits, for lists and notifications. */
export function describe(f: CompanyFilters): string {
  const parts = [
    f.hiringFor?.length ? `Hiring ${f.hiringFor.join(" or ")}` : f.signals?.includes("hiring") ? "Hiring now" : "",
    f.technologies?.length ? `Uses ${f.technologies.join(" or ")}` : "",
    f.postedWithinDays ? `posted in the last ${f.postedWithinDays} days` : "",
    f.industry, f.location === "TX" ? "Texas" : f.location ?? "", f.size ? `${f.size} staff` : "",
  ];
  return parts.filter(Boolean).join(" · ").slice(0, 300);
}

/** The company's signal that answers this search ("Hiring a bookkeeper"), else the search's own description. */
export function reasonFor(signals: { kind: string; text: string }[], f: CompanyFilters, fallback: string): string {
  const roles = (f.hiringFor ?? []).map((r) => r.toLowerCase().replace(/s$/, ""));
  const techs = (f.technologies ?? []).map((t) => t.toLowerCase());
  const hit = signals.find((x) => x.kind === "hiring" && roles.some((r) => x.text.toLowerCase().includes(r)))
    ?? signals.find((x) => x.kind === "tech" && techs.some((t) => x.text.toLowerCase().includes(t)))
    ?? (f.signals?.length ? signals.find((x) => f.signals!.includes(x.kind as never)) : undefined);
  return hit?.text ?? fallback;
}

type SearchDb = { id: string; name: string; filters: CompanyFilters; cadence: Cadence; created_by: string; list_id: string | null; paused: boolean; paused_reason: string | null;
  next_run_at: Date; last_run_at: Date | null; last_error: string | null; created_at: Date; fresh: number; total: number };
/** A saved signal search and its state. */
export type SavedSearch = { id: string; name: string; why: string; cadence: Cadence; paused: boolean; pausedReason: string | null; lastRunAt: Date | null; nextRunAt: Date;
  failing: boolean; newMatches: number; matches: number; listId: string | null };
const toSearch = (r: SearchDb): SavedSearch => ({ id: r.id, name: r.name, why: describe(r.filters), cadence: r.cadence, paused: r.paused, pausedReason: r.paused_reason,
  lastRunAt: r.last_run_at, nextRunAt: r.next_run_at, failing: !!r.last_error, newMatches: r.fresh, matches: r.total, listId: r.list_id });

const SEARCH_COLS = `s.id, s.name, s.filters, s.cadence, s.created_by, s.list_id, s.paused, s.paused_reason, s.next_run_at, s.last_run_at, s.last_error, s.created_at,
  (select count(*)::int from sales.saved_search_matches m where m.search_id = s.id and m.seen_at is null and not m.baseline) fresh,
  (select count(*)::int from sales.saved_search_matches m where m.search_id = s.id) total`;

async function mine(c: Ctx, id: string, lock = false): Promise<SearchDb | null> {
  const r = await c.q.query<SearchDb>(`select ${SEARCH_COLS} from sales.saved_searches s where s.tenant_id = $1 and s.id = $2 and s.created_by = $3${lock ? " for update of s" : ""}`,
    [c.tenantId, id, c.userId]);
  return r.rows[0] ?? null;
}
const notFound = "That saved search no longer exists.";

/** Saves the search on screen. The companies already showing are its starting point; only later finds count as new. */
export function saveSignalSearch(actor: Actor, meta: Meta, input: z.input<typeof SaveInput>): Promise<Result<{ id: string }>> {
  return run(actor, "sales.workspace", async (c) => {
    const i = SaveInput.parse(input);
    const filters = cleanFilters(i.filters);
    const n = (await c.q.query<{ n: number }>("select count(*)::int n from sales.saved_searches where tenant_id = $1 and created_by = $2", [c.tenantId, c.userId])).rows[0].n;
    if (n >= MAX_SEARCHES) refuse(`You can keep up to ${MAX_SEARCHES} saved searches. Delete one you no longer use first.`);
    if ((await c.q.query("select 1 from sales.saved_searches where tenant_id = $1 and created_by = $2 and lower(name) = lower($3)", [c.tenantId, c.userId, i.name])).rowCount)
      refuse("You already have a saved search with that name.", "name");
    const id = (await c.q.query<{ id: string }>(`insert into sales.saved_searches(tenant_id, name, filters, cadence, created_by, next_run_at)
      values ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) returning id`, [c.tenantId, i.name, JSON.stringify(filters), i.cadence, c.userId, CADENCE_DAYS[i.cadence]])).rows[0].id;
    const why = describe(filters);
    // Only this business's own companies can be the starting point.
    await c.q.query(`insert into sales.saved_search_matches(tenant_id, search_id, company_id, why, baseline, seen_at)
      select $1, $2, co.id, $3, true, now() from sales.companies co where co.tenant_id = $1 and co.id = any($4::uuid[]) on conflict do nothing`, [c.tenantId, id, why, i.companyIds]);
    await log(c, meta, { action: "signal_search.saved", targetType: "saved_search", targetId: id, label: `Saved the search “${i.name}”`, after: `${i.cadence}: ${why}` });
    return ok({ id }, `Saved. We’ll check “${i.name}” ${i.cadence === "daily" ? "every day" : "every week"} and tell you about new matches.`);
  });
}

/** The person's own saved searches, newest first, with how many new matches each has. */
export const signalSearches = (actor: Actor) => read(actor, async (c) =>
  (await c.q.query<SearchDb>(`select ${SEARCH_COLS} from sales.saved_searches s where s.tenant_id = $1 and s.created_by = $2 order by s.created_at desc`,
    [c.tenantId, c.userId])).rows.map(toSearch));

/** Unread notifications for the signed-in person: the badge in the sales menu and the list on Find prospects. */
export const unreadNotifications = (actor: Actor) => read(actor, async (c) => {
  const r = await c.q.query<{ id: string; search_id: string | null; count: number; title: string; created_at: Date }>(`select id, search_id, count, title, created_at
    from sales.notifications where tenant_id = $1 and user_id = $2 and read_at is null order by created_at desc limit 50`, [c.tenantId, c.userId]);
  return r.rows.map((x) => ({ id: String(x.id), searchId: x.search_id, count: x.count, title: x.title, createdAt: x.created_at }));
});

/** A company a saved search found. */
export type MatchRow = R.CompanyRow & { why: string; foundAt: Date; isNew: boolean; inList: boolean; isLead: boolean };

/**
 * One saved search's matches, newest first. Opening it marks its new matches seen and its notifications read, and keeps
 * the search running (searches nobody opens are paused).
 */
export function searchMatches(actor: Actor, searchId: string): Promise<Result<{ search: SavedSearch; matches: MatchRow[] } | null>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id(notFound).safeParse(searchId);
    if (!id.success) return ok(null);
    const s = await mine(c, id.data);
    if (!s) return ok(null);
    const r = await c.q.query<{ company_id: string; why: string; found_at: Date; fresh: boolean }>(`select company_id, why, found_at, (seen_at is null and not baseline) fresh
      from sales.saved_search_matches where tenant_id = $1 and search_id = $2 order by found_at desc, id desc limit 200`, [c.tenantId, s.id]);
    const blocked = await R.suppressedValues(c.q, c.tenantId);
    const rows: MatchRow[] = [];
    for (const m of r.rows) {
      const co = await R.getCompany(c.q, c.tenantId, m.company_id);
      if (!co || (co.website && blocked.has(co.website.toLowerCase()))) continue;
      rows.push({ ...R.publicCompany(co), why: reasonFor(co.signals, s.filters, m.why), foundAt: m.found_at, isNew: m.fresh, inList: false, isLead: false });
    }
    const flags = await R.companyFlags(c.q, c.tenantId, rows.map((x) => x.id));
    for (const x of rows) { x.inList = flags.listed.has(x.id); x.isLead = flags.leads.has(x.id); }
    await c.q.query("update sales.saved_search_matches set seen_at = now() where tenant_id = $1 and search_id = $2 and seen_at is null", [c.tenantId, s.id]);
    await c.q.query("update sales.notifications set read_at = now() where tenant_id = $1 and user_id = $2 and search_id = $3 and read_at is null", [c.tenantId, c.userId, s.id]);
    await c.q.query("update sales.saved_searches set last_opened_at = now() where tenant_id = $1 and id = $2", [c.tenantId, s.id]);
    return ok({ search: toSearch(s), matches: rows });
  });
}

/**
 * One click: adds every match not yet in a list to the search's own list (made the first time, named after the search,
 * with the reason they match). Adding the same company twice does nothing.
 */
export function addMatchesToList(actor: Actor, meta: Meta, input: { searchId: string }): Promise<Result<{ listId: string; added: number }>> {
  return run(actor, "sales.workspace", async (c) => {
    const s = await mine(c, Id(notFound).parse(input.searchId), true);
    if (!s) return refuse(notFound);
    const why = describe(s.filters);
    let listId = s.list_id && (await R.getList(c.q, c.tenantId, s.list_id)) ? s.list_id : null;
    let created = false;
    if (!listId) {
      // The search's name, or "name (2)" if a list already has it.
      let name = s.name, k = 1;
      while (await R.listNameTaken(c.q, c.tenantId, name)) name = `${s.name.slice(0, 110)} (${++k})`;
      listId = await R.createList(c.q, c.tenantId, { name, why, source: "search", by: c.userId });
      await c.q.query("update sales.saved_searches set list_id = $3 where tenant_id = $1 and id = $2", [c.tenantId, s.id, listId]);
      created = true;
    }
    const blocked = await R.suppressedValues(c.q, c.tenantId);
    const ids = (await c.q.query<{ company_id: string }>("select company_id from sales.saved_search_matches where tenant_id = $1 and search_id = $2 order by found_at desc limit 200",
      [c.tenantId, s.id])).rows.map((x) => x.company_id);
    let added = 0;
    for (const coId of ids) {
      const co = await R.getCompany(c.q, c.tenantId, coId);
      if (!co || (co.website && blocked.has(co.website.toLowerCase()))) continue;
      if (await R.addMember(c.q, c.tenantId, listId, co.id, null, c.userId)) added++;
    }
    await c.q.query("update sales.saved_search_matches set seen_at = coalesce(seen_at, now()) where tenant_id = $1 and search_id = $2", [c.tenantId, s.id]);
    const list = (await R.getList(c.q, c.tenantId, listId))!;
    if (created) await publish(c.q, { type: "prospect_list.created", payload: { listId, size: added } });
    await log(c, meta, { action: created ? "prospect_list.created" : "prospect_list.added", targetType: "list", targetId: listId,
      label: created ? `Created the list “${list.name}” from a saved search` : `Added ${added} to “${list.name}” from a saved search`, after: `${added} added` });
    return ok({ listId, added }, added ? `${added} added to “${list.name}”` : `Everything is already in “${list.name}”`);
  });
}

/** Pause or resume. Resuming runs it at the next scheduled pass. */
export function setSignalSearchPaused(actor: Actor, meta: Meta, input: { searchId: string; paused: boolean }): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    const s = await mine(c, Id(notFound).parse(input.searchId), true);
    if (!s) return refuse(notFound);
    const paused = z.boolean().parse(input.paused);
    await c.q.query(`update sales.saved_searches set paused = $3, paused_reason = case when $3 then 'Paused by you' else null end,
      next_run_at = case when $3 then next_run_at else now() end, last_opened_at = now() where tenant_id = $1 and id = $2`, [c.tenantId, s.id, paused]);
    await log(c, meta, { action: paused ? "signal_search.paused" : "signal_search.resumed", targetType: "saved_search", targetId: s.id, label: `${paused ? "Paused" : "Resumed"} the search “${s.name}”` });
    return ok(undefined, paused ? `Paused “${s.name}”` : `Resumed “${s.name}”. We’ll check it again shortly.`);
  });
}

/** Deletes a saved signal search (sales.workspace). */
export function deleteSignalSearch(actor: Actor, meta: Meta, input: { searchId: string }): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    const s = await mine(c, Id(notFound).parse(input.searchId), true);
    if (!s) return refuse(notFound);
    await c.q.query("delete from sales.saved_searches where tenant_id = $1 and id = $2", [c.tenantId, s.id]);
    await log(c, meta, { action: "signal_search.deleted", targetType: "saved_search", targetId: s.id, label: `Deleted the saved search “${s.name}”` });
    return ok(undefined, `Deleted “${s.name}”. Companies already in your lists stay there.`);
  });
}

// ---------- The scheduled refresh (background job) ----------

type Due = { id: string; tenant_id: string; created_by: string; name: string; filters: CompanyFilters; cadence: Cadence; last_opened_at: Date };

/** Runs one saved search for its business, as the person who saved it, and records what is new. */
async function refreshOne(q: Queryable, s: Due): Promise<number> {
  const blocked = await R.suppressedValues(q, s.tenant_id);
  // Only companies this search hasn't found before are asked for, so the data source only charges for new ones.
  const known = (await q.query<{ ref: string }>(`select co.ref from sales.saved_search_matches m join sales.companies co on co.id = m.company_id
    where m.tenant_id = $1 and m.search_id = $2 order by m.found_at desc limit 1000`, [s.tenant_id, s.id])).rows.map((x) => x.ref);
  const hits = await Data.findCompanies(q, { ...cleanFilters(s.filters), ...(known.length ? { excludeRefs: known } : {}) }, { fresh: true });
  const visible = hits.filter((h) => !known.includes(h.ref) && (!h.website || !blocked.has(h.website.toLowerCase())));
  // New companies cost the business 1 credit each (pricing review 2026-12-05). What it can't pay for now isn't saved as a
  // match, so the next refresh finds it again once the business has topped up.
  const bill = await chargeSignalHits(q, s.tenant_id, s.created_by, cleanFilters(s.filters), visible);
  const rows = await R.upsertCompanies(q, s.tenant_id, bill.keep);
  await markSignalsCharged(q, s.tenant_id, bill.charged);
  const why = describe(s.filters);
  const added = rows.length ? (await q.query<{ id: string }>(`insert into sales.saved_search_matches(tenant_id, search_id, company_id, why)
    select $1, $2, x, $3 from unnest($4::uuid[]) x on conflict do nothing returning id`, [s.tenant_id, s.id, why, rows.map((r) => r.id)])).rowCount ?? 0 : 0;
  await q.query(`update sales.saved_searches set last_run_at = now(), last_error = null, runs = runs + 1,
    next_run_at = now() + make_interval(days => $3) where tenant_id = $1 and id = $2`, [s.tenant_id, s.id, CADENCE_DAYS[s.cadence]]);
  if (added) {
    const title = `${added} new ${added === 1 ? "company matches" : "companies match"} “${s.name}”`.slice(0, 200);
    // One unread notice per search: a newer refresh adds to it instead of piling up.
    const bumped = await q.query(`update sales.notifications set count = count + $4, title = $5, created_at = now()
      where tenant_id = $1 and user_id = $2 and search_id = $3 and read_at is null`, [s.tenant_id, s.created_by, s.id, added, title]);
    if (!bumped.rowCount) await q.query(`insert into sales.notifications(tenant_id, user_id, kind, search_id, count, title) values ($1, $2, 'signal_matches', $3, $4, $5)`,
      [s.tenant_id, s.created_by, s.id, added, title]);
    await publish(q, { type: "signal_search.matched", tenantId: s.tenant_id, payload: { searchId: s.id, matches: added } });
  }
  return added;
}

/**
 * The scheduled job: refreshes saved searches that are due, a few at a time, each in its own business transaction as the
 * person who saved it. Searches whose owner left, lost the sales role, or whose business is suspended are paused, and so
 * are ones nobody has opened for PAUSE_UNOPENED_DAYS. A data-source failure is retried an hour later.
 */
export async function refreshSignalSearches(opts: { max?: number } = {}): Promise<{ ran: number; matches: number; paused: number; failed: number }> {
  const out = { ran: 0, matches: 0, paused: 0, failed: 0 };
  // Businesses with Find prospects switched off are left out of the query, so their searches neither spend credits nor
  // take the places of others, and carry on by themselves when it is switched back on.
  const due = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const off = [...(await tenantsWithoutPart(q, "launch.sales.prospects"))];
    return (await q.query<Due>(`select id, tenant_id, created_by, name, filters, cadence, last_opened_at
      from sales.saved_searches where not paused and next_run_at <= now() and tenant_id <> all($2::uuid[]) order by next_run_at limit $1`, [opts.max ?? 20, off])).rows;
  });
  for (const s of due) {
    const why = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
      const u = await getUser(q, s.created_by);   // one query at a time on a connection
      const t = await getTenant(q, s.tenant_id);
      if (!t || t.status !== "active") return "The business isn’t active";
      if (!u || u.tenantId !== s.tenant_id || u.status !== "active" || !sells(u)) return "The person who saved it no longer sells here";
      if (!partOn(u.partsOff, "launch.sales.prospects")) return "Find prospects is switched off for the person who saved it";
      if (+s.last_opened_at < Date.now() - PAUSE_UNOPENED_DAYS * 86400000) return `Not opened for ${PAUSE_UNOPENED_DAYS} days`;
      return { role: (u.jobs.find((r) => sellsHere(r)) ?? u.role) as "owner" | "sales" };   // their selling job, if they have several
    });
    if (typeof why === "string") {
      await withPlatform({ userId: SYSTEM_USER_ID }, (q) => q.query("update sales.saved_searches set paused = true, paused_reason = $2 where id = $1", [s.id, why]));
      out.paused++;
      continue;
    }
    try {
      const n = await withTenant({ tenantId: s.tenant_id, userId: s.created_by, role: why.role }, (q) => refreshOne(q, s));
      out.ran++; out.matches += n;
    } catch (e) {
      out.failed++;
      const msg = e instanceof Data.ProviderUnavailable ? "The company data didn’t answer" : e instanceof z.ZodError ? "The saved filters are no longer valid" : "Refresh failed";
      await withPlatform({ userId: SYSTEM_USER_ID }, (q) => q.query(`update sales.saved_searches set last_error = $2,
        paused = paused or $3, paused_reason = case when $3 then $2 else paused_reason end,
        next_run_at = now() + make_interval(mins => $4) where id = $1`, [s.id, msg, e instanceof z.ZodError, RETRY_MINUTES]));
      if (!(e instanceof Data.ProviderUnavailable) && !(e instanceof z.ZodError)) console.error(JSON.stringify({ level: "error", msg: "saved search refresh failed", searchId: s.id, error: (e as Error).message }));
    }
  }
  return out;
}
