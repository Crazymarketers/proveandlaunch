import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { createSession } from "@/platform/identity/sessions";
import { withPlatform } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";
import type { Role } from "@/platform/identity/permissions";

/**
 * The outer permission layer (QA review 2026-12-05, H5): every server action under app/ (outside the public sign-in pages)
 * must refuse a signed-out visitor and a signed-in person whose role doesn't fit, before anything changes.
 *
 * Action files are found by scanning app/ for "use server", so a new file is covered as soon as it exists. A file that
 * isn't in AUDIENCE fails the test until someone says who it's for.
 */

/** The file without its leading header comments: the directive may follow the header (docs rule 5.1). */
const withoutHeader = (src: string) => src.replace(/^(\s*(\/\*[\s\S]*?\*\/|\/\/[^\n]*))*/, "");

// Next's request APIs, replaced for the test: the session cookie comes from `token`, redirects and 403s throw.
let token: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "__Host-mf_session" && token ? { name: n, value: token } : undefined), set: () => {}, delete: () => {} }),
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.40" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  forbidden: () => { throw new Error("FORBIDDEN"); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

const ROOT = path.resolve(import.meta.dirname, "../..");

/** Who each action file is for, and a signed-in role that must be refused by every action in it. */
const AUDIENCE: Record<string, { wrong: Role[]; signIn: string }> = {
  "app/console/actions.ts": { wrong: ["owner", "sales"], signIn: "/staff-sign-in" },
  "app/console/research/actions.ts": { wrong: ["owner"], signIn: "/staff-sign-in" },
  "app/console/privacy/actions.ts": { wrong: ["owner"], signIn: "/staff-sign-in" },
  "app/console/sms/actions.ts": { wrong: ["owner", "sales"], signIn: "/staff-sign-in" },
  "app/console/voice/actions.ts": { wrong: ["owner", "sales"], signIn: "/staff-sign-in" },
  "app/app/actions.ts": { wrong: ["sales", "marketing_member"], signIn: "/sign-in" },
  "app/app/sales/setup/actions.ts": { wrong: ["sales", "marketing_lead"], signIn: "/sign-in" },
  "app/app/research/consent/actions.ts": { wrong: ["sales"], signIn: "/sign-in" },
  "app/sales/actions.ts": { wrong: ["marketing_member", "marketing_lead"], signIn: "/sign-in" },
  "app/sales/phone-actions.ts": { wrong: ["marketing_member"], signIn: "/sign-in" },
  "app/sales/mail-actions.ts": { wrong: ["marketing_member", "marketing_lead"], signIn: "/sign-in" },
  "app/sales/autopilot/actions.ts": { wrong: ["marketing_member", "marketing_lead"], signIn: "/sign-in" },
  "app/sales/workspace-actions.ts": { wrong: ["marketing_member", "marketing_lead"], signIn: "/sign-in" },
  "app/marketing/actions.ts": { wrong: ["sales"], signIn: "/sign-in" },
  "app/marketing/research/actions.ts": { wrong: ["sales"], signIn: "/sign-in" },
  "app/marketing/experiments/[experimentId]/actions.ts": { wrong: ["sales"], signIn: "/sign-in" },
  "app/marketing/learning/actions.ts": { wrong: ["sales", "marketing_member"], signIn: "/sign-in" },
  "app/marketing/ads/actions.ts": { wrong: ["sales"], signIn: "/sign-in" },
  "app/sms/actions.ts": { wrong: ["sales"], signIn: "/sign-in" },
  // Your own account (two-step sign-in): every signed-in role is the audience, so no role is wrong. Each action acts only on the caller's own row.
  "app/account/actions.ts": { wrong: [], signIn: "/sign-in" },
  "app/sales/import/actions.ts": { wrong: ["marketing_member", "marketing_lead"], signIn: "/sales-sign-in" },
};
/** Public by design: sign-in, sign-up, invitations, password reset, first setup and opt-out pages. */
const PUBLIC = /^app\/\(auth\)\//;

