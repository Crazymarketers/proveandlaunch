/**
 * Running ads (migration 0062). Publishing straight to Meta and Google waits for the ads connection, so a business launches
 * an approved ad on its own ad account and records it here: the channel, the landing page and a start date. It gets a
 * tracked link (UTM tags) to paste into the ad, so visits and leads can be traced back to this ad. It then reports what
 * really happened, typed in or pasted from the ad platform's export. Every report publishes ad.results_reported, which
 * the learning module already turns into "prediction vs reality" for the experiment the ad came from.
 *
 * Rules: only approved drafts launch (the approvals inbox decided them); one launch per draft and channel; results are
 * append-only and periods never overlap (learning would count the same impressions twice). Launching and stopping need
 * ads.launch (owner, marketing lead); reporting needs ads.report (the whole marketing department and the owner).
 * Salespeople and platform staff are refused here and by RLS. Audited in the same transaction.
 */
import "server-only";
import { z } from "zod";
import { assertCan, type Actor, type Permission } from "@/modules/identity/permissions";
import { assertWritable, ReadOnlyAccount } from "@/modules/billing/standing";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { resultForTenant, simulatedClaimsIn, SIMULATED_CLAIM_MESSAGE } from "@/modules/research";
import { EU_COUNTRIES } from "@/shared/compliance/regions";

/** What every command returns: data and a message, or a reason a person can act on (with the field it's about). */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };

/** Where an ad can run. These are the business's own ad accounts, not data providers, so they may be named on screen. */
export const CHANNELS = ["meta", "google", "linkedin", "tiktok", "other"] as const;
/** One ad channel. */
export type Channel = (typeof CHANNELS)[number];
/** How screens name each channel. */
export const CHANNEL_LABEL: Record<Channel, string> = { meta: "Facebook and Instagram", google: "Google", linkedin: "LinkedIn", tiktok: "TikTok", other: "Somewhere else" };
const MEDIUM: Record<Channel, string> = { meta: "paid_social", google: "cpc", linkedin: "paid_social", tiktok: "paid_social", other: "paid" };
/**
 * What kind of ad it is. Housing, employment and credit/financial ads are "special ad categories" on Meta (and limited
 * on Google and LinkedIn): the platform blocks targeting by age, gender, postcode and lookalikes, and the ad must be
 * declared or it is taken down. Political and social-issue ads need the advertiser's authorisation and a "paid for by"
 * label, and are not run in the EU at all (finding IND-016, docs/industry/marketing/RULES.md).
 */
export const CATEGORIES = ["none", "housing", "employment", "financial", "politics"] as const;
/** One ad category. */
export type Category = (typeof CATEGORIES)[number];
/** How screens name each category. */
export const CATEGORY_LABEL: Record<Category, string> = { none: "None of these", housing: "Housing", employment: "Jobs", financial: "Credit, loans or other financial products", politics: "Politics, elections or social issues" };
/** What each category means for the ad, shown under the choice so the person declares it on the ad platform too. */
export const CATEGORY_NOTE: Record<Category, string> = {
  none: "",
  housing: "Declare it as a housing ad on the ad platform. You can’t target by age, gender, postcode or lookalike audiences.",
  employment: "Declare it as an employment ad on the ad platform. You can’t target by age, gender, postcode or lookalike audiences.",
  financial: "Declare it as a financial products ad on the ad platform. You can’t target by age, gender, postcode or lookalike audiences.",
  politics: "Get authorised for political ads on the ad platform first and add a “paid for by” label. These ads can’t run in the EU.",
};
/** The most countries one launch may list. */
export const MAX_COUNTRIES = 20;
/** The most rows one paste may carry (three months of daily rows). */
export const MAX_PASTE_ROWS = 92;
const NOT_FOUND = "That ad launch doesn’t exist.";

class Refusal extends Error { constructor(msg: string, public field?: string) { super(msg); } }
const refuse = (msg: string, field?: string): never => { throw new Refusal(msg, field); };
const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });
type Ctx = { q: Queryable; tenantId: string; userId: string; role: Actor["role"] };

