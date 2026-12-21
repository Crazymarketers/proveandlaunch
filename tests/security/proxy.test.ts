import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

/**
 * The proxy only sends people without a session cookie to sign-in; it never grants access. Machine callers that can't
 * have a session (provider webhooks, the scheduler) must get through to their routes, which check their own signatures.
 */
const hit = (path: string, method = "POST") => proxy(new NextRequest(new URL(path, "https://app.example.com"), { method }));
const redirected = (r: Response) => r.status >= 300 && r.status < 400;

describe("proxy", () => {
  it("lets signed webhooks and the scheduler through without a session (security review 2026-12-06)", () => {
    for (const p of ["/api/stripe/webhook", "/api/stripe/connect", "/api/jobs/run", "/api/ops/feed", "/api/ops/report", "/api/voice/network-config", "/api/webhooks/Saleshandy", "/api/health"])
      expect(redirected(hit(p)), p).toBe(false);
  });

  it("sends everything else without a session to the right sign-in page", () => {
    expect(hit("/app", "GET").headers.get("location")).toMatch(/\/sign-in$/);
    expect(hit("/console", "GET").headers.get("location")).toMatch(/\/staff-sign-in$/);
    expect(hit("/sales/inbox", "GET").headers.get("location")).toMatch(/\/sales-sign-in$/);
    expect(redirected(hit("/api/research/media/x/parts/0", "PUT"))).toBe(true);
    expect(redirected(hit("/api/stripe/connect/extra"))).toBe(true);
  });

  it("allows the microphone only where it is used: the sales phone and spoken brief answers", () => {
    const mic = (path: string) => hit(path, "GET").headers.get("permissions-policy") ?? "";
    expect(mic("/console")).toContain("microphone=()");
    expect(mic("/app")).toContain("microphone=()");
    expect(mic("/marketing/research/new")).toContain("microphone=(self)");
  });
});
