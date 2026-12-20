/**
 * Public figures per country for the Market model, from the World Bank's World Development Indicators (CC BY 4.0, so
 * results name the source). Fetched only by the background job, never while a person waits, cached for 30 days in
 * research.public_figures, and passed to the engine so its agents' incomes and access follow real numbers.
 *
 * Nothing is ever invented here: a figure the World Bank doesn't have is simply missing, and the engine has to label
 * that dimension as AI judgement.
 */
import "server-only";
import { withPlatform, SYSTEM_USER_ID } from "@/shared/db/tenant";
import type { MarketInputs } from "./types";

/** The public figures research may cite per market. */
export const INDICATORS = [
  { code: "NY.GDP.PCAP.PP.CD", label: "GDP per person (PPP)", unit: "international $" },
  { code: "NY.GDP.MKTP.KD.ZG", label: "GDP growth", unit: "% a year" },
  { code: "FP.CPI.TOTL.ZG", label: "Inflation", unit: "% a year" },
  { code: "SP.POP.TOTL", label: "Population", unit: "people" },
  { code: "SP.URB.TOTL.IN.ZS", label: "Urban population", unit: "% of population" },
  { code: "IT.NET.USER.ZS", label: "Internet users", unit: "% of population" },
  { code: "IT.CEL.SETS.P2", label: "Mobile subscriptions", unit: "per 100 people" },
  { code: "FX.OWN.TOTL.ZS", label: "Adults with an account", unit: "% of adults" },
  { code: "PA.NUS.FCRF", label: "Official exchange rate", unit: "local currency per US$" },
] as const;

/** Public figures older than this are fetched again. */
export const FIGURES_MAX_AGE_MS = 30 * 24 * 3600_000;
const TIMEOUT_MS = 10_000;
const API = "https://api.worldbank.org/v2/country";

/** One public statistic for a country, like GDP per person. */
export type Figure = { indicator: string; label: string; value: number; unit: string; year: number };
/** The dataset a set of figures came from, as an evidence item. */
export type FigureEvidence = { id: string; title: string; url: string; kind: "dataset" };
/** A country's figures and their source. */
export type CountryFigures = { countryCode: string; evidence: FigureEvidence | null; figures: Figure[] };

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
let fetchOverride: Fetch | null = null;
/** Tests only: answer World Bank requests with this instead of the network (null puts the network back). */
export function setFiguresFetchForTests(f: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | null) { fetchOverride = f as Fetch | null; }

/** cacheOnly: read what is cached, never ask the World Bank (used when results come back, so figures match what was sent). */
type Opts = { now?: () => number; cacheOnly?: boolean };
type Row = { country_code: string; indicator: string; value: number | null; year: number | null; country_name: string | null; fetched_at: Date };
const asSystem = <T>(fn: Parameters<typeof withPlatform<T>>[1]) => withPlatform<T>({ userId: SYSTEM_USER_ID }, fn);
const CODE = /^[A-Z]{2}$/;

