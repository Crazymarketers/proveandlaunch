import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Rule 2: the rest of the app only ever calls the contract. Outside platform/integrations, nothing imports an
 * adapter, the registry, the token store, the runtime or the webhook internals. The console may use the
 * console-facing files (live, registry, routing, contract) it already uses.
 */
const ROOT = join(__dirname, "../..");
const ALLOWED = new Set(["", "/prospects", "/contract", "/routing", "/registry", "/live"]);
const IMPORT = /from\s+["']@\/platform\/integrations((?:\/[\w.-]+)*)["']/g;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === "node_modules" || f === "tests" || f.startsWith(".")) return [];   // tests may use adapters directly
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(p) ? [p] : [];
  });
}

describe("integrations boundary", () => {
  it("no file outside platform/integrations imports an adapter, the registry, tokens or the runtime", () => {
    const bad: string[] = [];
    for (const dir of ["app", "products", "platform", "components", "shared"])
      for (const f of files(join(ROOT, dir))) {
        if (f.includes(join("platform", "integrations"))) continue;
        for (const m of readFileSync(f, "utf8").matchAll(IMPORT)) if (!ALLOWED.has(m[1])) bad.push(`${relative(ROOT, f)}: ${m[0]}`);
      }
    expect(bad).toEqual([]);
  });
});
