import type { ProviderAdapter, ProviderHealth } from "../contract";

/** Mock live data for each partner, from the approved design. Replaced by real adapters at go-live. */
const STATS: Record<string, Omit<ProviderHealth, "key">> = {
  TheirStack: h("41,200", 0.4, 320, 72, ["18,400 credits", 18400, 5000], "2 min ago", 0),
  Apollo: h("28,600", 4.1, 2900, 86, ["2,150 credits", 2150, 3000], "6 min ago", 41, [
    ["09:05", "Response took over 5 seconds", "All businesses", 38, "Used Lusha instead"],
    ["08:40", "Sign-in expired", "Northlake Digital", 3, "Owner asked to sign in again"]]),
  Lusha: h("3,840", 0.6, 510, 41, ["1,900 credits", 1900, 500], "14 min ago", 3, [["09:30", "Too many requests", "Harbor Logistics", 3, "Waited 30 s, then retried"]]),
  treg: h("19,000", 0.2, 180, 18, ["44,000 checks", 44000, 10000], "3 min ago", 1, [["07:12", "Check timed out", "Kora Foods", 1, "Retried"]]),
  Telnyx: h("6,400 min", 0.3, 90, 38, ["$312.40", 312, 100], "Just now", 2, [["Yesterday 21:10", "Call not connected", "Lumen Clinics", 2, "Logged as failed"]]),
  OpenAI: h("2.1M tokens", 0.1, 820, 47, ["$540.00", 540, 100], "Just now", 1, [["06:02", "Answer timed out", "Kora Foods", 1, "Used Claude instead"]]),
  Claude: h("1.4M tokens", 0.1, 760, 33, ["$388.00", 388, 100], "4 min ago", 0),
  "Meta Marketing API": h("6,400", 0.5, 410, 38, ["Held by each business", null, null], "1 h ago", 2),
  "Google Ads API": h("2,200", 0.7, 450, 21, ["Held by each business", null, null], "2 h ago", 1),
  RingCentral: h("12,000", 0.2, 140, 22, ["Held by each business", null, null], "12 min ago", 3),
  Stripe: h("38", 0, 210, 4, ["Not needed", null, null], "9 min ago", 0),
  TinyTroupe: h("310 runs", 1.2, 9400, 0, ["Not needed", null, null], "Runs here", 0),
  Concordia: h("190 runs", 1.5, 12000, 0, ["Not needed", null, null], "Runs here", 0),
  AgentSociety: h("70 runs", 2.1, 15000, 0, ["Not needed", null, null], "Runs here", 0),
};

function h(calls: string, err: number, ms: number, rl: number, bal: [string, number | null, number | null], sync: string, e24: number,
  errs: [string, string, string, number, string][] = []): Omit<ProviderHealth, "key"> {
  return {
    calls, errorRatePct: err, latencyMs: ms, rateLimitPct: rl,
    balance: { label: bal[0], amount: bal[1], lowBelow: bal[2] }, lastSync: sync, errors24h: e24,
    recentErrors: errs.map(([at, error, business, count, action]) => ({ at, error, business, count, action })),
  };
}

/** A demo adapter for a partner key, with the design's figures. */
export function mockAdapter(key: string): ProviderAdapter {
  return {
    key,
    async health() {
      const s = STATS[key] ?? h("0", 0, 0, 0, ["Not needed", null, null], "Runs here", 0);
      return { key, ...s };
    },
  };
}
