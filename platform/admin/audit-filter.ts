/**
 * Audit log filters. The console screen keeps them in the address (so a page can be shared and the back button works);
 * the server applies them in the database (platform/admin/console.ts auditQuery) for each page and for the export.
 * `matchAudit` is the same rule in plain code, for places that already hold rows.
 * Pure and dependency-free, so it is safe in a client bundle.
 */
export type AuditKind = "Staff" | "Business" | "System";
/** The audit page's period choices. */
export type AuditPeriod = "All time" | "Today" | "Last 7 days" | "Custom";
/**
 * The audit page filters (text, kind, business, period or custom range). `tz` is the viewer's getTimezoneOffset() in
 * minutes, so "Today" and calendar days mean the viewer's own days when the server filters.
 */
export type AuditFilter = { q?: string; kind?: "All" | AuditKind; tenantId?: string | null; period?: AuditPeriod; from?: string; to?: string; tz?: number };
/** The fields of an audit row that filters look at. */
export type FilterableAudit = { at: Date | string; who: string; kind: AuditKind; action: string; business: string; tenantId: string | null; reason: string; ip: string };

const DAY = 86_400_000;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const parseDay = (s?: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? ""); return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : null; };

/** A custom range whose first date is after its last one. */
export function badRange(f: AuditFilter): boolean {
  if (f.period !== "Custom") return false;
  const a = parseDay(f.from), b = parseDay(f.to);
  return a !== null && b !== null && a > b;
}

/** Whether an audit row passes the filters. A bad custom range matches nothing. */
export function matchAudit(r: FilterableAudit, f: AuditFilter, now = new Date()): boolean {
  if (badRange(f)) return false;
  if (f.kind && f.kind !== "All" && r.kind !== f.kind) return false;
  if (f.tenantId && r.tenantId !== f.tenantId) return false;
  const t = new Date(r.at).getTime();
  const today = startOfDay(now);
  if (f.period === "Today" && t < today) return false;
  if (f.period === "Last 7 days" && t < today - 6 * DAY) return false;
  if (f.period === "Custom") {
    const a = parseDay(f.from), b = parseDay(f.to);
    if (a !== null && t < a) return false;
    if (b !== null && t >= b + DAY) return false;
  }
  const q = f.q?.trim().toLowerCase();
  return !q || [r.who, r.action, r.reason, r.business, r.ip].join(" ").toLowerCase().includes(q);
}

const PERIODS: readonly AuditPeriod[] = ["All time", "Today", "Last 7 days", "Custom"];
const KINDS = ["All", "Staff", "Business", "System"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
type Params = Record<string, string | string[] | undefined>;

/**
 * Reads the audit page's address into filters and a page number. Anything unexpected is dropped rather than refused, so
 * an edited or old link still opens the log: unknown kinds and periods mean "all", a malformed business id or date is
 * ignored, the search is cut to 200 characters, and the page is a whole number from 1.
 */
export function readAuditParams(sp: Params): { filter: AuditFilter; page: number } {
  const one = (k: string) => { const v = sp[k]; return (Array.isArray(v) ? v[0] : v) ?? ""; };
  const kind = (KINDS as readonly string[]).includes(one("kind")) ? (one("kind") as AuditFilter["kind"]) : "All";
  const period = (PERIODS as readonly string[]).includes(one("period")) ? (one("period") as AuditPeriod) : "All time";
  const tz = Number.parseInt(one("tz"), 10);
  const filter: AuditFilter = {
    q: one("q").slice(0, 200), kind, tenantId: UUID.test(one("org")) ? one("org") : null, period,
    ...(period === "Custom" ? { from: DAY_RE.test(one("from")) ? one("from") : undefined, to: DAY_RE.test(one("to")) ? one("to") : undefined } : {}),
    ...(Number.isFinite(tz) && Math.abs(tz) <= 840 ? { tz } : {}),
  };
  const page = Number.parseInt(one("page"), 10);
  return { filter, page: Number.isFinite(page) && page >= 1 ? Math.min(page, 1_000_000) : 1 };
}

/** The address for the audit page with these filters and page: only non-default values, so links stay short. */
export function auditHref(f: AuditFilter, page = 1): string {
  const p = new URLSearchParams();
  if (f.q?.trim()) p.set("q", f.q.trim());
  if (f.kind && f.kind !== "All") p.set("kind", f.kind);
  if (f.tenantId) p.set("org", f.tenantId);
  if (f.period && f.period !== "All time") p.set("period", f.period);
  if (f.period === "Custom") { if (f.from) p.set("from", f.from); if (f.to) p.set("to", f.to); }
  if ((f.period === "Today" || f.period === "Last 7 days" || f.period === "Custom") && typeof f.tz === "number") p.set("tz", String(f.tz));
  if (page > 1) p.set("page", String(page));
  const s = p.toString();
  return s ? `/console/audit?${s}` : "/console/audit";
}
