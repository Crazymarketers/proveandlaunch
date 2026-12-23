import { describe, it, expect, beforeEach } from "vitest";
import { tregClient, tregAdapter, personBody, companyBody, readEmail, readCompany, readResearch, centsOf } from "@/platform/integrations/adapters/treg";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ProviderError } from "@/platform/integrations/runtime";

/**
 * The Treg adapter against recorded responses (shapes from treg.to/skill.md and the catalog entries for the routed
 * tools treg.people.email.find, treg.people.phone.find, treg.companies.enrich, treg.companies.news,
 * treg.linkedin.company.posts and treg.google.keywords.trends, read 2026-12-03). No network and no Treg credits:
 * a fake transport answers every call. Fictional people and companies.
 */

const EMAIL_HIT = { output: { email: "Maria.Lopez@BrightSmile.example", confidence: 0.92, first_name: "Maria", last_name: "Lopez", verified: true },
  raw: { anything: "<script>x</script>" }, _treg: { served_by: "hunter", tried: ["crawl4ai", "hunter"], charged_micro: 24500, domain_match: true,
    verification: { verdict: "valid", checked: true, served_by: "zerobounce", cost_micro: 900 } } };
const EMAIL_RISKY = { ...EMAIL_HIT, _treg: { ...EMAIL_HIT._treg, verification: { verdict: "accept_all", checked: true } } };
const EMAIL_OFF_DOMAIN = { ...EMAIL_HIT, output: { ...EMAIL_HIT.output, email: "maria@oldjob.example" }, _treg: { ...EMAIL_HIT._treg, domain_match: false, outcome: "weak" } };
const EMAIL_MISS = { output: { email: null }, raw: null, _treg: { served_by: null, tried: ["crawl4ai", "hunter"], charged_micro: 0 } };
const PHONE_HIT = { output: { phone: "+1 (512) 555-0177", line_type: "mobile", country_code: "US" }, _treg: { served_by: "blitzapi", charged_micro: 1000 } };
const COMPANY_HIT = { output: { name: "Bright Smile Dental", domain: "brightsmile.example", website: "https://www.brightsmile.example", description: "Family dentistry",
  industry: "Dental", employees: "11-50", founded: 2009, location: "Austin, Texas, United States", linkedin_url: "https://www.linkedin.com/company/bright-smile" },
  _treg: { served_by: "getleadsio", charged_micro: 900 } };
const NEWS = { output: { articles: [{ title: "Bright Smile opens a <b>second</b> clinic", url: "https://news.example/bright", published_at: "2026-11-20T10:00:00Z" },
  { headline: "No link", date: "2026-10-01" }, { url: "javascript:alert(1)", title: "Bad link" }] }, _treg: { served_by: "akta", charged_micro: 10000 } };
