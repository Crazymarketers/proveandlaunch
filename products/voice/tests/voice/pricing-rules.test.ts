/**
 * The voice network's pure rules (products/voice/voice): money in micro-units, destination prefixes, rate deck uploads and
 * how a route orders trunks. Written before the code (tests first); no database needed.
 */
import { describe, it, expect } from "vitest";
import { formatMoney, parseMoney, toUsdMicros } from "@/products/voice/voice/money";
import { digitsOf, longestMatch, prefixesOf } from "@/products/voice/voice/prefix";
import { diffDeck, parseRateDeck, MAX_DECK_ROWS } from "@/products/voice/voice/ratedeck";
import { MAX_TRIES, marginCheck, planRoute, type Candidate } from "@/products/voice/voice/route";

describe("money", () => {
  it("reads prices exactly, without floating-point drift", () => {
    expect(parseMoney("0.0049")).toBe(4900);
    expect(parseMoney("4.10")).toBe(4_100_000);
    expect(parseMoney(" 61 ")).toBe(61_000_000);
    expect(parseMoney("0.0000005")).toBeNull(); // finer than a micro-unit
    expect(parseMoney("-1")).toBeNull();
    expect(parseMoney("1e3")).toBeNull();
    expect(parseMoney("")).toBeNull();
    expect(parseMoney("100001")).toBeNull(); // above what the database stores: a line error, not a failed insert
  });

  it("shows per-minute prices with enough decimals to be honest", () => {
    expect(formatMoney(4900, "USD")).toBe("$0.0049");
    expect(formatMoney(4_100_000, "NGN")).toBe("₦4.10");
    expect(formatMoney(15_000, "USD")).toBe("$0.015");
    expect(formatMoney(2_000_000, "GBP")).toBe("£2.00");
    expect(formatMoney(5_000_000, "KES")).toBe("KES 5.00");
  });

  it("converts to US dollars with a dated rate, exactly", () => {
    // ₦1 = $0.000650 (650 micro-dollars). ₦4.10 → $0.002665.
    expect(toUsdMicros(4_100_000, "NGN", new Map([["NGN", 650]]))).toBe(2665);
    expect(toUsdMicros(4900, "USD", new Map())).toBe(4900);
    expect(toUsdMicros(4900, "EUR", new Map())).toBeNull(); // no rate: can't compare, never guess
  });
});

describe("prefixes", () => {
  it("dials from the digits of an E.164 number", () => {
    expect(digitsOf("+2348031234567")).toBe("2348031234567");
    expect(digitsOf("2348031234567")).toBeNull();
    expect(digitsOf("+0123")).toBeNull();
  });

  it("lists every prefix of a number, longest first", () => {
    expect(prefixesOf("2348")).toEqual(["2348", "234", "23", "2"]);
  });

  it("picks the longest prefix that matches", () => {
    const known = new Set(["234", "234803", "1", "44"]);
    expect(longestMatch("2348031234567", known)).toBe("234803");
    expect(longestMatch("2349011111111", known)).toBe("234");
    expect(longestMatch("33123456", known)).toBeNull();
  });
});

