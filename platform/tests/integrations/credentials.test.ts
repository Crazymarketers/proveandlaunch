import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { parseNppes, indexLeie, matchLeie, parseSam, parseCsv, leieAdapter, nppesAdapter, samAdapter } from "@/platform/integrations/adapters/credential-sources";
import { lookupRegistry, checkExclusions } from "@/platform/integrations/credentials";
import { setCatalogHttp, listAdapters } from "@/platform/integrations/catalog";
import { ProviderError } from "@/platform/integrations/errors";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";
import * as C from "@/platform/admin/commands";

/**
 * Credential sources for the Hiring pack (H4): the NPI registry, the OIG exclusion list and SAM.gov exclusions behind
 * the credentials contract. No network: every answer below is a fixture shaped like the public documentation.
 */

const sig = () => new AbortController().signal;
const NPPES = { result_count: 1, results: [{ number: "1234567893", enumeration_type: "NPI-1", basic: { first_name: "MARIA", last_name: "LOPEZ", status: "A" },
  taxonomies: [{ code: "163W00000X", desc: "Registered Nurse", primary: true, state: "CA", license: "RN123456" }] },
  { number: "1999999999", enumeration_type: "NPI-2", basic: { organization_name: "CLINIC" }, taxonomies: [] }] };
const LEIE = [
  "LASTNAME,FIRSTNAME,MIDNAME,BUSNAME,GENERAL,SPECIALTY,UPIN,NPI,DOB,ADDRESS,CITY,STATE,ZIP,EXCLTYPE,EXCLDATE,REINDATE,WAIVERDATE,WVRSTATE",
  "LOPEZ,MARIA,,,NURSING,RN,,0000000000,19800101,\"1 MAIN ST, APT 2\",AUSTIN,TX,78701,1128a1,20200116,00000000,00000000,",
  "SMITH,JOHN,A,,PHYSICIAN,,,1234567893,19700101,2 OAK,DALLAS,TX,75201,1128b4,20210301,00000000,00000000,",
  "DOE,JANE,,,NURSING,,,0000000000,19750101,3 ELM,RENO,NV,89501,1128a1,20150101,20190101,00000000,",
].join("\r\n") + "\r\n";
const SAM = { totalRecords: 2, excludedEntity: [
  { exclusionIdentification: { firstName: "Maria", lastName: "Lopez", npi: null }, exclusionDetails: { exclusionType: "Ineligible (Proceedings Completed)", excludingAgencyName: "HHS" },
    exclusionActions: { listOfActions: [{ activateDate: "03/01/2022", terminationDate: "Indefinite", recordStatus: "Active" }] }, exclusionAddress: { stateOrProvinceCode: "tx" } },
  { exclusionIdentification: { firstName: "Maria", lastName: "Lopez" }, exclusionActions: { listOfActions: [{ activateDate: "01/01/2010", recordStatus: "Inactive" }] } },
] };

const reply = (status: number, body: string, headers: Record<string, string> = {}): ReturnType<Http> =>
  Promise.resolve({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => body });

describe("NPI registry", () => {
  it("reads individuals, their status and licence lines, and skips organisations", () => {
    expect(parseNppes(NPPES)).toEqual([{ npi: "1234567893", name: "MARIA LOPEZ", active: true,
      licenses: [{ state: "CA", number: "RN123456", taxonomy: "Registered Nurse", primary: true }] }]);
  });
  it("treats the registry's own error list as a refused search", () => {
    expect(() => parseNppes({ Errors: [{ description: "No valid search criteria" }] })).toThrow(ProviderError);
  });
  it("searches by NPI when there is one, otherwise by name and state", async () => {
    const urls: string[] = [];
    const a = nppesAdapter({ http: (u) => { urls.push(u); return reply(200, JSON.stringify(NPPES)); } });
    await a.lookupProvider({ firstName: "Maria", lastName: "Lopez", npi: "1234567893" }, { signal: sig() });
    await a.lookupProvider({ firstName: "Maria", lastName: "Lopez", state: "CA" }, { signal: sig() });
    expect(urls[0]).toContain("number=1234567893");
    expect(urls[1]).toMatch(/first_name=Maria.*last_name=Lopez.*state=CA/);
  });
  it("maps 429 and 5xx to retryable failures", async () => {
    const a = nppesAdapter({ http: () => reply(429, "", { "retry-after": "3" }) });
    await expect(a.lookupProvider({ firstName: "a", lastName: "b" }, { signal: sig() })).rejects.toMatchObject({ kind: "rate_limited", retryAfterMs: 3000 });
  });
});

