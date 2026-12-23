/**
 * The demo number lookup partner (IND-024 G10), for demo mode and tests. It answers from the number itself, so results
 * are repeatable: a Nigerian number whose last two digits are 07 is reported as moved to Glo, every other Nigerian
 * number as still on its prefix's network (left null here, so the caller keeps the prefix), and numbers outside
 * Nigeria as unknown. It never claims anything in production: the caller uses it only outside production.
 */
import type { NumberLookupProvider, NumberLookupResult } from "../ports";

/** The demo number lookup adapter. */
export const mockNumberLookup: NumberLookupProvider = {
  async lookup(msisdns) {
    const value: NumberLookupResult[] = msisdns.map((m) =>
      m.startsWith("234") && m.endsWith("07") ? { msisdn: m, network: "glo", ported: true }
        : { msisdn: m, network: null, ported: m.startsWith("234") ? false : null });
    return { value, units: msisdns.length };
  },
  async sync() { return { balance: null, balanceLabel: "Demo: answers from the number itself", rateLimitPct: null }; },
};
