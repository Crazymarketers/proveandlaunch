/**
 * SMS delivery reports (owner, 20 Dec 2026: "the report should be very detailed: when it was sent, how it was sent,
 * when it was collected, when it was submitted, delivery status ... plus a graph that shows network percentage and
 * one that shows delivery percentage"). One report for every department, filtered on the server.
 *
 * What each person sees is decided by row-level security (migration 0091), not by this file: the owner sees every
 * message, a department lead their department's, anyone else the campaigns they made or started, and API or SMPP
 * traffic only the owner and the marketing lead. The report adds filters on top and never widens that.
 *
 * The times, in the order a message lives:
 *  - Sent: when the person pressed Send (the campaign's start) or, for the API and SMPP, when it reached us.
 *  - Collected: when the gateway accepted (and charged) it.
 *  - Submitted: when it was handed to the network.
 *  - Report: when the network's final delivery report came back (delivered, undelivered, expired, rejected...).
 *
 * The super admin's version (platformReport) reads counts and a masked page of messages through definer functions,
 * never the text or the full number, so tracing a delivery problem needs no support session.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { userNames, tenantNames } from "@/modules/identity/directory";
import { decryptSmsText } from "./text";
import { SENSITIVE_HIDDEN } from "./sensitive";
import { asBusiness, asPlatform } from "./access";

/** Every message status, in the order a message moves through them. "failed" is shown as "Undelivered". */
export const SMS_STATUSES = ["held", "scheduled", "queued", "submitting", "submitted", "delivered", "failed", "expired", "rejected", "unknown", "cancelled"] as const;
/** One of {@link SMS_STATUSES}. */
export type SmsStatus = (typeof SMS_STATUSES)[number];
/** How a message reached us: a campaign from the web app, the HTTP API, or an SMPP connection. */
export const SMS_DOORS = ["web", "http", "smpp"] as const;
/** The departments a campaign can belong to (messaging.department_of). */
export const SMS_DEPARTMENTS = ["owner", "marketing", "sales", "research", "front_desk"] as const;

/** Longest period one report covers, so a report is always a bounded read on the (tenant, accepted_at) index. */
export const REPORT_MAX_DAYS = 31;
/** Rows per page of the detailed list. */
export const REPORT_PAGE = 50;
/** Downloads one person may make in an hour. */
export const EXPORTS_PER_HOUR = 10;
/** Most rows in one download. */
export const REPORT_EXPORT_MAX = 50_000;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Filter = z.object({
  from: day.optional(), to: day.optional(),
  status: z.enum(SMS_STATUSES).optional(),
  network: z.string().regex(/^[a-z0-9_]{1,20}$/).optional(),
  door: z.enum(SMS_DOORS).optional(),
  department: z.enum(SMS_DEPARTMENTS).optional(),
  person: z.string().uuid().optional(),
  campaign: z.string().uuid().optional(),
  q: z.string().trim().max(20).optional(),
  after: z.string().regex(/^\d+$/).optional(),
}).strip();
/** The report's filters, as they arrive from the page's address (all optional). */
export type ReportFilter = z.input<typeof Filter>;

/** One message in the detailed list. Numbers and texts belong to the business and only it sees them. */
export type ReportRow = {
  id: string; ref: string; to: string; network: string; country: string; sender: string; door: (typeof SMS_DOORS)[number];
  campaign: string | null; campaignId: string | null; department: string | null; sentBy: string | null;
  sentAt: Date; collectedAt: Date; releaseAt: Date; submittedAt: Date | null; reportAt: Date | null;
  status: SmsStatus; errorMeaning: string | null; parts: number; costUcr: number;
};

/** The whole report: totals, the two graphs' figures, messages per day, and one page of messages. */
export type SmsReport = {
  from: string; to: string;
  totals: { messages: number; parts: number; costUcr: number };
  byStatus: { status: SmsStatus; messages: number }[];
  byNetwork: { network: string; messages: number; delivered: number }[];
  byDay: { day: string; delivered: number; undelivered: number; pending: number }[];
  rows: ReportRow[]; next: string | null;
  /** Who and which campaigns this person may filter by (only what they can see). */
  people: { id: string; name: string }[]; campaigns: { id: string; name: string }[];
};

