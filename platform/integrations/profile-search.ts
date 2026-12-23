/**
 * Turns a research buyer profile (plain words: industries, size, places, job titles, signals) into prospect searches on the
 * existing filters. Pure mapping here; prospects.ts runs the searches through findCompanies (cache-first, routed, logged).
 * Nothing is revealed and nothing is charged: emails and phones stay hidden until someone reveals one, cost shown first.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { INDUSTRIES, SIZE_BANDS, ProviderUnavailable, type CompanyFilters, type CompanyHit, type Industry, type SizeBand } from "./contract";

/** A research buyer profile in plain words, as research hands it to prospect search. */
export type BuyerProfile = {
  industries: string[]; companySize: { minEmployees: number; maxEmployees: number | null; label: string };
  locations: string[]; jobTitles: string[]; signals: { kind: string; detail: string }[];
};

const SYNONYMS: [RegExp, Industry][] = [
  [/dent(al|ist)|orthodont/i, "Dental clinics"],
  [/property|landlord|real estate|rental|leasing/i, "Property management"],
  [/freight|logistic|trucking|haulage|shipping|3pl|courier/i, "Freight & logistics"],
  [/med ?spa|aesthetic|cosmetic|skin ?care|botox/i, "Med spas"],
  [/software|saas|tech(nology)? compan|app developer|it services/i, "Software"],
];
/** Maps a word from a buyer profile to one of our industries, or null. */
export function mapIndustry(word: string): Industry | null {
  const w = word.trim().toLowerCase();
  const exact = INDUSTRIES.find((i) => i.toLowerCase() === w);
  if (exact) return exact;
  return SYNONYMS.find(([re]) => re.test(w))?.[1] ?? null;
}

const STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH",
  "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR",
  pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT",
  virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY", "district of columbia": "DC",
};
const CODES = new Set(Object.values(STATES));
const ANYWHERE = /^(us|usa|u\.s\.a?\.?|united states( of america)?|america|north america|nationwide|anywhere|remote)$/i;
/** "Texas" → "TX", "Austin, TX" stays, "United States" → anywhere (undefined), anything else → null (not matched). */
export function mapLocation(place: string): string | undefined | null {
  const p = place.trim();
  if (ANYWHERE.test(p)) return undefined;
  const state = STATES[p.toLowerCase()];
  if (state) return state;
  if (CODES.has(p.toUpperCase()) && p.length === 2) return p.toUpperCase();
  const city = p.match(/^([A-Za-z .'-]{2,60}),\s*([A-Za-z .]{2,30})$/);
  if (city) {
    const code = CODES.has(city[2].trim().toUpperCase()) ? city[2].trim().toUpperCase() : STATES[city[2].trim().toLowerCase()];
    if (code) return `${city[1].trim()}, ${code}`;
  }
  return null;
}

const BAND_RANGE: Record<SizeBand, [number, number]> = { "1–10": [1, 10], "11–50": [11, 50], "51–200": [51, 200], "201–1,000": [201, 1000] };
/** The size bands a min–max employee range overlaps. Every band (no filter) when it overlaps all of them. */
export function mapSize(s: BuyerProfile["companySize"]): SizeBand[] {
  const lo = s.minEmployees, hi = s.maxEmployees ?? Infinity;
  const bands = SIZE_BANDS.filter((b) => BAND_RANGE[b][0] <= hi && BAND_RANGE[b][1] >= lo);
  return bands.length === SIZE_BANDS.length ? [] : bands;
}

/** The searches a buyer profile turns into, and words that matched nothing. */
export type ProfilePlan = { searches: CompanyFilters[]; signalSearches: CompanyFilters[]; unmatched: string[] };
/** Most searches one profile may run. */
export const MAX_SEARCHES = 12;

/** The searches a profile becomes. signalSearches are only run where the business may use the signals source. */
export function planSearches(p: BuyerProfile): ProfilePlan {
  const unmatched: string[] = [];
  const industries = [...new Set(p.industries.map((w) => { const m = mapIndustry(w); if (!m) unmatched.push(w); return m; }).filter((x): x is Industry => !!x))];
  const places: (string | undefined)[] = [];
  for (const l of p.locations) { const m = mapLocation(l); if (m === null) unmatched.push(l); else if (!places.includes(m)) places.push(m); }
  const locs = places.length ? (places.includes(undefined) ? [undefined] : places) : [undefined];
  const bands = mapSize(p.companySize);
  const sizes: (SizeBand | undefined)[] = bands.length ? bands : [undefined];
  const searches: CompanyFilters[] = [];
  for (const industry of industries) for (const location of locs) for (const size of sizes) {
    if (searches.length >= MAX_SEARCHES) break;
    searches.push({ industry, ...(location ? { location } : {}), ...(size ? { size } : {}) });
  }
  const hiring = p.signals.some((s) => s.kind === "hiring");
  const signalSearches = hiring ? searches.slice(0, MAX_SEARCHES / 2).map((f) => ({ ...f, signals: ["hiring" as const] })) : [];
  return { searches, signalSearches, unmatched };
}

/** Companies first if they show a buying signal, then the rest; one row per company. */
export function rankCompanies<T extends CompanyHit>(base: T[], withSignal: T[], max: number): { companies: T[]; signalRefs: Set<string> } {
  const signalRefs = new Set(withSignal.map((c) => c.ref));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const c of [...withSignal, ...base]) { if (seen.has(c.ref)) continue; seen.add(c.ref); out.push(c); if (out.length >= max) break; }
  return { companies: out, signalRefs };
}

/** Re-exported so callers of profile search need no other import. */
export type { Queryable };
export { ProviderUnavailable };