describe("rate decks", () => {
  it("reads a carrier's spreadsheet with its own column names and separators", () => {
    const csv = "Dial Code;Destination;Rate\n+234 803;Nigeria MTN;0.0420\n00447;UK mobile;0.012\n1;USA;0.0049\n";
    const r = parseRateDeck(csv);
    expect(r.errors).toEqual([]);
    expect(r.rows).toEqual([
      { prefix: "234803", destination: "Nigeria MTN", costMicros: 42_000 },
      { prefix: "447", destination: "UK mobile", costMicros: 12_000 },
      { prefix: "1", destination: "USA", costMicros: 4_900 },
    ]);
  });

  it("explains every bad line by its number instead of loading half a deck", () => {
    const r = parseRateDeck("prefix,destination,price\n234,Nigeria,abc\n234,Nigeria again,0.03\nx9,Bad,0.01\n");
    expect(r.rows).toEqual([]);
    expect(r.errors.map((e) => e.line)).toEqual([2, 3, 4]);
    expect(r.errors[0].message).toMatch(/price/i);
    expect(r.errors[1].message).toMatch(/twice/i);
  });

  it("strips control characters and spreadsheet formulas from destination names", () => {
    expect(parseRateDeck("prefix,destination,rate\n44,=HYPERLINK(1)\u0007,0.01\n").rows[0].destination).toBe("HYPERLINK(1)");
  });

  it("refuses a file without prefix and price columns", () => {
    expect(parseRateDeck("country,notes\nNigeria,hi\n").errors[0].message).toMatch(/prefix/i);
  });

  it("caps the size of one deck", () => {
    const big = "prefix,rate\n" + Array.from({ length: MAX_DECK_ROWS + 1 }, (_, i) => `${100000 + i},0.01`).join("\n");
    expect(parseRateDeck(big).errors[0].message).toMatch(/rows/);
  });

  it("compares a new deck with the live one", () => {
    const live = [{ prefix: "234", destination: "", costMicros: 30_000 }, { prefix: "1", destination: "", costMicros: 5_500 }, { prefix: "44", destination: "", costMicros: 9_000 }];
    const next = [{ prefix: "234", destination: "", costMicros: 42_000 }, { prefix: "1", destination: "", costMicros: 4_900 }, { prefix: "33", destination: "", costMicros: 8_000 }];
    expect(diffDeck(next, live)).toEqual({ up: 1, down: 1, added: 1, removed: 1, same: 0 });
  });
});

describe("routes", () => {
  const c = (id: string, cost: number | null, extra: Partial<Candidate> = {}): Candidate => ({ trunkId: id, name: id, status: "live", costUsdMicros: cost, answerRate: null, ...extra });

  it("tries the cheapest live trunks first, at most three", () => {
    const plan = planRoute([c("az", 61_000), c("mtn", 2_665), c("partner", 4_000), c("backup", 9_000)], null);
    expect(plan.map((p) => p.trunkId)).toEqual(["mtn", "partner", "backup"]);
    expect(MAX_TRIES).toBe(3);
  });

  it("never uses a paused trunk, an excluded one, or one we can't price", () => {
    const plan = planRoute([c("mtn", 2_665, { status: "paused" }), c("partner", 4_000), c("az", 61_000), c("eur", null)],
      { strategy: "least_cost", trunkOrder: [], excluded: ["az"] });
    expect(plan.map((p) => p.trunkId)).toEqual(["partner"]);
  });

  it("follows a fixed order, then the rest by cost", () => {
    const plan = planRoute([c("a", 1), c("b", 2), c("c", 3)], { strategy: "fixed", trunkOrder: ["c"], excluded: [] });
    expect(plan.map((p) => p.trunkId)).toEqual(["c", "a", "b"]);
  });

  it("puts the best answer rate first when asked, cost breaking ties", () => {
    const plan = planRoute([c("a", 1, { answerRate: 0.4 }), c("b", 2, { answerRate: 0.58 }), c("c", 1, { answerRate: null })], { strategy: "best_quality", trunkOrder: [], excluded: [] });
    expect(plan.map((p) => p.trunkId)).toEqual(["b", "a", "c"]);
  });

  it("refuses a sell price at or below the dearest trunk a call could fail over to", () => {
    const plan = planRoute([c("mtn", 2_665), c("partner", 4_000), c("az", 61_000)], null);
    expect(marginCheck(5_000, plan)).toMatchObject({ ok: false, worstCostUsdMicros: 61_000 });
    expect(marginCheck(90_000, plan)).toMatchObject({ ok: true, marginPct: 32 });
    expect(marginCheck(90_000, [])).toMatchObject({ ok: false, worstCostUsdMicros: null });
  });
});