/** Turns the page's dates into a bounded window: the last 7 days by default, never more than 31, `to` inclusive. */
function window(f: z.infer<typeof Filter>): { from: Date; to: Date; fromDay: string; toDay: string } {
  const today = new Date().toISOString().slice(0, 10);
  let toDay = f.to ?? today;
  if (toDay > today) toDay = today;
  const to = new Date(`${toDay}T00:00:00Z`); to.setUTCDate(to.getUTCDate() + 1);
  let from = new Date(`${f.from ?? toDay}T00:00:00Z`);
  if (!f.from) from.setUTCDate(from.getUTCDate() - 6);
  if (from >= to) { from = new Date(to); from.setUTCDate(from.getUTCDate() - 1); }
  const min = new Date(to); min.setUTCDate(min.getUTCDate() - REPORT_MAX_DAYS);
  if (from < min) from = min;
  return { from, to, fromDay: from.toISOString().slice(0, 10), toDay };
}

/** The where-clause for a filter, with its arguments: shared by the figures, the page and the download. */
function where(f: z.infer<typeof Filter>, w: { from: Date; to: Date }, tenantId: string): { sql: string; args: unknown[] } {
  const args: unknown[] = [tenantId, w.from, w.to];
  const parts = ["m.tenant_id = $1", "m.accepted_at >= $2", "m.accepted_at < $3"];
  const add = (sql: string, v: unknown) => { args.push(v); parts.push(sql.replace("?", `$${args.length}`)); };
  if (f.status) add("m.status = ?", f.status);
  if (f.network) add("m.network = ?", f.network);
  if (f.door) add("m.door = ?", f.door);
  if (f.department) add("c.department = ?", f.department);
  if (f.person) add("c.started_by = ?", f.person);
  if (f.campaign) add("m.campaign_id = ?", f.campaign);
  // A number search matches its digits anywhere at the end, as people type the local form (0803...) or the full one.
  if (f.q) { const d = f.q.replace(/\D/g, "").replace(/^0/, ""); if (d.length >= 4) add("m.msisdn::text like ?", `%${d}`); else if (/^[0-9a-f]{16}$/i.test(f.q)) add("m.ref = ?", f.q.toLowerCase()); }
  return { sql: parts.join(" and "), args };
}

const ROW_COLS = `m.id::text, m.ref, m.msisdn::text msisdn, m.network, m.country, m.sender, m.door, m.campaign_id::text campaign_id,
  c.name campaign, c.department, c.started_by::text started_by, coalesce(c.started_at, m.accepted_at) sent_at, m.accepted_at, m.release_at,
  m.submitted_at, m.done_at, m.status, messaging.gw_error_meaning(m.error_code, m.status) error_meaning, m.parts, m.price_ucr::text price_ucr`;
type RawRow = { id: string; ref: string; msisdn: string; network: string; country: string; sender: string; door: ReportRow["door"];
  campaign_id: string | null; campaign: string | null; department: string | null; started_by: string | null; sent_at: Date;
  accepted_at: Date; release_at: Date; submitted_at: Date | null; done_at: Date | null; status: SmsStatus; error_meaning: string | null;
  parts: number; price_ucr: string };
const toRow = (r: RawRow, names: Map<string, string>): ReportRow => ({ id: r.id, ref: r.ref, to: r.msisdn, network: r.network, country: r.country,
  sender: r.sender, door: r.door, campaign: r.campaign, campaignId: r.campaign_id, department: r.department,
  sentBy: r.started_by ? names.get(r.started_by) ?? "Someone who left" : null, sentAt: r.sent_at, collectedAt: r.accepted_at,
  releaseAt: r.release_at, submittedAt: r.submitted_at, reportAt: ["delivered", "failed", "expired", "rejected", "unknown", "cancelled"].includes(r.status) ? r.done_at : null,
  status: r.status, errorMeaning: r.error_meaning, parts: r.parts, costUcr: Number(r.price_ucr) });

