import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Rule 6: modules never read another module's tables. A module's SQL may name only its own schema,
 * plus the shared `platform` schema (audit log, outbox, jobs). Anything else goes through the
 * owning module's exported functions or events.
 */
const ROOT = join(__dirname, "../../modules");
const SCHEMAS = ["identity", "billing", "integrations", "admin", "business", "sales", "ai", "privacy", "research", "learning", "ads", "disclaimer", "payments", "ops", "marketing", "agents", "hiring", "messaging", "voice"];
const SQL_REF = new RegExp(`\\b(?:from|join|into|update|table)\\s+(${SCHEMAS.join("|")})\\.[a-z_]+`, "gi");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : []; });
}

describe("module boundaries", () => {
  for (const mod of readdirSync(ROOT).filter((d) => statSync(join(ROOT, d)).isDirectory())) {
    it(`${mod} only queries its own tables`, () => {
      const bad: string[] = [];
      for (const f of files(join(ROOT, mod))) {
        for (const m of readFileSync(f, "utf8").matchAll(SQL_REF)) if (m[1].toLowerCase() !== mod) bad.push(`${f.slice(ROOT.length + 1)}: ${m[0]}`);
      }
      expect(bad).toEqual([]);
    });
  }
});
