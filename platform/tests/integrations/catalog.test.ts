import { describe, it, expect, afterEach } from "vitest";
import { listAdapters, mockFor, registerAdapter, resolve, supports, getAdapter } from "@/platform/integrations/catalog";
import { OPERATIONS, type Port } from "@/platform/integrations/ports";
import { limitsFor } from "@/platform/integrations/runtime";

/** The adapter registry: every provider is one adapter implementing one or more contracts. */
const deps = { apiKey: async () => "test-key" };
const flagBefore = process.env.APOLLO_ADAPTER;
afterEach(() => { process.env.APOLLO_ADAPTER = flagBefore; });

describe("adapter registry", () => {
  it("every registered adapter implements every method of the ports it declares", () => {
    const missing: string[] = [];
    for (const def of listAdapters())
      for (const port of Object.keys(def.ports) as Port[]) {
        const impl = def.ports[port]!(deps) as unknown as Record<string, unknown>;
        for (const op of OPERATIONS[port]) if (typeof impl[op] !== "function") missing.push(`${def.key}.${port}.${op}`);
      }
    expect(missing).toEqual([]);
  });

  it("has a mock for every contract, so the app runs with no keys", () => {
    for (const port of Object.keys(OPERATIONS) as Port[]) {
      const m = mockFor(port) as unknown as Record<string, unknown>;
      for (const op of OPERATIONS[port]) expect(typeof m[op]).toBe("function");
    }
  });

  it("refuses two adapters with the same key", () => {
    expect(() => registerAdapter({ ...getAdapter("Apollo")! })).toThrow(/already registered/);
  });

  it("serves the mock when a provider's flag is off, and the live adapter when it is live", () => {
    process.env.APOLLO_ADAPTER = "off";
    expect(resolve("data", "Apollo")).toBeNull();
    process.env.APOLLO_ADAPTER = "live";
    expect(resolve("data", "Apollo")).not.toBeNull();
    expect(resolve("outreach", "Apollo")).toBeNull(); // Apollo doesn't declare the outreach contract
  });

  it("skips an operation an adapter marks unsupported", () => {
    expect(supports("Apollo", "data", "getSignals")).toBe(false);
    expect(supports("Apollo", "data", "enrichCompany")).toBe(true);
    expect(supports("Nobody", "data", "findCompanies")).toBe(false);
  });

  it("reads each provider's limits from the registry", () => {
    expect(limitsFor("Apollo").perMinute).toBe(90);
    expect(limitsFor("Unknown provider").perMinute).toBe(60);
  });
});

describe("sales data partners on a fresh database", () => {
  it("are listed on the Integrations screen without the demo seed, waiting for a key", async () => {
    const { withPlatform } = await import("@/shared/db/tenant");
    const { PLATFORM_ACTOR } = await import("../../../tests/helpers/fixtures");
    const rows = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query<{ key: string; key_type: string }>(
      "select key, key_type from integrations.providers where key = any($1) order by key", [["Apollo", "Lusha", "TheirStack", "treg"]])).rows);
    expect(rows.map((r) => r.key).sort()).toEqual(["Apollo", "Lusha", "TheirStack", "treg"]);
    expect(rows.every((r) => r.key_type === "Platform key")).toBe(true);
  });
});
