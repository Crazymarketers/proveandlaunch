/**
 * Front doors (review 2026-12-20, finding F-101): a module is used by other modules only through its `index.ts`, so the
 * files inside it can move, split or be rewritten without breaking code elsewhere. That keeps a fix in one place.
 *
 * Checked here for code in products/, platform/ and shared/. Pages (app/) and client components are the top layer and may still
 * import a module's inner files, such as the console's read models or the browser-safe `permissions.ts`.
 * A few modules have a second, named door for a reason given in the file itself; those are listed in EXTRA_DOORS.
 * Deep imports still owed are listed in OWED; that list may only shrink.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MODULE_IMPORT, MODULE_ROOTS, moduleOf, isModuleTest } from "./layout";

const REPO = join(__dirname, "../..");

/** Second doors, each explained in its own header. */
const EXTRA_DOORS = [
  // Account flows that send email; kept off identity's main door so integrations can use identity without a loop.
  "@/platform/identity/accounts",
];

/**
 * Deep imports other code still makes, "file -> import", each group with its reason. Owed: give each a place on the
 * module's front door (or move the guard into identity). The list may only shrink: a new deep import fails the test,
 * and so does an entry that no longer exists.
 */
const OWED: string[] = [
  // Console and sales reaching behind the integrations front door (provider status, routing, prospect search types).
  "platform/admin/commands/owners.ts -> @/platform/integrations/registry",
  "platform/admin/commands/owners.ts -> @/platform/integrations/routing",
  "platform/admin/commands/partners.ts -> @/platform/integrations/live",
  "platform/admin/commands/partners.ts -> @/platform/integrations/registry",
  "platform/admin/commands/routing.ts -> @/platform/integrations/registry",
  "platform/admin/commands/routing.ts -> @/platform/integrations/routing",
  "platform/admin/console.ts -> @/platform/integrations/contract",
  "platform/admin/console.ts -> @/platform/integrations/live",
  "platform/admin/console.ts -> @/platform/integrations/registry",
  "platform/admin/console.ts -> @/platform/integrations/routing",
  "products/launch/sales/common.ts -> @/platform/integrations/prospects",
  "products/launch/sales/index.ts -> @/platform/integrations/contract",
  "products/launch/sales/prospects.ts -> @/platform/integrations/prospects",
  "products/launch/sales/repo.ts -> @/platform/integrations/prospects",
  "products/launch/sales/research.ts -> @/platform/integrations/prospects",
  "products/launch/sales/signal-billing.ts -> @/platform/integrations/prospects",
  "products/launch/sales/signals.ts -> @/platform/integrations/prospects",
  // The research module's JSON helper calling the AI gateway directly instead of the AI module's front door.
  "products/prove/research/llm-json.ts -> @/platform/ai/gateway",
  // Request guards in shared/security read identity's sessions and permissions. identity's own code uses these guards, so pointing them at identity's front door would make a loop; they move into identity in a later step.
  "shared/security/guard.ts -> @/platform/business/white-label",
  "shared/security/guard.ts -> @/platform/identity/entitlements",
  "shared/security/guard.ts -> @/platform/identity/errors",
  "shared/security/guard.ts -> @/platform/identity/permissions",
  "shared/security/guard.ts -> @/platform/identity/services",
  "shared/security/guard.ts -> @/platform/identity/sessions",
  "shared/security/home.ts -> @/platform/identity/permissions",
  "shared/security/request-context.ts -> @/platform/identity/entitlements",
  "shared/security/request-context.ts -> @/platform/identity/errors",
  "shared/security/request-context.ts -> @/platform/identity/permissions",
  "shared/security/request-context.ts -> @/platform/identity/sessions",
];

const files = () => execFileSync("git", ["ls-files", ...MODULE_ROOTS, "shared"], { cwd: REPO, encoding: "utf8" }).split("\n").filter((f) => /\.tsx?$/.test(f) && !isModuleTest(f));
const IMPORT = MODULE_IMPORT;

describe("modules are used through their front door", () => {
  it("every module has an index.ts", () => {
    const mods = [...new Set(files().map((f) => moduleOf(f)?.dir).filter((d): d is string => !!d))];
    expect(mods.filter((d) => !existsSync(join(REPO, d, "index.ts")))).toEqual([]);
  });

  it("other modules import a module only through its index.ts (or a named second door)", () => {
    const deep: string[] = [];
    for (const f of files()) {
      const own = moduleOf(f)?.dir ?? null;
      for (const m of readFileSync(join(REPO, f), "utf8").matchAll(IMPORT)) {
        const spec = m[1] ?? m[2];
        const target = moduleOf(spec);
        if (!target || target.dir === own || target.rest.length === 0 || EXTRA_DOORS.includes(spec)) continue;
        deep.push(`${f} -> ${spec}`);
      }
    }
    expect([...new Set(deep)].sort()).toEqual([...OWED].sort());
  });
});
