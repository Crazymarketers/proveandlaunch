import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { httpEngine } from "@/products/prove/research/adapters/http";
import { checkTranscript } from "@/products/prove/research/protocol";
import { validateResult, type ModelType } from "@/products/prove/research/types";

/**
 * Answers produced by the real engine scenarios (engines/shared/engine_service/research and each engine's service),
 * written by their Python tests with UPDATE_FIXTURE=1 from a scripted model. Each one must pass through the app's own
 * engine client, result schema and protocol check unchanged: this is the contract between the two sides.
 *
 * File names: <scenario>-answer.json or <scenario>-<engine>-answer.json; the model comes from the answer's meta.
 */
const DIR = join(__dirname, "fixtures");
const files = readdirSync(DIR).filter((f) => /-answer\.json$/.test(f) && !f.startsWith("concordia-"));
const TENANT = "11111111-1111-4111-8111-111111111111";
const RUN = "33333333-3333-4333-8333-333333333333";

function engineFor(answer: { meta: { model_type: string } }) {
  const fetch = async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.endsWith("/runs") ? { run_id: RUN, status: "created" } : { run_id: RUN, status: "succeeded", phase: null, partial: false, result: answer, usage: { prompt_tokens: 1000, completion_tokens: 200 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return httpEngine({ key: "fixture", modelType: answer.meta.model_type as ModelType, scenario: "x", urlEnv: "UNUSED" }, { fetch: fetch as typeof globalThis.fetch, url: "http://engine", token: "t".repeat(40) });
}

describe("real engine scenario answers fit the app", () => {
  it("has fixtures to check", () => expect(files.length).toBeGreaterThanOrEqual(2));

  it.each(files)("%s passes the engine client, the result schema and the protocol check", async (f) => {
    const answer = JSON.parse(readFileSync(join(DIR, f), "utf8"));
    const out = await engineFor(answer).getResults({ tenantId: TENANT, experimentId: RUN });
    const v = validateResult(out.result);
    expect(v.ok ? [] : v.issues).toEqual([]);
    const keys = Array.from({ length: answer.meta.persona_count }, (_, i) => `P${String(i + 1).padStart(2, "0")}`);
    const t = checkTranscript(out.transcript, { personaKeys: keys, rounds: answer.meta.rounds });
    expect(t.ok ? [] : t.issues).toEqual([]);
    // Engines never get to show a link.
    expect(JSON.stringify(out.result.evidence)).not.toMatch(/https?:/);
  });
});