/** The report for the signed-in person, within what they may see. Bad filters are dropped rather than refused. */
export function smsReport(actor: Actor, input: ReportFilter = {}): Promise<SmsReport> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const p = Filter.safeParse(input);
    const f = p.success ? p.data : {};
    const w = window(f);
    const { sql, args } = where(f, w, tenantId);
    const from = "messaging.messages m left join messaging.campaigns c on c.id = m.campaign_id";
    const tot = (await q.query<{ n: string; parts: string; cost: string }>(`select count(*)::text n, coalesce(sum(m.parts),0)::text parts,
      coalesce(sum(m.price_ucr),0)::text cost from ${from} where ${sql}`, args)).rows[0];
    const byStatus = (await q.query<{ status: SmsStatus; n: string }>(`select m.status, count(*)::text n from ${from} where ${sql} group by 1`, args)).rows
      .map((r) => ({ status: r.status, messages: Number(r.n) })).sort((a, b) => SMS_STATUSES.indexOf(a.status) - SMS_STATUSES.indexOf(b.status));
    const byNetwork = (await q.query<{ network: string; n: string; d: string }>(`select m.network, count(*)::text n,
      count(*) filter (where m.status = 'delivered')::text d from ${from} where ${sql} group by 1 order by 2 desc`, args)).rows
      .map((r) => ({ network: r.network, messages: Number(r.n), delivered: Number(r.d) })).sort((a, b) => b.messages - a.messages);
    const byDay = (await q.query<{ day: string; d: string; u: string; p: string }>(`select to_char(m.accepted_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      count(*) filter (where m.status = 'delivered')::text d,
      count(*) filter (where m.status in ('failed','expired','rejected','unknown','cancelled'))::text u,
      count(*) filter (where m.status in ('held','scheduled','queued','submitting','submitted'))::text p
      from ${from} where ${sql} group by 1 order by 1`, args)).rows.map((r) => ({ day: r.day, delivered: Number(r.d), undelivered: Number(r.u), pending: Number(r.p) }));
    // Keyset paging on id (newest first): ids grow with time, and the window keeps the scan on the tenant's index.
    const pageArgs = [...args];
    let pageSql = sql;
    if (f.after) { pageArgs.push(f.after); pageSql += ` and m.id < $${pageArgs.length}`; }
    const raw = (await q.query<RawRow>(`select ${ROW_COLS} from ${from} where ${pageSql} order by m.id desc limit ${REPORT_PAGE + 1}`, pageArgs)).rows;
    const more = raw.length > REPORT_PAGE;
    const page = raw.slice(0, REPORT_PAGE);
    const camps = (await q.query<{ id: string; name: string; started_by: string | null; created_by: string | null }>(
      `select id::text, name, started_by::text, created_by::text from messaging.campaigns where tenant_id = $1 order by created_at desc limit 200`, [tenantId])).rows;
    const ids = [...new Set([...page.map((r) => r.started_by), ...camps.flatMap((c) => [c.started_by, c.created_by])].filter((x): x is string => !!x))];
    const names = await userNames(q, ids);
    return {
      from: w.fromDay, to: w.toDay,
      totals: { messages: Number(tot.n), parts: Number(tot.parts), costUcr: Number(tot.cost) },
      byStatus, byNetwork, byDay, rows: page.map((r) => toRow(r, names)), next: more ? page[page.length - 1].id : null,
      people: ids.map((id) => ({ id, name: names.get(id) ?? "Someone who left" })).sort((a, b) => a.name.localeCompare(b.name)),
      campaigns: camps.map((c) => ({ id: c.id, name: c.name })),
    };
  });
}

