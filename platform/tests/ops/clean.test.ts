import { describe, it, expect } from "vitest";
import { cleanMessage, cleanStack, fingerprint, sortProblem } from "@/platform/ops/clean";

/** What the problem list keeps of an error: cleaned text, a stable grouping key and a first sort. */
describe("cleaning an error before it is stored", () => {
  it("blanks emails, phone numbers, keys, ids, quoted values and long numbers", () => {
    const m = cleanMessage(`User ada@harbor.example (+1 415 555 0134) not found for 3f2b1c9e-1d2a-4b3c-8d4e-5f6a7b8c9d0e, key sk_live_abcdef123456, value "Harbor Dental" order 1234567`);
    expect(m).not.toMatch(/ada@harbor|415 555|3f2b1c9e|sk_live_abc|Harbor Dental|1234567/);
    expect(m).toContain("[email]");
    expect(m).toContain("[id]");
  });

  it("caps the message and the stack", () => {
    expect(cleanMessage("x".repeat(5000)).length).toBeLessThanOrEqual(500);
    const stack = Array.from({ length: 200 }, (_, i) => `    at fn${i} (/app/products/launch/sales/x.ts:${i}:1)`).join("\n");
    expect(cleanStack("Error: boom\n" + stack)!.length).toBeLessThanOrEqual(2000);
  });

  it("keeps only stack frame lines, cleaned, and drops node_modules frames", () => {
    const s = cleanStack("TypeError: bad ada@x.example\n    at load (/app/products/launch/sales/leads.ts:10:5)\n    at next (/app/node_modules/next/dist/x.js:1:1)");
    expect(s).toContain("products/launch/sales/leads.ts:10");
    expect(s).not.toContain("node_modules");
    expect(s).not.toContain("ada@x.example");
  });

  it("groups the same error with different ids and numbers under one fingerprint", () => {
    const a = fingerprint({ source: "server", area: "/sales/leads/[id]", errorType: "TypeError", message: cleanMessage("Cannot read lead 3f2b1c9e-1d2a-4b3c-8d4e-5f6a7b8c9d0e at row 17") });
    const b = fingerprint({ source: "server", area: "/sales/leads/[id]", errorType: "TypeError", message: cleanMessage("Cannot read lead 9a2b1c9e-1d2a-4b3c-8d4e-5f6a7b8c9d0f at row 42") });
    const c = fingerprint({ source: "server", area: "/sales/pipeline", errorType: "TypeError", message: cleanMessage("Cannot read lead 3f2b1c9e-1d2a-4b3c-8d4e-5f6a7b8c9d0e at row 17") });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("sorting a problem", () => {
  it("sends missing settings, refused keys, credits and card failures to a person", () => {
    for (const m of ["RECORDINGS_ENCRYPTION_KEY is not set", "Provider answered 401 Unauthorized", "Invalid API key", "Out of credits", "Your card was declined", "insufficient_quota"])
      expect(sortProblem({ errorType: "Error", message: m })).toBe("needs_you");
  });
  it("only watches network blips", () => {
    for (const m of ["fetch failed", "The operation timed out", "read ECONNRESET", "socket hang up", "Upstream answered 503"])
      expect(sortProblem({ errorType: "Error", message: m })).toBe("watch");
  });
  it("hands code errors to Claude", () => {
    expect(sortProblem({ errorType: "TypeError", message: "Cannot read properties of undefined (reading 'name')" })).toBe("claude_fix");
    expect(sortProblem({ errorType: "RangeError", message: "Invalid time value" })).toBe("claude_fix");
  });
});