/** One request per indicator for all the given countries. Any failure just means "no new figures". */
async function fetchIndicator(code: string, countries: string[]): Promise<{ cc: string; name: string | null; value: number | null; year: number | null }[]> {
  const f = fetchOverride ?? (fetch as Fetch);
  try {
    const res = await f(`${API}/${countries.join(";")}/indicator/${code}?format=json&mrnev=1&per_page=100`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return [];
    const body: unknown = await res.json();
    if (!Array.isArray(body) || !Array.isArray(body[1])) return [];
    const out = [];
    for (const r of body[1] as Record<string, unknown>[]) {
      const country = r?.country as { id?: unknown; value?: unknown } | undefined;
      const cc = typeof country?.id === "string" ? country.id.toUpperCase() : "";
      if (!countries.includes(cc)) continue; // only what we asked for
      const value = typeof r.value === "number" && Number.isFinite(r.value) ? r.value : null;
      const year = typeof r.date === "string" && /^\d{4}$/.test(r.date) ? Number(r.date) : null;
      const name = typeof country?.value === "string" ? country.value.slice(0, 120) : null;
      out.push({ cc, name, value: value === null || year === null ? null : value, year: value === null ? null : year });
    }
    return out;
  } catch {
    return [];
  }
}

/** Figures for each distinct country, cached figures first; asks the World Bank only for what's missing or stale. */
export async function loadFigures(countryCodes: string[], o: Opts = {}): Promise<CountryFigures[]> {
  const now = o.now ?? Date.now;
  const codes = [...new Set(countryCodes.map((c) => c.toUpperCase()))];
  if (codes.some((c) => !CODE.test(c))) throw new Error("Country codes must be two letters");
  if (!codes.length) return [];

  const read = () => asSystem(async (q) => (await q.query<Row>(
    "select country_code, indicator, value, year, country_name, fetched_at from research.public_figures where country_code = any($1)", [codes])).rows);
  let rows = await read();
  const fresh = (r: Row) => now() - r.fetched_at.getTime() < FIGURES_MAX_AGE_MS;
  const stale = codes.filter((cc) => INDICATORS.some((i) => { const r = rows.find((x) => x.country_code === cc && x.indicator === i.code); return !r || !fresh(r); }));

  if (stale.length && !o.cacheOnly) {
    const answers = await Promise.all(INDICATORS.map(async (i) => ({ code: i.code, rows: await fetchIndicator(i.code, stale) })));
    const writes = answers.flatMap((a) => a.rows.map((r) => ({ ...r, indicator: a.code })));
    if (writes.length) {
      await asSystem(async (q) => {
        for (const w of writes) {
          await q.query(`insert into research.public_figures(country_code, indicator, value, year, country_name, fetched_at) values ($1,$2,$3,$4,$5,$6)
            on conflict (country_code, indicator) do update set value = excluded.value, year = excluded.year,
              country_name = coalesce(excluded.country_name, research.public_figures.country_name), fetched_at = excluded.fetched_at`,
          [w.cc, w.indicator, w.value, w.year, w.name, new Date(now())]);
        }
      });
      rows = await read();
    }
  }

  return codes.map((cc) => {
    const mine = rows.filter((r) => r.country_code === cc);
    const figures: Figure[] = INDICATORS.flatMap((i) => {
      const r = mine.find((x) => x.indicator === i.code);
      return r && r.value !== null && r.year !== null ? [{ indicator: i.code, label: i.label, value: r.value, unit: i.unit, year: r.year }] : [];
    });
    const name = mine.find((r) => r.country_name)?.country_name ?? cc;
    return {
      countryCode: cc,
      evidence: figures.length ? { id: `WB-${cc}`, title: `World Bank, World Development Indicators: ${name}`, url: `https://data.worldbank.org/country/${cc}`, kind: "dataset" as const } : null,
      figures,
    };
  });
}

/** The World Bank country whose official exchange rate converts each currency. XC is the euro area. */
const CURRENCY_COUNTRY: Record<string, string> = {
  EUR: "XC", GBP: "GB", NGN: "NG", KES: "KE", GHS: "GH", ZAR: "ZA", INR: "IN", CAD: "CA", AUD: "AU", NZD: "NZ", JPY: "JP", CNY: "CN",
  BRL: "BR", MXN: "MX", EGP: "EG", MAD: "MA", UGX: "UG", TZS: "TZ", RWF: "RW", XOF: "SN", XAF: "CM", AED: "AE", SAR: "SA", SGD: "SG",
  PHP: "PH", IDR: "ID", MYR: "MY", PKR: "PK", BDT: "BD", TRY: "TR", PLN: "PL", SEK: "SE", NOK: "NO", DKK: "DK", CHF: "CH",
};

/** The price in US dollars a year (one-time prices as they are). Null when the currency can't be converted from real figures. */
export async function priceInUsd(price: MarketInputs["product"]["price"], o: Opts = {}): Promise<number | null> {
  const yearly = price.period === "monthly" ? price.amount * 12 : price.amount;
  if (price.currency === "USD") return yearly;
  const cc = CURRENCY_COUNTRY[price.currency];
  if (!cc) return null;
  const [c] = await loadFigures([cc], o);
  const rate = c.figures.find((f) => f.indicator === "PA.NUS.FCRF")?.value;
  return rate && rate > 0 ? yearly / rate : null;
}

/** The yearly price as a share of GDP per person. Null when either number is missing. */
export function affordability(yearlyUsd: number | null, c: CountryFigures): number | null {
  const gdp = c.figures.find((f) => f.indicator === "NY.GDP.PCAP.PP.CD")?.value;
  return yearlyUsd !== null && gdp && gdp > 0 ? yearlyUsd / gdp : null;
}