/** Most pieces one report download can be split into (50,000 messages each, so 1,000,000 in all). */
export const REPORT_MAX_PARTS = 20;
/** The download formats: CSV and Excel hold every message of a piece; PDF is a printable summary (BetaSMS spec phase 4b). */
export const REPORT_FORMATS = ["csv", "xlsx", "pdf"] as const;
/** One download format. */
export type ReportFormat = (typeof REPORT_FORMATS)[number];
/** A report file ready to send: its bytes, content type, name, and how many pieces the whole report has. */
export type ReportFile = { body: Uint8Array; type: string; name: string; parts: number; part: number };
/** Messages listed at the end of a PDF summary (no texts: a PDF gets printed and passed around). */
const PDF_ROWS = 300;
const HEAD = ["Message id", "To", "Network", "Sender", "How it was sent", "Campaign", "Department", "Sent by", "Sent", "Collected", "Submitted", "Report", "Status", "Why", "Parts", "Cost (credits)", "Message"];

/**
 * The report as a download, in pieces of {@link REPORT_EXPORT_MAX} messages newest first ("reports in pieces", spec
 * phase 4b): CSV or Excel with the text when it is still kept (90 days) and not hidden (sensitive campaigns, 0099), or
 * a PDF summary. Same rows the person sees on the Reports page, under the same row-level security. Returns null when
 * the person has downloaded EXPORTS_PER_HOUR files this hour. Writes sms.report_exported to the audit log: a download
 * holds people's numbers.
 */
