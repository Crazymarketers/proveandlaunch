import type { CompanyFilters, CompanyHit, ContactHit, EnrichedContact, ProspectAdapter, SignalKind, SizeBand } from "../contract";
import { ProviderUnavailable } from "../contract";

/**
 * Fictional prospect data behind the same ProspectAdapter contract real data sources will implement.
 * Every company, person and address here is made up (".example" domains). Replaced by real adapters at go-live.
 */
type Co = [ref: string, name: string, industry: CompanyHit["industry"], city: string, staff: number, domain: string, founded: number, revenue: string, locations: string,
  signals: [SignalKind, string, string][]];
type Person = [ref: string, coRef: string, name: string, title: string, local: string, phone: string | null, verified: boolean];

const COMPANIES: Co[] = [
  ["mk-c1", "Bright Smile Dental", "Dental clinics", "Austin, TX", 22, "brightsmile.example", 2014, "$2M–$5M", "2 · Austin and Round Rock",
    [["expanding", "Opened a second location in Round Rock", "October"], ["website", "Added a financing page to their website", "3 weeks ago"], ["hiring", "Hiring a front-desk coordinator", "5 days ago"]]],
  ["mk-c2", "Lakeside Family Dental", "Dental clinics", "Houston, TX", 14, "lakesidedental.example", 2009, "$1M–$2M", "1 · Houston", [["hiring", "Hiring two hygienists", "this month"]]],
  ["mk-c3", "Northgate Dental Studio", "Dental clinics", "Dallas, TX", 31, "northgatedental.example", 2011, "$2M–$5M", "1 · Dallas", [["hiring", "Hiring a bookkeeper", "2 days ago"], ["tech", "Uses QuickBooks", "Seen in job posts"]]],
  ["mk-c4", "Cypress Creek Dentistry", "Dental clinics", "Houston, TX", 18, "cypresscreek.example", 2016, "$1M–$2M", "1 · Houston", [["website", "New website with online booking", "2 weeks ago"]]],
  ["mk-c5", "Riverbend Smiles", "Dental clinics", "San Antonio, TX", 45, "riverbendsmiles.example", 2005, "$5M–$10M", "3 · San Antonio and Boerne",
    [["hiring", "Hiring an office manager", "1 week ago"], ["expanding", "Opened in Boerne", "September"]]],
  ["mk-c6", "Pecan Grove Dental", "Dental clinics", "Austin, TX", 8, "pecangrove.example", 2019, "Under $1M", "1 · Austin", []],
  ["mk-c7", "Lonestar Property Group", "Property management", "Houston, TX", 120, "lonestarpg.example", 2002, "$10M–$50M", "4 · Houston area", [["hiring", "Hiring leasing agents", "this week"]]],
  ["mk-c8", "Bayou Residential", "Property management", "Houston, TX", 64, "bayouresidential.example", 2010, "$5M–$10M", "2 · Houston", [["website", "Launched a resident portal", "last month"], ["hiring", "Hiring a staff accountant and bookkeeper", "this week"], ["tech", "Uses AppFolio", "Seen in job posts"]]],
  ["mk-c9", "Alvarez Rentals", "Property management", "Austin, TX", 9, "alvarezrentals.example", 2015, "Under $1M", "1 · Austin", []],
  ["mk-c10", "Helix Freight", "Freight & logistics", "Dallas, TX", 60, "helixfreight.example", 2012, "$10M–$50M", "1 · Dallas", [["hiring", "Posted 3 dispatcher roles", "this month"], ["tech", "Uses QuickBooks", "Seen in job posts"]]],
  ["mk-c11", "Ironbridge Logistics", "Freight & logistics", "Fort Worth, TX", 40, "ironbridge.example", 2017, "$5M–$10M", "1 · Fort Worth", [["hiring", "Posted 2 dispatcher roles", "this month"]]],
  ["mk-c12", "Glow Theory Med Spa", "Med spas", "Austin, TX", 12, "glowtheory.example", 2020, "$1M–$2M", "1 · Austin", [["expanding", "Signed a lease for a second spa", "last month"]]],
  ["mk-c13", "Velvet Skin Studio", "Med spas", "Dallas, TX", 7, "velvetskin.example", 2021, "Under $1M", "1 · Dallas", []],
  ["mk-c14", "Acme Labs", "Software", "Dallas, TX", 140, "acmelabs.example", 2013, "$10M–$50M", "1 · Dallas", [["hiring", "Posted three AI engineer roles", "this week"]]],
  ["mk-c15", "Pinecrest Realty Tech", "Software", "Austin, TX", 28, "pinecrest.example", 2022, "$1M–$2M", "1 · Austin", [["hiring", "Hiring two developers after a seed round", "2 weeks ago"]]],
];

