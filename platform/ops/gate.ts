/**
 * The safety gate for automatic fixes. The scheduled fixer may merge a fix into main (which deploys to production)
 * only when this says yes; otherwise it leaves the pull request open for a person. Pure: it looks at the list of
 * changed files and their diffs, so it can run from main's copy against any branch without running the branch's code.
 *
 * Refused outright: the database's shape (migrations), sign-in, permissions and roles, security helpers, money
 * (billing, payments, Stripe), secrets and keys (vault, env files), deploy and build settings, CI, the background job
 * runner, webhooks, dependencies, and the fixer's own rules (this gate, its script, the feed). Also refused: changes
 * without a test, big changes, deleted or renamed files, switched-off tests and risky code patterns.
 */

/** One changed file, as GitHub's pull request files API or `git diff --numstat` describes it. */
export type ChangedFile = { path: string; status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged"; added: number; removed: number; patch?: string };
/** The gate's answer, with every reason it said no. */
export type GateResult = { ok: boolean; reasons: string[] };

/** Most lines an automatic fix may add plus remove. Bigger changes need a person to read them. */
export const MAX_CHANGED_LINES = 300;

const PROTECTED: [RegExp, string][] = [
  [/^shared\/db\//, "database schema and connection"],
  [/^platform\/identity\//, "sign-in, roles and permissions"],
  [/^shared\/security\//, "security helpers"],
  [/^platform\/(billing|payments)\//, "money"],
  [/^app\/api\/(stripe|webhooks|oauth|jobs|ops|console)\//, "webhooks, sign-ins, background jobs and the fixer's feed"],
  [/^app\/\(auth\)\//, "sign-in screens"],
  [/^app\/setup\//, "first super admin setup"],
  [/^platform\/integrations\/(vault|catalog|runtime|keys?|partner-keys?)[^/]*\.ts$/, "provider keys"],
  [/^platform\/ops\/(gate|feed|clean)\.ts$/, "the fixer's own rules"],
  [/^docs\/auto-fixer/, "the fixer's own rules"],
  [/^scripts\//, "scripts"],
  [/^\.github\//, "CI and deploy workflows"],
  [/(^|\/)\.env/, "environment files"],
  [/^(proxy|worker|instrumentation|next\.config|open-next\.config|vitest\.config|vitest\.acceptance\.config|eslint\.config)\.[a-z]+$/, "app, build and test settings"],
  [/^(wrangler\.jsonc|package\.json|package-lock\.json|tsconfig\.json)$/, "deploy settings and dependencies"],
  [/^engines\/|^services\//, "research engines and services"],
  [/^tests\/helpers\//, "shared test setup"],
];

const TEST_FILE = /^(tests|products\/[^/]+\/tests|platform\/tests)\/.+\.test\.tsx?$/;
const SWITCHED_OFF = /^\+.*(\b(it|test|describe)\.(skip|only|todo)\b|\bx(it|describe|test)\s*\(|@ts-nocheck|eslint-disable)/m;
const REMOVED_TEST = /^-\s*(it|test)\s*\(/m;
const RISKY: [RegExp, string][] = [
  [/^\+.*\b(sk|rk|whsec)_(live|test)_[A-Za-z0-9]{8,}/m, "adds what looks like a secret key"],
  [/^\+.*\beval\s*\(/m, "adds eval()"],
  [/^\+.*\bnew Function\s*\(/m, "adds new Function()"],
  [/^\+.*row_security/im, "touches row-level security"],
  [/^\+.*process\.env\.[A-Z_]+\s*=(?!=)/m, "changes an environment setting in code"],
  [/^\+.*dangerouslySetInnerHTML/m, "adds raw HTML"],
  [/^\+.*\b(bypassrls|security definer|set role|withAnonymous)\b/im, "changes who the database thinks is acting"],
];

/** Says whether an automatic fix may merge itself, and if not, why. */
export function checkAutofixDiff(files: ChangedFile[]): GateResult {
  const reasons: string[] = [];
  if (!files.length) return { ok: false, reasons: ["The change is empty."] };
  let lines = 0, testChanged = false;
  for (const f of files) {
    lines += f.added + f.removed;
    const hit = PROTECTED.find(([r]) => r.test(f.path));
    if (hit) reasons.push(`${f.path} is protected (${hit[1]}); a person must review it.`);
    if (f.status === "removed" || f.status === "renamed") reasons.push(`${f.path} is ${f.status}; automatic fixes only add or edit files.`);
    const patch = f.patch ?? "";
    if (TEST_FILE.test(f.path)) {
      testChanged = testChanged || f.added > 0;
      if (REMOVED_TEST.test(patch)) reasons.push(`${f.path} removes a test case.`);
    }
    if (SWITCHED_OFF.test(patch)) reasons.push(`${f.path} switches tests or checks off.`);
    for (const [r, why] of RISKY) if (r.test(patch)) reasons.push(`${f.path} ${why}.`);
  }
  if (!testChanged) reasons.push("No test was added or changed; every fix needs a test that failed before it.");
  if (lines > MAX_CHANGED_LINES) reasons.push(`${lines} lines changed; automatic fixes are limited to ${MAX_CHANGED_LINES}.`);
  return { ok: reasons.length === 0, reasons };
}
