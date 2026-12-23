/**
 * The one contract every provider adapter implements. The rest of ProveAndLaunch calls these functions and never
 * a provider SDK directly, so providers can be swapped by routing without touching features.
 * Phase 1 uses health(); Phase 3 adds the prospect functions (findCompanies, findContacts, enrichContact).
 */
export type ProviderHealth = {
  key: string;
  calls: string;            // "41,200" or "6,400 min", for the period
  errorRatePct: number;     // share of calls that failed
  latencyMs: number;
  rateLimitPct: number;     // share of the rate limit in use
  balance: { label: string; amount: number | null; lowBelow: number | null };
  lastSync: string;         // human, e.g. "2 min ago"
  errors24h: number;
  recentErrors: { at: string; error: string; business: string; count: number; action: string }[];
};

/** The live-data surface every partner adapter offers the console. */
export interface ProviderAdapter {
  key: string;
  health(): Promise<ProviderHealth>;
}

/** Marks data that is mocked until a real integration is live (design rule: label it "demo"). */
export const DEMO = true;

// ---------- Prospect data (Phase 3) ----------
// Results never carry a provider name: businesses and salespeople only ever see the data.

/** Industries prospect search offers. */
export const INDUSTRIES = ["Dental clinics", "Property management", "Freight & logistics", "Med spas", "Software"] as const;
/** Company size bands. */
export const SIZE_BANDS = ["1–10", "11–50", "51–200", "201–1,000"] as const;
/** Company signals prospect search can filter on. */
export const SIGNALS = ["hiring", "expanding", "website", "tech"] as const;
/** An industry. */
export type Industry = (typeof INDUSTRIES)[number];
/** A company size band. */
export type SizeBand = (typeof SIZE_BANDS)[number];
/** A company signal. */
export type SignalKind = (typeof SIGNALS)[number];

/** Prospect search filters. */
export type CompanyFilters = {
  industry: Industry;
  /** A state ("TX") or a city ("Austin, TX"). Empty means anywhere. */
  location?: string;
  size?: SizeBand;
  keywords?: string;
  signals?: SignalKind[];
  /** Hiring for these roles ("bookkeeper"): companies with a matching job posting. */
  hiringFor?: string[];
  /** Uses these technologies ("quickbooks"), as seen in its job postings. */
  technologies?: string[];
  /** Only job postings from the last N days count (new job postings). */
  postedWithinDays?: number;
  /** Companies already found by a saved search: left out so a refresh only pays for new ones. Server-side only. */
  excludeRefs?: string[];
};

/** A search that needs the buying-signals source (hiring roles, technologies, recent postings) rather than contact data. */
export const isSignalSearch = (f: Partial<CompanyFilters>) =>
  !!(f.hiringFor?.length || f.technologies?.length || f.postedWithinDays || f.signals?.some((s) => s === "hiring" || s === "tech"));

/** A company result in our terms. The ref is opaque. */
export type CompanyHit = {
  ref: string;                 // opaque id for this company at the data source
  name: string;
  industry: Industry;
  city: string;                // "Austin, TX"
  staff: number;
  sizeBand: SizeBand;
  website: string | null;
  founded: number | null;
  revenueBand: string | null;
  locations: string | null;
  signals: { kind: SignalKind; text: string; when: string }[];
  peopleFound: number;
};

/** A person at a company, with masked contact details. */
export type ContactHit = {
  ref: string;
  companyRef: string;
  name: string;
  title: string;
  emailMasked: string | null;  // "m•••@brightsmile.example"; the full value needs enrichContact
  phoneMasked: string | null;
};

/** A revealed contact. */
export type EnrichedContact = { ref: string; email: string | null; phone: string | null; verified: boolean };

/** The prospect functions every contact or signal adapter implements. */
export interface ProspectAdapter {
  findCompanies(filters: CompanyFilters): Promise<CompanyHit[]>;
  findContacts(companyRef: string): Promise<ContactHit[]>;
  enrichContact(contactRef: string): Promise<EnrichedContact | null>;
}

/** The data source didn't answer. Callers show "try again"; nothing is charged. */
export class ProviderUnavailable extends Error {
  constructor(public operation: string) { super(`Prospect data unavailable for ${operation}`); }
}