export function smsReportFile(actor: Actor, input: ReportFilter & { part?: string | number }, format: ReportFormat, meta: { ip: string; userAgent: string }): Promise<ReportFile | null> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const { audit, countMine } = await import("@/shared/security/audit");
    // Each download reads and opens up to 50,000 texts, so a person gets EXPORTS_PER_HOUR an hour (ASVS L2 limits on
    // costly actions; security review, 20 Dec 2026). The audit log is the counter. Null tells the route to say so.
    // One person's downloads wait for each other, so a burst of parallel requests can't all see the old count (S-207).
    await q.query("select pg_advisory_xact_lock(hashtextextended('sms.report_export:' || app.current_user_id()::text, 0))");
    if (await countMine(q, "sms.report_exported", 60) >= EXPORTS_PER_HOUR) return null;
    const { assertFeature } = await import("./features");
    await assertFeature(q, tenantId, "exports");
    const p = Filter.safeParse(input);
    const f = p.success ? p.data : {};
    const w = window(f);
    const { sql, args } = where(f, w, tenantId);
    const total = Number((await q.query<{ n: string }>(`select count(*)::text n from messaging.messages m left join messaging.campaigns c on c.id = m.campaign_id where ${sql}`, args)).rows[0].n);
    const parts = Math.max(1, Math.min(REPORT_MAX_PARTS, Math.ceil(total / REPORT_EXPORT_MAX)));
    const part = Math.min(parts, Math.max(1, Math.floor(Number(input.part ?? 1)) || 1));
    const limit = format === "pdf" ? PDF_ROWS : REPORT_EXPORT_MAX;
    const offset = format === "pdf" ? 0 : (part - 1) * REPORT_EXPORT_MAX;
    const raw = (await q.query<RawRow & { text_enc: string | null; hidden: boolean }>(`select ${ROW_COLS}, ${format === "pdf" ? "null::text" : "t.text_enc"} text_enc, ${SENSITIVE_HIDDEN} hidden
      from messaging.messages m left join messaging.campaigns c on c.id = m.campaign_id left join messaging.message_texts t on t.message_id = m.id
      where ${sql} order by m.id desc limit ${limit} offset ${offset}`, args)).rows;
    const names = await userNames(q, raw.map((r) => r.started_by));
    await audit(q, { action: "sms.report_exported", targetType: "sms_report", targetId: tenantId, ip: meta.ip.slice(0, 100), userAgent: meta.userAgent.slice(0, 400),
      metadata: { rows: raw.length, from: w.fromDay, to: w.toDay, format, part, parts, filters: { ...f, after: undefined } } });
    const iso = (d: Date | null) => (d ? new Date(d).toISOString() : "");
    const stamp = new Date().toISOString().slice(0, 10);
    const name = `sms-report-${w.fromDay}-to-${w.toDay}${parts > 1 ? `-part-${part}-of-${parts}` : ""}`;
    const rows = raw.map((r) => {
      const x = toRow(r, names);
      let text = "";
      // A sensitive campaign's text (0099) is left out for anyone but the owner and the person who made it.
      if (r.hidden) text = "(sensitive: hidden)";
      // A campaign message's text is sealed per message; one that can't be opened is left blank rather than failing the download.
      else if (r.text_enc) { try { text = decryptSmsText(tenantId, r.ref, r.text_enc); } catch { text = ""; } }
      return [x.ref, x.to, x.network, x.sender, DOOR_WORDS[x.door], x.campaign ?? "", x.department ?? "", x.sentBy ?? "", iso(x.sentAt), iso(x.collectedAt),
        iso(x.submittedAt), iso(x.reportAt), STATUS_WORDS[x.status], x.errorMeaning ?? "", String(x.parts), (x.costUcr / 1_000_000).toString(), text];
    });
    if (format === "csv") {
      const body = new TextEncoder().encode([HEAD, ...rows].map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n");
      return { body, type: "text/csv; charset=utf-8", name: `${name}.csv`, parts, part };
    }
    if (format === "xlsx") {
      const { xlsx, XLSX_TYPE } = await import("@/shared/files/xlsx");
      // Numbers stay text (a phone number must not become 2.348E+12); parts and cost are real numbers to add up.
      const cells = rows.map((r) => r.map((v, i) => (i === 14 || i === 15 ? Number(v) : v)));
      return { body: await xlsx("SMS report", HEAD, cells), type: XLSX_TYPE, name: `${name}.xlsx`, parts, part };
    }
    const { pdf, table, PDF_TYPE } = await import("@/shared/files/pdf");
    const sum = (await q.query<{ status: SmsStatus; n: string; cost: string }>(`select m.status, count(*)::text n, coalesce(sum(m.price_ucr),0)::text cost
      from messaging.messages m left join messaging.campaigns c on c.id = m.campaign_id where ${sql} group by 1`, args)).rows;
    const nets = (await q.query<{ network: string; n: string; d: string }>(`select m.network, count(*)::text n, count(*) filter (where m.status = 'delivered')::text d
      from messaging.messages m left join messaging.campaigns c on c.id = m.campaign_id where ${sql} group by 1 order by 2 desc`, args)).rows;
    const days = (await q.query<{ day: string; n: string; d: string }>(`select to_char(m.accepted_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::text n,
      count(*) filter (where m.status = 'delivered')::text d from messaging.messages m left join messaging.campaigns c on c.id = m.campaign_id where ${sql} group by 1 order by 1`, args)).rows;
    const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : "-");
    const cost = sum.reduce((n, r) => n + Number(r.cost), 0) / 1_000_000;
    const lines = [
      { text: "SMS report", heading: true },
      { text: `${w.fromDay} to ${w.toDay} (UTC) · ${total.toLocaleString("en-GB")} messages · ${cost.toLocaleString("en-GB")} credits · made ${stamp}` },
      { text: "" }, { text: "By status", heading: true },
      ...table(["Status", "Messages", "Share"], sum.sort((a, b) => SMS_STATUSES.indexOf(a.status) - SMS_STATUSES.indexOf(b.status)).map((r) => [STATUS_WORDS[r.status], Number(r.n).toLocaleString("en-GB"), pct(Number(r.n), total)])),
      { text: "" }, { text: "By network", heading: true },
      ...table(["Network", "Messages", "Delivered", "Delivery rate"], nets.map((r) => [r.network, Number(r.n).toLocaleString("en-GB"), Number(r.d).toLocaleString("en-GB"), pct(Number(r.d), Number(r.n))])),
      { text: "" }, { text: "By day", heading: true },
      ...table(["Day", "Messages", "Delivered", "Delivery rate"], days.map((r) => [r.day, Number(r.n).toLocaleString("en-GB"), Number(r.d).toLocaleString("en-GB"), pct(Number(r.d), Number(r.n))])),
      { text: "" }, { text: `Latest ${Math.min(PDF_ROWS, raw.length).toLocaleString("en-GB")} messages (numbers masked; full numbers and texts are in the Excel and CSV downloads)`, heading: true },
      ...table(["Message id", "To", "Network", "Sender", "Collected", "Status", "Why"], rows.map((r) => [r[0], maskNumber(r[1]), r[2], r[3], r[9].slice(0, 16).replace("T", " "), r[12], r[13]]), 30),
    ];
    return { body: pdf(lines, `SMS report ${w.fromDay} to ${w.toDay}`), type: PDF_TYPE, name: `${name}.pdf`, parts: 1, part: 1 };
  });
}

