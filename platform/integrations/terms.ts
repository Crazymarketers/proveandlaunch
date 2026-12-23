/**
 * What each provider's terms let us do with its data. The prospect functions read this before reusing anything,
 * so a provider is only cached as far as its terms clearly allow. Change an entry only when the terms (or a
 * signed agreement) are confirmed in writing, and record it in the integration register (docs/integration-rulebook.md).
 */
export type DataTerms = {
  /** Confirmed in writing (terms reviewed or an agreement signed). Until then the strict defaults below apply. */
  confirmed: boolean;
  /** Keep results in our store and reuse them instead of calling again. */
  cacheAllowed: boolean;
  /** Reuse a result for another business. Never true without a reseller agreement. */
  shareAcrossBusinesses: boolean;
  /** Search results are reused for this long, for the business that asked. */
  searchReuseDays: number;
  /** Contact details are re-checked after this long (Rule 3: 90 days for contact details). */
  contactReuseDays: number;
  /** Full company details are re-fetched after this long. */
  companyReuseDays: number;
  note: string;
};

/** What each data source's terms allow: caching, sharing across businesses, and how long data may be reused. */
export const TERMS: Record<string, DataTerms> = {
  demo: { confirmed: true, cacheAllowed: true, shareAcrossBusinesses: false, searchReuseDays: 7, contactReuseDays: 90, companyReuseDays: 30, note: "Built-in fictional demo data." },
  // Apollo terms read 2026-12-02 (apollo.io/terms, apollo.io/terms/api): internal business use only; no sharing, sublicensing or
  // integrating the API into a product without Apollo's authorisation; no caching or retention clause. Not confirmed for resale.
  apollo: { confirmed: false, cacheAllowed: true, shareAcrossBusinesses: false, searchReuseDays: 1, contactReuseDays: 90, companyReuseDays: 30,
    // Decision 2026-12-02: the platform owner uses Apollo for their own business only, which the standard terms allow.
    // A partner or reseller agreement is needed before any other business is routed to Apollo.
    note: "Owner's own internal use only. Needs an Apollo partner or reseller agreement before other businesses use it. Data stays with the business that requested it." },
  // Lusha terms read 2026-12-03 (lusha.com/legal/terms, November 2026 version, and the API legal notices at docs.lusha.com):
  // internal business use only, for B2B sales and marketing; no sharing or remote access to the data for third parties;
  // platforms may not embed or expose Lusha data in their own product without Lusha's written consent; never disclose
  // Lusha as the source; delete a person's data when Lusha passes on their removal request; don't give the data to an
  // outside AI system that may train on it. No caching or retention clause. Not confirmed for resale.
  lusha: { confirmed: false, cacheAllowed: true, shareAcrossBusinesses: false, searchReuseDays: 1, contactReuseDays: 90, companyReuseDays: 30,
    note: "Owner's own internal use only, like Apollo. Needs Lusha's written consent (partner agreement) before other businesses use it. Data stays with the business that requested it." },
  // Treg terms read 2026-12-03 (treg.to/terms, last updated 2026-11-20): calling the hosted API from our own product is
  // allowed (§07, §11); Treg relays calls and doesn't mine or resell the data, but each underlying vendor's own limits on
  // reselling, redistributing or storing its data still apply to us (§05). Treg picks among ~35 vendors per call and
  // those vendors' terms are not all reviewed, so Treg is treated like Apollo and Lusha: per business only, re-checked
  // at 90 days, never shared. Apollo and Lusha are excluded from every Treg call (adapters/treg.ts).
  treg: { confirmed: false, cacheAllowed: true, shareAcrossBusinesses: false, searchReuseDays: 1, contactReuseDays: 90, companyReuseDays: 30,
    note: "Owner's own internal use only until the vendors Treg routes to are reviewed or pinned. Apollo and Lusha are always excluded. Data stays with the business that requested it." },
  // TheirStack terms read 2026-12-03 (theirstack.com/en/docs/legal/terms-and-conditions). Unlike Apollo and Lusha they allow
  // reselling the data through our own product (4.12) when: each business is bound by written terms that bar reselling it as
  // a dataset, feed or API or building a competing product (4.11, a clause in our customer terms is enough); the results of
  // one request are never shown to another business, so a scheduled search runs once per business (4.12); data fetched on
  // a free plan or trial is never shown to customers (4.12); TheirStack is named as the source where businesses see the data
  // ("Data from TheirStack", 4.5); erasure notices are acted on within 30 days (4.10); no AI training on it (4.12).
  // Data may be kept indefinitely for its purpose (4.10). Decision 2026-12-03: the owner's own business only (THEIRSTACK_TENANTS)
  // until TheirStack waives the credit line in writing, so provider names stay hidden from businesses.
  theirstack: { confirmed: false, cacheAllowed: true, shareAcrossBusinesses: false, searchReuseDays: 1, contactReuseDays: 0, companyReuseDays: 30,
    note: "Owner's own business only until TheirStack waives its credit line in writing; then any business bound by our customer terms. One request per business, never shared." },
};

/** Unknown providers get the strictest reading: nothing is reused. */
export const termsFor = (source: string): DataTerms =>
  TERMS[source] ?? { confirmed: false, cacheAllowed: false, shareAcrossBusinesses: false, searchReuseDays: 0, contactReuseDays: 0, companyReuseDays: 0, note: "No terms recorded." };
