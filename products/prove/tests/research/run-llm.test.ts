import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { mirofishEngine } from "@/products/prove/research/adapters/mirofish";
import { tinytroupeEngine } from "@/products/prove/research/adapters/tinytroupe";
import { AudienceSchema, ReactionInputsSchema } from "@/products/prove/research/types";
import { fakeEngineOptions } from "../../../../tests/helpers/fake-engine";
import { testPlan } from "../../../../tests/helpers/research-plan";
import { startFakeEngine, FAKE_TOKEN as TT_TOKEN, type FakeEngine } from "../../../../tests/helpers/fake-engine-service";
import { adPlan } from "../../../../tests/helpers/research-fixtures";

/**
 * With LLM_MODE=app the engine services hold no model key: the app sends the one the super admin entered on the
 * console card (Integrations → Research AI model) with each run, and the service drops it when the run ends.
 */
const CREDS = { base_url: "https://api.example-llm.test/v1", api_key: "sk-test-not-real-0000", model: "m-1", embedding_model: "e-1" };
const withKey = { llm: async () => CREDS };
const noKey = { llm: async () => null };

const audience = AudienceSchema.parse({ description: "Owners of small service businesses", jobTitles: ["Owner"], industries: ["Professional services"] });
const reaction = ReactionInputsSchema.parse({ announcementType: "price_rise", rounds: 3, personaCount: 30, stakeholders: [{ kind: "customers", label: "Clients" }] });
const reactionPlan = (tenantId: string) => testPlan({ tenantId, modelType: "reaction", brief: "Our plan goes from $149 to $179 a month.", audience, inputs: reaction });

describe("the research AI model reaches the engine with each run", () => {
  it("HTTP adapters send llm on create when a model is set, and nothing when it isn't", async () => {
    for (const [o, expected] of [[withKey, CREDS], [noKey, undefined]] as const) {
      const opts = fakeEngineOptions();
      const engine = mirofishEngine({ ...opts, ...o });
      await engine.createExperiment(reactionPlan(randomUUID()));
      const create = opts.fake.requests[0].body as { llm?: unknown };
      expect(create.llm).toEqual(expected);
    }
  });

  it("only the create call carries the key", async () => {
    const opts = fakeEngineOptions();
    const engine = mirofishEngine({ ...opts, ...withKey });
    const tenantId = randomUUID();
    const experimentId = await engine.createExperiment(reactionPlan(tenantId));
    await engine.run({ tenantId, experimentId });
    await engine.getStatus({ tenantId, experimentId });
    for (const r of opts.fake.requests.slice(1)) expect(JSON.stringify(r.body ?? null)).not.toContain(CREDS.api_key);
  });

  describe("TinyTroupe", () => {
    let fake: FakeEngine;
    beforeAll(async () => { fake = await startFakeEngine(); });
    afterAll(async () => { await fake.close(); });
    it("the TinyTroupe adapter sends llm on create", async () => {
      const bodies: unknown[] = [];
      const spy: typeof fetch = async (url, init) => {
        if (String(url).endsWith("/runs") && init?.method === "POST") bodies.push(JSON.parse(String(init.body)));
        return fetch(url, init);
      };
      const engine = tinytroupeEngine({ baseUrl: fake.url, token: TT_TOKEN, images: async () => ({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), mime: "image/png" }), fetch: spy, ...withKey });
      await engine.createExperiment(adPlan(randomUUID(), { brief: "A tea subscription for offices.", audience }));
      expect((bodies[0] as { llm?: unknown }).llm).toEqual(CREDS);
    });
  });
});