/** A number with its middle digits hidden, for the printable PDF (S-294): full numbers stay in CSV and Excel. */
function maskNumber(n: string): string {
  return n.length > 7 ? n.slice(0, 5) + "*".repeat(n.length - 8) + n.slice(-3) : n;
}

/** The report as CSV text, the first piece only (kept for callers that want a string). */
export async function smsReportCsv(actor: Actor, input: ReportFilter, meta: { ip: string; userAgent: string }): Promise<string | null> {
  const f = await smsReportFile(actor, input, "csv", meta);
  return f ? new TextDecoder().decode(f.body) : null;
}

/** A CSV cell, quoted, with spreadsheet formulas defused (a text starting with = + - @ would run in Excel). */
function csvCell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** Each status in plain words, for screens and downloads. "failed" is what people call undelivered. */
export const STATUS_WORDS: Record<SmsStatus, string> = {
  held: "Held for review", scheduled: "Scheduled", queued: "Queued", submitting: "Sending", submitted: "Submitted",
  delivered: "Delivered", failed: "Undelivered", expired: "Expired", rejected: "Rejected", unknown: "No report", cancelled: "Cancelled",
};
/** How a message reached us, in plain words. */
export const DOOR_WORDS: Record<(typeof SMS_DOORS)[number], string> = { web: "Web (campaign)", http: "HTTP API", smpp: "SMPP" };

// ---------- The super admin's traffic view ----------

const PlatformFilter = Filter.extend({ tenant: z.string().uuid().optional(), partner: z.string().uuid().optional() });
/** The console's traffic filters. */
export type PlatformReportFilter = z.input<typeof PlatformFilter>;

/** One message as the console traces it: the number masked, never the text, with the partner that carried it. */
export type PlatformRow = Omit<ReportRow, "to" | "campaign" | "campaignId" | "department" | "sentBy" | "sentAt"> & {
  toMasked: string; business: string; tenantId: string; partnerId: string | null; partnerRef: string | null; attempts: number | null; class: string };

/** Traffic across every business: totals, statuses, networks, doors, businesses, days and a masked page of messages. */
export type PlatformReport = Omit<SmsReport, "rows" | "people" | "campaigns"> & {
  byDoor: { door: string; messages: number }[];
  byBusiness: { tenantId: string; name: string; messages: number; delivered: number }[];
  rows: PlatformRow[];
};