/** Checks the permission, then runs `fn` in one tenant transaction. Refusals and bad input come back as results. */
async function run<T>(actor: Actor, perm: Permission, fn: (c: Ctx) => Promise<Result<T>>): Promise<Result<T>> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  try {
    return await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" },
      (q) => fn({ q, tenantId: actor.tenantId!, userId: actor.userId, role: actor.role }));
  } catch (e) {
    if (e instanceof Refusal) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) { const i = e.issues[0]; return { ok: false, error: i?.message ?? "Check the details and try again.", ...(i?.path[0] ? { field: String(i.path[0]) } : {}) }; }
    if (e instanceof ReadOnlyAccount) return { ok: false, error: e.message };
    throw e;
  }
}

// ---------- Pure helpers (exported for tests and screens) ----------

/** Today's date (UTC) as YYYY-MM-DD. */
const today = () => new Date().toISOString().slice(0, 10);
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z")) && new Date(s + "T00:00:00Z").toISOString().startsWith(s);

/**
 * Whether a landing page is safe to send ad traffic to and to show as a link: https only, a real public host name, no
 * user name or password in it, and not a private or local address.
 */
export function isSafeLandingUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || h.endsWith(".local") || h.endsWith(".internal") || h === "localhost" || h.endsWith(".localhost")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith("[")) return false;
  return raw.length <= 500;
}

/** A short, safe campaign name from the ad's headline, for utm_campaign. */
export function campaignSlug(headline: string): string {
  return headline.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "ad";
}

/**
 * Where each channel's traffic is said to come from. Google Analytics groups "facebook" (not "meta") into Paid Social,
 * so Meta ads use it (docs/industry/marketing/RULES.md).
 */
const SOURCE: Record<Channel, string> = { meta: "facebook", google: "google", linkedin: "linkedin", tiktok: "tiktok", other: "other" };

/** The landing page with tracking tags added, keeping the page's own parameters. utm_id ties visits to this ad. */
export function trackedUrl(landingUrl: string, channel: Channel, headline: string, draftId: string): string {
  const u = new URL(landingUrl);
  u.searchParams.set("utm_source", SOURCE[channel]);
  u.searchParams.set("utm_medium", MEDIUM[channel]);
  u.searchParams.set("utm_campaign", campaignSlug(headline));
  u.searchParams.set("utm_content", draftId.slice(0, 8));
  u.searchParams.set("utm_id", draftId);
  return u.toString();
}

