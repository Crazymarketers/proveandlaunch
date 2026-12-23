import { describe, it, expect } from "vitest";
import { checkAutofixDiff, type ChangedFile } from "@/platform/ops/gate";

/**
 * The safety gate every automatic fix must pass before it can merge itself into production. Anything touching money,
 * sign-in, permissions, secrets, the database's shape, deploy settings or the fixer's own rules needs a person.
 */
const f = (path: string, added = 3, removed = 1, status: ChangedFile["status"] = "modified", patch = "+const a = 1;\n"): ChangedFile => ({ path, status, added, removed, patch });
const TEST = f("products/launch/tests/sales/leads.test.ts", 12, 0, "modified", "+  it('handles a lead with no company', () => {});\n");

describe("autofix safety gate", () => {
  it("lets a small code fix with a test through", () => {
    expect(checkAutofixDiff([f("products/launch/sales/leads.ts"), TEST])).toEqual({ ok: true, reasons: [] });
  });

  it("needs a test change", () => {
    const r = checkAutofixDiff([f("products/launch/sales/leads.ts")]);
    expect(r.ok).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/test/i);
  });

  it.each([
    "shared/db/migrations/0080_x.sql", "platform/identity/sessions.ts", "platform/identity/permissions.ts", "shared/security/audit.ts",
    "platform/billing/stripe.ts", "platform/payments/connect.ts", "app/api/stripe/webhook/route.ts", "app/(auth)/sign-in/page.tsx",
    "proxy.ts", "worker.ts", "wrangler.jsonc", "next.config.ts", "open-next.config.ts", "package.json", "package-lock.json",
    ".github/workflows/ci.yml", ".env.example", "platform/ops/gate.ts", "docs/auto-fixer-prompt.md", "scripts/autofix-gate.ts", "app/api/ops/feed/route.ts",
    "shared/db/tenant.ts", "platform/integrations/vault.ts", "vitest.config.mts", "app/api/jobs/run/route.ts", "app/api/webhooks/[provider]/route.ts",
  ])("refuses %s", (path) => {
    const r = checkAutofixDiff([f(path), TEST]);
    expect(r.ok).toBe(false);
    expect(r.reasons.some((x) => x.includes(path))).toBe(true);
  });

  it("refuses big changes", () => {
    expect(checkAutofixDiff([f("products/launch/sales/leads.ts", 280, 100), TEST]).ok).toBe(false);
  });

  it("refuses deleting or renaming files", () => {
    expect(checkAutofixDiff([f("products/launch/sales/old.ts", 0, 20, "removed"), TEST]).ok).toBe(false);
    expect(checkAutofixDiff([f("products/launch/sales/new.ts", 1, 0, "renamed"), TEST]).ok).toBe(false);
  });

  it("refuses switching tests off or narrowing the run", () => {
    for (const p of ["+  it.skip('x', () => {});\n", "+describe.only('x', () => {});\n", "+  it.todo('x');\n", "+// @ts-nocheck\n", "+  xit('x')\n"])
      expect(checkAutofixDiff([f("products/launch/sales/leads.ts"), f("products/launch/tests/sales/leads.test.ts", 2, 0, "modified", p)]).ok).toBe(false);
  });

  it("refuses removing test cases", () => {
    const removing = f("products/launch/tests/sales/leads.test.ts", 1, 1, "modified", "-  it('keeps leads private', () => {});\n+  it('x', () => {});\n");
    expect(checkAutofixDiff([f("products/launch/sales/leads.ts"), removing]).ok).toBe(false);
  });

  it("refuses new secrets, raw SQL outside a module, eval and switched-off RLS in the diff", () => {
    for (const p of ["+const k = 'sk_live_abcdefghijklmnop';\n", "+eval(input)\n", "+new Function('x')\n", "+await q.query('set row_security = off')\n", "+process.env.JOBS_SECRET = 'x'\n", "+dangerouslySetInnerHTML={{ __html: x }}\n"])
      expect(checkAutofixDiff([f("products/launch/sales/leads.ts", 2, 0, "modified", p), TEST]).ok).toBe(false);
  });

  it("refuses an empty change", () => {
    expect(checkAutofixDiff([]).ok).toBe(false);
  });
});
