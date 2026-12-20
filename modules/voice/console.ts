import "server-only";
/**
 * Everything the console's Voice network page shows, read in one platform transaction. Kept in the module so the page
 * holds no SQL; business names come from identity's exported directory, not its tables.
 */
import type { Queryable } from "@/shared/db/client";
import * as Dir from "@/modules/identity/directory";
import { formatMoney } from "./money";
import * as N from "./network";

/** The console page's data, already formatted for display. */
export interface VoiceConsole {
  kpis: [string, string, string][];
  trunks: (Omit<N.Trunk, "liveDeck"> & { deck: string })[];
  decks: { id: string; trunk: string; currency: string; startsAt: string; status: string; rows: number; fileName: string }[];
  rules: { prefix: string; strategy: string; order: string; excluded: string }[];
  lists: N.PriceList[];
  list: { id: string; name: string; currency: string; prices: { prefix: string; destination: string; sell: string }[] } | null;
  fx: { currency: string; rate: string; asOf: string }[];
  numbers: { id: string; e164: string; country: string; kind: string; trunk: string; cost: string; business: string | null; status: string }[];
  numberCounts: Record<string, number>;
  customers: (N.Limits & { name: string; cap: string })[];
  businesses: { id: string; name: string }[];
}

/** Reads the console page. `listId` picks which price list's prices to show (default: the first list). */
export async function consoleView(q: Queryable, listId?: string): Promise<VoiceConsole> {
  const [trunks, decks, rules, lists, fx, numbers, counts, limits, tenants] = [
    await N.listTrunks(q), await N.listDecks(q), await N.listRouteRules(q), await N.listPriceLists(q), await N.listFx(q),
    await N.listNumbers(q), await N.numberCounts(q), await N.listLimits(q), await Dir.listTenants(q),
  ];
  const trunkName = new Map(trunks.map((t) => [t.id, t.name]));
  const tenantName = new Map(tenants.map((t) => [t.id, t.name]));
  const names = (ids: readonly string[]) => ids.map((i) => trunkName.get(i) ?? "Retired trunk").join(" → ") || "—";
  const picked = lists.find((l) => l.id === listId) ?? lists[0] ?? null;
  const prices = picked ? await N.listPrices(q, picked.id) : [];
  const live = trunks.filter((t) => t.status === "live");
  return {
    kpis: [
      ["Live trunks", String(live.length), `${trunks.length} in all`],
      ["Calls at once", String(live.reduce((a, t) => a + t.channels, 0)), "across live trunks"],
      ["Numbers in use", String(counts.in_use ?? 0), `${counts.free ?? 0} free`],
      ["Decks to review", String(decks.filter((d) => d.status === "pending").length), "uploaded, not live"],
    ],
    trunks: trunks.map(({ liveDeck, ...t }) => ({ ...t, deck: liveDeck ? `${liveDeck.rows} prices · ${liveDeck.currency}` : "No live deck" })),
    decks: decks.map((d) => ({ id: d.id, trunk: trunkName.get(d.trunkId) ?? "Retired trunk", currency: d.currency, startsAt: d.startsAt.toISOString().slice(0, 10), status: d.status, rows: d.rows, fileName: d.fileName })),
    rules: rules.map((r) => ({ prefix: r.prefix, strategy: r.strategy, order: names(r.trunkOrder), excluded: names(r.excluded) })),
    lists,
    list: picked ? { id: picked.id, name: picked.name, currency: picked.currency, prices: prices.map((p) => ({ prefix: p.prefix, destination: p.destination, sell: formatMoney(p.sellMicros, picked.currency) })) } : null,
    fx: fx.map((f) => ({ currency: f.currency, rate: formatMoney(f.usdMicros, "USD"), asOf: f.asOf })),
    numbers: numbers.map((n) => ({ id: n.id, e164: n.e164, country: n.country, kind: n.kind, trunk: trunkName.get(n.trunkId) ?? "Retired trunk", cost: formatMoney(n.monthlyCostMicros, n.currency), business: n.tenantId ? tenantName.get(n.tenantId) ?? "Removed business" : null, status: n.status })),
    numberCounts: counts,
    customers: limits.map((l) => ({ ...l, name: tenantName.get(l.tenantId) ?? "Removed business", cap: formatMoney(l.dailyCapMicros, l.currency) })),
    businesses: tenants.filter((t) => t.status === "active").map((t) => ({ id: t.id, name: t.name })),
  };
}
