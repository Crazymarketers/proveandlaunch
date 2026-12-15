/**
 * Security floor for the web framework: Next.js, React and the OpenNext Cloudflare adapter.
 *
 * Why this file exists: on 2026-12-14 we found React 19.3.0 inside the critical React Server Components remote code
 * execution range (CVE-2026-126187 / GHSA-xqc2-xf4c-x3h3, fixed in 19.3.1 on 2026-10-14), and Next.js 16.4.x out of
 * support. Next.js does not use our `react` package for server rendering: it ships its own copy of the React Server
 * Components runtime under `next/dist/compiled`. Next 16.4.6 bundled a React build dated 2026-10-02, from before the
 * fix. So bumping `react` alone would not have closed the hole, and an audit of package.json alone would not have
 * caught it. These checks read what is really installed, including the copy Next bundles, so a downgrade or a lockfile
 * slip fails the suite instead of reaching production.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

/** Lowest versions we accept. Raise these when a new advisory lands; never lower them. */
export const FLOOR = {
  next: "16.5.2",
  react: "19.3.1",
  "react-dom": "19.3.1",
  "@opennextjs/cloudflare": "1.21.0",
  // 4.170.0 and older pulled a `ws` with a memory-exhaustion DoS (GHSA-37g9-w4hg-h9qr) through miniflare.
  wrangler: "4.173.1",
} as const;

/**
 * The React fix shipped on 2026-10-14. Next bundles React canary builds named `19.x.y-canary-<sha>-<yyyymmdd>`, so a
 * bundled build dated before this day cannot contain the fix.
 */
export const BUNDLED_REACT_FIXED_ON = 20261014;

/** Compares two plain `major.minor.patch` versions. Returns a negative number when `a` is older than `b`. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split("-")[0].split(".").map(Number);
  const pb = b.split("-")[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/**
 * Reads the build date from a React version string such as `19.3.0-canary-89d7b2b4-20261123`. Returns null for a
 * plain release (`19.3.1`), which is judged by its version number instead.
 */
export function bundledReactDate(version: string): number | null {
  const m = /-(\d{8})$/.exec(version);
  return m ? Number(m[1]) : null;
}

/** True when a React version, plain or a Next-bundled canary, carries the 2026-10-14 RSC fix. */
export function reactHasRscFix(version: string): boolean {
  const date = bundledReactDate(version);
  if (date !== null) return date >= BUNDLED_REACT_FIXED_ON;
  return compareVersions(version, FLOOR.react) >= 0;
}

function installedVersion(pkg: string): string {
  return (JSON.parse(readFileSync(require.resolve(`${pkg}/package.json`), "utf8")) as { version: string }).version;
}

/** The React version string compiled into Next's own copy of the server runtime. */
function nextBundledReactVersion(): string {
  const nextDir = path.dirname(require.resolve("next/package.json"));
  const src = readFileSync(path.join(nextDir, "dist/compiled/react/cjs/react.production.js"), "utf8");
  const m = /exports\.version\s*=\s*"([^"]+)"/.exec(src);
  if (!m) throw new Error("Could not find the React version inside next/dist/compiled; Next changed its layout, update this test.");
  return m[1];
}

describe("framework security floor", () => {
  it.each(Object.entries(FLOOR))("installed %s is at or above %s", (pkg, floor) => {
    expect(compareVersions(installedVersion(pkg), floor)).toBeGreaterThanOrEqual(0);
  });

  it("the React runtime Next.js bundles for server components carries the RSC remote code execution fix", () => {
    const version = nextBundledReactVersion();
    expect(reactHasRscFix(version), `next bundles React ${version}`).toBe(true);
  });

  // The checks above are only useful if they would have failed on the versions we ran before this fix.
  it("would have caught what we ran before (react 19.3.0, next 16.4.6 bundling React from 2026-10-02)", () => {
    expect(reactHasRscFix("19.3.0")).toBe(false);
    expect(reactHasRscFix("19.3.0-canary-278794d7-20261002")).toBe(false);
    expect(compareVersions("16.4.6", FLOOR.next)).toBeLessThan(0);
    expect(compareVersions("1.20.19", FLOOR["@opennextjs/cloudflare"])).toBeLessThan(0);
  });

  it("accepts the fixed versions", () => {
    expect(reactHasRscFix("19.3.1")).toBe(true);
    expect(reactHasRscFix("19.3.0-canary-89d7b2b4-20261123")).toBe(true);
  });
});
