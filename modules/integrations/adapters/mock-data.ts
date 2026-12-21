/**
 * The data contract on the built-in fictional demo data (mock-prospects.ts). No keys, no network, no credits used.
 * Wraps each answer as { value, units: 0 }.
 */
import type { DataProvider } from "../ports";
import { mockProspects } from "./mock-prospects";

/** The data contract on fictional demo data: no keys, no network, no credits. */
export const mockData: DataProvider = {
  async findCompanies(f) { return { value: await mockProspects.findCompanies(f), units: 0 }; },
  async findContacts(ref) { return { value: await mockProspects.findContacts(ref), units: 0 }; },
  async enrichContact(ref) {
    const r = await mockProspects.enrichContact(ref);
    return { value: r && { ...r, name: null }, units: 0 };
  },
  async enrichCompany(ref) {
    for (const industry of ["Dental clinics", "Property management", "Freight & logistics", "Med spas", "Software"] as const) {
      const hit = (await mockProspects.findCompanies({ industry })).find((c) => c.ref === ref);
      if (hit) return { value: hit, units: 0 };
    }
    return { value: null, units: 0 };
  },
  async getSignals(ref) {
    const co = (await this.enrichCompany(ref, { signal: new AbortController().signal })).value;
    return { value: co?.signals ?? [], units: 0 };
  },
  async sync() { return { balance: null, balanceLabel: "Not needed", rateLimitPct: null }; },
};
