import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MODULE_ROOTS, moduleOf } from "./layout";

/**
 * Rule 6: modules never read another module's tables. A module's SQL may name only its own schema,
 * plus the shared `platform` schema (audit log, outbox, jobs). Anything else goes through the
 * owning module's exported functions or events.
 */
const REPO = join(__dirname, "../..");
const SCHEMAS = ["identity", "billing", "integrations", "admin", "business", "sales", "ai", "privacy", "research", "learning", "ads", "disclaimer", "payments", "ops", "marketing", "agents", "hiring", "messaging", "voice"];
const SQL_REF = new RegExp(`\\b(?:from|join|into|update|table)\\s+(${SCHEMAS.join("|")})\\.[a-z_]+`, "gi");

/** Every module's .ts files, by module name (products/<product>/<module> and platform/<module>). */
function modules(): Map<string, string[]> {
  const byModule = new Map<string, string[]>();
  for (const f of execFileSync("git", ["ls-files", ...MODULE_ROOTS], { cwd: REPO, encoding: "utf8" }).split("\n")) {
    const m = f.endsWith(".ts") ? moduleOf(f) : null;
    if (m) byModule.set(m.name, [...(byModule.get(m.name) ?? []), f]);
  }
  return byModule;
}

describe("module boundaries", () => {
  for (const [mod, list] of modules()) {
    it(`${mod} only queries its own tables`, () => {
      const bad: string[] = [];
      for (const f of list) {
        for (const m of readFileSync(join(REPO, f), "utf8").matchAll(SQL_REF)) if (m[1].toLowerCase() !== mod) bad.push(`${f}: ${m[0]}`);
      }
      expect(bad).toEqual([]);
    });
  }
});
