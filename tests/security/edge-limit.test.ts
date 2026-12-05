import { describe, it, expect } from "vitest";
import { classify, edgeLimit, type RateLimiter } from "@/shared/security/edge-limit";

/** A fake of Cloudflare's rate limiting binding: allows `max` calls per key. */
function limiter(max: number): RateLimiter & { keys: string[] } {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }) { keys.push(key); const n = (counts.get(key) ?? 0) + 1; counts.set(key, n); return { success: n <= max }; },
  };
}
const req = (method: string, path: string, ip = "203.0.113.7", extra: Record<string, string> = {}) =>
  new Request(`https://app.example${path}`, { method, headers: { "cf-connecting-ip": ip, ...extra } });

describe("edge rate limit (before Next.js)", () => {
  it("puts sign-in, sign-up, setup, reset, invite and opt-out posts under the tight limit", () => {
    for (const p of ["/sign-in", "/sign-up", "/staff-sign-in", "/setup", "/opt-out", "/invite/abc", "/reset", "/reset/tok"]) expect(classify("POST", p)).toEqual(["RL_AUTH", "RL_GENERAL"]);
    expect(classify("GET", "/sign-in")).toEqual(["RL_GENERAL"]);
    expect(classify("POST", "/app/team")).toEqual(["RL_GENERAL"]);
    expect(classify("POST", "/api/stripe/webhook")).toEqual([]);
    expect(classify("POST", "/api/jobs/run")).toEqual([]);
  });

  it("answers 429 with Retry-After once an address passes the limit, and keeps other addresses working", async () => {
    const env = { RL_AUTH: limiter(3), RL_GENERAL: limiter(100) };
    for (let i = 0; i < 3; i++) expect(await edgeLimit(req("POST", "/sign-in"), env)).toBeNull();
    const blocked = await edgeLimit(req("POST", "/sign-in"), env);
    expect(blocked?.status).toBe(429);
    expect(blocked?.headers.get("retry-after")).toBe("60");
    expect(await edgeLimit(req("POST", "/sign-in", "198.51.100.4"), env)).toBeNull();
    expect(await edgeLimit(req("GET", "/sign-in"), env)).toBeNull(); // pages still load
  });

  it("caps all requests per address with the general limit", async () => {
    const env = { RL_GENERAL: limiter(2) };
    expect(await edgeLimit(req("GET", "/app"), env)).toBeNull();
    expect(await edgeLimit(req("GET", "/app/team"), env)).toBeNull();
    expect((await edgeLimit(req("GET", "/app"), env))?.status).toBe(429);
  });

  it("can't be dodged with a forged X-Forwarded-For", async () => {
    const env = { RL_AUTH: limiter(1), RL_GENERAL: limiter(100) };
    expect(await edgeLimit(req("POST", "/sign-up", "203.0.113.7", { "x-forwarded-for": "1.1.1.1" }), env)).toBeNull();
    expect((await edgeLimit(req("POST", "/sign-up", "203.0.113.7", { "x-forwarded-for": "8.8.8.8" }), env))?.status).toBe(429);
    expect(env.RL_AUTH.keys).toEqual(["RL_AUTH:203.0.113.7", "RL_AUTH:203.0.113.7"]);
  });

  it("lets everything through without bindings, for internal calls, and when a binding fails", async () => {
    expect(await edgeLimit(req("POST", "/sign-in"), {})).toBeNull();
    expect(await edgeLimit(new Request("https://app.example/api/health"), { RL_GENERAL: limiter(0) })).toBeNull(); // no client address
    const broken: RateLimiter = { limit: async () => { throw new Error("binding unavailable"); } };
    expect(await edgeLimit(req("POST", "/sign-in"), { RL_AUTH: broken, RL_GENERAL: broken })).toBeNull();
  });
});
