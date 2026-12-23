/**
 * Number lookups through whichever lookup partners are switched on (IND-024 G10, HLR / MNP). Calls go through the
 * runtime (rate limits, retries, breaker, call log), the first live partner first and the next one if it is down.
 * Outside production with none on, the demo adapter answers; in production with none on, the answer is null and the
 * caller keeps routing by prefix, which is what we did before. The partner's key and name never leave the console.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { listAdapters, mockFor, resolve, servesTenant } from "./catalog";
import { ProviderError, runProviderJob } from "./runtime";
import type { NumberLookupResult } from "./ports";

/** Most numbers in one partner call: partners' batch endpoints take about this many. */
export const LOOKUP_BATCH = 100;

/**
 * Today's network for each number (digits with country code); "none" when no lookup partner is switched on, "failed"
 * when partners are on but none answered (two different fixes for the super admin, S-395). Platform work, never
 * charged to a business: lookups decide our routing. Unknown answers come back with network null.
 */
export async function lookupNumbers(q: Queryable, msisdns: string[]): Promise<NumberLookupResult[] | "none" | "failed"> {
  const asked = [...new Set(msisdns.filter((m) => /^[1-9]\d{6,14}$/.test(m)))].slice(0, LOOKUP_BATCH);
  if (!asked.length) return [];
  const keys = listAdapters().filter((d) => d.ports.number_lookup && resolve("number_lookup", d.key) && servesTenant(d.key, null)).map((d) => d.key);
  // Demo answers only outside a production build (tests and local development); staging runs a production build (S-394).
  if (!keys.length) return process.env.NODE_ENV === "production" ? "none" : (await mockFor("number_lookup").lookup(asked, { signal: new AbortController().signal })).value;
  const ctx = (await q.query<{ u: string | null }>("select app.current_user_id() u")).rows[0];
  for (const key of keys) {
    const p = resolve("number_lookup", key)!;
    try {
      const got = (await runProviderJob(key, { tenantId: null, userId: ctx?.u ?? null }, "lookup", { count: asked.length }, (s) => p.lookup(asked, { signal: s }))).value;
      // Only answers for numbers we asked about, in our own form, and network keys we can store.
      const byNumber = new Map(got.filter((r) => asked.includes(r.msisdn)).map((r) => [r.msisdn, r]));
      return asked.map((m) => {
        const r = byNumber.get(m);
        const network = r?.network && /^[a-z0-9_]{1,20}$/.test(r.network) ? r.network : null;
        return { msisdn: m, network, ported: typeof r?.ported === "boolean" ? r.ported : null };
      });
    } catch (e) { if (!(e instanceof ProviderError)) throw e; }
  }
  return "failed";
}