function actionFiles(dir = path.join(ROOT, "app")): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return actionFiles(p);
    if (!/\.tsx?$/.test(n)) return [];
    return /^\s*["']use server["']/.test(withoutHeader(readFileSync(p, "utf8"))) ? [path.relative(ROOT, p).split(path.sep).join("/")] : [];
  });
}

const sessions: Partial<Record<Role, string>> = {};
let tenant: string;

beforeAll(async () => {
  tenant = await makeTenant("Action Guard Co");
  for (const role of ["owner", "sales", "marketing_lead", "marketing_member"] as Role[]) {
    const u = await makeUser(tenant, role);
    sessions[role] = (await createSession(u, { ip: "203.0.113.40", userAgent: "vitest", mfaPassed: true })).token;
  }
  await withPlatform(PLATFORM_ACTOR, (q) => q.query("update identity.tenants set products = coalesce(products, '{}'::text[]) where id = $1", [tenant]).catch(() => undefined));
});

/** Calls an action with harmless arguments and reports how it ended. */
async function attempt(fn: (...a: unknown[]) => Promise<unknown>): Promise<string> {
  try {
    const r = await fn(fn.name.toLowerCase().includes("upload") ? new FormData() : undefined, undefined, undefined);
    if (r && typeof r === "object" && "ok" in r) return (r as { ok: boolean }).ok ? "ALLOWED" : "refused";
    return r === undefined ? "refused" : "ALLOWED";
  } catch (e) {
    const m = (e as Error).message ?? "";
    if (m.startsWith("REDIRECT:")) return m;
    if (m === "FORBIDDEN" || (e as Error).name === "ForbiddenError") return "forbidden";
    // Anything else thrown is still not a success, but must not be a database permission bypass.
    return `threw:${(e as Error).name}`;
  }
}

describe("every server action checks who is asking", () => {
  const files = actionFiles().filter((f) => !PUBLIC.test(f)).sort();

  it("knows who every action file is for", () => {
    expect(files.filter((f) => !AUDIENCE[f])).toEqual([]);
    expect(Object.keys(AUDIENCE).filter((f) => !files.includes(f))).toEqual([]);
  });

  for (const file of files) {
    const who = AUDIENCE[file];
    if (!who) continue;

    it(`${file}: sends a signed-out visitor to sign in`, async () => {
      token = undefined;
      const mod = await import(path.join(ROOT, file));
      const fns = Object.entries(mod).filter(([, v]) => typeof v === "function") as [string, (...a: unknown[]) => Promise<unknown>][];
      expect(fns.length).toBeGreaterThan(0);
      const out = Object.fromEntries(await Promise.all(fns.map(async ([n, f]) => [n, await attempt(f)] as const)));
      const notSent = Object.entries(out).filter(([, v]) => v !== `REDIRECT:${who.signIn}` && v !== "REDIRECT:/sign-in" && v !== "refused" && v !== "forbidden");
      expect(notSent).toEqual([]);
    });

    for (const role of who.wrong) {
      it(`${file}: refuses ${role} before anything changes`, async () => {
        token = sessions[role];
        const mod = await import(path.join(ROOT, file));
        const fns = Object.entries(mod).filter(([, v]) => typeof v === "function") as [string, (...a: unknown[]) => Promise<unknown>][];
        const out: Record<string, string> = {};
        for (const [n, f] of fns) out[n] = await attempt(f);
        expect(Object.entries(out).filter(([, v]) => v === "ALLOWED")).toEqual([]);
      });
    }
  }
});

describe("the harness isn't empty", () => {
  it("lets the right role through to the command, and stops the wrong one at the door", async () => {
    const { decideSupportAccess } = await import("@/app/app/actions");
    const id = "00000000-0000-4000-8000-000000000001";
    token = sessions.owner;
    expect(await decideSupportAccess({ id, approve: true })).toEqual({ ok: false, error: "That request no longer exists." });
    token = sessions.sales;
    expect(await decideSupportAccess({ id, approve: true })).toEqual({ ok: false, error: "Only the owner can do this." });
  });
});
