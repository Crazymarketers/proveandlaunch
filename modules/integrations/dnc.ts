/**
 * The National Do Not Call Registry (Rulebook 3). Staff download each area code's list from the FTC (telemarketers
 * must refresh at least every 31 days) and import it here. Only privacy fingerprints are stored; a business can ask
 * whether one number is listed, never read the list.
 */
import "server-only";
import { TelephonyRefused } from "./numbers";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { hashSubject } from "@/modules/privacy";

/** Days before a Do Not Call list must be refreshed (telemarketers must refresh at least every 31 days). */
export const REFRESH_DAYS = 31;
/** Most numbers one do-not-call import may hold. */
export const MAX_IMPORT = 250_000;

/** The national do-not-call list's freshness and size. */
export type DncStatus = { refreshedAt: Date | null; fresh: boolean; listed: number; areaCodes: number };

/** How fresh the national do-not-call list is and how many numbers and area codes it covers. */
export async function dncStatus(q: Queryable): Promise<DncStatus> {
  const r = (await q.query<{ at: Date | null; n: number; codes: number }>(`select (select max(imported_at) from integrations.dnc_imports) at,
    (select count(*)::int from integrations.national_dnc) n, (select count(distinct area_code)::int from integrations.national_dnc) codes`)).rows[0];
  return { refreshedAt: r.at, fresh: !!r.at && +r.at > Date.now() - REFRESH_DAYS * 86400_000, listed: r.n, areaCodes: r.codes };
}

/** Is the number listed, and is our copy of the registry recent enough to rely on? Works in a business's context. */
export async function dncCheck(q: Queryable, e164: string): Promise<{ listed: boolean; fresh: boolean }> {
  const r = (await q.query<{ listed: boolean; refreshed_at: Date | null }>("select * from integrations.dnc_listed($1)", [hashSubject("phone", e164)])).rows[0];
  return { listed: !!r?.listed, fresh: !!r?.refreshed_at && +r.refreshed_at > Date.now() - REFRESH_DAYS * 86400_000 };
}

/**
 * Super admin: replaces the listed numbers for the given area codes with a fresh FTC download (10-digit numbers, one per
 * line or comma-separated). An area code imported with no numbers is cleared. Audited, with counts only.
 */
export async function importDnc(q: Queryable, actor: Actor, input: { areaCodes: string[]; numbers: string; source: string }): Promise<{ added: number; removed: number }> {
  assertCan(actor, "integrations.manage");
  const codes = [...new Set(input.areaCodes.map((c) => c.trim()).filter(Boolean))];
  if (!codes.length || codes.length > 400 || codes.some((c) => !/^[2-9]\d{2}$/.test(c))) throw new TelephonyRefused("List the area codes in this download (three digits each)");
  const source = input.source.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 200);
  if (source.length < 3) throw new TelephonyRefused("Say where this list came from (for example “FTC download 2026-12-04”)");
  const digits = input.numbers.split(/[\s,;]+/).map((n) => n.replace(/\D/g, "")).filter(Boolean).map((n) => (n.length === 11 && n.startsWith("1") ? n.slice(1) : n));
  if (digits.length > MAX_IMPORT) throw new TelephonyRefused(`Import at most ${MAX_IMPORT.toLocaleString("en-US")} numbers at a time`);
  const bad = digits.filter((n) => n.length !== 10 || !codes.includes(n.slice(0, 3)));
  if (bad.length) throw new TelephonyRefused(`${bad.length} number${bad.length === 1 ? " isn’t" : "s aren’t"} 10 digits in the listed area codes`);
  const removed = (await q.query("delete from integrations.national_dnc where area_code = any($1::text[])", [codes])).rowCount ?? 0;
  let added = 0;
  const unique = [...new Set(digits)];
  for (let i = 0; i < unique.length; i += 5000) {
    const chunk = unique.slice(i, i + 5000);
    added += (await q.query(`insert into integrations.national_dnc(hash, area_code) select h, a from unnest($1::text[], $2::text[]) as t(h, a) on conflict do nothing`,
      [chunk.map((n) => hashSubject("phone", n)), chunk.map((n) => n.slice(0, 3))])).rowCount ?? 0;
  }
  await q.query("insert into integrations.dnc_imports(area_codes, added, removed, source, imported_by) values ($1,$2,$3,$4,$5)", [codes, added, removed, source, actor.userId]);
  await audit(q, { action: "dnc.imported", targetType: "dnc", targetId: codes.slice(0, 5).join(","), metadata: { areaCodes: codes.length, added, removed, source } });
  return { added, removed };
}
