/**
 * Independence guard (review 2026-12-20, finding F-100): a failure in one module must be fixable in that module alone.
 * That breaks down when two modules import each other in a loop: a change on either side can break the other, and
 * neither can be loaded or tested on its own.
 *
 * This test follows every import (static and `await import(...)`) between files in modules/ and shared/ and finds
 * every loop. A loop inside one module is that module's own business; a loop that crosses modules is listed below.
 * The list may only shrink: a new crossing loop fails the test, and so does an entry that no longer exists.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const REPO = join(__dirname, "../..");

/**
 * Imports that still close a loop across modules, each "from -> to". They are all one loop, held together by three
 * kinds of edge; the rest (sales -> integrations and so on) are normal imports that only count because of them:
 * - integrations -> privacy and privacy -> integrations: privacy calls each module to erase a person. Owed by step 3
 *   (privacy asks for erasure through an outbox event, so it imports nobody).
 * - integrations/ringcentral -> sales: finding the lead for a call from the business's own phone system. Owed by step 3.
 * - shared/mail -> integrations and integrations/catalog -> shared/mail: platform mail lives in integrations. Owed by step 4.
 * Fix plan: docs/reviews/2026-12-20-docs-and-independence-review.md.
 */
const KNOWN_CROSSING: string[] = [
  "modules/integrations/adapters/saleshandy.ts -> modules/privacy/index.ts",
  "modules/integrations/catalog.ts -> shared/mail/mailer.ts",
  "modules/integrations/dnc.ts -> modules/privacy/index.ts",
  "modules/integrations/index.ts -> modules/privacy/index.ts",
  "modules/integrations/mail.ts -> modules/privacy/index.ts",
  "modules/integrations/mailbox.ts -> modules/privacy/index.ts",
  "modules/integrations/outreach.ts -> modules/privacy/index.ts",
  "modules/integrations/ringcentral.ts -> modules/privacy/index.ts",
  "modules/integrations/ringcentral.ts -> modules/sales/index.ts",
  "modules/integrations/store.ts -> modules/privacy/index.ts",
  "modules/integrations/telephony.ts -> modules/privacy/index.ts",
  "modules/integrations/texting.ts -> modules/privacy/index.ts",
  "modules/integrations/webhooks.ts -> modules/privacy/index.ts",
  "modules/privacy/commands.ts -> modules/integrations/index.ts",
  "modules/sales/calls.ts -> modules/integrations/index.ts",
  "modules/sales/calls.ts -> modules/privacy/index.ts",
  "modules/sales/common.ts -> modules/integrations/prospects.ts",
  "modules/sales/conversations.ts -> modules/integrations/index.ts",
  "modules/sales/email.ts -> modules/integrations/index.ts",
  "modules/sales/email.ts -> modules/privacy/index.ts",
  "modules/sales/import.ts -> modules/privacy/index.ts",
  "modules/sales/inbox.ts -> modules/integrations/index.ts",
  "modules/sales/meetings.ts -> modules/integrations/index.ts",
  "modules/sales/prospects.ts -> modules/integrations/index.ts",
  "modules/sales/prospects.ts -> modules/integrations/prospects.ts",
  "modules/sales/research.ts -> modules/integrations/prospects.ts",
  "modules/sales/sequence-library.ts -> modules/integrations/index.ts",
  "modules/sales/sequences.ts -> modules/integrations/index.ts",
  "modules/sales/sequences.ts -> modules/privacy/index.ts",
  "modules/sales/setup-detail.ts -> modules/integrations/index.ts",
  "modules/sales/signal-billing.ts -> modules/integrations/prospects.ts",
  "modules/sales/signals.ts -> modules/integrations/prospects.ts",
  "shared/mail/mailer.ts -> modules/integrations/index.ts",
];

/** Leaf files other modules may import: they import nothing from any other module, so they can't close a loop. */
const LEAVES = ["modules/admin/price-book.ts", "modules/admin/alerts.ts", "modules/admin/audit-labels.ts"];

function graph(): Map<string, string[]> {
  const files = execFileSync("git", ["ls-files", "modules", "shared"], { cwd: REPO, encoding: "utf8" }).split("\n").filter((f) => /\.tsx?$/.test(f));
  const known = new Set(files);
  const resolve = (from: string, spec: string): string | null => {
    const base = spec.startsWith("@/") ? spec.slice(2) : spec.startsWith(".") ? join(dirname(from), spec) : null;
    if (!base) return null;
    return [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, base].find((c) => known.has(c)) ?? null;
  };
  const g = new Map<string, string[]>();
  for (const f of files) {
    const src = readFileSync(join(REPO, f), "utf8");
    const out: string[] = [];
    // Type-only imports vanish at build time, so they can't make a runtime loop.
    for (const m of src.matchAll(/(?:import|export)\s+(type\s+)?[^"';]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)) {
      if (m[1]) continue;
      const to = resolve(f, m[2] ?? m[3]);
      if (to) out.push(to);
    }
    g.set(f, out);
  }
  return g;
}

/** Strongly connected components (Tarjan): each one with more than one file is an import loop. */
function loops(g: Map<string, string[]>): string[][] {
  let i = 0;
  const index = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], on = new Set<string>(), found: string[][] = [];
  const visit = (v: string) => {
    index.set(v, i); low.set(v, i); i++; stack.push(v); on.add(v);
    for (const w of g.get(v) ?? []) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) {
      const c: string[] = [];
      let w: string;
      do { w = stack.pop()!; on.delete(w); c.push(w); } while (w !== v);
      if (c.length > 1) found.push(c);
    }
  };
  for (const v of g.keys()) if (!index.has(v)) visit(v);
  return found;
}

const area = (f: string) => f.split("/").slice(0, 2).join("/");

describe("modules don't import each other in a loop", () => {
  const g = graph();

  it("no import loop crosses modules, apart from the ones still owed", () => {
    const crossing: string[] = [];
    for (const c of loops(g)) {
      const inLoop = new Set(c);
      for (const f of c) for (const t of g.get(f)!) if (inLoop.has(t) && area(f) !== area(t)) crossing.push(`${f} -> ${t}`);
    }
    expect(crossing.sort()).toEqual([...KNOWN_CROSSING].sort());
  });

  it("leaf files import nothing from another module", () => {
    const bad = LEAVES.flatMap((f) => (g.get(f) ?? ["(missing)"]).filter((t) => t === "(missing)" || area(t) !== area(f)).map((t) => `${f} -> ${t}`));
    expect(bad).toEqual([]);
  });

  it("other modules read the price book from its leaf, never from the console's read models", () => {
    const bad = [...g].filter(([f, to]) => !f.startsWith("modules/admin/") && to.includes("modules/admin/console.ts")).map(([f]) => f);
    expect(bad).toEqual([]);
  });
});