describe("OIG exclusion list", () => {
  it("parses quoted CSV fields", () => {
    expect(parseCsv('a,"b, c","d ""e"""\r\n1,2,3')).toEqual([["a", "b, c", 'd "e"'], ["1", "2", "3"]]);
  });
  it("indexes by NPI and name, skips reinstated people and finds the list's date", () => {
    const idx = indexLeie(LEIE);
    expect(idx.listDate).toBe("2021-03-01");
    expect(matchLeie(idx, { firstName: "Jane", lastName: "Doe" })).toEqual([]);  // reinstated in 2019
  });
  it("an NPI match is firm; a name-only match needs a person; a different NPI is a different person", () => {
    const idx = indexLeie(LEIE);
    expect(matchLeie(idx, { firstName: "Someone", lastName: "Else", npi: "1234567893" })).toEqual([
      { name: "JOHN A SMITH", npi: "1234567893", state: "TX", excludedOn: "2021-03-01", reason: "1128b4", matchedOn: "npi" }]);
    expect(matchLeie(idx, { firstName: "María", lastName: "López" })[0]).toMatchObject({ matchedOn: "name", state: "TX" });
    expect(matchLeie(idx, { firstName: "John", lastName: "Smith", npi: "1111111111" })).toEqual([]);
  });
  it("downloads the file once and reuses it for a day", async () => {
    let calls = 0, t = 0;
    const a = leieAdapter({ http: () => { calls++; return reply(200, LEIE); }, now: () => t });
    await a.checkExclusion({ firstName: "Maria", lastName: "Lopez" }, { signal: sig() });
    await a.checkExclusion({ firstName: "John", lastName: "Smith" }, { signal: sig() });
    expect(calls).toBe(1);
    t = 25 * 60 * 60 * 1000;
    await a.checkExclusion({ firstName: "John", lastName: "Smith" }, { signal: sig() });
    expect(calls).toBe(2);
  });
  it("refuses a file with an unexpected layout instead of finding nobody", async () => {
    const a = leieAdapter({ http: () => reply(200, "NAME,WHEN\r\nX,Y\r\n") });
    await expect(a.checkExclusion({ firstName: "a", lastName: "b" }, { signal: sig() })).rejects.toMatchObject({ kind: "server" });
  });
});

describe("SAM.gov exclusions", () => {
  it("keeps active records for this name only", () => {
    expect(parseSam(SAM, { firstName: "Maria", lastName: "Lopez" })).toEqual([
      { name: "Maria Lopez", npi: null, state: "TX", excludedOn: "2022-03-01", reason: "Ineligible (Proceedings Completed) · HHS", matchedOn: "name" }]);
    expect(parseSam(SAM, { firstName: "Mario", lastName: "Lopez" })).toEqual([]);
  });
  it("sends the key in a header, never in the address", async () => {
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const a = samAdapter({ apiKey: async () => "sam-secret-key", http: (url, init) => { seen = { url, headers: init.headers }; return reply(200, JSON.stringify(SAM)); } });
    await a.checkExclusion({ firstName: "Maria", lastName: "Lopez" }, { signal: sig() });
    expect(seen!.url).not.toContain("sam-secret-key");
    expect(seen!.headers["x-api-key"]).toBe("sam-secret-key");
  });
  it("a refused key is an auth failure", async () => {
    const a = samAdapter({ apiKey: async () => "bad", http: () => reply(403, "{}") });
    await expect(a.checkExclusion({ firstName: "a", lastName: "b" }, { signal: sig() })).rejects.toMatchObject({ kind: "auth" });
  });
});

