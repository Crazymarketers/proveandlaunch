/**
 * The owner's home shows the business's real deals. It was built before the sales module and its figures stayed at
 * "$0, 0 deals" for everyone, whatever they had sold (23 Dec 2026 review).
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { createSession } from "@/platform/identity/sessions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

let token: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "__Host-mf_session" && token ? { name: n, value: token } : undefined), set: () => {}, delete: () => {} }),
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.43" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); }, forbidden: () => { throw new Error("FORBIDDEN"); },
  useRouter: () => ({}), usePathname: () => "/app", useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function owner(products = '{"prove": true, "launch": true, "run": false}') {
  const t = await makeTenant("Home " + randomUUID().slice(0, 4));
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  await db("update identity.tenants set products = $2::jsonb where id = $1", [t, products]);
  const id = await makeUser(t, "owner");
  return { t, id, token: (await createSession(id, { ip: "203.0.113.43", userAgent: "vitest", mfaPassed: true })).token };
}
async function deal(t: string, ownerId: string, stage: string, cents: number) {
  const tag = randomUUID().slice(0, 8);
  await db(`with co as (insert into sales.companies(tenant_id, ref, name, industry) values ($1, 'co-' || $2, 'Acme', 'Software') returning id),
    ct as (insert into sales.contacts(tenant_id, company_id, ref, name, title) select $1, id, 'p-' || $2, 'Lee Park', 'Ops' from co returning id, company_id)
    insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage, value_cents) select $1, id, company_id, $3, $4, $5 from ct`, [t, tag, ownerId, stage, cents]);
}
const text = async () => {
  const { default: Dashboard } = await import("@/app/app/page");
  return renderToStaticMarkup(await Dashboard()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
};

beforeAll(async () => { await seedPriceBook(); });

describe("the owner's home", () => {
  it("shows what is open and won, by stage, even while setup steps are left", async () => {
    const o = await owner();
    await deal(o.t, o.id, "proposal", 1_260_000);
    await deal(o.t, o.id, "contacted", 40_000);
    await deal(o.t, o.id, "won", 480_000);
    token = o.token;
    const html = await text();
    expect(html).toContain("Open pipeline $13,000 2 deals");
    expect(html).toContain("Won this month $4,800 1 deal");
    expect(html).toContain("Proposal $12,600");
    expect(html).not.toContain("No deals yet");
    expect(html).toContain("Get your first sale moving"); // the checklist stays until it is done
    expect(html).not.toContain("Four things");
  });

  it("says there are no deals only when there are none", async () => {
    const o = await owner();
    token = o.token;
    expect(await text()).toContain("No deals yet");
  });

  it("leaves sales figures out for a business without sales, instead of showing zeros", async () => {
    const o = await owner('{"prove": true, "launch": false, "run": false}');
    token = o.token;
    expect(await text()).not.toMatch(/Open pipeline|Pipeline by stage|No deals yet/);
  });
});
