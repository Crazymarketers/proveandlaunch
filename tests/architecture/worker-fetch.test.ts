/**
 * Rules for outside calls that only the live server enforces. The app runs on Cloudflare Workers, whose fetch refuses
 * `redirect: "error"` ("Invalid redirect value") at the app's compatibility date, while Node, which runs the tests,
 * accepts it. So a call written that way passes every other test and fails on every use once live. "manual" gives the
 * same safety on both: the redirect is not followed, and its 3xx answer counts as a failure.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "../..");
const SKIP = new Set(["node_modules", "tests", "engines"]);
function* sources(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    if (SKIP.has(n) || n.startsWith(".")) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) yield* sources(p); else if (/\.tsx?$/.test(n)) yield p;
  }
}

describe("outside calls work on the live server", () => {
  it("no code asks fetch for a redirect mode Workers refuses", () => {
    const bad = ["app", "platform", "products", "shared"].flatMap((d) => [...sources(join(ROOT, d))]).filter((f) => /redirect:\s*["']error["']/.test(readFileSync(f, "utf8")));
    expect(bad.map((f) => f.slice(ROOT.length + 1))).toEqual([]);
  });
});
