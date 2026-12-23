import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

/** The 403 page says the right thing to platform staff: a limited staff role was told console pages are for businesses (F-038). */
let path = "", role = "super_admin";
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-path": path }) }));
vi.mock("@/shared/security/request-context", () => ({ sessionToken: async () => "t" }));
vi.mock("@/platform/identity/sessions", () => ({ getSession: async () => ({ role }) }));

async function at(p: string) {
  path = p;
  const { default: Forbidden } = await import("@/app/forbidden");
  return renderToStaticMarkup(await Forbidden());
}

describe("what refused platform staff read", () => {
  it("on a console page outside their staff role, how to get it", async () => {
    const html = await at("/console/plans");
    expect(html).toContain("Your staff role doesn’t include this page.");
    expect(html).toContain('href="/console"');
  });
  it("on a business page, that it belongs to a business", async () => {
    for (const p of ["/app", "/sales/pipeline", "/consoles"]) expect(await at(p)).toContain("This page belongs to a business account.");
  });
});

describe("what refused business people read", () => {
  it("is about their own role, not the platform's console", async () => {
    role = "research";
    const html = await at("/marketing/campaigns");
    expect(html).toContain("Your role doesn’t include this page.");
    expect(html).toContain('href="/"');
    expect(html).not.toMatch(/platform staff|console/i);
  });
  it("still says the console is for staff when that is what they opened", async () => {
    role = "sales";
    expect(await at("/console/plans")).toContain("This console is for platform staff.");
  });
});
