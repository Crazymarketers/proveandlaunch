import { describe, it, expect, beforeAll, vi } from "vitest";
import { createSession } from "@/platform/identity/sessions";
import type { BusinessRole } from "@/platform/identity/permissions";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";
import { withPlatform } from "@/shared/db/tenant";

/**
 * S-009: research roles get into the marketing app's frame (research lives there), so the marketing-only pages must
 * refuse them on the server with a 403, not crash on a missing actor.
 */
let token: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "__Host-mf_session" && token ? { name: n, value: token } : undefined), set: () => {}, delete: () => {} }),
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.41" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  forbidden: () => { throw new Error("FORBIDDEN"); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

const sessions: Partial<Record<BusinessRole, string>> = {};
const signIn = (r: BusinessRole) => { token = sessions[r]; };

beforeAll(async () => {
  const t = await makeTenant();
  // Marketing and research belong to Prove; a new business has only Launch.
  await withPlatform(PLATFORM_ACTOR, (q) => q.query(`update identity.tenants set products = '{"prove": true, "launch": true, "run": false}' where id = $1`, [t]));
  for (const r of ["research", "co_admin_research", "marketing_member"] as const)
    sessions[r] = (await createSession(await makeUser(t, r), { ip: "203.0.113.41", userAgent: "vitest", mfaPassed: true })).token;
});

const PAGES: [string, () => Promise<{ default: (p: never) => unknown }>][] = [
  ["campaigns", () => import("@/app/marketing/campaigns/page")],
  ["playbooks", () => import("@/app/marketing/playbooks/page")],
  ["approvals", () => import("@/app/marketing/approvals/page")],
  ["approvals/[id]", () => import("@/app/marketing/approvals/[id]/page")],
];
const props = { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000000" }), searchParams: Promise.resolve({}) } as never;

describe("marketing-only pages refuse research roles with a 403", () => {
  for (const role of ["research", "co_admin_research"] as const) {
    it.each(PAGES)(`${role}: /marketing/%s`, async (_name, load) => {
      signIn(role);
      const page = (await load()).default;
      await expect(Promise.resolve().then(() => page(props))).rejects.toThrow("FORBIDDEN");
    });
  }
  it("the guard still lets marketing in", async () => {
    signIn("marketing_member");
    const { marketingOnly } = await import("@/app/marketing/page-guard");
    expect((await marketingOnly()).role).toBe("marketing_member");
  });
});
