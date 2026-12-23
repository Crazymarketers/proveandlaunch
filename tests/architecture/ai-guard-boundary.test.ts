import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The prompt-injection guard is one shared piece of security code (AI layer rule 4, docs/ai-layer-map.md R3). It lives
 * in shared/security/prompt-guard.ts so research, sales, marketing and agents all fence text the same way, and no
 * product reaches into another product's module for it (research used to import platform/ai/guard from 14 files).
 */
const ROOT = join(__dirname, "../..");
const DIRS = ["products", "platform", "shared", "app", "components", "tests"];

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === "node_modules") return [];
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(p) ? [p] : [];
  });
}

describe("AI guard boundary", () => {
  it("the guard lives in shared/security/prompt-guard.ts", () => {
    expect(existsSync(join(ROOT, "shared/security/prompt-guard.ts"))).toBe(true);
    expect(existsSync(join(ROOT, "platform/ai/guard.ts"))).toBe(false);
  });

  it("no file imports the guard from a product module", () => {
    const bad = DIRS.flatMap((d) => files(join(ROOT, d)))
      .filter((f) => {
        const src = readFileSync(f, "utf8");
        // Other folders have their own unrelated guard.ts (page guards, the session guard); only the ai module's counts.
        return /from ["']@\/platform\/ai\/guard["']/.test(src) || (f.includes("/platform/ai/") && /from ["']\.\.?\/guard["']/.test(src));
      })
      .map((f) => f.slice(ROOT.length + 1));
    expect(bad).toEqual([]);
  });
});
