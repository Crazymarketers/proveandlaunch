/**
 * The SIP edge's network config (step 2): routes computed by the same planner as the console's route tester, only live
 * trunks and accepted decks, trunk passwords encrypted for the edge, home countries filled in, emergency calls given
 * in-country trunks only, and an endpoint that is off until its secrets are set and refuses anyone without the token.
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { createDecipheriv, createHash } from "node:crypto";
import * as V from "@/products/voice/voice/commands";
import { buildRoutes, emergencyPlan, parseHost, seal, CONFIG_VERSION, type NetworkConfig } from "@/products/voice/voice/netconfig";
import { countryOf, isPremium, EMERGENCY_NUMBERS } from "@/products/voice/voice/countries";
import { GET } from "@/app/api/voice/network-config/route";
import { withPlatform } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";

const KEY = Buffer.alloc(32, 7);
const TOKEN = "t".repeat(40);
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const EDGES = `lagos-1:${sha(TOKEN)},fra-1:${sha("f".repeat(40))}`;
const meta = { ip: "203.0.113.31", userAgent: "vitest" };
const tag = Math.random().toString(36).slice(2, 7);
const rates = (o: Record<string, number>) => new Map(Object.entries(o));
const tr = (id: string, r: Record<string, number>, status = "live", currency = "USD") => ({ id, name: id, status, currency, rates: rates(r) });
const USD = new Map([["USD", 1_000_000], ["NGN", 700]]);

/** Opens a value the edge receives, the way services/voice/agent does (AES-256-GCM, v1.iv.ct.tag, aad bound to trunk). */
function openForEdge(enc: string, trunkId: string): string {
  const [, iv, ct, tagB] = enc.split(".");
  const d = createDecipheriv("aes-256-gcm", KEY, Buffer.from(iv, "base64url"));
  d.setAAD(Buffer.from(`voice.edge:${trunkId}`));
  d.setAuthTag(Buffer.from(tagB, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString();
}

describe("route table for the edge", () => {
  it("prices each trunk by its own longest prefix and keeps only rows that change the route", () => {
    const r = buildRoutes([tr("a", { "234": 50_000, "234803": 30_000 }), tr("b", { "234": 40_000 })], new Map(), USD);
    expect(r).toEqual({ "234": ["b", "a"], "234803": ["a", "b"] });
  });

  it("drops a child whose plan equals its parent's", () => {
    const r = buildRoutes([tr("a", { "44": 10_000, "447": 20_000 }), tr("b", { "44": 30_000 })], new Map(), USD);
    // 447: a costs 20,000 and b 30,000 → same order as at 44, so no row.
    expect(r).toEqual({ "44": ["a", "b"] });
  });

  it("converts currencies, skips trunks without an exchange rate, and ignores trunks that aren't live", () => {
    const r = buildRoutes([tr("ng", { "234": 70_000 }, "live", "NGN"), tr("usd", { "234": 10_000 }), tr("eur", { "234": 1 }, "live", "EUR"), tr("draft", { "234": 1 }, "testing")], new Map(), USD);
    // 0.07 naira at 700 micro-dollars per naira = 49 micro-dollars: cheapest.
    expect(r["234"]).toEqual(["ng", "usd"]);
  });

  it("applies route rules (fixed order, exclusions) by longest prefix, and tries at most three trunks", () => {
    const trunks = [tr("a", { "1": 1 }), tr("b", { "1": 2 }), tr("c", { "1": 3 }), tr("d", { "1": 4 })];
    const rules = new Map([["1212", { strategy: "fixed" as const, trunkOrder: ["d"], excluded: ["a"] }]]);
    expect(buildRoutes(trunks, rules, USD)).toEqual({ "1": ["a", "b", "c"], "1212": ["d", "b", "c"] });
  });

  it("keeps an empty row when a rule removes every trunk under a routed parent", () => {
    const rules = new Map([["4470", { strategy: "least_cost" as const, trunkOrder: [], excluded: ["a"] }]]);
    expect(buildRoutes([tr("a", { "44": 1 })], rules, USD)).toEqual({ "44": ["a"], "4470": [] });
  });
});

describe("countries, premium ranges and emergency numbers", () => {
  it("never treats a Caribbean +1 number as the US", () => {
    expect(countryOf("12125551234")).toBe("US");
    expect(countryOf("18765551234")).toBe("XX"); // Jamaica: the classic one-ring scam range
    expect(countryOf("14165551234")).toBe("XX"); // Toronto
    expect(countryOf("2348031234567")).toBe("NG");
    expect(countryOf("447700900123")).toBe("GB");
    expect(countryOf("33123456789")).toBe("XX");
  });
  it("flags premium ranges", () => {
    expect(isPremium("449098765432")).toBe(true);
    expect(isPremium("447012345678")).toBe(true);
    expect(isPremium("19005551234")).toBe(true);
    expect(isPremium("447700900123")).toBe(false);
  });
  it("lists emergency numbers for every served country", () => {
    expect(EMERGENCY_NUMBERS).toEqual({ NG: ["112", "199"], GB: ["999", "112"], US: ["911"] });
  });
});

describe("emergency routes", () => {
  const t = (id: string, kind: string, countries: string[], hosts = 1) => ({ id, name: id, kind, countries, hosts: Array(hosts).fill({ host: "196.1.0.1", port: 5060, transport: "udp" as const }), auth: "ip" as const, username: null, secret: null, channels: 1, codecs: [] });
  it("uses the country's own telcos and partners, never a wholesale carrier, when it has them", () => {
    const e = emergencyPlan([t("ng", "direct_telco", ["NG"]), t("az", "wholesale_az", ["ZZ", "NG"])], { "234": ["az", "ng"] });
    expect(e.find((x) => x.country === "NG")).toEqual({ country: "NG", numbers: ["112", "199"], trunks: ["ng"], fallback: false });
  });
  it("falls back to the country's ordinary route plan rather than nothing, and says so", () => {
    const e = emergencyPlan([t("az", "wholesale_az", ["ZZ"]), t("dead", "direct_telco", ["GB"], 0)], { "44": ["az"], "1876": ["jm"], "1212": ["az"] });
    expect(e.find((x) => x.country === "GB")).toEqual({ country: "GB", numbers: ["999", "112"], trunks: ["az"], fallback: true });
    // No "1" row, but a longer US prefix has a plan: it is used, never a Caribbean +1 row.
    expect(e.find((x) => x.country === "US")?.trunks).toEqual(["az"]);
    expect(e.find((x) => x.country === "NG")).toMatchObject({ trunks: [], fallback: true });
  });
});

describe("trunk addresses", () => {
  it("splits host and port, defaults to 5060/UDP and 5061 to TLS", () => {
    expect(parseHost("196.0.0.10")).toEqual({ host: "196.0.0.10", port: 5060, transport: "udp" });
    expect(parseHost("sip.example.net:5061")).toEqual({ host: "sip.example.net", port: 5061, transport: "tls" });
    expect(parseHost("[2001:db8::5]:5080")).toEqual({ host: "2001:db8::5", port: 5080, transport: "udp" });
    expect(parseHost("2001:db8::5")).toEqual({ host: "2001:db8::5", port: 5060, transport: "udp" });
    expect(parseHost("bad host;x=1")).toBeNull();
    expect(parseHost("h:99999")).toBeNull();
  });
});

describe("seal", () => {
  it("hashes the same data the same way whatever the key order, and the hash changes with the data", () => {
    const body = { version: CONFIG_VERSION, trunks: [], routes: { "1": ["a"] }, countries: {}, premium: [], emergency: [], numbers: {}, tenants: {} } as Omit<NetworkConfig, "hash" | "generatedAt">;
    const a = seal(body), b = seal({ ...body, tenants: {}, numbers: {} });
    expect(a.hash).toBe(b.hash);
    expect(seal({ ...body, routes: { "1": ["b"] } }).hash).not.toBe(a.hash);
  });
});

describe("network config from the database", () => {
  let admin: Actor, biz: string, other: string;
  const ids: Record<string, string> = {};
  const id = (r: V.Result) => (r.ok ? (r.data as { id: string }).id : "");

  beforeAll(async () => {
    admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
    biz = await makeTenant("Edge Biz " + tag);
    other = await makeTenant("Edge Other " + tag);
    ids.telco = id(await V.saveTrunk(admin, meta, { name: `Edge telco ${tag}`, kind: "direct_telco", countries: ["NG"], hosts: ["196.1.0.10:5070"], auth: "digest", username: "edge", secret: "pw-for-the-edge", channels: 10 }));
    ids.az = id(await V.saveTrunk(admin, meta, { name: `Edge AZ ${tag}`, kind: "wholesale_az", countries: ["ZZ", "NG"], hosts: ["196.1.0.20"], auth: "ip", channels: 10 }));
    ids.draft = id(await V.saveTrunk(admin, meta, { name: `Edge draft ${tag}`, kind: "direct_telco", countries: ["NG"], hosts: ["196.1.0.30"], auth: "ip", channels: 10 }));
    // A unique test prefix so other test files' decks don't change the answer.
    const p = `2349${Math.floor(Math.random() * 90000 + 10000)}`;
    ids.prefix = p;
    for (const [t, cost] of [[ids.telco, "0.010"], [ids.az, "0.020"], [ids.draft, "0.001"]] as const) {
      const up = await V.uploadRateDeck(admin, meta, { trunkId: t, currency: "USD", startsAt: "2026-01-01", fileName: "d.csv", csv: `prefix,destination,rate\n${p},Test,${cost}\n` });
      expect(up).toMatchObject({ ok: true });
      expect(await V.decideRateDeck(admin, meta, { deckId: id(up), accept: true, reason: "test" })).toMatchObject({ ok: true });
    }
    // Going live needs a live deck, so the trunks go live after their decks.
    for (const t of [ids.telco, ids.az]) expect(await V.setTrunkStatus(admin, meta, { id: t, status: "live", reason: "test" })).toMatchObject({ ok: true });
    const add = await V.addNumbers(admin, meta, { numbers: `+${p}01`, country: "NG", kind: "mobile", trunkId: ids.telco, monthlyCost: "1", currency: "USD" });
    expect(add).toMatchObject({ ok: true });
    const num = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select id from voice.numbers where e164 = $1", [`+${p}01`])).rows[0].id);
    expect(await V.assignNumber(admin, meta, { id: num, tenantId: biz, reason: "test" })).toMatchObject({ ok: true });
    await V.setLimits(admin, meta, { tenantId: other, channels: 3, callsPerSecond: 1, dailyCap: "5", currency: "USD", countries: ["GB"], priceListId: null, predictive: false, premiumBlocked: false, reason: "test" });
  });

  afterEach(() => { delete process.env.VOICE_CONFIG_TOKENS; delete process.env.VOICE_CONFIG_KEY; });

  const get = (token?: string, etag?: string) => GET(new Request("https://app.example/api/voice/network-config", {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(etag ? { "if-none-match": etag } : {}) },
  }));

  it("stays off until the edge list and the key are set, refuses a wrong token, and each edge has its own", async () => {
    expect((await get(TOKEN)).status).toBe(404);
    process.env.VOICE_CONFIG_TOKENS = EDGES;
    expect((await get(TOKEN)).status).toBe(404);
    process.env.VOICE_CONFIG_KEY = KEY.toString("base64");
    expect((await get()).status).toBe(401);
    expect((await get("x".repeat(40))).status).toBe(401);
    expect((await get("f".repeat(40))).status).toBe(200);
    // Cutting one edge off leaves the other working.
    process.env.VOICE_CONFIG_TOKENS = `fra-1:${sha("f".repeat(40))}`;
    expect((await get(TOKEN)).status).toBe(401);
    // A short token is never accepted, even if its hash were listed; a malformed list means off.
    process.env.VOICE_CONFIG_TOKENS = `x:${sha("short")}`;
    expect((await get("short")).status).toBe(401);
    process.env.VOICE_CONFIG_TOKENS = "lagos-1:not-a-hash";
    expect((await get(TOKEN)).status).toBe(404);
  });

  it("serves only live trunks and live decks, with the password encrypted for the edge", async () => {
    process.env.VOICE_CONFIG_TOKENS = EDGES;
    process.env.VOICE_CONFIG_KEY = KEY.toString("base64");
    const res = await get(TOKEN);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).not.toContain("pw-for-the-edge");
    const cfg = JSON.parse(text) as NetworkConfig;
    expect(cfg.version).toBe(1);
    const ids_ = cfg.trunks.map((t) => t.id);
    expect(ids_).toContain(ids.telco);
    expect(ids_).not.toContain(ids.draft);
    const telco = cfg.trunks.find((t) => t.id === ids.telco)!;
    expect(telco.hosts).toEqual([{ host: "196.1.0.10", port: 5070, transport: "udp" }]);
    expect(openForEdge(telco.secret!, ids.telco)).toBe("pw-for-the-edge");
    // The cheaper draft trunk never appears in a route. Other test files' live trunks may also reach 234 (shared
    // database), so only this test's trunks are compared, in their planned order.
    const plan = cfg.routes[ids.prefix] ?? [];
    expect(plan).not.toContain(ids.draft);
    expect(plan.filter((x) => x === ids.telco || x === ids.az)).toEqual([ids.telco, ids.az].filter((x) => plan.includes(x)));
    expect(plan).toContain(ids.telco);
    // Emergency calls: in-country telcos and partners only, never the wholesale carrier.
    const ng = cfg.emergency.find((e) => e.country === "NG")!;
    expect(ng.numbers).toEqual(["112", "199"]);
    expect(ng.trunks).toContain(ids.telco);
    expect(ng.trunks).not.toContain(ids.az);
    expect(ng.fallback).toBe(false);
    // The business's number, and its home country filled in from its numbers (no limits row: safe defaults).
    expect(cfg.numbers[`${ids.prefix}01`]).toBe(biz);
    expect(cfg.tenants[biz]).toEqual({ channels: 10, cps: 2, countries: ["NG"], premiumBlocked: true });
    expect(cfg.tenants[other]).toEqual({ channels: 3, cps: 1, countries: ["GB"], premiumBlocked: false });

    const again = await get(TOKEN, res.headers.get("etag")!);
    expect(again.status).toBe(304);
  });
});