const POSTS = { output: { posts: [{ text: "We're hiring two hygienists", url: "https://www.linkedin.com/posts/bright-1", posted_at: "2026-11-28" }] }, _treg: { charged_micro: 1880 } };
const TRENDS = { output: { series: [{ date: "2026-11-01", value: 40 }, { date: "2026-11-08", value: "55" }, { nope: 1 }] }, _treg: { charged_micro: 1200 } };

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "hang" | "throw";
type Call = { method: string; url: string; headers: Record<string, string>; body: Record<string, unknown> | null };
let calls: Call[] = [];
let script: Reply[] = [];
const http: Http = async (url, init) => {
  calls.push({ method: init.method, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
  const r: Reply = script.shift() ?? { status: 200, body: EMAIL_HIT, headers: { "x-treg-cost-micro": "25400" } };
  if (r === "throw") throw new TypeError("fetch failed");
  if (r === "hang") return new Promise((_, rej) => {
    if (init.signal.aborted) rej(new DOMException("aborted", "AbortError"));
    init.signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
  });
  const text = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
  return { status: r.status, headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null }, text: async () => text };
};
const client = () => tregClient({ apiKey: async () => "test-treg-token", http });
const adapter = () => tregAdapter({ apiKey: async () => "test-treg-token", http });
const sig = () => new AbortController().signal;
const WHO = { name: "Maria Lopez", companyName: "Bright Smile Dental", companyDomain: "brightsmile.example" };
const ok = (body: unknown, micro = 0): Reply => ({ status: 200, body, headers: { "x-treg-cost-micro": String(micro) } });

beforeEach(() => { calls = []; script = []; });

describe("who Treg is asked about", () => {
  it("prefers a LinkedIn profile, then name and company domain", () => {
    expect(personBody({ ...WHO, linkedinUrl: "https://linkedin.com/in/maria-lopez-1/" })).toEqual({ linkedin_url: "https://www.linkedin.com/in/maria-lopez-1" });
    expect(personBody(WHO)).toEqual({ full_name: "Maria Lopez", domain: "brightsmile.example" });
    expect(personBody({ ...WHO, email: "m@brightsmile.example" }, { allowEmail: true })).toEqual({ email: "m@brightsmile.example" });
  });
  it("won't look anyone up without enough to identify them, or by a shortened name", () => {
    expect(personBody({ name: "Maria Lopez", companyName: "Bright Smile Dental" })).toBeNull(); // a company name alone isn't a domain
    expect(personBody({ name: "Maria", companyDomain: "brightsmile.example" })).toBeNull();
    expect(personBody({ name: "Maria Lo***z", companyDomain: "brightsmile.example" })).toBeNull();
    expect(personBody({})).toBeNull();
  });
  it("finds a company by its domain, LinkedIn page or name, never by a junk URL", () => {
    expect(companyBody({ domain: "https://www.BrightSmile.example/about", name: "Bright Smile" })).toEqual({ domain: "brightsmile.example" });
    expect(companyBody({ linkedinUrl: "https://www.linkedin.com/company/bright-smile/" })).toEqual({ linkedin_url: "https://www.linkedin.com/company/bright-smile" });
    expect(companyBody({ name: "  Bright Smile\u0007 " })).toEqual({ name: "Bright Smile" });
    expect(companyBody({ domain: "javascript:alert(1)" })).toBeNull();
    expect(companyBody({})).toBeNull();
  });
});

describe("reading Treg's answers", () => {
  it("counts an email as verified only when Treg's own check says valid and it's at the company's domain", () => {
    expect(readEmail(EMAIL_HIT)).toEqual({ email: "maria.lopez@brightsmile.example", verified: true, name: "Maria Lopez" });
    expect(readEmail(EMAIL_RISKY)).toMatchObject({ email: "maria.lopez@brightsmile.example", verified: false });
    expect(readEmail(EMAIL_OFF_DOMAIN)).toBeNull(); // probably a former employer: not this person's address now
    expect(readEmail(EMAIL_MISS)).toBeNull();
    expect(readEmail({ output: { email: "not an email" } })).toBeNull();
  });
  it("keeps only the company fields the app shows, cleaned", () => {
    expect(readCompany(COMPANY_HIT)).toEqual({ staff: 11, city: "Austin, Texas", founded: 2009, website: "brightsmile.example" });
    expect(readCompany({ output: { name: null } })).toBeNull();
    // Shapes seen in the live check (2026-12-03): no commas, and a "10001+" head count.
    expect(readCompany({ output: { name: "Stripe", website: "stripe.com", employees: "10001+", location: "South San Francisco United States" } }))
      .toEqual({ staff: 10001, city: "South San Francisco", founded: null, website: "stripe.com" });
    expect(readCompany({ output: { name: "X", employees: "about 1,200", founded: 1200, location: "<i>Dallas</i>" } })).toEqual({ staff: 1200, city: "Dallas", founded: null, website: null });
  });
  it("turns news, posts and trends into plain rows and drops unsafe links", () => {
    expect(readResearch("news", NEWS)).toEqual([
      { kind: "news", title: "Bright Smile opens a second clinic", url: "https://news.example/bright", at: "2026-11-20", value: null },
      { kind: "news", title: "No link", url: null, at: "2026-10-01", value: null },
      { kind: "news", title: "Bad link", url: null, at: null, value: null },
    ]);
    expect(readResearch("news", { output: { articles: [{ title: "Live shape", url: "https://news.example/a", published_date: "2026-12-03T15:25:00", full_text: "long" }] } }))
      .toEqual([{ kind: "news", title: "Live shape", url: "https://news.example/a", at: "2026-12-03", value: null }]);
    expect(readResearch("social", POSTS)).toEqual([{ kind: "social", title: "We're hiring two hygienists", url: "https://www.linkedin.com/posts/bright-1", at: "2026-11-28", value: null }]);
    expect(readResearch("trends", TRENDS)).toEqual([{ kind: "trends", title: "2026-11-01", url: null, at: "2026-11-01", value: 40 }, { kind: "trends", title: "2026-11-08", url: null, at: "2026-11-08", value: 55 }]);
  });
  it("records our cost in whole cents, rounded up from Treg's micro-dollars", () => {
    expect(centsOf("25400")).toBe(3);
    expect(centsOf("900")).toBe(1);
    expect(centsOf("0")).toBe(0);
    expect(centsOf(null)).toBe(0);
    expect(centsOf("-5")).toBe(0);
  });
});

describe("calls to Treg", () => {
  it("asks the routed email tool, keeps Apollo and Lusha out of the waterfall, caps the cost and checks the mailbox", async () => {
    const r = await adapter().enrichContact("64a7ff0c", { signal: sig() }, WHO);
    expect(r).toEqual({ value: { ref: "64a7ff0c", email: "maria.lopez@brightsmile.example", phone: null, verified: true, name: "Maria Lopez" }, units: 3 });
    const c = calls[0];
    expect(c.method).toBe("POST");
    expect(c.url).toBe("https://treg.to/call/treg.people.email.find");
    expect(c.body).toEqual({ full_name: "Maria Lopez", domain: "brightsmile.example" });
    expect(c.headers["X-Treg-Token"]).toBe("test-treg-token");
    expect(c.headers["X-Treg-Route-Exclude"]).toBe("apollo,lusha");
    expect(c.headers["X-Treg-Route-Verify"]).toBe("true");
    expect(c.headers["X-Treg-Route-Domain-Match"]).toBe("strict");
    expect(Number(c.headers["X-Treg-Route-Max-Cost"])).toBeGreaterThan(0);
    expect(c.headers["Idempotency-Key"]).toMatch(/^[a-f0-9]{32,64}$/);
    expect(c.headers.Authorization).toBeUndefined(); // the token never goes in a header Treg relays upstream
  });

  it("sends the same idempotency key when a timed-out call is repeated, so Treg never bills twice", async () => {
    await adapter().enrichContact("x", { signal: sig() }, WHO);
    await adapter().enrichContact("x", { signal: sig() }, WHO);
    expect(calls[0].headers["Idempotency-Key"]).toBe(calls[1].headers["Idempotency-Key"]);
    await adapter().enrichContact("x", { signal: sig() }, { ...WHO, name: "Ana Ruiz" });
    expect(calls[2].headers["Idempotency-Key"]).not.toBe(calls[0].headers["Idempotency-Key"]);
  });

  it("spends nothing and calls nothing without enough to identify the person", async () => {
    expect(await adapter().enrichContact("x", { signal: sig() })).toEqual({ value: null, units: 0 });
    expect(await adapter().enrichContact("x", { signal: sig() }, { name: "Maria Lo***z", companyDomain: "brightsmile.example" })).toEqual({ value: null, units: 0 });
    expect(calls).toHaveLength(0);
  });

  it("reveals a phone with the phone tool, priced on its own, never flagged as do-not-call by Treg", async () => {
    script = [ok(PHONE_HIT, 1000)];
    expect(await adapter().revealPhone!("x", { signal: sig() }, WHO)).toEqual({ value: { phone: "+15125550177", dnc: false }, units: 1 });
    expect(calls[0].url).toBe("https://treg.to/call/treg.people.phone.find");
    expect(calls[0].headers["X-Treg-Route-Exclude"]).toBe("apollo,lusha");
  });

  it("hands back a pending phone lookup and finishes it from the call archive", async () => {
    script = [{ status: 202, body: { output: null, _treg: { outcome: "pending", call_id: "a1b2c3d4e5f60718293a4b5c6d7e8f90", reserved_micro: 75000, charged_micro: null } } }];
    expect(await adapter().revealPhone!("x", { signal: sig() }, WHO)).toEqual({ value: { pending: "a1b2c3d4e5f60718293a4b5c6d7e8f90" }, units: 0 });
    script = [{ status: 404, body: { detail: "not stored yet" } }];
    expect((await adapter().pollPhone!("a1b2c3d4e5f60718293a4b5c6d7e8f90", { signal: sig() })).value).toEqual({ pending: true, retryAfterMs: 30_000 });
    script = [ok({ call: { cost_micro: 75000 }, response: { body: JSON.stringify(PHONE_HIT) } })];
    expect(await adapter().pollPhone!("a1b2c3d4e5f60718293a4b5c6d7e8f90", { signal: sig() })).toEqual({ value: { phone: "+15125550177", dnc: false }, units: 8 });
    expect(calls.at(-1)!.url).toBe("https://treg.to/calls/a1b2c3d4e5f60718293a4b5c6d7e8f90/result");
    await expect(adapter().pollPhone!("../../billing", { signal: sig() })).rejects.toThrow(ProviderError);
  });

  it("fills company details by domain and does research with capped costs", async () => {
    script = [ok(COMPANY_HIT, 900)];
    expect(await adapter().fillCompany!({ domain: "brightsmile.example", name: "Bright Smile Dental" }, { signal: sig() }))
      .toEqual({ value: { staff: 11, city: "Austin, Texas", founded: 2009, website: "brightsmile.example" }, units: 1 });
    expect(calls[0].url).toBe("https://treg.to/call/treg.companies.enrich");
    expect(calls[0].body).toEqual({ domain: "brightsmile.example" });
    script = [ok(NEWS, 10000), ok(POSTS, 1880), ok(TRENDS, 1200)];
    expect((await adapter().research!({ kind: "news", domain: "brightsmile.example" }, { signal: sig() })).units).toBe(1);
    expect(calls[1].url).toBe("https://treg.to/call/treg.companies.news");
    expect(calls[1].body).toEqual({ domain: "brightsmile.example", limit: 10 });
    await adapter().research!({ kind: "social", linkedinUrl: "https://www.linkedin.com/company/bright-smile" }, { signal: sig() });
    expect(calls[2].body).toEqual({ linkedin_url: "https://www.linkedin.com/company/bright-smile", limit: 10 });
    await adapter().research!({ kind: "trends", keywords: ["dental implants", "<b>x</b>", ""] }, { signal: sig() });
    expect(calls[3].body).toEqual({ keywords: ["dental implants", "x"], country: "us" });
    // Nothing to ask about: no call.
    expect(await adapter().research!({ kind: "news", domain: "not a domain" }, { signal: sig() })).toEqual({ value: [], units: 0 });
    expect(calls).toHaveLength(4);
  });

  it("is never asked for searches, people lists, company records or signals", async () => {
    const a = adapter();
    for (const op of [() => a.findCompanies({ industry: "Software" }, { signal: sig() }), () => a.findContacts("x", { signal: sig() }),
      () => a.enrichCompany("x", { signal: sig() }), () => a.getSignals("x", { signal: sig() })])
      await expect(op()).rejects.toMatchObject({ kind: "unsupported" });
  });

  it("reads the balance in dollars when the team is configured", async () => {
    process.env.TREG_ORG = "baaraku";
    script = [ok({ email: "x" }), ok({ balance_micro: 909910 })];
    expect(await client().balance(sig())).toEqual({ balance: 0.91, balanceLabel: "$0.91 prepaid", rateLimitPct: null });
    expect(calls[1].url).toBe("https://treg.to/orgs/baaraku/balance");
    delete process.env.TREG_ORG;
    script = [ok({ email: "x" })];
    expect(await client().balance(sig())).toEqual({ balance: null, balanceLabel: "Key works; set TREG_ORG to read the balance", rateLimitPct: null });
  });
});

describe("when Treg refuses", () => {
  const fail = async (r: Reply) => { script = [r]; try { await adapter().enrichContact("x", { signal: sig() }, WHO); return null; } catch (e) { return e as ProviderError; } };
  it("stops calls on a bad token, an empty balance or a blocked tool", async () => {
    for (const r of [{ status: 401 }, { status: 402, body: { error: "insufficient_balance" } }, { status: 403, body: { error: "funds_required" } }])
      expect((await fail(r))?.kind).toBe("auth");
  });
  it("treats its own cost ceiling and an opted-out person as no answer, at no cost", async () => {
    script = [{ status: 402, body: { error: "route_max_cost" } }];
    expect(await adapter().enrichContact("x", { signal: sig() }, WHO)).toEqual({ value: null, units: 0 });
    script = [{ status: 451, body: { error: "opted_out" } }];
    expect(await adapter().enrichContact("x", { signal: sig() }, WHO)).toEqual({ value: null, units: 0 });
  });
  it("waits as long as Treg asks after a 429", async () => {
    const e = await fail({ status: 429, body: { error: "provider_rate_limited", retry_after_s: 12 } });
    expect(e?.kind).toBe("rate_limited");
    expect(e?.retryAfterMs).toBe(12_000);
    expect((await fail({ status: 429, headers: { "retry-after": "90" } }))?.retryAfterMs).toBe(90_000);
  });
  it("retries server trouble, never a bad request", async () => {
    expect((await fail({ status: 502, body: { error: "route_failed" } }))?.kind).toBe("server");
    expect((await fail({ status: 503 }))?.kind).toBe("server");
    expect((await fail({ status: 422, body: { error: "invalid_identity" } }))?.kind).toBe("bad_request");
    expect((await fail("throw"))?.kind).toBe("network");
    expect((await fail({ status: 200, body: "<html>" }))?.kind).toBe("server");
  });
  it("gives up when the job's time is up", async () => {
    const ac = new AbortController();
    script = ["hang"];
    const p = adapter().enrichContact("x", { signal: ac.signal }, WHO);
    ac.abort();
    await expect(p).rejects.toMatchObject({ kind: "timeout" });
  });
});

describe("evidence for research runs (market web search and academic papers)", () => {
  const WEB = { output: { results: [
    { title: "US dental practice market 2026", url: "https://market.example/dental", snippet: "Market size and growth", published_date: "2026-09-01" },
    { title: "No link at all" }, { title: "Bad link", url: "javascript:alert(1)" },
  ] }, _treg: { charged_micro: 1000 } };
  const PAPERS = { output: { results: [{ name: "Patient no-shows and call handling", link: "https://papers.example/1", abstract: "<p>We study</p> missed calls", publication_date: "2025-03-14" }] } };

  it("reads web results and papers as dated rows with links, dropping rows without a safe link", () => {
    expect(readResearch("web", WEB)).toEqual([{ kind: "web", title: "US dental practice market 2026", url: "https://market.example/dental", at: "2026-09-01", value: null, snippet: "Market size and growth" }]);
    const p = readResearch("papers", PAPERS);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ kind: "papers", title: "Patient no-shows and call handling", url: "https://papers.example/1", at: "2025-03-14" });
    expect(p[0].snippet).not.toMatch(/<p>/);
  });

  it("asks Treg's routed web and paper search with a capped query, never the full brief", async () => {
    script = [ok(WEB, 1000), ok(PAPERS, 990)];
    const long = "dental clinics missed calls market size ".repeat(10);
    await adapter().research!({ kind: "web", query: long }, { signal: sig() });
    await adapter().research!({ kind: "papers", query: "missed calls dental" }, { signal: sig() });
    expect(calls.map((c) => c.url.replace(/^https:\/\/[^/]+/, ""))).toEqual(["/call/treg.web.search", "/call/treg.web.search.publications"]);
    expect((calls[0].body!.q as string).length).toBeLessThanOrEqual(120);
    expect(calls[1].body).toEqual({ q: "missed calls dental", limit: 8 });
    expect(await adapter().research!({ kind: "web", query: "x" }, { signal: sig() })).toEqual({ value: [], units: 0 });
  });
  it("asks Treg's routed news search for local news, with the country's name in a capped query", async () => {
    script = [ok(WEB, 1000)];
    const r = await adapter().research!({ kind: "local_news", query: "dental clinic receptionist ".repeat(8), country: "Nigeria" }, { signal: sig() });
    expect(calls[0].url).toMatch(/\/call\/treg\.web\.search\.news$/);
    expect(calls[0].body!.q as string).toMatch(/Nigeria$/);
    expect((calls[0].body!.q as string).length).toBeLessThanOrEqual(130);
    expect(calls[0].body!.limit).toBe(10);
    expect(r.value[0]).toMatchObject({ kind: "local_news", url: "https://market.example/dental", at: "2026-09-01" });
    expect(await adapter().research!({ kind: "local_news", query: "x", country: "Nigeria" }, { signal: sig() })).toEqual({ value: [], units: 0 });
  });
});
