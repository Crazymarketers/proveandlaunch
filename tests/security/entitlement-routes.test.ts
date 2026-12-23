import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { createSession } from "@/platform/identity/sessions";
import { withPlatform } from "@/shared/db/tenant";
import { pathProducts, type Product, type Products } from "@/platform/identity/entitlements";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";

/**
 * Entitlement checks on every route (Run Stage 1, point 5).
 *
 * Every page, API route and server action under app/ is found by scanning the folder, so a new one is covered as soon as it
 * exists. Each one belongs to a section, and each section to a product (platform/identity/entitlements.ts ROUTE_RULES):
 * - every route must match a rule (an unknown section fails here, and is refused at runtime);
 * - a business without the section's product gets 403: pages answer forbidden(), API routes answer status 403, server
 *   actions are refused before anything changes. A Run-only owner gets 403 on every research and sales endpoint.
 * Pages are checked twice: once with the path the proxy sets (the request guard's check) and once without it (the page's
 * own guard), so neither layer depends on the other.
 */

let token: string | undefined;
let reqPath: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "__Host-mf_session" && token ? { name: n, value: token } : undefined), set: () => {}, delete: () => {} }),
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.41", ...(reqPath ? { "x-path": reqPath } : {}) }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  forbidden: () => { throw new Error("FORBIDDEN"); },
  notFound: () => { throw new Error("NOT_FOUND"); },
  usePathname: () => "/",
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

const ROOT = path.resolve(import.meta.dirname, "../..");
const ID = "00000000-0000-4000-8000-0000000000aa";
/** Sample values for dynamic segments, so pages get as far as their guard. */
const PARAM: Record<string, string> = { section: "outcomes", n: "1", provider: "google", token: "x".repeat(40) };

