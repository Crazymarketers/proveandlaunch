/**
 * One folder per product (2026-12-23): each product lives in `products/<product>` so an expert can build, test and
 * review it alone, over a shared `platform/`. These checks keep that true as the code grows: every product folder is
 * known, documented, owned in CODEOWNERS and testable on its own, and the platform never depends on a product (a
 * platform that imports a product means a fix in that product can break every other one).
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { PRODUCTS, isModuleTest } from "./layout";

const REPO = join(__dirname, "../..");

/**
 * Platform and shared files that still import a product, each "file -> import". They are owed fixes (invert by
 * registration or events, as the privacy erasers were). This list may only shrink.
 */
const OWED: string[] = [
  "platform/ai/autopilot.ts -> @/products/launch/sales",
  "platform/ai/context.ts -> @/products/launch/sales",
  "platform/ai/index.ts -> @/products/launch/sales",
  "platform/business/commands.ts -> @/products/launch/sales",
];

const IMPORT = /(?:import|export)\s+(type\s+)?[^"';]*?from\s+["'](@\/products\/[^"']+)["']|import\(\s*["'](@\/products\/[^"']+)["']\s*\)/g;

describe("one folder per product", () => {
  it("products/ holds exactly the five products", () => {
    const dirs = readdirSync(join(REPO, "products")).filter((d) => statSync(join(REPO, "products", d)).isDirectory());
    expect(dirs.sort()).toEqual([...PRODUCTS].sort());
  });

  it("each product has a README and a CLAUDE.md, and each of its modules has a front door and a README", () => {
    const missing: string[] = [];
    for (const p of PRODUCTS) {
      for (const f of ["README.md", "CLAUDE.md"]) if (!existsSync(join(REPO, "products", p, f))) missing.push(`products/${p}/${f}`);
      for (const m of readdirSync(join(REPO, "products", p)).filter((d) => d !== "tests" && statSync(join(REPO, "products", p, d)).isDirectory()))
        for (const f of ["index.ts", "README.md"]) if (!existsSync(join(REPO, "products", p, m, f))) missing.push(`products/${p}/${m}/${f}`);
    }
    expect(missing).toEqual([]);
  });

  it("CODEOWNERS names reviewers for every product folder", () => {
    const owners = readFileSync(join(REPO, ".github/CODEOWNERS"), "utf8");
    expect(PRODUCTS.filter((p) => !new RegExp(`^/products/${p}/\\s+@\\S+`, "m").test(owners))).toEqual([]);
  });

  it("every product's tests can run on their own", () => {
    const scripts = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).scripts as Record<string, string>;
    expect(PRODUCTS.filter((p) => scripts[`test:${p}`] !== `vitest run products/${p}`)).toEqual([]);
  });

  it("the platform and shared code don't import a product, apart from the ones still owed", () => {
    const files = execFileSync("git", ["ls-files", "platform", "shared"], { cwd: REPO, encoding: "utf8" })
      .split("\n").filter((f) => /\.tsx?$/.test(f) && !isModuleTest(f));
    const found = new Set<string>();
    for (const f of files)
      for (const m of readFileSync(join(REPO, f), "utf8").matchAll(IMPORT))
        if (!m[1]) found.add(`${f} -> ${m[2] ?? m[3]}`);   // type-only imports vanish at build time
    expect([...found].sort()).toEqual([...OWED].sort());
  });
});
