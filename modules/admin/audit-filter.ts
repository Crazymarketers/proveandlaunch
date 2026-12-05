/**
 * Audit log filters, shared by the console screen (live filtering) and the
 * server export (which re-applies them to rows it reads itself).
 * Pure and dependency-free, so it is safe in a client bundle.
 */
export type AuditKind = "Staff" | "Business" | "System";
/** The audit page's period choices. */
export type AuditPeriod = "All time" | "Today" | "Last 7 days" | "Custom";
/** The audit page filters (text, kind, business, period or custom range). */
export type AuditFilter = { q?: string; kind?: "All" | AuditKind; tenantId?: string | null; period?: AuditPeriod; from?: string; to?: string };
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
