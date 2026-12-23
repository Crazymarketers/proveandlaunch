import { describe, it, expect } from "vitest";
import { builtinMask, maskForOutsideModel, presidioMasker, maskerFromEnv, currentMasker } from "@/products/run/agents/masking";
import { assistantServiceToken } from "@/platform/integrations";

/**
 * Presidio masking before any outside model. Presidio (self-hosted, services/assistant) finds names and the rest; our own
 * pass runs after it as a second net for the patterns we can match exactly. Without Presidio the text is only partly
 * masked, which the policy check treats as not masked. If Presidio is configured and fails, nothing is sent.
 */

describe("built-in pass", () => {
  it("masks emails, phone numbers, US social security numbers, card numbers, dates of birth and record numbers", () => {
    const r = builtinMask("Pat (pat.lee@example.com, +1 214-555-0101) SSN 123-45-6789 card 4111 1111 1111 1111 DOB 04/12/1980 MRN: 889123");
    expect(r.text).not.toMatch(/pat\.lee|555-0101|123-45-6789|4111|04\/12\/1980|889123/);
    expect(r.found).toMatchObject({ EMAIL_ADDRESS: 1, PHONE_NUMBER: 1, US_SSN: 1, CREDIT_CARD: 1, DATE_OF_BIRTH: 1, MEDICAL_RECORD_NUMBER: 1 });
  });

  it("leaves ordinary numbers like times and prices alone", () => {
    expect(builtinMask("Slots at 10:30 for $120 on 3 chairs").text).toBe("Slots at 10:30 for $120 on 3 chairs");
  });
});

describe("Presidio", () => {
  const calls: { url: string; body: unknown; auth: string | null }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body, auth: new Headers(init.headers).get("authorization") });
    if (url.endsWith("/analyze")) return new Response(JSON.stringify([{ entity_type: "PERSON", start: 0, end: 9, score: 0.9 }]), { status: 200 });
    return new Response(JSON.stringify({ text: "<PERSON> called about a crown" }), { status: 200 });
  }) as unknown as typeof fetch;

  it("analyses then anonymises, sends the token, and runs our own pass afterwards", async () => {
    const m = presidioMasker({ analyzerUrl: "http://127.0.0.1:8201", anonymizerUrl: "http://127.0.0.1:8202", token: "t0ken", fetch: fakeFetch });
    const r = await maskForOutsideModel("Ada Obi called about a crown", m);
    expect(r).toEqual({ ok: true, text: "<PERSON> called about a crown", masked: true, found: { PERSON: 1 } });
    expect(calls.map((c) => c.url)).toEqual(["http://127.0.0.1:8201/analyze", "http://127.0.0.1:8202/anonymize"]);
    expect(calls[0].auth).toBe("Bearer t0ken");
  });

  it("refuses to send anything when Presidio is configured but fails (fails closed)", async () => {
    const down = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    const r = await maskForOutsideModel("Ada Obi called", presidioMasker({ analyzerUrl: "http://a", anonymizerUrl: "http://b", fetch: down }));
    expect(r.ok).toBe(false);
  });

  it("without Presidio, masks what it can but reports the text as not fully masked", async () => {
    const r = await maskForOutsideModel("Ada Obi, ada@example.com", null);
    expect(r).toMatchObject({ ok: true, masked: false });
    if (r.ok) expect(r.text).not.toContain("ada@example.com");
  });

  it("reads its addresses from the environment, and refuses an address that isn't http(s)", () => {
    expect(maskerFromEnv({})).toBeNull();
    expect(maskerFromEnv({ ASSISTANT_PRESIDIO_URL: "http://127.0.0.1:8201", ASSISTANT_PRESIDIO_ANONYMIZER_URL: "http://127.0.0.1:8202" })).not.toBeNull();
    expect(() => maskerFromEnv({ ASSISTANT_PRESIDIO_URL: "file:///etc/passwd", ASSISTANT_PRESIDIO_ANONYMIZER_URL: "http://x" })).toThrow();
  });

  it("uses the token pasted on the console for Presidio, read from the vault, and only when its addresses are set", async () => {
    const asked: string[] = [];
    const read = async (k: string) => { asked.push(k); return "vault-token"; };
    expect(await currentMasker(read, {})).toBeNull();
    expect(asked).toEqual([]);
    expect(await currentMasker(read, { ASSISTANT_PRESIDIO_URL: "http://127.0.0.1:8201", ASSISTANT_PRESIDIO_ANONYMIZER_URL: "http://127.0.0.1:8202" })).not.toBeNull();
    expect(asked).toEqual(["assistant_presidio"]);
  });

  it("only reads our own services' tokens from the vault, never a partner's key", async () => {
    await expect(assistantServiceToken("apollo")).rejects.toThrow();
    await expect(assistantServiceToken("assistant_exa")).rejects.toThrow();
    // Other suites may have saved a Presidio token in the shared test database: either a decrypted string or nothing.
    const token = await assistantServiceToken("assistant_presidio");
    expect(token === null || typeof token === "string").toBe(true);
  });
});
