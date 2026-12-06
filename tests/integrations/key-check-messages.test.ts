import { describe, it, expect } from "vitest";
import { explainFailure } from "@/modules/integrations/key-check";
import { ProviderError } from "@/modules/integrations/errors";

/** The console's sentence for a key check that hit a provider's rate limit matches how long the wait really is. No DB. */
describe("key check wording for rate limits", () => {
  const reason = (ms?: number) => { const r = explainFailure("Lusha", new ProviderError("rate_limited", "Lusha 429", ms)); return r.ok ? "" : r.reason; };

  it("says busy, try in a minute, for a per-minute limit", () => {
    expect(reason(60_000)).toMatch(/busy right now.*in a minute/);
    expect(reason()).toMatch(/busy right now/);
  });
  it("says the daily allowance is used up when the wait is an hour or more, and that the key can still be connected", () => {
    expect(reason(3_600_000)).toMatch(/used up today’s API requests/);
    expect(reason(3_600_000)).toMatch(/still connect the key/);
    expect(reason(3_600_000)).not.toMatch(/in a minute/);
  });
  it("says the hourly allowance is used up for a ten-minute or longer wait", () => {
    expect(reason(600_000)).toMatch(/this hour’s API requests/);
  });
  it("is never a refusal, so Connect still saves the key", () => {
    const r = explainFailure("Lusha", new ProviderError("rate_limited", "Lusha 429", 3_600_000));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refused).toBe(false);
  });
});
