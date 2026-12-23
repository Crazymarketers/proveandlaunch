/**
 * The data contract: company search, people at a company, contact reveals and buying signals. Every data adapter
 * implements it; the app never calls a provider any other way.
 */

import type { CompanyFilters, CompanyHit, ContactHit, SignalKind } from "../contract";
import type { CallOpts, Metered } from "./common";

/** The data contract's shapes, re-exported for adapters. */
export type { CompanyFilters, CompanyHit, ContactHit, SignalKind } from "../contract";

/** A buying signal on a company. */
export type Signal = { kind: SignalKind; text: string; when: string };
/** A revealed contact from a live provider, with when it was verified. */
export type LiveEnriched = {
  ref: string; email: string | null; phone: string | null; verified: boolean; name: string | null;
  /** Lookup hints for the next provider when this one has no email or phone. Never shown to anyone. */
  companyDomain?: string | null; linkedinUrl?: string | null;
};
/**
 * Who a person is, for providers that can't use another provider's id (the backup source looks people up by these).
 * Server-side only: built from the business's own contact and company rows, never from a page.
 */
export type ContactWho = { name?: string | null; companyName?: string | null; companyDomain?: string | null; linkedinUrl?: string | null; email?: string | null };
/** A phone reveal: the number now (dnc = on a do-not-call list), still on its way (finished by a queued poll), or nothing found. */
export type PhoneReveal = { phone: string; dnc: boolean } | { pending: string } | null;
/** A check on a pending phone reveal: still looking (ask again after retryAfterMs), the number, or nothing found. */
export type PhonePoll = { pending: true; retryAfterMs: number } | { phone: string; dnc: boolean } | null;
/** Who a company is, for providers that can't use another provider's id. Built server-side from the business's own rows. */
export type CompanyHint = { name?: string | null; domain?: string | null; linkedinUrl?: string | null };
/** Company details a provider can add when the first one left them out. 0, "" and null mean "not known". */
export type CompanyExtra = { staff: number; city: string; founded: number | null; website: string | null };
/** Research a later workspace can ask for: a company's news, its social posts, or search interest in some keywords. */
export type ResearchAsk = { kind: "news"; domain: string } | { kind: "social"; linkedinUrl: string } | { kind: "trends"; keywords: string[] }
  /** Market data from the open web, and academic papers: evidence for research runs (shared research layer). */
  | { kind: "web"; query: string } | { kind: "papers"; query: string }
  /** Recent local news about a subject in one country (research "local intelligence"): the country's name joins the query. */
  | { kind: "local_news"; query: string; country: string };
/** One plain row of research: an article or post (title, link, date) or a point of a trends series (date, value). */
export type ResearchItem = { kind: ResearchAsk["kind"]; title: string; url: string | null; at: string | null; value: number | null; snippet?: string };
/** A provider's credit balance and rate-limit use. */
export type Sync = { balance: number | null; balanceLabel: string; rateLimitPct: number | null };

/** Company and contact data: search, people at a company, reveals, and buying signals. */
export interface DataProvider {
  findCompanies(f: CompanyFilters, o: CallOpts): Promise<Metered<CompanyHit[]>>;
  findContacts(companyRef: string, o: CallOpts): Promise<Metered<ContactHit[]>>;
  enrichContact(contactRef: string, o: CallOpts, who?: ContactWho): Promise<Metered<LiveEnriched | null>>;
  /** Phone numbers have their own price; providers without a separate phone reveal leave this out. */
  revealPhone?(contactRef: string, o: CallOpts, who?: ContactWho): Promise<Metered<PhoneReveal>>;
  /** Checks a pending phone reveal by the request id revealPhone gave. Units are the provider credits used when the number arrives. */
  pollPhone?(requestId: string, o: CallOpts): Promise<Metered<PhonePoll>>;
  enrichCompany(companyRef: string, o: CallOpts): Promise<Metered<CompanyHit | null>>;
  getSignals(companyRef: string, o: CallOpts): Promise<Metered<Signal[]>>;
  /** Fills company details the first provider left out, by who the company is. Providers without it leave it out. */
  fillCompany?(hint: CompanyHint, o: CallOpts): Promise<Metered<CompanyExtra | null>>;
  /** News, social posts or search trends. Providers without research leave it out. */
  research?(ask: ResearchAsk, o: CallOpts): Promise<Metered<ResearchItem[]>>;
  /** Checks the key and reads the credit balance and rate-limit use. */
  sync(o: CallOpts): Promise<Sync>;
}
