import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_REGISTRY, DEFAULT_ENGINE, enginesFor, registryJson } from "@/products/prove/research/engine-registry";
import { ENGINE_FACTORIES, routeFor, preferredEngine } from "@/products/prove/research/engine";

const BRIEF_ENGINES = ["tinytroupe", "concordia", "mirofish", "agentsociety", "socioverse", "sotopia", "agenttorch", "oasis", "mesa",
  "generative_agents", "gensim", "yulan_onesim", "ysocial", "simcore", "gama", "agentscope"];
const TOKEN = "x".repeat(40);

describe("the engine registry", () => {
  it("ENGINE-REGISTRY.json is generated from the registry (run npm run engines:registry)", () => {
    expect(readFileSync(join(__dirname, "..", "..", "..", "..", "ENGINE-REGISTRY.json"), "utf8")).toBe(registryJson());
  });

  it("lists every engine the brief names, once: none disappears", () => {
    const ids = ENGINE_REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...BRIEF_ENGINES].sort());
  });

  it("every adapter has a registry entry that runs its models, and every runnable entry has an adapter", () => {
    for (const [key, f] of Object.entries(ENGINE_FACTORIES)) {
      if (key === "mock") continue;
      const e = ENGINE_REGISTRY.find((x) => x.id === key);
      expect(e, key).toBeTruthy();
      for (const m of f().modelTypes) expect(e!.runs, key).toContain(m);
    }
    for (const e of ENGINE_REGISTRY.filter((x) => x.runs.length)) expect(ENGINE_FACTORIES[e.id], e.id).toBeTruthy();
  });

  it("blocked engines say why and what to use instead, and never run", () => {
    for (const e of ENGINE_REGISTRY.filter((x) => x.role === "blocked" || x.status === "blocked")) {
      expect(e.runs).toEqual([]);
      expect(e.next.length).toBeGreaterThan(20);
    }
    expect(ENGINE_REGISTRY.find((e) => e.id === "gensim")!.license.commercialUse).toBe("no");
  });

  it("copyleft engines only ever run as separate services", () => {
    for (const e of ENGINE_REGISTRY.filter((x) => /GPL/.test(x.license.spdx ?? ""))) {
      expect(e.license.commercialUse, e.id).toBe("yes_copyleft_service");
      expect(e.how, e.id).not.toBe("pinned_package");
    }
  });

  it("orchestration is never a validation engine", () => {
    const a = ENGINE_REGISTRY.find((e) => e.id === "agentscope")!;
    expect(a.role).toBe("orchestration");
    expect(a.runs).toEqual([]);
  });

  it("defaults follow the brief and come first", () => {
    expect(DEFAULT_ENGINE).toEqual({ ad_test: "tinytroupe", idea_test: "concordia", reaction: "mirofish", market: "agentsociety" });
    expect(enginesFor("market").map((e) => e.id)).toEqual(["agentsociety", "mesa"]);
  });
});

describe("choosing a secondary engine", () => {
  const both = { RESEARCH_AGENTSOCIETY_URL: "http://localhost:8104", RESEARCH_MESA_URL: "http://localhost:8105", ENGINE_SERVICE_TOKEN: TOKEN };

  it("uses the default unless a configured secondary is picked", () => {
    expect(routeFor("market", both)).toBe("agentsociety");
    expect(routeFor("market", { ...both, RESEARCH_ENGINE_MARKET: "mesa" })).toBe("mesa");
    expect(routeFor("market", { ...both, RESEARCH_ENGINE_MARKET: " MESA " })).toBe("mesa");
  });

  it("ignores a pick that can't run: unknown, wrong model, blocked, or not configured", () => {
    expect(preferredEngine("market", { ...both, RESEARCH_ENGINE_MARKET: "gensim" })).toBeNull();
    expect(preferredEngine("market", { ...both, RESEARCH_ENGINE_MARKET: "concordia" })).toBeNull();
    expect(preferredEngine("market", { ...both, RESEARCH_ENGINE_MARKET: "nope" })).toBeNull();
    expect(preferredEngine("market", { RESEARCH_ENGINE_MARKET: "mesa", ENGINE_SERVICE_TOKEN: TOKEN })).toBeNull();
    expect(preferredEngine("market", { RESEARCH_ENGINE_MARKET: "mesa", RESEARCH_MESA_URL: "http://evil.example.com", ENGINE_SERVICE_TOKEN: TOKEN })).toBeNull();
    expect(routeFor("market", { RESEARCH_ENGINE_MARKET: "mesa" })).toBe("mock");
  });
});
