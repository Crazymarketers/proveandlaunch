import { describe, it, expect, beforeEach } from "vitest";
import { lushaClient, searchItem, pickPerson, linkedinOf, domainOf } from "@/platform/integrations/adapters/lusha";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ProviderError } from "@/platform/integrations/runtime";

/**
 * The Lusha adapter against recorded responses (shapes from docs.lusha.com API V3, read 2026-12-03). No network:
 * a fake transport answers each endpoint, and every test can see exactly which calls were made. Fictional people.
 */

const MARIA = {
  clientReferenceId: "1", id: "4389064704", firstName: "Maria", lastName: "Lopez", fullName: "Maria Lopez",
  emails: [
    { email: "maria.home@mail.example", type: "private", confidence: "A+" },
    { email: "Maria.Lopez@BrightSmile.example", type: "work", confidence: "A" },
  ],
  phones: [
    { number: "+1 (512) 555-0100", type: "work", doNotCall: true },
    { number: "+15125550142", type: "mobile", doNotCall: false },
  ],
  company: { id: "16303253", name: "Bright Smile Dental", domain: "www.brightsmile.example" },
};
const SEARCH = { requestId: "211ee5da-3c0d-4621-9fa5-140e393a3ced", results: [MARIA], billing: { creditsCharged: 2, resultsReturned: 1 } };
const NOT_FOUND = { results: [{ clientReferenceId: "1", error: { code: "NOT_FOUND", message: "Contact not found" } }], billing: { creditsCharged: 0 } };
const USAGE = { credits: { total: 10000, used: 1500, remaining: 8500 }, rateLimits: { daily: { limit: 5000, used: 120 }, minute: { limit: 60, used: 30 }, hourly: null },
  pricing: { revealEmail: { credits: 1, perQuantity: 1 }, revealPhone: { credits: 5, perQuantity: 1 } } };

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "hang" | "throw";
type Call = { method: string; url: string; headers: Record<string, string>; body: Record<string, unknown> | null };
let calls: Call[] = [];
let script: Reply[] = [];
const http: Http = async (url, init) => {
  calls.push({ method: init.method, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
  const r: Reply = script.shift() ?? { status: 200, body: url.endsWith("/account/usage") ? USAGE : SEARCH };
  if (r === "throw") throw new TypeError("fetch failed");
  if (r === "hang") return new Promise((_, rej) => {
    if (init.signal.aborted) rej(new DOMException("aborted", "AbortError"));
    init.signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
  });
  const text = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
  return { status: r.status, headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null }, text: async () => text };
};
const client = () => lushaClient({ apiKey: async () => "test-lusha-key", http });
const sig = () => new AbortController().signal;
const WHO = { name: "Maria Lopez", companyName: "Bright Smile Dental", companyDomain: "brightsmile.example" };

beforeEach(() => { calls = []; script = []; });

describe("who Lusha is asked about", () => {
  it("prefers a LinkedIn URL, then an email, then name and company", () => {
    expect(searchItem({ ...WHO, linkedinUrl: "https://linkedin.com/in/maria-lopez-1/", email: "m@brightsmile.example" })).toEqual({ linkedinUrl: "https://www.linkedin.com/in/maria-lopez-1" });
    expect(searchItem({ ...WHO, email: " M@BrightSmile.example " })).toEqual({ email: "m@brightsmile.example" });
    expect(searchItem(WHO)).toEqual({ firstName: "Maria", lastName: "Lopez", companyDomain: "brightsmile.example", companyName: "Bright Smile Dental" });
  });
  it("won't look anyone up without enough to identify them", () => {
    expect(searchItem({ name: "Maria", companyName: "Bright Smile Dental" })).toBeNull();
    expect(searchItem({ name: "Maria Lopez" })).toBeNull();
    expect(searchItem({})).toBeNull();
    expect(searchItem({ name: "Maria Lo***z", companyName: "Bright Smile Dental" })).toBeNull();
  });
  it("only passes on clean LinkedIn profile URLs and domains", () => {
    expect(linkedinOf("http://linkedin.com/in/x")).toBeNull();
    expect(linkedinOf("https://evil.example/in/x")).toBeNull();
    expect(linkedinOf("https://linkedin.com.evil.example/in/x")).toBeNull();
    expect(linkedinOf("https://www.linkedin.com/company/acme")).toBeNull();
    expect(domainOf("javascript:alert(1)")).toBeNull();
    expect(domainOf("https://www.BrightSmile.example/about")).toBe("brightsmile.example");
  });
  it("strips markup and control characters from names before sending", () => {
    expect(searchItem({ name: "<b>Maria</b>\u0007 Lopez", companyName: "Bright Smile" })).toEqual({ firstName: "bMaria/b", lastName: "Lopez", companyName: "Bright Smile" });
  });
});

describe("reading Lusha's answer", () => {
  it("picks the work email and the best callable phone", () => {
    expect(pickPerson(MARIA)).toEqual({ ref: "4389064704", name: "Maria Lopez", email: "maria.lopez@brightsmile.example", emailVerified: true,
      phone: "+15125550142", dnc: false, companyDomain: "brightsmile.example" });
  });
  it("flags a number when the only one found is do-not-call", () => {
    const p = pickPerson({ ...MARIA, phones: [{ number: "+15125550100", type: "mobile", doNotCall: true }] });
    expect(p?.phone).toBe("+15125550100");
    expect(p?.dnc).toBe(true);
  });
  it("drops malformed emails and phones and treats per-person errors as no match", () => {
    const p = pickPerson({ ...MARIA, emails: [{ email: "not-an-email", type: "work" }], phones: [{ number: "call me" }] });
    expect(p?.email).toBeNull();
    expect(p?.phone).toBeNull();
    expect(pickPerson(NOT_FOUND.results[0])).toBeNull();
    expect(pickPerson({ error: { code: "COMPLIANCE_RESTRICTED" } })).toBeNull();
    expect(pickPerson("garbage")).toBeNull();
  });
  it("only calls a work address with an A rating verified", () => {
    expect(pickPerson({ ...MARIA, emails: [{ email: "m@brightsmile.example", type: "work", confidence: "B" }] })?.emailVerified).toBe(false);
    expect(pickPerson({ ...MARIA, emails: [{ email: "m@mail.example", type: "private", confidence: "A+" }] })?.emailVerified).toBe(false);
  });
});

describe("the Lusha client", () => {
  it("asks for emails only on an email lookup and never returns a phone from it", async () => {
    const r = await client().lookup(WHO, "emails", sig());
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("https://api.lusha.com/v3/contacts/search-and-enrich");
    expect(calls[0].headers.api_key).toBe("test-lusha-key");
    expect(calls[0].body).toEqual({ contacts: [{ clientReferenceId: "1", firstName: "Maria", lastName: "Lopez", companyDomain: "brightsmile.example", companyName: "Bright Smile Dental" }], reveal: ["emails"] });
    expect(r.person?.email).toBe("maria.lopez@brightsmile.example");
    expect(r.person?.phone).toBeNull();
    expect(r.units).toBe(2);
  });
  it("asks for phones only on a phone lookup and never returns an email from it", async () => {
    const r = await client().lookup(WHO, "phones", sig());
    expect(calls[0].body?.reveal).toEqual(["phones"]);
    expect(r.person?.phone).toBe("+15125550142");
    expect(r.person?.email).toBeNull();
  });
  it("makes no call, and spends nothing, when the person can't be identified", async () => {
    const r = await client().lookup({ name: "Maria" }, "emails", sig());
    expect(calls).toHaveLength(0);
    expect(r).toEqual({ person: null, units: 0 });
  });
  it("returns no one when Lusha has no match", async () => {
    script = [{ status: 200, body: NOT_FOUND }];
    expect(await client().lookup(WHO, "emails", sig())).toEqual({ person: null, units: 0 });
  });
  it("treats a request blocked for legal reasons as no match", async () => {
    script = [{ status: 451, body: { statusCode: 451, message: "GDPR" } }];
    expect(await client().lookup(WHO, "emails", sig())).toEqual({ person: null, units: 0 });
  });
  it.each([[401, "auth"], [402, "auth"], [403, "auth"], [400, "bad_request"], [404, "bad_request"], [500, "server"], [503, "server"]] as const)(
    "maps HTTP %i to a %s failure", async (status, kind) => {
      script = [{ status, body: { statusCode: status, message: "x" } }];
      await expect(client().lookup(WHO, "emails", sig())).rejects.toMatchObject({ kind });
    });
  it("waits longer when the hourly or daily quota is spent", async () => {
    script = [{ status: 429, headers: { "x-minute-requests-left": "0" } }, { status: 429, headers: { "x-hourly-requests-left": "0" } }, { status: 429, headers: { "x-daily-requests-left": "0" } }];
    const waits: (number | undefined)[] = [];
    for (let i = 0; i < 3; i++) await client().lookup(WHO, "emails", sig()).catch((e: ProviderError) => waits.push(e.retryAfterMs));
    expect(waits).toEqual([60_000, 600_000, 3_600_000]);
  });
  it("reports network failures, timeouts and unreadable answers", async () => {
    script = ["throw"];
    await expect(client().lookup(WHO, "emails", sig())).rejects.toMatchObject({ kind: "network" });
    script = [{ status: 200, body: "<html>" }];
    await expect(client().lookup(WHO, "emails", sig())).rejects.toMatchObject({ kind: "server" });
    script = ["hang"];
    const c = new AbortController();
    const p = client().lookup(WHO, "emails", c.signal);
    c.abort();
    await expect(p).rejects.toMatchObject({ kind: "timeout" });
  });
  it("never puts the key or a person's details in an error message", async () => {
    script = [{ status: 401, body: { statusCode: 401, message: "Invalid API key test-lusha-key for maria.lopez@brightsmile.example" } }];
    const e = await client().lookup(WHO, "emails", sig()).catch((x: Error) => x);
    expect(String((e as Error).message)).not.toMatch(/test-lusha-key|maria/i);
  });
  it("reads the credit balance and the busiest rate-limit window", async () => {
    const u = await client().usage(sig());
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toBe("https://api.lusha.com/v3/account/usage");
    expect(u).toEqual({ balance: 8500, balanceLabel: "8,500 credits", rateLimitPct: 50 });
  });
});
