import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mirofishEngine } from "@/products/prove/research/adapters/mirofish";
import { agentsocietyEngine } from "@/products/prove/research/adapters/agentsociety";
import { EngineNotConfigured, EngineNotFound, type ResearchEngine } from "@/products/prove/research/contract";
import { AudienceSchema, MarketInputsSchema, ReactionInputsSchema, ResearchResultSchema, type MarketContext } from "@/products/prove/research/types";
import { checkTranscript } from "@/products/prove/research/protocol";
import { fakeEngineOptions, FAKE_TOKEN, type FakeEngineOptions } from "../../../../tests/helpers/fake-engine";
import { testPlan } from "../../../../tests/helpers/research-plan";

const audience = AudienceSchema.parse({ description: "Owners of small service businesses that use a bookkeeper", jobTitles: ["Owner"], industries: ["Professional services"] });
const BRIEF = "From 1 March our monthly bookkeeping plan goes from $149 to $179 for all existing and new clients.";
const reaction = ReactionInputsSchema.parse({
  announcementType: "price_rise", rounds: 3, personaCount: 30,
  stakeholders: [{ kind: "customers", label: "Existing clients" }, { kind: "media", label: "Local press" }],
  seedDocuments: [{ title: "Letter", text: "SECRET-SEED-TEXT the reasons for the change" }],
});
const market = MarketInputsSchema.parse({
  product: { name: "Acme Books", category: "Bookkeeping", sells: "b2b", price: { amount: 49, currency: "USD", period: "monthly" } },
  markets: [{ name: "Kenya", kind: "country", countryCode: "KE" }, { name: "Lagos", kind: "city", countryCode: "NG" }, { name: "Ghana", kind: "country", countryCode: "GH" }],
  personaCount: 20, horizonMonths: 12,
});
/** The figures the job sends with a Market run: Kenya and Nigeria have World Bank items (E1, E2); Ghana has no figures. */
const ctx: MarketContext = {
  yearlyUsd: 588,
  markets: [
    { name: "Kenya", countryCode: "KE", evidenceId: "E1", affordability: 0.098, figures: [{ indicator: "IT.NET.USER.ZS", label: "Internet users", value: 40, unit: "% of population", year: 2023 }] },
    { name: "Lagos", countryCode: "NG", evidenceId: "E2", affordability: 0.1, figures: [{ indicator: "IT.NET.USER.ZS", label: "Internet users", value: 45, unit: "% of population", year: 2023 }] },
    { name: "Ghana", countryCode: "GH", evidenceId: null, affordability: null, figures: [] },
  ],
};
const planFor = (tenantId: string, model: "reaction" | "market") =>
  testPlan({ tenantId, modelType: model, brief: BRIEF, audience, inputs: model === "reaction" ? reaction : market, ...(model === "market" ? { market: ctx } : {}) });

async function runToEnd(e: ResearchEngine, tenantId: string, model: "reaction" | "market") {
  const id = await e.createExperiment(planFor(tenantId, model));
  const ref = { tenantId, experimentId: id };
  await e.run(ref);
  const seen: string[] = [];
  for (let i = 0; i < 50; i++) {
    const s = await e.getStatus(ref);
    seen.push(s.status);
    if (s.status === "complete" || s.status === "failed") break;
  }
  return { ref, seen };
}

function setup(which: "mirofish" | "agentsociety", o: FakeEngineOptions = {}) {
  const opts = fakeEngineOptions(o);
  const engine = which === "mirofish" ? mirofishEngine(opts) : agentsocietyEngine(opts);
  return { engine, fake: opts.fake };
}