function files(dir: string, pick: (name: string, text: string) => boolean): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return files(p, pick);
    return /\.tsx?$/.test(n) && pick(n, readFileSync(p, "utf8")) ? [path.relative(ROOT, p).split(path.sep).join("/")] : [];
  });
}
/** app/marketing/experiments/[experimentId]/page.tsx → /marketing/experiments/<id>; route groups like (auth) drop out. */
function urlOf(file: string): string {
  const parts = file.replace(/^app\//, "").split("/").slice(0, -1).filter((s) => !/^\(.*\)$/.test(s))
    .map((s) => (s.startsWith("[...") ? "x" : s.startsWith("[") ? (PARAM[s.slice(1, -1)] ?? ID) : s));
  return "/" + parts.join("/");
}
const paramsOf = (file: string) => Object.fromEntries([...file.matchAll(/\[(?:\.\.\.)?([a-zA-Z]+)\]/g)].map(([s, k]) => [k, s.startsWith("[...") ? ["x"] : (PARAM[k] ?? ID)]));

const PAGES = files(path.join(ROOT, "app"), (n) => n === "page.tsx");
const ROUTES = files(path.join(ROOT, "app"), (n) => n === "route.ts");
const ACTIONS = files(path.join(ROOT, "app"), (_n, t) => /^\s*["']use server["']/.test(t.replace(/^(\s*(\/\*[\s\S]*?\*\/|\/\/[^\n]*))*/, ""))).filter((f) => !f.startsWith("app/(auth)/"));
const needOf = (f: string) => pathProducts(urlOf(f));
const gated = (f: string) => { const n = needOf(f); return Array.isArray(n) ? n : null; };

const BUSINESSES: [string, Products][] = [
  ["Run only", { prove: false, launch: false, run: true }],
  ["Launch only", { prove: false, launch: true, run: false }],
  ["Prove only", { prove: true, launch: false, run: false }],
];
const owners: Record<string, string> = {};
let runOnlySales: string;

beforeAll(async () => {
  for (const [label, products] of BUSINESSES) {
    const t = await makeTenant(`Entitled ${label} ${Math.random().toString(36).slice(2, 7)}`);
    await withPlatform(PLATFORM_ACTOR, (q) => q.query("update identity.tenants set products = $2 where id = $1", [t, products]));
    const u = await makeUser(t, "owner");
    owners[label] = (await createSession(u, { ip: "203.0.113.41", userAgent: "vitest", mfaPassed: true })).token;
    if (label === "Run only") runOnlySales = (await createSession(await makeUser(t, "sales"), { ip: "203.0.113.41", userAgent: "vitest", mfaPassed: true })).token;
  }
});

/** Runs a page, route or action and says how it ended. */
async function outcome(fn: () => Promise<unknown>): Promise<string> {
  try {
    const r = await fn();
    if (r instanceof Response) return r.status === 403 ? "forbidden" : `status:${r.status}`;
    if (r && typeof r === "object" && "ok" in r) return (r as { ok: boolean }).ok ? "ALLOWED" : "refused";
    return r === undefined ? "refused" : "rendered";
  } catch (e) {
    const m = (e as Error).message ?? "";
    if (m === "FORBIDDEN" || (e as Error).name === "ForbiddenError") return "forbidden";
    if (m.startsWith("REDIRECT:") || m === "NOT_FOUND") return m;
    return `threw:${(e as Error).name}:${m.slice(0, 80)}`;
  }
}
const page = async (file: string) => {
  const mod = await import(path.join(ROOT, file));
  return () => mod.default({ params: Promise.resolve(paramsOf(file)), searchParams: Promise.resolve({}) });
};

describe("every route belongs to a known section", () => {
  it("finds the routes", () => {
    expect(PAGES.length).toBeGreaterThan(60);
    expect(ROUTES.length).toBeGreaterThan(10);
  });
  it.each([...PAGES, ...ROUTES])("%s", (f) => {
    expect(needOf(f), `${urlOf(f)} matches no rule in ROUTE_RULES`).not.toBe("unknown");
  });
  it("puts research and sales where they belong, and the Run pages under Run", () => {
    expect(gated("app/sales/page.tsx")).toEqual(["launch"]);
    expect(gated("app/marketing/page.tsx")).toEqual(["prove"]);
    for (const p of ["today", "results", "agents", "approvals", "specialist"]) expect(gated(`app/app/${p}/page.tsx`)).toEqual(["run"]);
  });
});

for (const [label, products] of BUSINESSES) {
  const lacks = (need: readonly Product[]) => !need.some((k) => products[k]);
  describe(`a ${label} business`, () => {
    for (const f of PAGES.filter((x) => gated(x) && lacks(gated(x)!))) {
      it(`gets 403 on ${urlOf(f)} (request guard and page guard)`, async () => {
        token = owners[label];
        const run = await page(f);
        reqPath = urlOf(f);
        expect(await outcome(run)).toBe("forbidden");
        reqPath = undefined;
        expect(await outcome(run), "the page's own guard").toBe("forbidden");
      });
    }
    for (const f of ROUTES.filter((x) => gated(x) && lacks(gated(x)!))) {
      it(`gets 403 from the API at ${urlOf(f)}`, async () => {
        token = owners[label];
        reqPath = urlOf(f);
        const mod = await import(path.join(ROOT, f));
        for (const verb of ["GET", "POST"].filter((v) => typeof mod[v] === "function")) {
          const req = new Request(`http://localhost:3000${urlOf(f)}`, { method: verb, headers: { cookie: `__Host-mf_session=${token}` } });
          expect(await outcome(() => mod[verb](req, { params: Promise.resolve(paramsOf(f)) })), verb).toBe("forbidden");
        }
        reqPath = undefined;
      });
    }
    for (const f of ACTIONS.filter((x) => gated(x) && lacks(gated(x)!))) {
      it(`is refused by every server action in ${f}`, async () => {
        token = owners[label];
        reqPath = urlOf(f);
        const mod = await import(path.join(ROOT, f));
        const out: Record<string, string> = {};
        for (const [n, fn] of Object.entries(mod).filter(([, v]) => typeof v === "function") as [string, (...a: unknown[]) => Promise<unknown>][]) {
          out[n] = await outcome(() => fn(n.toLowerCase().includes("upload") ? new FormData() : undefined, undefined, undefined));
        }
        reqPath = undefined;
        expect(Object.entries(out).filter(([, v]) => v === "ALLOWED" || v === "rendered")).toEqual([]);
      });
    }
  });
}

describe("a Run-only business", () => {
  it("opens its own Run pages", async () => {
    token = owners["Run only"];
    for (const p of ["today", "results", "agents", "approvals", "specialist"]) {
      reqPath = `/app/${p}`;
      expect(await outcome(await page(`app/app/${p}/page.tsx`)), p).toBe("rendered");
    }
    reqPath = undefined;
  });
  it("lands on Today instead of the dashboard", async () => {
    token = owners["Run only"];
    reqPath = "/app";
    expect(await outcome(await page("app/app/page.tsx"))).toBe("REDIRECT:/app/today");
    reqPath = undefined;
  });
  it("gives its salespeople nothing in sales either", async () => {
    token = runOnlySales;
    reqPath = "/sales";
    expect(await outcome(await page("app/sales/page.tsx"))).toBe("forbidden");
    reqPath = undefined;
  });
  it("gets 403 when it tries to connect a sales calendar", async () => {
    token = owners["Run only"];
    const mod = await import(path.join(ROOT, "app/api/oauth/[provider]/start/route.ts"));
    reqPath = "/api/oauth/google/start";
    expect(await outcome(() => mod.GET(new Request("http://localhost:3000/api/oauth/google/start"), { params: Promise.resolve({ provider: "google" }) }))).toBe("forbidden");
    reqPath = undefined;
  });
});
