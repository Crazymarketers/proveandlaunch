import { describe, it, expect } from "vitest";
import { readCapped } from "@/shared/security/body";

/** Webhook and notice bodies are refused past their cap without being held in memory in full (ASVS 12.1.1). */
describe("readCapped", () => {
  it("reads a body under the cap", async () => {
    expect(await readCapped(new Request("https://x.test", { method: "POST", body: "hello" }), 10)).toBe("hello");
  });

  it("refuses a declared length over the cap before reading", async () => {
    const req = new Request("https://x.test", { method: "POST", body: "x", headers: { "content-length": "999999" } });
    expect(await readCapped(req, 10)).toBeNull();
  });

  it("refuses a body that grows past the cap while streaming, with no length declared", async () => {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(c) { sent++; c.enqueue(new Uint8Array(1024)); if (sent > 1000) c.close(); } });
    const req = new Request("https://x.test", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(await readCapped(req, 4096)).toBeNull();
    expect(sent).toBeLessThan(20);
  });

  it("keeps multi-byte characters whole across chunks", async () => {
    expect(await readCapped(new Request("https://x.test", { method: "POST", body: "café ✓" }), 100)).toBe("café ✓");
  });
});

describe("readCappedBytes and sameOrigin (upload routes)", () => {
  it("reads bytes up to the cap and refuses past it", async () => {
    const { readCappedBytes } = await import("@/shared/security/body");
    expect(await readCappedBytes(new Request("https://x.test", { method: "PUT", body: new Uint8Array([1, 2, 3]) }), 3)).toEqual(new Uint8Array([1, 2, 3]));
    expect(await readCappedBytes(new Request("https://x.test", { method: "PUT", body: new Uint8Array(4) }), 3)).toBeNull();
  });
  it("accepts only our own https origin, and refuses a missing one", async () => {
    const { sameOrigin } = await import("@/shared/security/body");
    const req = (origin?: string) => new Request("https://app.test/api/x", { method: "PUT", headers: { host: "app.test", ...(origin ? { origin } : {}) } });
    expect(sameOrigin(req("https://app.test"))).toBe(true);
    expect(sameOrigin(req("https://evil.test"))).toBe(false);
    expect(sameOrigin(req("http://app.test"))).toBe(false);
    expect(sameOrigin(req())).toBe(false);
    expect(sameOrigin(req("null"))).toBe(false);
  });
});
