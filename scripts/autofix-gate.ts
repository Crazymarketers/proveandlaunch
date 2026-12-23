/**
 * Runs the automatic-fix safety gate (platform/ops/gate.ts) on a branch, from the command line:
 *
 *   npx tsx scripts/autofix-gate.ts origin/main HEAD
 *
 * Prints every reason and exits 1 when the fix must wait for a person, 0 when it may merge itself. The scheduled
 * fixer runs main's copy of this script and gate (git show origin/main:…), so a branch can't loosen its own gate.
 * Reads git only; it never runs the branch's code.
 */
import { execFileSync } from "node:child_process";
import { checkAutofixDiff, type ChangedFile } from "../platform/ops/gate";

const STATUS: Record<string, ChangedFile["status"]> = { A: "added", M: "modified", D: "removed", R: "renamed", C: "copied", T: "changed" };

/** The changed files between two commits, with line counts and each file's patch. */
export function changedFiles(base: string, head: string): ChangedFile[] {
  const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const range = `${base}...${head}`;
  const status = new Map<string, ChangedFile["status"]>();
  for (const line of git("diff", "--name-status", "-M", range).split("\n").filter(Boolean)) {
    const [s, ...paths] = line.split("\t");
    status.set(paths[paths.length - 1], STATUS[s[0]] ?? "changed");
  }
  return git("diff", "--numstat", "-M", range).split("\n").filter(Boolean).map((line) => {
    const [added, removed, ...rest] = line.split("\t");
    const raw = rest.join("\t");
    const path = raw.includes(" => ") ? raw.replace(/\{?[^{}]* => ([^{}]*)\}?/, "$1").replace(/\/\//g, "/") : raw;
    const patch = git("diff", "-M", range, "--", path);
    // Binary files show "-": count them as big so they always need a person.
    return { path, status: status.get(path) ?? "modified", added: added === "-" ? 10_000 : Number(added), removed: removed === "-" ? 0 : Number(removed), patch };
  });
}

if (process.argv[1]?.endsWith("autofix-gate.ts")) {
  const [base = "origin/main", head = "HEAD"] = process.argv.slice(2);
  const r = checkAutofixDiff(changedFiles(base, head));
  if (r.ok) console.log("Gate passed: this fix may merge itself.");
  else { console.log("Gate refused: a person must review this fix.\n- " + r.reasons.join("\n- ")); process.exitCode = 1; }
}