/** The super admin's traffic report (platform.sms.manage). Counts and masked rows only, through definer functions. */
export function platformReport(actor: Actor, input: PlatformReportFilter = {}): Promise<PlatformReport> {
  return asPlatform(actor, async (q) => {
    const p = PlatformFilter.safeParse(input);
    const f = p.success ? p.data : {};
    const w = window(f);
    const counts = (await q.query<{ tenant_id: string; network: string; door: string; status: SmsStatus; messages: string; parts: string }>(
      "select tenant_id::text, network, door, status, messages::text, parts::text from messaging.platform_traffic($1, $2, $3)", [w.from, w.to, f.tenant ?? null])).rows
      .filter((r) => (!f.status || r.status === f.status) && (!f.network || r.network === f.network) && (!f.door || r.door === f.door));
    const sum = <K extends string>(key: (r: (typeof counts)[number]) => K) => {
      const m = new Map<K, { messages: number; delivered: number }>();
      for (const r of counts) { const k = key(r); const v = m.get(k) ?? { messages: 0, delivered: 0 }; v.messages += Number(r.messages); if (r.status === "delivered") v.delivered += Number(r.messages); m.set(k, v); }
      return [...m.entries()];
    };
    const names = await tenantNames(q, [...new Set(counts.map((r) => r.tenant_id))]);
    const days = (await q.query<{ day: string; status: SmsStatus; messages: string }>(
      "select to_char(day, 'YYYY-MM-DD') as day, status, messages::text from messaging.platform_message_days($1, $2, $3)", [w.from, w.to, f.tenant ?? null])).rows
      .filter((r) => !f.status || r.status === f.status);
    const dayMap = new Map<string, { delivered: number; undelivered: number; pending: number }>();
    for (const r of days) {
      const v = dayMap.get(r.day) ?? { delivered: 0, undelivered: 0, pending: 0 };
      const n = Number(r.messages);
      if (r.status === "delivered") v.delivered += n; else if (["held", "scheduled", "queued", "submitting", "submitted"].includes(r.status)) v.pending += n; else v.undelivered += n;
      dayMap.set(r.day, v);
    }
    const raw = (await q.query<{ id: string; ref: string; tenant_id: string; door: ReportRow["door"]; sender: string; number_masked: string; country: string; network: string;
      class: string; parts: number; status: SmsStatus; error_code: string | null; price_ucr: string; accepted_at: Date; release_at: Date; submitted_at: Date | null;
      done_at: Date | null; partner_id: string | null; partner_ref: string | null; attempts: number | null; meaning: string | null }>(
      `select x.id::text, x.ref, x.tenant_id::text, x.door, x.sender, x.number_masked, x.country, x.network, x.class, x.parts, x.status, x.error_code,
        x.price_ucr::text, x.accepted_at, x.release_at, x.submitted_at, x.done_at, x.partner_id::text, x.partner_ref, x.attempts,
        messaging.gw_error_meaning(x.error_code, x.status) meaning
       from messaging.platform_messages($1, $2, $3, $4, $5, $6, $7, $8, $9) x`,
      [w.from, w.to, f.tenant ?? null, f.status ? [f.status] : null, f.network ?? null, f.partner ?? null,
        f.q && /^[0-9a-f]{16}$/i.test(f.q) ? f.q : null, f.after ?? null, REPORT_PAGE + 1])).rows
      .filter((r) => !f.door || r.door === f.door);
    const rowNames = await tenantNames(q, raw.map((r) => r.tenant_id));
    const page = raw.slice(0, REPORT_PAGE);
    const statusMap = sum((r) => r.status);
    return {
      from: w.fromDay, to: w.toDay,
      totals: { messages: counts.reduce((a, r) => a + Number(r.messages), 0), parts: counts.reduce((a, r) => a + Number(r.parts), 0), costUcr: 0 },
      byStatus: statusMap.map(([status, v]) => ({ status, messages: v.messages })).sort((a, b) => SMS_STATUSES.indexOf(a.status) - SMS_STATUSES.indexOf(b.status)),
      byNetwork: sum((r) => r.network).map(([network, v]) => ({ network, ...v })).sort((a, b) => b.messages - a.messages),
      byDoor: sum((r) => r.door).map(([door, v]) => ({ door, messages: v.messages })),
      byBusiness: sum((r) => r.tenant_id).map(([tenantId, v]) => ({ tenantId, name: names.get(tenantId) ?? "Closed business", ...v })).sort((a, b) => b.messages - a.messages).slice(0, 20),
      byDay: [...dayMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, v]) => ({ day: d, ...v })),
      rows: page.map((r) => ({ id: r.id, ref: r.ref, toMasked: r.number_masked, network: r.network, country: r.country, sender: r.sender, door: r.door,
        business: rowNames.get(r.tenant_id) ?? "Closed business", tenantId: r.tenant_id, class: r.class, collectedAt: r.accepted_at, releaseAt: r.release_at,
        submittedAt: r.submitted_at, reportAt: ["delivered", "failed", "expired", "rejected", "unknown", "cancelled"].includes(r.status) ? r.done_at : null,
        status: r.status, errorMeaning: r.meaning, parts: r.parts, costUcr: Number(r.price_ucr), partnerId: r.partner_id, partnerRef: r.partner_ref, attempts: r.attempts })),
      next: raw.length > REPORT_PAGE ? page[page.length - 1].id : null,
    };
  });
}
