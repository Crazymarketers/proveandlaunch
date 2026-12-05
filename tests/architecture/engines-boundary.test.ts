import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The research engines (engines/*) are separate services. ProveAndLaunch talks to them only over HTTP:
 * no app file imports engine code, and no MiroFish engine source (AGPL-3.0) exists outside engines/mirofish.
 */
const ROOT = join(__dirname, "../..");
const SKIP_DIRS = new Set(["node_modules", ".next", ".open-next", ".wrangler", ".git", ".superpowers", "coverage"]);
const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs|jsx|py)$/;
const SELF = relative(ROOT, __filename);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return SKIP_DIRS.has(f) || relative(ROOT, p) === "engines" ? [] : files(p);
    return [p];
  });
}

const IMPORT_FROM_ENGINES = /(?:from\s+["']|require\(\s*["']|import\(\s*["']|import\s+["'])[^"']*\bengines\//;
const MIROFISH_MARKERS = ["GNU AFFERO GENERAL PUBLIC LICENSE", "from app.services.", "zep_graph_memory_updater"];

describe("engines boundary", () => {
  const all = files(ROOT);

  it("no app file imports from engines/", () => {
    const bad = all
      .filter((f) => CODE.test(f) && relative(ROOT, f) !== SELF)
      .filter((f) => IMPORT_FROM_ENGINES.test(readFileSync(f, "utf8")))
      .map((f) => relative(ROOT, f));
    expect(bad).toEqual([]);
  });

  it("no MiroFish engine source outside engines/mirofish", () => {
    const bad = all
      .map((f) => relative(ROOT, f))
      .filter((r) => !r.startsWith("docs/") && r !== SELF && !r.endsWith(".md"))
      .filter((r) => statSync(join(ROOT, r)).size < 2_000_000)
      .filter((r) => {
        const text = readFileSync(join(ROOT, r), "utf8");
        return MIROFISH_MARKERS.some((m) => text.includes(m));
      });
    expect(bad).toEqual([]);
  });
});
