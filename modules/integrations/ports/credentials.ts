/**
 * The credentials contract (Hiring pack H4, Credential Checker): who a clinician is in the national provider registry,
 * and whether a person is on a federal exclusion list. Every credential source implements it; the hiring module reaches
 * it only through the integrations facade (credentials.ts), which never returns a provider's name or key.
 */

import type { CallOpts } from "./common";

/** Who to look up. Built server-side from the business's own candidate record, never from a page. */
export type PersonQuery = { firstName: string; lastName: string; npi?: string | null; state?: string | null };
/** One licence or taxonomy line a registry lists for a person. Self-reported to the registry: identity, not proof of licensure. */
export type RegistryLicense = { state: string | null; number: string | null; taxonomy: string; primary: boolean };
/** One person in the provider registry. */
export type RegistryRecord = { npi: string; name: string; active: boolean; licenses: RegistryLicense[] };
/** One entry on an exclusion list that may be this person. matchedOn "npi" is a firm match; "name" needs a person to check. */
export type ExclusionMatch = { name: string; npi: string | null; state: string | null; excludedOn: string | null; reason: string | null; matchedOn: "npi" | "name" };
/** What one exclusion list said, and the date of the list it searched (when the source gives one). */
export type ExclusionResult = { matches: ExclusionMatch[]; listDate: string | null };

/** A credential source. Sources that offer only one of these mark the other unsupported in the catalog. */
export type CredentialsProvider = {
  lookupProvider(who: PersonQuery, o: CallOpts): Promise<RegistryRecord[]>;
  checkExclusion(who: PersonQuery, o: CallOpts): Promise<ExclusionResult>;
};