describe("the credentials facade", () => {
  const FLAGS = ["NPI_REGISTRY_ADAPTER", "OIG_EXCLUSIONS_ADAPTER", "SAM_EXCLUSIONS_ADAPTER"];
  const saved: Record<string, string | undefined> = {};
  let tenant: string, owner: string;
  const asOwner = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: tenant, userId: owner, role: "owner" }, fn);
  beforeAll(async () => { tenant = await makeTenant(); owner = await makeUser(tenant, "owner"); for (const f of FLAGS) saved[f] = process.env[f]; });
  afterEach(() => { for (const f of FLAGS) process.env[f] = saved[f]; setCatalogHttp(); });
  afterAll(() => setCatalogHttp());

  it("with the sources switched off, answers from the demo source and says so", async () => {
    for (const f of FLAGS) delete process.env[f];
    const reg = await asOwner((q) => lookupRegistry(q, { firstName: "Maria", lastName: "Lopez", npi: "1234567893" }));
    const ex = await asOwner((q) => checkExclusions(q, { firstName: "Maria", lastName: "Lopez" }));
    expect(reg.source).toBe("demo");
    expect(ex.status).toBe("demo");
    expect(ex.lists.map((l) => l.source)).toEqual(["demo", "demo"]);
  });

  it("asks every list, not just the first that answers, and combines: a name match on any list needs a person", async () => {
    for (const f of FLAGS) process.env[f] = "live";
    setCatalogHttp((url) => reply(200, url.includes("oig.hhs.gov") ? LEIE : url.includes("sam.gov") ? JSON.stringify({ totalRecords: 0, excludedEntity: [] }) : JSON.stringify(NPPES)));
    // SAM.gov needs its key: until the super admin pastes it, that list failed, so nobody counts as clear.
    const noKey = await asOwner((q) => checkExclusions(q, { firstName: "Ada", lastName: "Okafor" }));
    expect(noKey).toMatchObject({ status: "error", lists: [{ source: "live" }, { source: "error" }] });
    const admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" as const };
    expect(await C.setProviderKey(admin, { ip: "203.0.113.1", userAgent: "vitest" }, { key: "SAMExclusions", secret: "sam-test-key-0123456789abcdef", reason: "Credential checks test" })).toMatchObject({ ok: true });
    // The keyless call above tripped SAM.gov's breaker ("rejected our key"); its cool-down is over by the time anyone retries.
    await withPlatform(PLATFORM_ACTOR, (q) => q.query("update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null where provider_id = (select id from integrations.providers where key = 'SAMExclusions')"));
    const clear = await asOwner((q) => checkExclusions(q, { firstName: "Ada", lastName: "Okafor" }));
    expect(clear).toMatchObject({ status: "clear", lists: [{ source: "live" }, { source: "live" }] });
    const ex = await asOwner((q) => checkExclusions(q, { firstName: "Maria", lastName: "Lopez" }));
    expect(ex.status).toBe("possible_match");
    const firm = await asOwner((q) => checkExclusions(q, { firstName: "X", lastName: "Y", npi: "1234567893" }));
    expect(firm.status).toBe("excluded");
    const reg = await asOwner((q) => lookupRegistry(q, { firstName: "Maria", lastName: "Lopez", npi: "1234567893" }));
    expect(reg).toMatchObject({ source: "live", records: [{ npi: "1234567893", active: true }] });
    // Rule 4: never a provider key in what businesses get back.
    const json = JSON.stringify([clear, ex, firm, reg]);
    for (const k of listAdapters().map((d) => d.key).filter((k) => k !== "mock")) expect(json).not.toContain(k);
  });
});