/** Money typed by a person ("$1,234.50", "40") as whole cents, or null when it isn't a sensible amount. */
export function parseMoney(raw: string | number | null | undefined): number | null {
  const s = String(raw ?? "").trim().replace(/^[£$€]/, "").replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

/** A count typed or pasted by a person ("1,000", "1000"), or null. */
function parseCount(raw: string | number): number | null {
  const s = String(raw).trim().replace(/,/g, "");
  if (!/^\d{1,10}$/.test(s)) return null;
  const n = Number(s);
  return n <= 2_000_000_000 ? n : null;
}

// ---------- Launching ----------

const LaunchInput = z.object({
  draftId: z.string().uuid("That ad draft doesn’t exist."),
  channel: z.enum(CHANNELS, { message: "Choose where the ad is running." }),
  landingUrl: z.string().trim().max(500, "Keep the web address under 500 characters."),
  dailyBudget: z.union([z.string(), z.number()]).optional().nullable(),
  startedOn: z.string().trim(),
  countries: z.array(z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Use two-letter country codes, like NG or GB."), { message: "Choose the countries the ad is shown in." })
    .min(1, "Choose the countries the ad is shown in.").max(MAX_COUNTRIES, `List up to ${MAX_COUNTRIES} countries.`),
  category: z.enum(CATEGORIES, { message: "Choose what kind of ad it is." }),
  arconRef: z.string().trim().max(60, "Keep the approval number under 60 characters.").optional().nullable(),
}).strict();

/** What a launch form sends. Channel and category are any text here: they are checked on the server. */
export type LaunchFields = { draftId: string; channel: string; landingUrl: string; dailyBudget?: string | number | null; startedOn: string;
  countries: string[]; category: string; arconRef?: string | null };

/**
 * Records that an approved ad went live on one channel, and returns the tracked link to use in it. The ad itself is
 * published by the business on its own ad account (the ads connection will do this later).
 */
export function launchDraft(actor: Actor, meta: Meta, input: LaunchFields): Promise<Result<{ launchId: string; trackedUrl: string }>> {
  return run(actor, "ads.launch", async (c) => {
    const i = LaunchInput.parse(input ?? {});
    if (!i.landingUrl.toLowerCase().startsWith("https://")) refuse("Use the https:// address of the page the ad sends people to.", "landingUrl");
    if (!isSafeLandingUrl(i.landingUrl)) refuse("Enter the public web address of your landing page, like https://yourbusiness.com/offer.", "landingUrl");
    if (!isDate(i.startedOn)) refuse("Enter the day the ad started.", "startedOn");
    if (i.startedOn > today()) refuse("The start day can’t be in the future. Record the ad once it’s live.", "startedOn");
    const countries = [...new Set(i.countries)];
    const arconRef = i.arconRef?.trim() || null;
    // Nigeria: every ad must be vetted by ARCON's Advertising Standards Panel before it is exposed (ARCON Act 2022).
    if (countries.includes("NG") && !arconRef) refuse("Ads shown in Nigeria need ARCON vetting approval before they run. Enter the approval number.", "arconRef");
    if (i.category === "politics" && countries.some((cc) => EU_COUNTRIES.has(cc)))
      refuse("The big ad platforms no longer run political or social-issue ads in the EU. Remove the EU countries.", "countries");
    const budget = i.dailyBudget === undefined || i.dailyBudget === null || String(i.dailyBudget).trim() === "" ? null : parseMoney(i.dailyBudget);
    if (budget === null && i.dailyBudget !== undefined && i.dailyBudget !== null && String(i.dailyBudget).trim() !== "") refuse("Enter the daily budget as an amount, like 40 or 40.00.", "dailyBudget");
    await assertWritable(c.q, c.tenantId, c.role === "owner" ? "owner" : "team");
    const d = (await c.q.query<{ id: string; headline: string; body: string; status: string; experiment_id: string }>(
      "select id, headline, body, status, experiment_id from ads.campaign_drafts where id = $1 and tenant_id = $2 for update", [i.draftId, c.tenantId])).rows[0];
    if (!d) return refuse("That ad draft doesn’t exist.");
    if (d.status !== "approved") refuse("Only an approved ad can be launched. Send it for approval first.");
    // The copy may have been edited at approval: before it goes public, it may not quote the simulated people or state
    // their shares as fact (FTC 16 CFR 465, CAP Code 3.7; docs/industry/research/RULES.md).
    const research = await resultForTenant(c.q, d.experiment_id);
    if (research && simulatedClaimsIn(`${d.headline}\n${d.body}`, research).length) refuse(SIMULATED_CLAIM_MESSAGE);
    const taken = await c.q.query("select 1 from ads.launches where tenant_id = $1 and draft_id = $2 and channel = $3", [c.tenantId, d.id, i.channel]);
    if (taken.rowCount) refuse(`This ad is already recorded as running on ${CHANNEL_LABEL[i.channel]}.`, "channel");
    const link = trackedUrl(i.landingUrl, i.channel, d.headline, d.id);
    const launchId = (await c.q.query<{ id: string }>(`insert into ads.launches(tenant_id, draft_id, channel, landing_url, tracked_url, daily_budget_cents, started_on, created_by,
      countries, category, arcon_ref) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
      [c.tenantId, d.id, i.channel, i.landingUrl, link, budget, i.startedOn, c.userId, countries, i.category, arconRef])).rows[0].id;
    await audit(c.q, { action: "ad.launched", targetType: "ad_launch", targetId: launchId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { draftId: d.id, channel: i.channel, dailyBudgetCents: budget, startedOn: i.startedOn, countries, category: i.category, arconRef } });
    await publish(c.q, { type: "ad.launched", payload: { launchId, draftId: d.id, experimentId: d.experiment_id, channel: i.channel } });
    return ok({ launchId, trackedUrl: link }, `Recorded as live on ${CHANNEL_LABEL[i.channel]}. Use the tracked link in your ad.`);
  });
}

/** Marks a live ad as stopped (on the given day, or today). Results after that day are refused. */
export function stopLaunch(actor: Actor, meta: Meta, launchId: string, stoppedOn?: string): Promise<Result<undefined>> {
  return run(actor, "ads.launch", async (c) => {
    if (typeof launchId !== "string" || !/^[0-9a-f-]{36}$/i.test(launchId)) return refuse(NOT_FOUND);
    const day = (typeof stoppedOn === "string" && stoppedOn.trim()) || today();
    if (!isDate(day)) refuse("Enter the day the ad stopped.", "stoppedOn");
    if (day > today()) refuse("The stop day can’t be in the future.", "stoppedOn");
    const l = (await c.q.query<{ status: string; started_on: string; last: string | null }>(
      `select status, started_on::text, (select max(period_end)::text from ads.results r where r.launch_id = l.id) last
       from ads.launches l where id = $1 and tenant_id = $2 for update`, [launchId, c.tenantId])).rows[0];
    if (!l) return refuse(NOT_FOUND);
    if (l.status === "stopped") refuse("This ad is already stopped.");
    if (day < l.started_on) refuse("The stop day can’t be before the ad started.", "stoppedOn");
    if (l.last && day < l.last) refuse(`Results are already reported up to ${l.last}. Pick that day or later.`, "stoppedOn");
    await assertWritable(c.q, c.tenantId, c.role === "owner" ? "owner" : "team");
    await c.q.query("update ads.launches set status = 'stopped', stopped_on = $3, updated_at = now() where id = $1 and tenant_id = $2", [launchId, c.tenantId, day]);
    await audit(c.q, { action: "ad.stopped", targetType: "ad_launch", targetId: launchId, ip: meta.ip, userAgent: meta.userAgent, metadata: { stoppedOn: day } });
    return ok(undefined, "Marked as stopped");
  });
}

// ---------- Reporting results ----------

/** One period's real numbers, as a person types them. */
export type ResultInput = { launchId: string; periodStart: string; periodEnd: string; impressions: number | string; clicks: number | string; conversions: number | string; spend: number | string };
type Row = { periodStart: string; periodEnd: string; impressions: number; clicks: number; conversions: number; spendCents: number };

/** Checks one period's numbers; returns the row or a refusal message and field. */
function checkRow(r: Omit<ResultInput, "launchId">): Row | { error: string; field: string } {
  if (!isDate(String(r.periodStart))) return { error: "Enter the first day these numbers cover.", field: "periodStart" };
  if (!isDate(String(r.periodEnd))) return { error: "Enter the last day these numbers cover.", field: "periodEnd" };
  if (r.periodEnd < r.periodStart) return { error: "The last day must be on or after the first day.", field: "periodEnd" };
  if (r.periodEnd > today()) return { error: "These numbers can’t cover days in the future.", field: "periodEnd" };
  const impressions = parseCount(r.impressions), clicks = parseCount(r.clicks), conversions = parseCount(r.conversions), spendCents = parseMoney(r.spend);
  if (impressions === null) return { error: "Enter impressions as a whole number.", field: "impressions" };
  if (clicks === null) return { error: "Enter clicks as a whole number.", field: "clicks" };
  if (clicks > impressions) return { error: "Clicks can’t be more than impressions.", field: "clicks" };
  if (conversions === null) return { error: "Enter conversions (leads or sales) as a whole number. Use 0 if none.", field: "conversions" };
  if (conversions > impressions) return { error: "Conversions can’t be more than impressions.", field: "conversions" };
  if (spendCents === null) return { error: "Enter the spend as an amount, like 25 or 25.40.", field: "spend" };
  return { periodStart: String(r.periodStart), periodEnd: String(r.periodEnd), impressions, clicks, conversions, spendCents };
}

/** Writes checked rows for one launch: inside its dates, no overlaps, audited, each one published to learning. */
async function saveRows(c: Ctx, meta: Meta, launchId: string, rows: Row[], source: "manual" | "paste"): Promise<number> {
  if (!/^[0-9a-f-]{36}$/i.test(launchId)) return refuse(NOT_FOUND);
  // One writer per launch at a time, so two reports can't both pass the overlap check.
  await c.q.query("select pg_advisory_xact_lock(hashtextextended('ads.results:' || $1, 0))", [launchId]);
  const l = (await c.q.query<{ draft_id: string; experiment_id: string; started_on: string; stopped_on: string | null }>(
    `select l.draft_id, d.experiment_id, l.started_on::text, l.stopped_on::text from ads.launches l join ads.campaign_drafts d on d.id = l.draft_id and d.tenant_id = l.tenant_id
     where l.id = $1 and l.tenant_id = $2`, [launchId, c.tenantId])).rows[0];
  if (!l) return refuse(NOT_FOUND);
  await assertWritable(c.q, c.tenantId, c.role === "owner" ? "owner" : "team");
  const sorted = [...rows].sort((a, b) => a.periodStart.localeCompare(b.periodStart));
  for (let k = 1; k < sorted.length; k++) if (sorted[k].periodStart <= sorted[k - 1].periodEnd) refuse(`Two rows cover ${sorted[k].periodStart}. Each day should appear once.`);
  for (const r of rows) {
    if (r.periodStart < l.started_on) refuse(`These numbers start before the ad did (${l.started_on}).`, "periodStart");
    if (l.stopped_on && r.periodEnd > l.stopped_on) refuse(`The ad stopped on ${l.stopped_on}, so it can’t have results after that.`, "periodEnd");
    const clash = await c.q.query<{ s: string; e: string }>(`select period_start::text s, period_end::text e from ads.results
      where tenant_id = $1 and launch_id = $2 and period_start <= $4 and period_end >= $3 limit 1`, [c.tenantId, launchId, r.periodStart, r.periodEnd]);
    if (clash.rowCount) refuse(`Results for ${clash.rows[0].s} to ${clash.rows[0].e} are already reported. Report only the days that are missing.`, "periodStart");
  }
  for (const r of rows) {
    const id = (await c.q.query<{ id: string }>(`insert into ads.results(tenant_id, launch_id, period_start, period_end, impressions, clicks, conversions, spend_cents, source, reported_by)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`, [c.tenantId, launchId, r.periodStart, r.periodEnd, r.impressions, r.clicks, r.conversions, r.spendCents, source, c.userId])).rows[0].id;
    await publish(c.q, { type: "ad.results_reported", payload: { campaignId: l.draft_id, experimentId: l.experiment_id, impressions: r.impressions, clicks: r.clicks,
      conversions: r.conversions, spendCents: r.spendCents, periodEnd: new Date(r.periodEnd + "T23:59:59Z").toISOString() } });
    void id;
  }
  const sum = rows.reduce((a, r) => ({ impressions: a.impressions + r.impressions, clicks: a.clicks + r.clicks, conversions: a.conversions + r.conversions, spendCents: a.spendCents + r.spendCents }),
    { impressions: 0, clicks: 0, conversions: 0, spendCents: 0 });
  await audit(c.q, { action: "ad.results_reported", targetType: "ad_launch", targetId: launchId, ip: meta.ip, userAgent: meta.userAgent, metadata: { rows: rows.length, source, ...sum } });
  return rows.length;
}

/** Reports one period's real results for a launched ad. They reach Learning's prediction vs reality. */
export function reportResults(actor: Actor, meta: Meta, input: ResultInput): Promise<Result<undefined>> {
  return run(actor, "ads.report", async (c) => {
    const row = checkRow((input ?? {}) as ResultInput);
    if ("error" in row) refuse(row.error, row.field);
    await saveRows(c, meta, String(input?.launchId ?? ""), [row as Row], "manual");
    return ok(undefined, "Results saved. Learning compares them with what the test predicted.");
  });
}

/** Splits one pasted line on tabs (spreadsheet copy) or commas outside quotes (CSV export). */
function cells(line: string): string[] {
  if (line.includes("\t")) return line.split("\t").map((s) => s.trim());
  const out: string[] = []; let cur = "", quoted = false;
  for (const ch of line) {
    if (ch === "\"") { quoted = !quoted; continue; }
    if (ch === "," && !quoted) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const PasteInput = z.object({ launchId: z.string(), text: z.string().max(20_000, "That’s too much to paste at once. Paste up to three months of rows.") }).strict();

/**
 * Reports many periods at once, pasted from a spreadsheet or the ad platform's export. Columns, in order: first day, last
 * day, impressions, clicks, conversions, spend. A header row is skipped. All rows are saved, or none (with the row to fix).
 */
export function reportPasted(actor: Actor, meta: Meta, input: z.input<typeof PasteInput>): Promise<Result<{ rows: number }>> {
  return run(actor, "ads.report", async (c) => {
    const p = PasteInput.parse(input);
    const lines = p.text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length && !/\d{4}-\d{2}-\d{2}/.test(cells(lines[0])[0] ?? "")) lines.shift();
    if (!lines.length) refuse("Paste at least one row: first day, last day, impressions, clicks, conversions, spend.", "text");
    if (lines.length > MAX_PASTE_ROWS) refuse(`Paste up to ${MAX_PASTE_ROWS} rows at a time.`, "text");
    const rows: Row[] = [];
    lines.forEach((line, n) => {
      const v = cells(line);
      if (v.length < 6) refuse(`Row ${n + 1} needs six columns: first day, last day, impressions, clicks, conversions, spend.`, "text");
      const r = checkRow({ periodStart: v[0], periodEnd: v[1], impressions: v[2], clicks: v[3], conversions: v[4], spend: v[5] });
      if ("error" in r) refuse(`Row ${n + 1}: ${r.error}`, "text");
      rows.push(r as Row);
    });
    const saved = await saveRows(c, meta, p.launchId, rows, "paste");
    return ok({ rows: saved }, `${saved} ${saved === 1 ? "row" : "rows"} saved. Learning compares them with what the test predicted.`);
  });
}

// ---------- Reading ----------

/** One reported period. */
export type ResultRow = { periodStart: string; periodEnd: string; impressions: number; clicks: number; conversions: number; spendCents: number; source: string };
/** A launched ad with its totals and the rates people judge ads by. */
export type Launch = {
  id: string; draftId: string; experimentId: string; headline: string; optionLabel: string; channel: Channel; channelLabel: string;
  landingUrl: string; trackedUrl: string; dailyBudgetCents: number | null; startedOn: string; stoppedOn: string | null; status: "live" | "stopped";
  totals: { impressions: number; clicks: number; conversions: number; spendCents: number };
  /** Clicks per impression, or null before any impressions. */
  ctr: number | null;
  /** Spend per conversion in cents, or null before the first conversion. */
  costPerConversionCents: number | null;
  results: ResultRow[];
};

/** The business's launched ads, newest first, with their results. Readable by the marketing department and the owner. */
export function launches(actor: Actor): Promise<Result<Launch[]>> {
  return run(actor, "ads.report", async (c) => {
    const ls = (await c.q.query<{ id: string; draft_id: string; experiment_id: string; headline: string; option_label: string; channel: Channel; landing_url: string; tracked_url: string;
      daily_budget_cents: number | null; started_on: string; stopped_on: string | null; status: "live" | "stopped" }>(
      `select l.id, l.draft_id, d.experiment_id, d.headline, d.option_label, l.channel, l.landing_url, l.tracked_url, l.daily_budget_cents, l.started_on::text, l.stopped_on::text, l.status
       from ads.launches l join ads.campaign_drafts d on d.id = l.draft_id and d.tenant_id = l.tenant_id
       where l.tenant_id = $1 order by l.created_at desc limit 200`, [c.tenantId])).rows;
    const rs = ls.length ? (await c.q.query<{ launch_id: string; period_start: string; period_end: string; impressions: number; clicks: number; conversions: number; spend_cents: string; source: string }>(
      `select launch_id, period_start::text, period_end::text, impressions, clicks, conversions, spend_cents::text, source from ads.results
       where tenant_id = $1 and launch_id = any($2::uuid[]) order by period_start`, [c.tenantId, ls.map((l) => l.id)])).rows : [];
    return ok(ls.map((l): Launch => {
      const results = rs.filter((r) => r.launch_id === l.id).map((r) => ({ periodStart: r.period_start, periodEnd: r.period_end, impressions: r.impressions, clicks: r.clicks,
        conversions: r.conversions, spendCents: Number(r.spend_cents), source: r.source }));
      const totals = results.reduce((a, r) => ({ impressions: a.impressions + r.impressions, clicks: a.clicks + r.clicks, conversions: a.conversions + r.conversions, spendCents: a.spendCents + r.spendCents }),
        { impressions: 0, clicks: 0, conversions: 0, spendCents: 0 });
      return { id: l.id, draftId: l.draft_id, experimentId: l.experiment_id, headline: l.headline, optionLabel: l.option_label, channel: l.channel, channelLabel: CHANNEL_LABEL[l.channel],
        landingUrl: l.landing_url, trackedUrl: l.tracked_url, dailyBudgetCents: l.daily_budget_cents, startedOn: l.started_on, stoppedOn: l.stopped_on, status: l.status, totals,
        ctr: totals.impressions ? totals.clicks / totals.impressions : null,
        costPerConversionCents: totals.conversions ? Math.round(totals.spendCents / totals.conversions) : null, results };
    }));
  });
}
