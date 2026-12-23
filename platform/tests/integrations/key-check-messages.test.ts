import { describe, it, expect } from "vitest";
import { explainFailure } from "@/platform/integrations/key-check";
import { ProviderError } from "@/platform/integrations/errors";
import { checkOAuthClient, refusedApp } from "@/platform/integrations/adapters/oauth-check";
import { missingClientId } from "@/platform/integrations/catalog";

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

/** Every kind of provider answer gets a sentence that says what happened and what to do. No DB. */
describe("key check wording for every kind of failure", () => {
  const ex = (name: string, kind: ConstructorParameters<typeof ProviderError>[0], msg: string, ms?: number) => explainFailure(name, new ProviderError(kind, msg, ms));
  it("says out of credits, not refused, for a 402 from any data partner, so the key can still be saved", () => {
    for (const [n, k, m] of [["Lusha", "auth", "Lusha 402 out of credits"], ["Treg", "auth", "Treg 402"], ["TheirStack", "server", "TheirStack 402 out of credits"]] as const) {
      const r = ex(n, k, m);
      expect(r).toMatchObject({ ok: false, refused: false, reason: expect.stringMatching(new RegExp(`${n} accepted the key, but the account is out of credits.*still connect`)) });
    }
  });
  it("says Lusha's account can't use the API for a 403, instead of asking for a new key", () => {
    expect(ex("Lusha", "auth", "Lusha 403")).toMatchObject({ refused: true, reason: expect.stringMatching(/can’t use the API/) });
    expect(ex("Lusha", "auth", "Lusha 401")).toMatchObject({ refused: true, reason: expect.stringMatching(/Lusha refused this key/) });
  });
  it("blames the provider, not the network, for a 5xx", () => {
    const r = ex("TheirStack", "server", "TheirStack 503");
    expect(r).toMatchObject({ refused: false, reason: expect.stringMatching(/TheirStack had a problem on their side \(error 503\).*still connect/) });
    expect(r.ok ? "" : r.reason).not.toMatch(/couldn’t reach/);
    expect(ex("Saleshandy", "server", "Saleshandy answered 502")).toMatchObject({ reason: expect.stringMatching(/error 502/) });
  });
  it("says it couldn't reach the provider only for a network failure, and offers to connect anyway", () => {
    expect(ex("Treg", "network", "Could not reach Treg")).toMatchObject({ refused: false, reason: expect.stringMatching(/couldn’t reach Treg.*still connect/) });
    expect(ex("Treg", "timeout", "x")).toMatchObject({ refused: false, reason: expect.stringMatching(/took too long.*still connect/) });
  });
  it("treats any other 4xx on a free read as refused, naming the code", () => {
    expect(ex("Saleshandy", "bad_request", "Saleshandy answered 404")).toMatchObject({ refused: true, reason: expect.stringMatching(/didn’t accept this key \(error 404\).*not an account or app ID/) });
  });
  it("passes the app's own sentence through for a refused OAuth app", () => {
    expect(ex("RingCentral", "auth", refusedApp("RingCentral", "RINGCENTRAL_CLIENT_ID", "", "invalid_client")))
      .toMatchObject({ refused: true, reason: expect.stringMatching(/RINGCENTRAL_CLIENT_ID in Cloudflare is this app’s client ID/) });
  });
  it("says exactly where a missing client ID goes", () => {
    const r = ex("RingCentral", "bad_request", missingClientId("RINGCENTRAL_CLIENT_ID"));
    expect(r).toMatchObject({ refused: false, reason: expect.stringMatching(/Add RINGCENTRAL_CLIENT_ID .*Cloudflare.*Variables and secrets.*Secret/) });
  });
});

describe("OAuth app refusals say which half to fix", () => {
  it("names the Microsoft secret Value vs Secret ID mix-up, an expired secret and an unknown client ID", () => {
    expect(refusedApp("Microsoft", "MICROSOFT_CALENDAR_CLIENT_ID", "AADSTS7000215", "invalid_client")).toMatch(/Value.*not its Secret ID/);
    expect(refusedApp("Microsoft", "MICROSOFT_CALENDAR_CLIENT_ID", "AADSTS7000222", "invalid_client")).toMatch(/expired/);
    expect(refusedApp("Microsoft", "MICROSOFT_CALENDAR_CLIENT_ID", "AADSTS700016", "invalid_client")).toMatch(/can’t find an app.*MICROSOFT_CALENDAR_CLIENT_ID/);
    expect(refusedApp("RingCentral", "RINGCENTRAL_CLIENT_ID", "", "unauthorized_client")).toMatch(/authorization code/);
  });
  it("reads only the AADSTS code from Microsoft's description, never the provider's free text", async () => {
    const http = async () => ({ status: 401, headers: { get: () => null }, text: async () => JSON.stringify({ error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided. <script>x</script>" }) });
    await expect(checkOAuthClient({ http, provider: "Microsoft", tokenUrl: "https://login.example.test/token", clientId: "id", secret: "s".repeat(20), redirectUri: "https://app.example.test/cb",
      basic: false, signal: new AbortController().signal, clientIdEnv: "MICROSOFT_CALENDAR_CLIENT_ID" })).rejects.toMatchObject({ kind: "auth", message: expect.not.stringMatching(/script|Invalid client secret provided/) });
  });
});