const PEOPLE: Person[] = [
  ["mk-p1", "mk-c1", "Dr. Maria Lopez", "Owner", "maria.lopez", "+1 512 555 0142", true],
  ["mk-p2", "mk-c1", "Jenna Ruiz", "Practice manager", "jenna.ruiz", null, true],
  ["mk-p3", "mk-c1", "Dr. Paul Nguyen", "Associate dentist", "paul.nguyen", null, true],
  ["mk-p4", "mk-c1", "Laura Chen", "Office manager", "laura.chen", null, false],
  ["mk-p5", "mk-c2", "Kevin Tran", "Practice manager", "kevin.tran", "+1 713 555 0118", true],
  ["mk-p6", "mk-c2", "Dr. Ellen Park", "Owner", "ellen.park", null, true],
  ["mk-p7", "mk-c3", "Dr. Aisha Rahman", "Owner", "aisha.rahman", "+1 214 555 0190", true],
  ["mk-p8", "mk-c4", "Dr. Ben Foster", "Owner", "ben.foster", null, false],
  ["mk-p9", "mk-c5", "Dr. Samuel Okafor", "Owner", "samuel.okafor", "+1 210 555 0133", true],
  ["mk-p10", "mk-c5", "Rita Gomez", "Office manager", "rita.gomez", null, true],
  ["mk-p11", "mk-c6", "Dr. Hannah Lee", "Owner", "hannah.lee", null, true],
  ["mk-p12", "mk-c7", "Tomás Ortega", "Director of operations", "tomas.ortega", "+1 713 555 0177", true],
  ["mk-p13", "mk-c8", "Grace Kim", "Regional manager", "grace.kim", null, true],
  ["mk-p14", "mk-c9", "Ben Alvarez", "Owner", "ben", "+1 512 555 0109", true],
  ["mk-p15", "mk-c10", "Nora Fitzgerald", "VP operations", "nora.fitzgerald", null, true],
  ["mk-p16", "mk-c11", "Kwame Asante", "Founder", "kwame", "+1 817 555 0124", true],
  ["mk-p17", "mk-c12", "Sofia Marin", "Owner", "sofia", null, true],
  ["mk-p18", "mk-c13", "Chloe Bennett", "Owner", "chloe", null, false],
  ["mk-p19", "mk-c14", "Daniel Mitchell", "Chief Technology Officer", "d.mitchell", "+1 214 555 0142", true],
  ["mk-p20", "mk-c15", "Kevin Tran", "Chief Technology Officer", "k.tran", null, true],
];

const band = (staff: number): SizeBand => (staff <= 10 ? "1–10" : staff <= 50 ? "11–50" : staff <= 200 ? "51–200" : "201–1,000");
const maskEmail = (local: string, domain: string) => `${local[0]}•••@${domain}`;
const maskPhone = (p: string) => p.replace(/\d{3} \d{2}(\d{2})$/, "••• ••$1");

const domainOf = (coRef: string) => COMPANIES.find((c) => c[0] === coRef)?.[5] ?? "unknown.example";
const toHit = (c: Co): CompanyHit => ({
  ref: c[0], name: c[1], industry: c[2], city: c[3], staff: c[4], sizeBand: band(c[4]), website: c[5], founded: c[6], revenueBand: c[7], locations: c[8],
  signals: c[9].map(([kind, text, when]) => ({ kind, text, when })),
  peopleFound: PEOPLE.filter((p) => p[1] === c[0]).length,
});
const toContact = (p: Person): ContactHit => ({
  ref: p[0], companyRef: p[1], name: p[2], title: p[3], emailMasked: maskEmail(p[4], domainOf(p[1])), phoneMasked: p[5] ? maskPhone(p[5]) : null,
});

/** For tests: make the next calls fail as if the data source were down. */
let failing = false;
/** Tests only: makes the demo prospect source fail, to exercise fallbacks. */
export function setMockProspectsDown(down: boolean) { failing = down; }

/** The demo prospect adapter: fictional companies and people. */
export const mockProspects: ProspectAdapter = {
  async findCompanies(f: CompanyFilters) {
    if (failing) throw new ProviderUnavailable("findCompanies");
    const loc = (f.location ?? "").trim().toLowerCase();
    const kw = (f.keywords ?? "").trim().toLowerCase();
    // Signal searches: a hiring signal naming the role (singular or plural), a technology signal naming the tool.
    const stem = (s: string) => s.trim().toLowerCase().replace(/s$/, "");
    const roles = (f.hiringFor ?? []).map(stem).filter(Boolean);
    const techs = (f.technologies ?? []).map((t) => t.trim().toLowerCase().replace(/[-_]+/g, " ")).filter(Boolean);
    const skip = new Set(f.excludeRefs ?? []);
    return COMPANIES.map(toHit).filter((c) =>
      !skip.has(c.ref)
      && (!roles.length || c.signals.some((s) => s.kind === "hiring" && roles.some((r) => s.text.toLowerCase().includes(r))))
      && (!techs.length || c.signals.some((s) => s.kind === "tech" && techs.some((t) => s.text.toLowerCase().includes(t))))
      &&
      c.industry === f.industry
      && (!loc || c.city.toLowerCase() === loc || c.city.toLowerCase().endsWith(`, ${loc}`))
      && (!f.size || c.sizeBand === f.size)
      && (!kw || `${c.name} ${c.signals.map((s) => s.text).join(" ")}`.toLowerCase().includes(kw))
      && (f.signals ?? []).every((k) => c.signals.some((s) => s.kind === k)));
  },
  async findContacts(companyRef: string) {
    if (failing) throw new ProviderUnavailable("findContacts");
    return PEOPLE.filter((p) => p[1] === companyRef).map(toContact);
  },
  async enrichContact(contactRef: string): Promise<EnrichedContact | null> {
    if (failing) throw new ProviderUnavailable("enrichContact");
    const p = PEOPLE.find((x) => x[0] === contactRef);
    if (!p) return null;
    return p[6] ? { ref: p[0], email: `${p[4]}@${domainOf(p[1])}`, phone: p[5], verified: true } : { ref: p[0], email: null, phone: null, verified: false };
  },
};
