import { describe, it, expect, vi, beforeAll } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Actor, BusinessRole } from "@/platform/identity/permissions";
import { makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * The marketing workspace is shared by marketing, research and the owner. It once read the approvals count and the budget
 * for everyone, which refuses research roles by throwing, so nobody in research could open any page (finding F-033).
 */
let actor: Actor;
vi.mock("@/app/marketing/page-guard", () => ({ workspacePage: async () => actor }));
vi.mock("next/navigation", async (real) => ({ ...(await real<object>()), usePathname: () => "/marketing/research", useRouter: () => ({ push() {}, refresh() {} }) }));

let t: string;
beforeAll(async () => { t = await makeTenant("Workspace Co"); });
async function open(role: BusinessRole) {
  actor = { userId: await makeUser(t, role), tenantId: t, role, products: { prove: true, launch: true, run: false, sms: false } };
  const { default: Layout } = await import("@/app/marketing/layout");
  return renderToStaticMarkup(await Layout({ children: <p>The page itself</p> }));
}

describe("the marketing workspace opens for every role it is for", () => {
  it.each(["research", "co_admin_research"] as const)("%s sees the page, without the marketing budget", async (role) => {
    const html = await open(role);
    expect(html).toContain("The page itself");
    expect(html).not.toContain("Research budget");
  });
  it.each(["marketing_lead", "marketing_member", "owner"] as const)("%s sees the page and the budget", async (role) => {
    const html = await open(role);
    expect(html).toContain("The page itself");
    expect(html).toContain("Research budget");
  });
});
