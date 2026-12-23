/**
 * Guard for the code documentation rule (docs/products/shared-rules.md, section 5): every source file opens with a
 * header that says why it exists, every export carries a TSDoc comment, and every page names its route and the
 * permission the server checks.
 *
 * Without this test the rule lives only on paper, and coverage drifts back each time someone adds a file in a hurry.
 * Files that don't meet the rule yet are listed in `docs-coverage.allow.json`. That list may only shrink: a file on it
 * that now passes fails the test until it is taken off, so a fixed file can't quietly slip back.
 *
 * Tests themselves are left out: a test's name already says what behaviour it protects.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const REPO = join(__dirname, "../..");

/** Folders and root files the rule covers. Engines are Python and covered by their own docstring rule. */
/** Tests that moved next to their product follow the test rules, like the rest of tests/. */
const PRODUCT_TESTS = /^(products\/[^/]+|platform)\/tests\//;
const COVERED = /^(app|components|products|platform|shared|scripts|services|types)\/.*\.(ts|tsx|mts|mjs)$|^[^/]+\.(ts|mts|mjs)$/;
/** Generated or upstream code we don't own. */
const SKIPPED = /\.d\.ts$|\/upstream\//;

/**
 * Next.js entry files (page, layout, error, loading, route...). Their default export and the settings Next reads by name
 * are the framework's contract, explained once by the file header; a TSDoc saying "the page" again would be noise
 * (rule 5.4: don't comment the obvious). Config files' default export is the same.
 */
const FRAMEWORK_FILE = /(^|\/)(page|layout|error|global-error|loading|not-found|route|template|default)\.tsx?$|(^|\/)[^/]*config\.(ts|mts|mjs)$/;
const FRAMEWORK_EXPORTS = new Set(["default", "metadata", "generateMetadata", "viewport", "dynamic", "revalidate", "runtime", "generateStaticParams", "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

type Allow = { noHeader: string[]; undocumentedExports: Record<string, string[]>; pageWithoutRoute: string[] };
const allow: Allow = JSON.parse(readFileSync(join(__dirname, "docs-coverage.allow.json"), "utf8"));

/** Tracked files only, so local scratch files never fail the suite. */
function sourceFiles(): string[] {
  return execFileSync("git", ["ls-files"], { cwd: REPO, encoding: "utf8" }).split("\n").filter((f) => COVERED.test(f) && !SKIPPED.test(f) && !PRODUCT_TESTS.test(f));
}

/** True when the file's first token is a comment (a shebang may come first). Comments above "use client" are allowed. */
export function hasHeader(src: string): boolean {
  const body = src.startsWith("#!") ? src.slice(src.indexOf("\n") + 1) : src;
  return /^\s*(\/\*|\/\/)/.test(body);
}

/** Names of top-level exports that have no `/** ... *\/` comment directly above them. */
export function undocumentedExports(file: string, src: string): string[] {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const missing: string[] = [];
  for (const st of sf.statements) {
    const mods = ts.canHaveModifiers(st) ? (ts.getModifiers(st) ?? []) : [];
    const exported = ts.isExportAssignment(st) || mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    // Re-exports (`export { x } from "./y"`) carry their docs at the source, so they aren't statements checked here.
    if (!exported) continue;
    const isDefault = ts.isExportAssignment(st) || mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    const documented = (ts.getLeadingCommentRanges(src, st.pos) ?? []).some((r) => src.startsWith("/**", r.pos));
    if (documented) continue;
    const names = isDefault ? ["default"]
      : ts.isVariableStatement(st) ? st.declarationList.declarations.map((d) => d.name.getText(sf))
      : [(st as ts.DeclarationStatement).name?.getText(sf) ?? "default"];
    missing.push(...names.filter((n) => !(FRAMEWORK_FILE.test(file) && FRAMEWORK_EXPORTS.has(n))));
  }
  return missing;
}

/** Pages name their route and the permission checked on the server (rule 5.1), within the first 20 lines. */
export function pageNamesRoute(src: string): boolean {
  const head = src.split("\n").slice(0, 20).join("\n");
  return /`\/[^`]*`/.test(head) && /permission/i.test(head);
}

describe("code documentation rule", () => {
  const files = sourceFiles();
  const results = files.map((f) => {
    const src = readFileSync(join(REPO, f), "utf8");
    return { f, header: hasHeader(src), missing: undocumentedExports(f, src), page: /(^|\/)page\.tsx$/.test(f) ? pageNamesRoute(src) : true };
  });

  it("every source file opens with a header that says why it exists", () => {
    const bad = results.filter((r) => !r.header && !allow.noHeader.includes(r.f)).map((r) => r.f);
    expect(bad).toEqual([]);
  });

  it("every export has a TSDoc comment", () => {
    const bad = results.flatMap((r) => r.missing.filter((n) => !(allow.undocumentedExports[r.f] ?? []).includes(n)).map((n) => `${r.f}: ${n}`));
    expect(bad).toEqual([]);
  });

  it("every page names its route and the permission checked on the server", () => {
    const bad = results.filter((r) => !r.page && !allow.pageWithoutRoute.includes(r.f)).map((r) => r.f);
    expect(bad).toEqual([]);
  });

  it("the allow-list only shrinks: files on it that now pass must come off", () => {
    const byFile = new Map(results.map((r) => [r.f, r]));
    const stale = [
      ...allow.noHeader.filter((f) => byFile.get(f)?.header !== false).map((f) => `noHeader: ${f}`),
      ...Object.entries(allow.undocumentedExports).flatMap(([f, names]) => names.filter((n) => !byFile.get(f)?.missing.includes(n)).map((n) => `undocumentedExports: ${f}: ${n}`)),
      ...allow.pageWithoutRoute.filter((f) => byFile.get(f)?.page !== false).map((f) => `pageWithoutRoute: ${f}`),
    ];
    expect(stale).toEqual([]);
  });
});

/**
 * Migrations (shared-rules.md sections 5 and 7): each starts with a comment saying what it changes and why, and from
 * 0082 on each says how to undo it (a comment with "Undo"), so whoever applies it live knows the way back before they start.
 * Older migrations' undo steps are owed in one register (docs/reviews/2026-12-20-docs-and-independence-review.md, D5).
 */
describe("migration documentation", () => {
  const sql = execFileSync("git", ["ls-files", "shared/db/migrations"], { cwd: REPO, encoding: "utf8" }).split("\n").filter((f) => f.endsWith(".sql"));
  /** First migration written with an "Undo:" note; the rule is enforced from here on. */
  const UNDO_FROM = 82;

  it("every migration opens with a comment that says what it changes and why", () => {
    const bad = sql.filter((f) => !readFileSync(join(REPO, f), "utf8").trimStart().startsWith("--"));
    expect(bad).toEqual([]);
  });

  it(`every migration from ${UNDO_FROM} on says how to undo it`, () => {
    const bad = sql.filter((f) => Number(f.split("/").pop()!.slice(0, 4)) >= UNDO_FROM && !/--[^\n]*\bundo\b/i.test(readFileSync(join(REPO, f), "utf8")));
    expect(bad).toEqual([]);
  });
});
