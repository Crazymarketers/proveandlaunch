import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { INDICATORS, loadFigures, priceInUsd, affordability, setFiguresFetchForTests, FIGURES_MAX_AGE_MS } from "@/products/prove/research/figures";
import { withTenant } from "@/shared/db/tenant";
import { makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

const NAMES: Record<string, string> = { KE: "Kenya", NG: "Nigeria", GH: "Ghana", US: "United States", XC: "Euro area" };
/** Made-up but plausible values per indicator, so tests can check where each number came from. */
const VALUE = (cc: string, code: string) => (cc.charCodeAt(0) + cc.charCodeAt(1)) * 10 + INDICATORS.findIndex((i) => i.code === code);

/** A fake World Bank API: answers in the real v2 JSON shape and records every request. */
function fakeWorldBank(opts: { down?: boolean; missing?: string[]; garbage?: boolean } = {}) {
  const urls: string[] = [];
  const f = async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (opts.down) throw new Error("connect ECONNREFUSED");
    if (opts.garbage) return new Response("<html>Service unavailable</html>", { status: 200 });
    const m = url.match(/\/country\/([^/]+)\/indicator\/([^?]+)/)!;
    const codes = decodeURIComponent(m[1]).split(";");
    const rows = codes.map((cc) => ({
      indicator: { id: m[2], value: "x" }, country: { id: cc, value: NAMES[cc] ?? cc }, countryiso3code: "", date: "2023",
      value: opts.missing?.includes(cc) ? null : VALUE(cc, m[2]), unit: "", obs_status: "", decimal: 1,
    }));
    return new Response(JSON.stringify([{ page: 1, pages: 1, per_page: 100, total: rows.length }, rows]), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { f, urls };
}

let now = Date.UTC(2026, 11, 4);
beforeEach(async () => {
  now = Date.UTC(2026, 11, 4);
  // The app can't delete cached figures, so tests clear them as the table owner.
  const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await c.connect();
  try { await c.query("delete from research.public_figures"); } finally { await c.end(); }
});
afterAll(() => setFiguresFetchForTests(null));

describe("World Bank figures", () => {
  it("asks once per indicator for all the countries together, from the World Bank only", async () => {
    const wb = fakeWorldBank();
    setFiguresFetchForTests(wb.f);
    const out = await loadFigures(["KE", "NG", "KE"], { now: () => now });
    expect(wb.urls).toHaveLength(INDICATORS.length);
    for (const u of wb.urls) {
      expect(u.startsWith("https://api.worldbank.org/v2/country/")).toBe(true);
      expect(u).toContain("format=json");
      expect(u).toContain("mrnev=1");
    }
    expect(out.map((c) => c.countryCode)).toEqual(["KE", "NG"]);
    const ke = out[0];
    expect(ke.figures).toHaveLength(INDICATORS.length);
    expect(ke.figures.find((x) => x.indicator === "NY.GDP.PCAP.PP.CD")).toMatchObject({ value: VALUE("KE", "NY.GDP.PCAP.PP.CD"), year: 2023, label: "GDP per person (PPP)" });
    expect(ke.evidence).toEqual({ id: "WB-KE", title: "World Bank, World Development Indicators: Kenya", url: "https://data.worldbank.org/country/KE", kind: "dataset" });
  });

  it("uses the cache for 30 days, then asks again", async () => {
    const wb = fakeWorldBank();
    setFiguresFetchForTests(wb.f);
    await loadFigures(["GH"], { now: () => now });
    wb.urls.length = 0;
    now += FIGURES_MAX_AGE_MS - 60_000;
    expect((await loadFigures(["GH"], { now: () => now }))[0].figures).toHaveLength(INDICATORS.length);
    expect(wb.urls).toHaveLength(0);
    now += 120_000;
    await loadFigures(["GH"], { now: () => now });
    expect(wb.urls).toHaveLength(INDICATORS.length);
    expect(FIGURES_MAX_AGE_MS).toBe(30 * 24 * 3600_000);
  });

  it("only asks about countries that aren't cached", async () => {
    const wb = fakeWorldBank();
    setFiguresFetchForTests(wb.f);
    await loadFigures(["KE"], { now: () => now });
    wb.urls.length = 0;
    await loadFigures(["KE", "GH"], { now: () => now });
    expect(wb.urls.every((u) => u.includes("/country/GH/"))).toBe(true);
  });

  it("falls back to old cached figures when the World Bank is down", async () => {
    setFiguresFetchForTests(fakeWorldBank().f);
    await loadFigures(["KE"], { now: () => now });
    now += FIGURES_MAX_AGE_MS * 2;
    setFiguresFetchForTests(fakeWorldBank({ down: true }).f);
    const [ke] = await loadFigures(["KE"], { now: () => now });
    expect(ke.figures).toHaveLength(INDICATORS.length);
  });

  it("returns a country with no figures and no evidence when there's nothing at all, never a made-up number", async () => {
    setFiguresFetchForTests(fakeWorldBank({ down: true }).f);
    expect(await loadFigures(["NG"], { now: () => now })).toEqual([{ countryCode: "NG", evidence: null, figures: [] }]);
    setFiguresFetchForTests(fakeWorldBank({ garbage: true }).f);
    expect(await loadFigures(["NG"], { now: () => now })).toEqual([{ countryCode: "NG", evidence: null, figures: [] }]);
  });

  it("skips empty values and remembers them, so it doesn't ask again every run", async () => {
    const wb = fakeWorldBank({ missing: ["GH"] });
    setFiguresFetchForTests(wb.f);
    const out = await loadFigures(["KE", "GH"], { now: () => now });
    expect(out.find((c) => c.countryCode === "GH")).toEqual({ countryCode: "GH", evidence: null, figures: [] });
    wb.urls.length = 0;
    await loadFigures(["GH"], { now: () => now });
    expect(wb.urls).toHaveLength(0);
  });

  it("refuses anything that isn't a two-letter country code", async () => {
    const wb = fakeWorldBank();
    setFiguresFetchForTests(wb.f);
    await expect(loadFigures(["KE;NG/../x"], { now: () => now })).rejects.toThrow();
    expect(wb.urls).toHaveLength(0);
  });

  it("is public data a business can read but only the platform can write", async () => {
    setFiguresFetchForTests(fakeWorldBank().f);
    await loadFigures(["KE"], { now: () => now });
    const t = await makeTenant("Figures Co " + randomUUID().slice(0, 4));
    const u = await makeUser(t, "owner");
    const ctx = { tenantId: t, userId: u, role: "owner" as const };
    const rows = await withTenant(ctx, (q) => q.query("select count(*)::int n from research.public_figures"));
    expect(rows.rows[0].n).toBe(INDICATORS.length);
    await expect(withTenant(ctx, (q) => q.query("insert into research.public_figures(country_code, indicator, value, year, country_name, fetched_at) values ('ZZ','X',1,2020,'Z',now())"))).rejects.toThrow();
    await expect(withTenant(ctx, (q) => q.query("update research.public_figures set value = 0 where country_code = 'KE'")))
      .resolves.toMatchObject({ rowCount: 0 });
  });
});

describe("price and affordability", () => {
  it("turns a price into dollars a year", async () => {
    setFiguresFetchForTests(fakeWorldBank().f);
    expect(await priceInUsd({ amount: 49, currency: "USD", period: "monthly" }, { now: () => now })).toBe(588);
    expect(await priceInUsd({ amount: 500, currency: "USD", period: "one_time" }, { now: () => now })).toBe(500);
    // NGN uses Nigeria's official exchange rate (local currency per dollar).
    const rate = VALUE("NG", "PA.NUS.FCRF");
    expect(await priceInUsd({ amount: 10_000, currency: "NGN", period: "yearly" }, { now: () => now })).toBeCloseTo(10_000 / rate, 6);
  });

  it("gives no dollar price for a currency it can't convert, rather than guessing", async () => {
    setFiguresFetchForTests(fakeWorldBank().f);
    expect(await priceInUsd({ amount: 10, currency: "XYZ", period: "monthly" }, { now: () => now })).toBeNull();
  });

  it("affordability is the yearly price as a share of GDP per person", () => {
    const ke = { countryCode: "KE", evidence: null, figures: [{ indicator: "NY.GDP.PCAP.PP.CD", label: "GDP per person (PPP)", value: 6000, unit: "international $", year: 2023 }] };
    expect(affordability(600, ke)).toBeCloseTo(0.1);
    expect(affordability(null, ke)).toBeNull();
    expect(affordability(600, { ...ke, figures: [] })).toBeNull();
  });
});
