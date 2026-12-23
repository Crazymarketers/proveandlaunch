/**
 * Fairness checks for hiring (Hiring pack H6). Pure functions over anonymous rows of (group, passed): pass rates per
 * group, adverse-impact alerts by the four-fifths rule (EEOC Uniform Guidelines, 29 CFR 1607.4(D)), and a CSV a client
 * can give a bias auditor (for example under New York City's rule for automated hiring tools).
 *
 * The group comes only from a candidate's voluntary self-identification, stored apart from their screening and never
 * shown to the rules engine or the scorer (products/run/hiring recordSelfId). Groups smaller than MIN_GROUP are hidden so no
 * one can be picked out, and never compared.
 */

/** A group's pass rate must be at least this share of the highest group's, or it is flagged. */
export const FOUR_FIFTHS = 0.8;
/** Groups with fewer candidates than this are hidden and not compared. */
export const MIN_GROUP = 5;
/** What a missing or declined answer is reported as. */
export const NOT_GIVEN = "Not given";

/** One anonymous outcome: the self-identified group (or nothing) and whether the candidate passed this stage. */
export type FairnessRow = { group: string | null; passed: boolean };
/** A group's numbers, or nulls when the group is too small to show. */
export type GroupRate = { group: string; n: number | null; passed: number | null; rate: number | null; suppressed: boolean };
/** One flagged group. */
export type ImpactAlert = { group: string; ratio: number; message: string };
/** The comparison: the highest-rate group, flags, and whether at least two groups were big enough to compare. */
export type Impact = { reference: string | null; alerts: ImpactAlert[]; enoughData: boolean };

const r4 = (x: number) => Math.round(x * 10000) / 10000;

/** Pass rates per group, in alphabetical order with "Not given" last, so reports read the same every time. */
export function passRates(rows: FairnessRow[], minGroup = MIN_GROUP): GroupRate[] {
  const by = new Map<string, { n: number; passed: number }>();
  for (const row of rows) {
    const g = (row.group ?? "").trim() || NOT_GIVEN;
    const cur = by.get(g) ?? { n: 0, passed: 0 };
    cur.n++; if (row.passed) cur.passed++;
    by.set(g, cur);
  }
  const order = (g: string) => (g === NOT_GIVEN ? "\uffff" : g);
  return [...by.entries()].sort(([a], [b]) => order(a).localeCompare(order(b))).map(([group, c]) => c.n < minGroup
    ? { group, n: null, passed: null, rate: null, suppressed: true }
    : { group, n: c.n, passed: c.passed, rate: r4(c.passed / c.n), suppressed: false });
}

/** Compares every shown group with the highest-rate group and flags those under four fifths. "Not given" is never the reference. */
export function adverseImpact(rates: GroupRate[]): Impact {
  const shown = rates.filter((g) => !g.suppressed && g.rate !== null);
  const candidates = shown.filter((g) => g.group !== NOT_GIVEN);
  if (candidates.length < 2) return { reference: candidates[0]?.group ?? null, alerts: [], enoughData: false };
  const ref = candidates.reduce((a, b) => (b.rate! > a.rate! ? b : a));
  if (!ref.rate) return { reference: ref.group, alerts: [], enoughData: true };
  const alerts = candidates.filter((g) => g !== ref).map((g) => ({ g, ratio: r4(g.rate! / ref.rate!) }))
    .filter(({ ratio }) => ratio < FOUR_FIFTHS)
    .map(({ g, ratio }) => ({ group: g.group, ratio, message: `${g.group} passes at ${Math.round(ratio * 1000) / 10}% of the rate of ${ref.group}, under the four-fifths line. Review the questions and rules before more screens.` }));
  return { reference: ref.group, alerts, enoughData: true };
}

/** A CSV cell: quoted when needed, and a leading = + - @ is defused so spreadsheets never run it as a formula. */
function cell(v: string | number | null): string {
  let s = v === null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** What the export is about. */
export type AuditScope = { roleName: string; stage: "screen" | "advance"; from: string; to: string };

/** The audit export: one row per group with counts, pass rate, ratio to the reference group and any flag. */
export function auditCsv(scope: AuditScope, rates: GroupRate[]): string {
  const impact = adverseImpact(rates);
  const refRate = rates.find((g) => g.group === impact.reference)?.rate ?? null;
  const flagged = new Set(impact.alerts.map((a) => a.group));
  const head = ["role", "stage", "from", "to", "group", "candidates", "passed", "pass_rate", "impact_ratio", "flag"];
  const lines = rates.map((g) => [scope.roleName, scope.stage, scope.from, scope.to, g.group,
    g.suppressed ? "fewer than " + MIN_GROUP : g.n, g.passed, g.rate === null ? null : g.rate.toFixed(4),
    g.rate === null || !refRate ? null : r4(g.rate / refRate).toFixed(4), flagged.has(g.group) ? "below four-fifths" : ""].map(cell).join(","));
  return [head.join(","), ...lines].join("\r\n") + "\r\n";
}