describe("engine service adapters", () => {
  it("each serves its own model only", () => {
    expect(setup("mirofish").engine.modelTypes).toEqual(["reaction"]);
    expect(setup("agentsociety").engine.modelTypes).toEqual(["market"]);
  });

  it("creates the run unstarted, starts it, and names the business on every call", async () => {
    const { engine, fake } = setup("mirofish");
    const tenantId = randomUUID();
    await runToEnd(engine, tenantId, "reaction");
    const [create, start, ...rest] = fake.requests;
    expect(create.method).toBe("POST");
    expect(create.url).toBe("http://engine-service/runs");
    expect(create.body).toMatchObject({ scenario: "reaction", tenant_id: tenantId, start: false });
    expect((create.body as { limits: { max_tokens: number; max_seconds: number } }).limits).toEqual({ max_tokens: 400_000, max_seconds: 7200 });
    expect(start.url).toMatch(/\/runs\/[0-9a-f-]+\/start$/);
    for (const r of [create, start, ...rest]) expect(r.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    for (const r of [start, ...rest]) expect(r.headers["x-tenant-id"]).toBe(tenantId);
  });

  it("maps the engine's phases onto our stages, then completes", async () => {
    const { engine } = setup("mirofish");
    const { seen } = await runToEnd(engine, randomUUID(), "reaction");
    expect(seen[0]).toBe("queued");
    expect(seen).toContain("group_discussion");
    expect(seen.at(-1)).toBe("complete");
  });

  it("shows an unknown phase as individual evaluation", async () => {
    const { engine } = setup("mirofish", { phases: ["warming_up"] });
    const { seen } = await runToEnd(engine, randomUUID(), "reaction");
    expect(seen).toContain("individual_evaluation");
  });

  it("sends the approved focus group by persona key, the evidence and the protocol, never our ids or evidence links", async () => {
    const { engine, fake } = setup("mirofish");
    const tenantId = randomUUID();
    await runToEnd(engine, tenantId, "reaction");
    const sent = (fake.requests[0].body as { inputs: Record<string, any> }).inputs; // eslint-disable-line @typescript-eslint/no-explicit-any
    const plan = planFor(tenantId, "reaction");
    expect(sent.focus_group).toEqual(plan.focusGroup);
    expect(sent.focus_group.groups.map((g: { name: string }) => g.name)).toEqual(["Existing clients", "Local press"]);
    expect(sent.protocol).toEqual(plan.protocol);
    expect(sent.evidence).toEqual(plan.evidence);
    expect(JSON.stringify(sent)).not.toMatch(/personaId|https?:\/\//);
  });

  it("returns the engine's transcript with the result, following the protocol", async () => {
    const { engine } = setup("mirofish");
    const tenantId = randomUUID();
    const { ref } = await runToEnd(engine, tenantId, "reaction");
    const out = await engine.getResults(ref);
    const plan = planFor(tenantId, "reaction");
    const t = checkTranscript(out.transcript, { personaKeys: plan.focusGroup.personas.map((p) => p.key), rounds: plan.protocol.rounds });
    expect(t.ok ? [] : t.issues).toEqual([]);
  });

  it("refuses a plan without a token cap", async () => {
    const { engine } = setup("mirofish");
    await expect(engine.createExperiment({ ...planFor(randomUUID(), "reaction"), limits: { maxTokens: 0 } })).rejects.toThrow(/token cap/);
  });

  it("builds run metadata from the engine's usage, and never puts the service token in a result", async () => {
    const { engine } = setup("mirofish");
    const { ref } = await runToEnd(engine, randomUUID(), "reaction");
    const raw = await engine.getResults(ref);
    const r = ResearchResultSchema.parse(raw.result);
    expect(r.runMetadata).toMatchObject({ modelType: "reaction", engine: "mirofish", engineCommit: "985f89f49acb", llmModel: "fake-llm-1", personaCount: 30, rounds: 3, durationMs: 4200 });
    expect(r.runMetadata.tokens).toEqual({ prompt: 120_000, completion: 30_000, total: 150_000 });
    expect(JSON.stringify(raw)).not.toContain(FAKE_TOKEN);
  });

  it("sends seed documents to the engine only, inside the run inputs", async () => {
    const { engine, fake } = setup("mirofish");
    await runToEnd(engine, randomUUID(), "reaction");
    const withSeed = fake.requests.filter((r) => JSON.stringify(r.body ?? "").includes("SECRET-SEED-TEXT"));
    expect(withSeed).toHaveLength(1);
    expect(withSeed[0].url).toBe("http://engine-service/runs");
  });

  it("answers not found when another business asks about the run", async () => {
    const { engine } = setup("mirofish");
    const { ref } = await runToEnd(engine, randomUUID(), "reaction");
    await expect(engine.getStatus({ ...ref, tenantId: randomUUID() })).rejects.toBeInstanceOf(EngineNotFound);
    await expect(engine.getResults({ ...ref, tenantId: randomUUID() })).rejects.toBeInstanceOf(EngineNotFound);
    await expect(engine.getStatus({ ...ref, experimentId: "../../etc" })).rejects.toBeInstanceOf(EngineNotFound);
  });

  it("says the engine isn't set up when it answers 503", async () => {
    const { engine } = setup("mirofish", { notConfigured: true });
    await expect(engine.createExperiment(planFor(randomUUID(), "reaction"))).rejects.toBeInstanceOf(EngineNotConfigured);
  });

  it("reports a failed run without the engine's own error text", async () => {
    const { engine } = setup("mirofish", { fail: true });
    const { ref, seen } = await runToEnd(engine, randomUUID(), "reaction");
    expect(seen.at(-1)).toBe("failed");
    const s = await engine.getStatus(ref);
    expect(s.status === "failed" && s.error).toBe("The engine reported a failed run");
  });

  it("refuses a model it doesn't serve", async () => {
    const { engine } = setup("mirofish");
    await expect(engine.createExperiment(planFor(randomUUID(), "market"))).rejects.toThrow();
  });

  it("cancel is safe to call more than once and after the end", async () => {
    const { engine } = setup("mirofish");
    const { ref } = await runToEnd(engine, randomUUID(), "reaction");
    await engine.cancel(ref);
    await engine.cancel(ref);
  });
});

describe("market adapter", () => {
  it("sends each market's figures and the evidence ref to cite with the plan", async () => {
    const { engine, fake } = setup("agentsociety");
    await runToEnd(engine, randomUUID(), "market");
    expect((fake.requests[0].body as { inputs: { market: unknown } }).inputs.market).toEqual(ctx);
    expect((fake.requests[0].body as { scenario: string }).scenario).toBe("market_entry");
  });

  it("returns a valid Market result with the figure reasons the engine cited (checked by the module after the run)", async () => {
    const { engine } = setup("agentsociety");
    const { ref } = await runToEnd(engine, randomUUID(), "market");
    const r = ResearchResultSchema.parse((await engine.getResults(ref)).result);
    expect(r.market!.markets.find((m) => m.name === "Kenya")!.reasons.some((x) => x.basis === "figure" && x.evidenceId === "E1")).toBe(true);
    expect(r.market!.markets.find((m) => m.name === "Ghana")!.reasons.every((x) => x.basis !== "figure")).toBe(true);
  });

  it("removes links from evidence the engine supplies itself", async () => {
    const { engine } = setup("agentsociety", { tamper: (r: any) => { r.evidence.push({ id: "X9", title: "Looks official", url: "https://evil.example/phish", kind: "web" }); } }); // eslint-disable-line @typescript-eslint/no-explicit-any
    const { ref } = await runToEnd(engine, randomUUID(), "market");
    const r = ResearchResultSchema.parse((await engine.getResults(ref)).result);
    expect(r.evidence.every((e) => e.url === null)).toBe(true);
  });
});

describe("engine service edge cases", () => {
  it("keeps a run that stopped at its budget with a partial result, marked partial and low confidence", async () => {
    const opts = fakeEngineOptions();
    const engine = mirofishEngine(opts);
    const tenantId = randomUUID();
    const { ref } = await runToEnd(engine, tenantId, "reaction");
    const run = opts.fake.runs.get(ref.experimentId)!;
    run.status = "stopped"; run.partial = true;
    expect((await engine.getStatus(ref)).status).toBe("complete");
    const r = ResearchResultSchema.parse((await engine.getResults(ref)).result);
    expect(r.confidence.level).toBe("low");
    expect(r.confidence.reasons.at(-1)).toMatch(/partial/);
    run.partial = false;
    expect((await engine.getStatus(ref)).status).toBe("failed");
  });

  it("refuses a result that says it is another model's", async () => {
    const opts = fakeEngineOptions();
    const engine = mirofishEngine(opts);
    const { ref } = await runToEnd(engine, randomUUID(), "reaction");
    (opts.fake.runs.get(ref.experimentId)!.result as { meta: { model_type: string } }).meta.model_type = "market";
    await expect(engine.getResults(ref)).rejects.toThrow();
  });

  it("only talks to an engine service over https, except on this machine or a private service name", () => {
    const make = (url: string) => mirofishEngine({ url, token: FAKE_TOKEN, fetch: async () => new Response("{}") });
    const tenantId = randomUUID();
    return Promise.all([
      expect(make("http://engines.example.com").createExperiment(planFor(tenantId, "reaction"))).rejects.toThrow(/not configured/),
      expect(make("http://127.0.0.1:8103").createExperiment(planFor(tenantId, "reaction"))).rejects.toThrow(/run id/),
      expect(make("http://mirofish:8000").createExperiment(planFor(tenantId, "reaction"))).rejects.toThrow(/run id/),
      expect(make("https://engines.example.com").createExperiment(planFor(tenantId, "reaction"))).rejects.toThrow(/run id/),
    ]);
  });
});
