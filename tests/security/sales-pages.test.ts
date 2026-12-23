import { describe, it, expect, beforeAll, vi } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createSession } from "@/platform/identity/sessions";
import type { BusinessRole } from "@/platform/identity/permissions";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";
import { withPlatform } from "@/shared/db/tenant";

/**
 * Every sales page refuses a role that doesn't sell with a 403. They used to crash on a missing actor ("Cannot read
 * properties of null, reading 'tenantId'"); the person saw the right screen, but each visit filed a false code bug for
 * the automatic fixer (23 Dec 2026 review: 250 of them in one test run).
 */
let token: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "__Host-mf_session" && token ? { name: n, value: token } : undefined), set: () => {}, delete: () => {} }),
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.42" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  forbidden: () => { throw new Error("FORBIDDEN"); },
  notFound: () => { throw new Error("NOT_FOUND"); },
  useRouter: () => ({}), usePathname: () => "", useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

const ROOT = join(__dirname, "../../app/sales");
const pages = (dir = ""): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? pages(join(dir, e.name)) : e.name === "page.tsx" ? [dir || "."] : []);
const props = { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000000" }), searchParams: Promise.resolve({}) } as never;
const sessions: Partial<Record<BusinessRole, string>> = {};

beforeAll(async () => {
  const t = await makeTenant();
  await withPlatform(PLATFORM_ACTOR, (q) => q.query(`update identity.tenants set products = '{"prove": true, "launch": true, "run": false}' where id = $1`, [t]));
  for (const r of ["marketing_member", "research", "sales"] as const)
    sessions[r] = (await createSession(await makeUser(t, r), { ip: "203.0.113.42", userAgent: "vitest", mfaPassed: true })).token;
});

describe("sales pages refuse roles that don't sell with a 403", () => {
  it("finds the pages", () => { expect(pages().length).toBeGreaterThan(15); });
  for (const role of ["marketing_member", "research"] as const) {
    it.each(pages())(`${role}: /sales/%s`, async (dir) => {
      token = sessions[role];
      const page = (await import(join(ROOT, dir, "page.tsx"))).default as (p: never) => unknown;
      await expect(Promise.resolve().then(() => page(props))).rejects.toThrow("FORBIDDEN");
    });
  }
  it("the guard still lets a salesperson in", async () => {
    token = sessions.sales;
    const { salesOnly } = await import("@/app/sales/page-guard");
    expect((await salesOnly()).role).toBe("sales");
  });
});
