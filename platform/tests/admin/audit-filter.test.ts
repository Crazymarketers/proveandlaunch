import { describe, it, expect } from "vitest";
import { auditHref, matchAudit, badRange, readAuditParams, type AuditFilter } from "@/platform/admin/audit-filter";

const now = new Date("2026-12-02T12:00:00");
const row = { at: new Date("2026-12-02T09:00:00"), who: "Nia Adeyemi", kind: "Staff" as const, action: "Credits added", business: "Harbor Logistics", tenantId: "t1", reason: "Goodwill", ip: "1.2.3.4" };
const m = (f: AuditFilter, r = row) => matchAudit(r, f, now);

describe("audit filter", () => {
  it("matches everything with no filters", () => expect(m({})).toBe(true));
  it("searches who, what, why, business and address, ignoring case", () => {
    for (const q of ["nia", "CREDITS", "goodwill", "harbor", "1.2.3"]) expect(m({ q })).toBe(true);
    expect(m({ q: "zzz" })).toBe(false);
  });
  it("filters by kind and business", () => {
    expect(m({ kind: "Business" })).toBe(false);
    expect(m({ kind: "Staff", tenantId: "t1" })).toBe(true);
    expect(m({ tenantId: "t2" })).toBe(false);
  });
  it("filters by period", () => {
    expect(m({ period: "Today" })).toBe(true);
    expect(m({ period: "Today" }, { ...row, at: new Date("2026-12-01T23:00:00") })).toBe(false);
    expect(m({ period: "Last 7 days" }, { ...row, at: new Date("2026-11-26T10:00:00") })).toBe(true);
    expect(m({ period: "Last 7 days" }, { ...row, at: new Date("2026-11-20T10:00:00") })).toBe(false);
    expect(m({ period: "Custom", from: "2026-12-01", to: "2026-12-02" })).toBe(true);
    expect(m({ period: "Custom", from: "2026-11-01", to: "2026-11-30" })).toBe(false);
  });
  it("flags a custom range whose start is after its end, and matches nothing then", () => {
    const f: AuditFilter = { period: "Custom", from: "2026-12-03", to: "2026-12-01" };
    expect(badRange(f)).toBe(true);
    expect(m(f)).toBe(false);
    expect(badRange({ period: "Today", from: "2026-12-03", to: "2026-12-01" })).toBe(false);
  });
});

describe("the audit page address (10 a page, filtered on the server)", () => {
  it("reads filters and the page, dropping anything unexpected", () => {
    expect(readAuditParams({ q: "routing", kind: "Staff", org: "11111111-1111-1111-1111-111111111111", period: "Today", tz: "-60", page: "3" }))
      .toEqual({ filter: { q: "routing", kind: "Staff", tenantId: "11111111-1111-1111-1111-111111111111", period: "Today", tz: -60 }, page: 3 });
    expect(readAuditParams({ kind: "Hacker", org: "1 or 1=1", period: "Forever", page: "-2", tz: "99999" }))
      .toEqual({ filter: { q: "", kind: "All", tenantId: null, period: "All time" }, page: 1 });
    expect(readAuditParams({ period: "Custom", from: "2026-12-01", to: "not a day" }).filter).toMatchObject({ from: "2026-12-01", to: undefined });
    expect(readAuditParams({ q: "x".repeat(500), page: ["2", "9"] })).toMatchObject({ filter: { q: "x".repeat(200) }, page: 2 });
  });
  it("writes only what differs from the defaults, so links stay short and round-trip", () => {
    expect(auditHref({})).toBe("/console/audit");
    expect(auditHref({ kind: "All", period: "All time", tz: 120 }, 1)).toBe("/console/audit");
    const f = { q: "a&b", kind: "Business" as const, tenantId: "11111111-1111-1111-1111-111111111111", period: "Custom" as const, from: "2026-12-01", to: "2026-12-07", tz: 300 };
    const href = auditHref(f, 4);
    const back = readAuditParams(Object.fromEntries(new URL(href, "http://x").searchParams));
    expect(back).toEqual({ filter: f, page: 4 });
  });
});
