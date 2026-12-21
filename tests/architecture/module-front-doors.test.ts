/**
 * Front doors (review 2026-12-20, finding F-101): a module is used by other modules only through its `index.ts`, so the
 * files inside it can move, split or be rewritten without breaking code elsewhere. That keeps a fix in one place.
 *
 * Checked here for code in modules/ and shared/. Pages (app/) and client components are the top layer and may still
 * import a module's inner files, such as the console's read models or the browser-safe `permissions.ts`.
 * A few modules have a second, named door for a reason given in the file itself; those are listed in EXTRA_DOORS.
 * Deep imports still owed are listed in OWED; that list may only shrink.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(__dirname, "../..");

/** Second doors, each explained in its own header. */
const EXTRA_DOORS = [
  // Account flows that send email; kept off identity's main door so integrations can use identity without a loop.
  "@/modules/identity/accounts",
];

/**
 * Deep imports other code still makes, "file -> import", each group with its reason. Owed: give each a place on the
 * module's front door (or move the guard into identity). The list may only shrink: a new deep import fails the test,
 * and so does an entry that no longer exists.
 */
const OWED: string[] = [
  // Console and sales reaching behind the integrations front door (provider status, routing, prospect search types).
  "modules/admin/commands/owners.ts -> @/modules/integrations/registry",
  "modules/admin/commands/owners.ts -> @/modules/integrations/routing",
  "modules/admin/commands/partners.ts -> @/modules/integrations/live",
  "modules/admin/commands/partners.ts -> @/modules/integrations/registry",
  "modules/admin/commands/routing.ts -> @/modules/integrations/registry",
  "modules/admin/commands/routing.ts -> @/modules/integrations/routing",
  "modules/admin/console.ts -> @/modules/integrations/contract",
  "modules/admin/console.ts -> @/modules/integrations/live",
  "modules/admin/console.ts -> @/modules/integrations/registry",
  "modules/admin/console.ts -> @/modules/integrations/routing",
  "modules/sales/common.ts -> @/modules/integrations/prospects",
  "modules/sales/index.ts -> @/modules/integrations/contract",
  "modules/sales/prospects.ts -> @/modules/integrations/prospects",
  "modules/sales/repo.ts -> @/modules/integrations/prospects",
  "modules/sales/research.ts -> @/modules/integrations/prospects",
  "modules/sales/signal-billing.ts -> @/modules/integrations/prospects",
  "modules/sales/signals.ts -> @/modules/integrations/prospects",
  // The research module's JSON helper calling the AI gateway directly instead of the AI module's front door.
  "modules/research/llm-json.ts -> @/modules/ai/gateway",
  // Request guards in shared/security read identity's sessions and permissions. identity's own code uses these guards, so pointing them at identity's front door would make a loop; they move into identity in a later step.
  "shared/security/guard.ts -> @/modules/business/white-label",
  "shared/security/guard.ts -> @/modules/identity/entitlements",
  "shared/security/guard.ts -> @/modules/identity/errors",
  "shared/security/guard.ts -> @/modules/identity/permissions",
  "shared/security/guard.ts -> @/modules/identity/services",
  "shared/security/guard.ts -> @/modules/identity/sessions",
  "shared/security/home.ts -> @/modules/identity/permissions",
  "shared/security/request-context.ts -> @/modules/identity/entitlements",
  "shared/security/request-context.ts -> @/modules/identity/errors",
  "shared/security/request-context.ts -> @/modules/identity/permissions",
  "shared/security/request-context.ts -> @/modules/identity/sessions",
];

const files = () => execFileSync("git", ["ls-files", "modules", "shared"], { cwd: REPO, encoding: "utf8" }).split("\n").filter((f) => /\.tsx?$/.test(f));
const IMPORT = /(?:import|export)\s+(?:type\s+)?[^"';]*?from\s+["'](@\/modules\/[^"']+)["']|import\(\s*["'](@\/modules\/[^"']+)["']\s*\)/g;

describe("modules are used through their front door", () => {
  it("every module has an index.ts", () => {
    const mods = [...new Set(files().filter((f) => f.startsWith("modules/")).map((f) => f.split("/")[1]))];
    expect(mods.filter((m) => !existsSync(join(REPO, "modules", m, "index.ts")))).toEqual([]);
  });

  it("other modules import a module only through its index.ts (or a named second door)", () => {
    const deep: string[] = [];
    for (const f of files()) {
      const own = f.startsWith("modules/") ? f.split("/")[1] : null;
      for (const m of readFileSync(join(REPO, f), "utf8").matchAll(IMPORT)) {
        const spec = m[1] ?? m[2];
        const [, , mod, ...rest] = spec.split("/");
        if (mod === own || rest.length === 0 || EXTRA_DOORS.includes(spec)) continue;
        deep.push(`${f} -> ${spec}`);
      }
    }
    expect([...new Set(deep)].sort()).toEqual([...OWED].sort());
  });
});
